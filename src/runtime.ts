// Execution queue, per-operation context, phase timings, and structured receipts.

import { appendFileSync } from "node:fs";
import { ToolError } from "./errors.ts";
import type { DeliveryState, TruncationReason, WindowInfo } from "./protocol.ts";
import type { WindowState } from "./state.ts";

export type ProgressReporter = (progress: number, total?: number, message?: string) => void;

export type PhaseTimings = {
  queueMs: number;
  windowsMs: number;
  snapshotMs: number;
  resolveMs: number;
  deliverMs: number;
  waitMs: number;
  outcomeMs: number;
  captureMs: number;
  renderMs: number;
  totalMs: number;
  helperCalls: number;
  snapshots: number;
  windowInventories: number;
  providerCalls: number;
  responseBytes?: number;
};

export type ObservationReceipt = {
  windowId: number;
  windowGeneration: string;
  snapshotId: number;
  helperGeneration: number;
  truncated: boolean;
  truncationReason?: TruncationReason;
  visitedNodes?: number;
  scope?: "window" | "subtree";
  screenshotSource?: "window" | "screen";
  screenshotFallbackReason?: string;
  annotatedCount?: number;
};

export type ActionReceipt = {
  status: "ok" | "pending" | "partial" | "failed" | "cancelled";
  operationId: string;
  tool: string;
  delivery?: DeliveryState;
  nativeOpId?: string;
  target?: {
    windowId: number;
    windowGeneration: string;
    app: string;
    elementIndex?: number;
    elementName?: string;
    role?: string;
  };
  progress?: {
    completedChars?: number;
    totalChars?: number;
    unconfirmed?: number;
    verification?: "verified" | "unverified" | "unavailable";
  };
  observation?: ObservationReceipt;
  expect?: { verdict: "met" | "not_met" | "unclear"; probability: number; provider: string; visual?: boolean };
  error?: { code: string; message: string; details?: Record<string, unknown> };
  timings: PhaseTimings;
};

export type StepReceipt = {
  step: number;
  action: string;
  status: "ok" | "pending" | "failed" | "skipped" | "cancelled";
  delivery?: DeliveryState;
  nativeOpId?: string;
  errorCode?: string;
  message?: string;
  elapsedMs: number;
};

export type BatchReceipt = {
  status: "ok" | "pending" | "partial" | "failed" | "cancelled";
  operationId: string;
  tool: "perform_actions";
  target?: { windowId: number; windowGeneration: string; app: string };
  totalSteps: number;
  completedSteps: number;
  failedStep?: number;
  skippedSteps: number;
  delivery?: DeliveryState;
  steps: StepReceipt[];
  observation?: ObservationReceipt;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  timings: PhaseTimings;
};

export type StructuredReceipt = ActionReceipt | BatchReceipt | Record<string, unknown>;

export type BatchContext = {
  window: WindowInfo;
  state: WindowState;
  pendingOps: string[];
  allowlistChecked: boolean;
};

export type OperationContext = {
  operationId: string;
  tool: string;
  signal?: AbortSignal;
  progress?: ProgressReporter;
  trace: TraceRecorder;
  batch?: BatchContext;
  helperGeneration: number;
};

let nextOperationSeq = 0;

export function createOperationId(tool: string): string {
  nextOperationSeq += 1;
  return `op-${nextOperationSeq}-${tool}`;
}

export class TraceRecorder {
  readonly operationId: string;
  readonly tool: string;
  private readonly startedAt = performance.now();
  readonly timings: PhaseTimings = {
    queueMs: 0,
    windowsMs: 0,
    snapshotMs: 0,
    resolveMs: 0,
    deliverMs: 0,
    waitMs: 0,
    outcomeMs: 0,
    captureMs: 0,
    renderMs: 0,
    totalMs: 0,
    helperCalls: 0,
    snapshots: 0,
    windowInventories: 0,
    providerCalls: 0,
  };

  constructor(operationId: string, tool: string) {
    this.operationId = operationId;
    this.tool = tool;
  }

  add(phase: keyof Omit<PhaseTimings, "totalMs" | "helperCalls" | "snapshots" | "windowInventories" | "providerCalls" | "responseBytes">, ms: number): void {
    this.timings[phase] = Math.round(this.timings[phase] + ms);
  }

  async measure<T>(
    phase: keyof Omit<PhaseTimings, "totalMs" | "helperCalls" | "snapshots" | "windowInventories" | "providerCalls" | "responseBytes">,
    fn: () => Promise<T>,
  ): Promise<T> {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      this.add(phase, performance.now() - start);
    }
  }

  recordHelperCall(method: string): void {
    this.timings.helperCalls += 1;
    if (method === "snapshot") this.timings.snapshots += 1;
    else if (method === "listWindows") this.timings.windowInventories += 1;
  }

  recordProviderCall(): void {
    this.timings.providerCalls += 1;
  }

  finish(responseBytes?: number, extra?: Record<string, unknown>): PhaseTimings {
    this.timings.totalMs = Math.round(performance.now() - this.startedAt);
    if (responseBytes !== undefined) this.timings.responseBytes = responseBytes;
    const traceFile = process.env.OCU_TRACE_FILE?.trim();
    const traceStderr = ["1", "true", "yes"].includes(process.env.OCU_TRACE?.trim().toLowerCase() ?? "");
    if (traceFile || traceStderr) {
      const line = `${JSON.stringify({
        ts: new Date().toISOString(),
        operationId: this.operationId,
        tool: this.tool,
        timings: this.timings,
        ...extra,
      })}\n`;
      if (traceFile) {
        try {
          appendFileSync(traceFile, line, "utf8");
        } catch {
          // Trace logging must never fail the action.
        }
      }
      if (traceStderr) process.stderr.write(line);
    }
    return { ...this.timings };
  }
}

export function throwIfAborted(signal: AbortSignal | undefined, delivery: DeliveryState = "not_started"): void {
  if (signal?.aborted) {
    throw new ToolError("cancelled", "Operation cancelled by caller.", { delivery });
  }
}

export async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ToolError("cancelled", "Operation cancelled by caller.", { delivery: "not_started" }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type QueueWaiter = {
  resolve: () => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

/**
 * Serializes conflicting top-level window/input transactions inside one server instance.
 * Supports AbortSignal cancellation while queued and exposes queue wait duration.
 */
export class ExecutionQueue {
  private locked = false;
  private readonly waiters: QueueWaiter[] = [];

  async acquire(signal?: AbortSignal): Promise<{ release: () => void; queueMs: number }> {
    throwIfAborted(signal);
    const start = performance.now();
    if (!this.locked) {
      this.locked = true;
      return { release: () => this.release(), queueMs: 0 };
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: QueueWaiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new ToolError("cancelled", "Operation cancelled while waiting in execution queue.", { delivery: "not_started" }));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
    return { release: () => this.release(), queueMs: Math.round(performance.now() - start) };
  }

  private release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.signal && next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
      if (next.signal?.aborted) continue;
      next.resolve();
      return;
    }
    this.locked = false;
  }

  async run<T>(fn: (queueMs: number) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const lease = await this.acquire(signal);
    try {
      return await fn(lease.queueMs);
    } finally {
      lease.release();
    }
  }
}
