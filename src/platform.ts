import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ToolError } from "./errors.ts";
import { HelperClient } from "./helper.ts";

const run = promisify(execFile);

export type HostRuntime = "windows" | "macos" | "wsl" | "linux";

export type InstalledApp = { name: string; id: string; processName?: string; bundleId?: string };

/** What the server needs from a helper connection. */
export type Helper = Pick<HelperClient, "call" | "close"> & {
  readonly generation?: number;
};

/** OS-specific pieces that live outside the helper protocol. */
export interface Platform {
  readonly name: string;
  readonly hostRuntime?: HostRuntime;
  readonly helper: Helper;
  /** The helper executable in use. */
  readonly helperPath: string;
  installedApps(): Promise<InstalledApp[]>;
  /** Open an installed app; macOS returns the process, including an existing app. */
  launch(app: InstalledApp | { program: string }): Promise<void | { pid: number }>;
  close(): void;
}

function packageRoot(): string {
  // src/platform.ts in development, dist/cli.mjs when bundled: both sit one level down.
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

/** Detect whether the current Linux runtime is running inside Windows Subsystem for Linux (WSL). */
export function isWsl(env: NodeJS.ProcessEnv = process.env, procVersion?: string): boolean {
  if (env.WSL_DISTRO_NAME?.trim() || env.WSL_INTEROP?.trim()) return true;
  let version = procVersion;
  if (version === undefined) {
    try {
      version = readFileSync("/proc/version", "utf8");
    } catch {
      return false;
    }
  }
  return /microsoft/i.test(version);
}

/** Build a child environment for WSL -> Windows `.exe` calls with `WSLENV` forwarding all `OCU_*` variables. */
export function buildWslEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const existing = (env.WSLENV ?? "")
    .split(":")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const existingNames = new Set(existing.map((entry) => entry.split("/")[0]!));
  const ocuKeys = Object.keys(env)
    .filter((key) => key.startsWith("OCU_") && env[key] !== undefined && !existingNames.has(key))
    .sort();
  const wslenv = [...existing, ...ocuKeys].join(":");
  return wslenv ? { ...env, WSLENV: wslenv } : { ...env };
}

/** Resolve a Windows host command from WSL PATH, falling back to canonical `/mnt/c/Windows` locations. */
export function resolveWslWindowsCommand(
  name: "powershell.exe" | "explorer.exe",
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): string {
  const pathDirs = (env.PATH ?? "").split(":").filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = `${dir.replace(/\/+$/, "")}/${name}`;
    if (fileExists(candidate)) return candidate;
  }
  const fallbacks =
    name === "powershell.exe"
      ? ["/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"]
      : ["/mnt/c/Windows/explorer.exe"];
  for (const fallback of fallbacks) {
    if (fileExists(fallback)) return fallback;
  }
  return name;
}

export function windowsHelperPath(): string {
  if (process.env.OCU_WINDOWS_HELPER) return process.env.OCU_WINDOWS_HELPER;
  // The packaged copy (bin) and a fresh cargo build (target) can both exist in a
  // checkout; use whichever is newer so a rebuild is never shadowed by a stale copy.
  const found = [
    join(packageRoot(), "native", "windows", "bin", "ocu-win.exe"),
    join(packageRoot(), "native", "windows", "target", "release", "ocu-win.exe"),
  ]
    .filter((path) => existsSync(path))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (!found) {
    throw new ToolError(
      "helper_missing",
      `The Windows helper (ocu-win.exe) is not built. Run \`npm run build:native\` in ${packageRoot()} or set OCU_WINDOWS_HELPER.`,
    );
  }
  return found;
}

