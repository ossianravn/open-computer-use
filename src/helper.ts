import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { ToolError } from "./errors.ts";
import type { HelperMethod, HelperMethods } from "./protocol.ts";

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal | undefined;
  onAbort?: (() => void) | undefined;
};

type ProcessSession = {
  readonly generation: number;
  readonly child: ChildProcessWithoutNullStreams;
  readonly rl: Interface;
  readonly pending: Map<number, Pending>;
  closed: boolean;
  killTimer?: NodeJS.Timeout | undefined;
};

export type HelperCallOptions = {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

export type HelperClientOptions = {
  cwd?: string | undefined;
  args?: string[] | undefined;
  /** Optional process spawn function override (primarily for deterministic testing). */
  spawn?: typeof spawn | undefined;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const SIGKILL_GRACE_MS = 2_000;
const TIMEOUTS: Partial<Record<HelperMethod, number>> = { snapshot: 25_000, screenshot: 10_000 };

/**
 * A persistent connection to the platform helper. Each spawned child lives in an isolated
 * generation-scoped ProcessSession so late exit/error/output events from a retired helper
 * process can never fail requests on its replacement generation.
 */
export class HelperClient {
  private session: ProcessSession | undefined;
  private generationCount = 0;
  private nextId = 1;
  private readonly executable: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string | undefined;
  private readonly args: string[];
  private readonly spawnFn: typeof spawn;

  constructor(executable: string, env: NodeJS.ProcessEnv = process.env, options?: HelperClientOptions) {
    this.executable = executable;
    this.env = env;
    this.cwd = options?.cwd;
    this.args = options?.args ?? [];
    this.spawnFn = options?.spawn ?? spawn;
  }

  /** Monotonic process generation; starts at 0 before first spawn and increments on every spawn. */
  get generation(): number {
    return this.generationCount;
  }

  private start(): ProcessSession {
    const generation = ++this.generationCount;
    const child = this.spawnFn(this.executable, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: this.env,
      ...(this.cwd ? { cwd: this.cwd } : {}),
      windowsHide: true,
    });
    const rl = createInterface({ input: child.stdout });
    const session: ProcessSession = {
      generation,
      child,
      rl,
      pending: new Map(),
      closed: false,
    };

    child.on("error", (error) => {
      if (this.session === session) this.session = undefined;
      session.closed = true;
      this.clearKillTimer(session);
      session.rl.close();
      this.failSession(
        session,
        new ToolError("helper_failed", `The platform helper failed to start: ${error.message}`, {
          delivery: "unknown",
          helperGeneration: session.generation,
        }),
      );
    });

    child.on("exit", (code, signal) => {
      if (this.session === session) this.session = undefined;
      session.closed = true;
      this.clearKillTimer(session);
      session.rl.close();
      const why = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      this.failSession(
        session,
        new ToolError("helper_exited", `The platform helper exited (${why}). Retry the call.`, {
          delivery: "unknown",
          helperGeneration: session.generation,
        }),
      );
    });

    // Fail pending calls immediately if the helper stdin pipe breaks (e.g., EPIPE) instead of hanging until timeout.
    child.stdin.on("error", (error) => {
      if (this.session === session) this.session = undefined;
      this.terminateSession(session);
      this.failSession(
        session,
        new ToolError("helper_write_failed", `The platform helper stdin pipe failed: ${error.message}. Retry the call.`, {
          delivery: "unknown",
          helperGeneration: session.generation,
        }),
      );
    });
    child.stderr.on("data", (chunk: Buffer) => process.stderr.write(`[ocu-helper] ${chunk}`));
    rl.on("line", (line) => this.receive(session, line));

    this.session = session;
    return session;
  }

  private clearKillTimer(session: ProcessSession): void {
    if (session.killTimer) {
      clearTimeout(session.killTimer);
      session.killTimer = undefined;
    }
  }

  private cleanupPending(entry: Pending): void {
    clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
  }

  private removePending(session: ProcessSession, id: number): Pending | undefined {
    const entry = session.pending.get(id);
    if (!entry) return undefined;
    session.pending.delete(id);
    this.cleanupPending(entry);
    return entry;
  }

  private receive(session: ProcessSession, line: string): void {
    if (session.closed) return;
    let message: {
      id?: number;
      result?: unknown;
      error?: { code: string; message: string; details?: Record<string, unknown> };
    };
    try {
      message = JSON.parse(line);
    } catch {
      process.stderr.write(`[ocu-helper] unparseable output: ${line.slice(0, 200)}\n`);
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.removePending(session, message.id);
    if (!pending) return;
    if (message.error) {
      const details =
        message.error.details && typeof message.error.details === "object" && !Array.isArray(message.error.details)
          ? message.error.details
          : undefined;
      pending.reject(new ToolError(message.error.code, message.error.message, details));
    } else {
      pending.resolve(message.result);
    }
  }

  private failSession(session: ProcessSession, error: Error): void {
    for (const [id, pending] of session.pending) {
      session.pending.delete(id);
      this.cleanupPending(pending);
      pending.reject(error);
    }
  }

  private terminateSession(session: ProcessSession): void {
    session.closed = true;
    session.rl.close();
    try {
      session.child.stdin.end();
    } catch {
      // Best effort.
    }
    if (session.child.exitCode !== null || session.child.signalCode !== null) return;
    try {
      session.child.kill("SIGTERM");
    } catch {
      // Process may have exited already.
    }
    if (process.platform !== "win32" && !session.killTimer) {
      const timer = setTimeout(() => {
        session.killTimer = undefined;
        if (session.child.exitCode === null && session.child.signalCode === null) {
          try {
            session.child.kill("SIGKILL");
          } catch {
            // Process may have exited already.
          }
        }
      }, SIGKILL_GRACE_MS);
      timer.unref();
      session.killTimer = timer;
    }
  }

  call<M extends HelperMethod>(
    method: M,
    params: HelperMethods[M]["params"],
    options?: number | HelperCallOptions,
  ): Promise<HelperMethods[M]["result"]> {
    const opts: HelperCallOptions = typeof options === "number" ? { timeoutMs: options } : (options ?? {});
    const timeoutMs = opts.timeoutMs ?? TIMEOUTS[method] ?? DEFAULT_TIMEOUT_MS;
    const signal = opts.signal;

    if (signal?.aborted) {
      return Promise.reject(
        new ToolError("cancelled", `Helper call ${method} was cancelled before dispatch.`, {
          delivery: "not_started",
        }),
      );
    }

    const session = this.session && !this.session.closed ? this.session : this.start();
    const id = this.nextId++;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.removePending(session, id);
        if (!entry) return;
        // The helper is probably blocked inside an unresponsive app; detach this session and terminate it.
        if (this.session === session) this.session = undefined;
        this.terminateSession(session);
        const timeoutError = new ToolError(
          "helper_timeout",
          `The platform helper did not answer ${method} within ${timeoutMs} ms. The target app may be hung.`,
          { delivery: "unknown", helperGeneration: session.generation },
        );
        entry.reject(timeoutError);
        // Also fail any other calls still parked on the detached, terminated session.
        this.failSession(session, timeoutError);
      }, timeoutMs);

      let onAbort: (() => void) | undefined;
      if (signal) {
        onAbort = () => {
          const entry = this.removePending(session, id);
          if (!entry) return;
          // Do not kill the helper on caller abort; late replies for this id are discarded.
          entry.reject(
            new ToolError("cancelled", `Helper call ${method} was cancelled while in flight.`, {
              delivery: "unknown",
              helperGeneration: session.generation,
            }),
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      session.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        signal,
        onAbort,
      });

      const payload = `${JSON.stringify({ id, method, params })}\n`;
      const onWriteError = (err: Error) => {
        const entry = this.removePending(session, id);
        if (!entry) return;
        if (this.session === session) this.session = undefined;
        this.terminateSession(session);
        entry.reject(
          new ToolError(
            "helper_write_failed",
            `Failed to send ${method} to the platform helper: ${err.message}. Retry the call.`,
            { delivery: "not_started", helperGeneration: session.generation },
          ),
        );
        this.failSession(
          session,
          new ToolError("helper_exited", `The platform helper pipe failed (${err.message}). Retry the call.`, {
            delivery: "unknown",
            helperGeneration: session.generation,
          }),
        );
      };

      try {
        session.child.stdin.write(payload, (err) => {
          if (err) onWriteError(err);
        });
      } catch (err) {
        onWriteError(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    const session = this.session;
    this.session = undefined;
    if (!session) return;
    this.failSession(
      session,
      new ToolError("helper_closed", "The platform helper connection was closed.", {
        delivery: "unknown",
        helperGeneration: session.generation,
      }),
    );
    this.terminateSession(session);
  }
}