function assertWslInteropReady(helperPath: string): void {
  const interopFiles = [
    "/proc/sys/fs/binfmt_misc/WSLInterop",
    "/proc/sys/fs/binfmt_misc/WSLInterop-late",
  ];
  const present = interopFiles.filter((file) => existsSync(file));
  if (present.length > 0) {
    const enabled = present.some((file) => {
      try {
        return readFileSync(file, "utf8").split(/\r?\n/)[0]?.trim() === "enabled";
      } catch {
        return false;
      }
    });
    if (!enabled) {
      throw new ToolError(
        "wsl_interop_disabled",
        "WSL Windows interop is disabled (/proc/sys/fs/binfmt_misc/WSLInterop). Set `[interop] enabled=true` in /etc/wsl.conf and restart WSL.",
      );
    }
  } else if (!process.env.WSL_INTEROP?.trim()) {
    throw new ToolError(
      "wsl_interop_disabled",
      "WSL Windows interop is unavailable (missing WSL_INTEROP and binfmt_misc registration). Enable Windows interop in /etc/wsl.conf and restart WSL.",
    );
  }

  try {
    accessSync(helperPath, constants.X_OK);
  } catch {
    throw new ToolError(
      "helper_not_executable",
      `The Windows helper at ${helperPath} is not executable from WSL. Run \`chmod +x "${helperPath}"\` and retry.`,
    );
  }
}

class WindowsPlatform implements Platform {
  readonly name = "windows";
  readonly hostRuntime: HostRuntime = "windows";
  readonly helper: HelperClient;
  readonly helperPath: string;
  private installed: { at: number; apps: InstalledApp[] } | undefined;

  constructor() {
    this.helperPath = windowsHelperPath();
    this.helper = new HelperClient(this.helperPath);
  }

  async installedApps(): Promise<InstalledApp[]> {
    if (this.installed && Date.now() - this.installed.at < 5 * 60_000) return this.installed.apps;
    const { stdout } = await run(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress"],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 20_000 },
    );
    const parsed = JSON.parse(stdout || "[]") as { Name: string; AppID: string }[] | { Name: string; AppID: string };
    const apps = (Array.isArray(parsed) ? parsed : [parsed]).map((app) => ({ name: app.Name, id: app.AppID }));
    this.installed = { at: Date.now(), apps };
    return apps;
  }

  async launch(app: InstalledApp | { program: string }): Promise<void> {
    if ("id" in app) {
      // The shell resolves both packaged-app ids and desktop shortcuts here.
      spawn("explorer.exe", [`shell:AppsFolder\\${app.id}`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
      return;
    }
    // ShellExecute (Start-Process) also finds programs registered under App Paths.
    await run(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "& { Start-Process -FilePath $args[0] -ErrorAction Stop }", app.program],
      { windowsHide: true, timeout: 20_000 },
    ).catch((error: Error) => {
      throw new ToolError("launch_failed", `Could not start ${app.program}: ${error.message.split("\n")[0]}`);
    });
  }

  close(): void {
    this.helper.close();
  }
}

export class WslWindowsPlatform implements Platform {
  readonly name = "windows";
  readonly hostRuntime: HostRuntime = "wsl";
  readonly helper: HelperClient;
  readonly helperPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string | undefined;
  private installed: { at: number; apps: InstalledApp[] } | undefined;

  constructor() {
    this.helperPath = windowsHelperPath();
    assertWslInteropReady(this.helperPath);
    this.env = buildWslEnv(process.env);
    this.cwd = existsSync("/mnt/c") ? "/mnt/c" : undefined;
    this.helper = new HelperClient(this.helperPath, this.env, this.cwd ? { cwd: this.cwd } : undefined);
  }

  async installedApps(): Promise<InstalledApp[]> {
    if (this.installed && Date.now() - this.installed.at < 5 * 60_000) return this.installed.apps;
    const powershell = resolveWslWindowsCommand("powershell.exe", this.env);
    const { stdout } = await run(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", "Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress"],
      { env: this.env, ...(this.cwd ? { cwd: this.cwd } : {}), maxBuffer: 16 * 1024 * 1024, timeout: 20_000 },
    );
    const parsed = JSON.parse(stdout || "[]") as { Name: string; AppID: string }[] | { Name: string; AppID: string };
    const apps = (Array.isArray(parsed) ? parsed : [parsed]).map((app) => ({ name: app.Name, id: app.AppID }));
    this.installed = { at: Date.now(), apps };
    return apps;
  }

  async launch(app: InstalledApp | { program: string }): Promise<void> {
    if ("id" in app) {
      const explorer = resolveWslWindowsCommand("explorer.exe", this.env);
      spawn(explorer, [`shell:AppsFolder\\${app.id}`], {
        detached: true,
        stdio: "ignore",
        env: this.env,
        ...(this.cwd ? { cwd: this.cwd } : {}),
      }).unref();
      return;
    }
    const powershell = resolveWslWindowsCommand("powershell.exe", this.env);
    await run(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", "& { Start-Process -FilePath $args[0] -ErrorAction Stop }", app.program],
      { env: this.env, ...(this.cwd ? { cwd: this.cwd } : {}), timeout: 20_000 },
    ).catch((error: Error) => {
      throw new ToolError("launch_failed", `Could not start ${app.program}: ${error.message.split("\n")[0]}`);
    });
  }

  close(): void {
    this.helper.close();
  }
}

export function macosHelperPath(): string {
  if (process.platform === "darwin" && Number.parseInt(release(), 10) < 23) {
    throw new ToolError("unsupported_platform", "The macOS helper requires macOS 14 (Sonoma) or later. Upgrade macOS to use open-cu on this computer.");
  }
  const path = process.env.OCU_MACOS_HELPER ?? join(packageRoot(), "native", "macos", "bin", "ocu-mac");
  if (!existsSync(path)) {
    throw new ToolError("helper_missing", `The macOS helper (ocu-mac) is missing. Run \`npm run build:native\` in ${packageRoot()} with Xcode Command Line Tools installed, or set OCU_MACOS_HELPER.`);
  }
  return path;
}

class MacOSPlatform implements Platform {
  readonly name = "macos";
  readonly hostRuntime: HostRuntime = "macos";
  readonly helperPath = macosHelperPath();
  readonly helper = new HelperClient(this.helperPath);
  private installed: { at: number; apps: InstalledApp[] } | undefined;

  async installedApps(): Promise<InstalledApp[]> {
    if (this.installed && Date.now() - this.installed.at < 5 * 60_000) return this.installed.apps;
    const apps = await this.helper.call("installedApps", {});
    this.installed = { at: Date.now(), apps };
    return apps;
  }

  async launch(app: InstalledApp | { program: string }): Promise<{ pid: number }> {
    if (!("id" in app)) {
      throw new ToolError("app_not_found", `No installed macOS app matches "${app.program}". Use list_apps with include_installed=true and choose an exact app name.`);
    }
    return await this.helper.call("launchApp", { id: app.id });
  }

  close(): void {
    this.helper.close();
  }
}

/**
 * Stands in where no helper can run (another OS, or a missing build). The server still
 * starts, so clients list its tools; every call explains the problem instead.
 */
class UnavailablePlatform implements Platform {
  readonly helperPath = "";
  readonly helper: Helper;
  readonly name: string;
  readonly hostRuntime: HostRuntime;

  constructor(name: string, hostRuntime: HostRuntime, problem: ToolError) {
    this.name = name;
    this.hostRuntime = hostRuntime;
    this.helper = { call: () => Promise.reject(problem), close: () => undefined };
  }

  installedApps(): Promise<InstalledApp[]> {
    return this.helper.call("ping", {}) as never;
  }

  launch(): Promise<void> {
    return this.helper.call("ping", {}) as never;
  }

  close(): void {}
}

export function selectPlatform(): Platform {
  if (process.platform === "win32") {
    try {
      return new WindowsPlatform();
    } catch (error) {
      if (error instanceof ToolError) return new UnavailablePlatform("windows", "windows", error);
      throw error;
    }
  }
  if (process.platform === "darwin") {
    try {
      return new MacOSPlatform();
    } catch (error) {
      if (error instanceof ToolError) return new UnavailablePlatform("macos", "macos", error);
      throw error;
    }
  }
  if (process.platform === "linux" && isWsl()) {
    try {
      return new WslWindowsPlatform();
    } catch (error) {
      if (error instanceof ToolError) return new UnavailablePlatform("windows", "wsl", error);
      throw error;
    }
  }
  return new UnavailablePlatform(
    process.platform,
    "linux",
    new ToolError(
      "unsupported_platform",
      `open-cu supports Windows 10/11 (including WSL2) and macOS 14+; there is no helper for ${process.platform} yet. Tell the user this tool cannot operate apps on this computer.`,
    ),
  );
}

export function createPlatform(): Platform {
  return selectPlatform();
}
