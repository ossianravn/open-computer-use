import assert from "node:assert/strict";
import { test } from "node:test";
import { matchScore, parseWindowId, resolveWindow } from "../../src/apps.ts";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, loadConfig, parseApprovalMode } from "../../src/config.ts";
import { ToolError } from "../../src/errors.ts";
import { buildWslEnv, isWsl, resolveWslWindowsCommand } from "../../src/platform.ts";
import { Approvals, blockReason } from "../../src/policy.ts";
import { Computer } from "../../src/computer.ts";
import { windowInfo } from "./helpers.ts";

const notepad = windowInfo({ hwnd: 1, pid: 10, processName: "Notepad.exe", title: "notes.txt - Notepad" });
const chrome = windowInfo({ hwnd: 2, pid: 20, processName: "chrome.exe", title: "Inbox - Google Chrome" });
const chromeDialog = windowInfo({ hwnd: 3, pid: 20, processName: "chrome.exe", title: "Save As", owner: 2 });

test("apps match by alias, executable, title and pid", () => {
  assert.equal(matchScore(notepad, "notepad"), 100);
  assert.equal(matchScore(notepad, "notepad.exe"), 100);
  assert.equal(matchScore(chrome, "google chrome"), 100);
  assert.equal(matchScore(chrome, "inbox"), 70);
  assert.equal(matchScore(chrome, "20"), 100);
  assert.equal(matchScore(chrome, "excel"), 0);
});

test("window ids parse from decimal and hex", () => {
  assert.equal(parseWindowId("0x1A"), 26);
  assert.equal(parseWindowId("26"), 26);
  assert.equal(parseWindowId(26), 26);
  assert.throws(() => parseWindowId("nope"), ToolError);
});

test("a modal dialog takes over from its blocked owner", () => {
  const blocked = { ...chrome, enabled: false };
  const resolved = resolveWindow([notepad, blocked, chromeDialog], [notepad, blocked], "chrome");
  assert.equal(resolved.window.hwnd, 3);
  assert.match(resolved.note ?? "", /Save As/);
});

test("nested 2-deep modal dialogs resolve to the active top dialog and clean titles", () => {
  const blockedMain = { ...chrome, enabled: false };
  const saveAs = { ...chromeDialog, hwnd: 3, enabled: false, title: "Save As" };
  const overwrite = windowInfo({
    hwnd: 4,
    pid: 20,
    processName: "chrome.exe",
    title: "Confirm\u202E Save\nOverwrite?",
    owner: 3,
    enabled: true,
    appWindow: false,
  });
  const resolved = resolveWindow([notepad, blockedMain, saveAs, overwrite], [notepad, blockedMain], "chrome");
  assert.equal(resolved.window.hwnd, 4);
  assert.match(resolved.note ?? "", /Confirm Save Overwrite\?/);
  assert.match(resolved.note ?? "", /Save As/);
  assert.ok(!(resolved.note ?? "").includes("\u202E"));
  assert.ok(!(resolved.note ?? "").includes("\n"));
});

test("modal resolution is cycle-safe and caps hops at 8", () => {
  // 2-node owner cycle: both disabled.
  const winA = windowInfo({ hwnd: 10, pid: 50, processName: "app.exe", title: "A", enabled: false, owner: 11 });
  const winB = windowInfo({ hwnd: 11, pid: 50, processName: "app.exe", title: "B", enabled: false, owner: 10, appWindow: false });
  const cycle2 = resolveWindow([winA, winB], [winA], "app");
  assert.equal(cycle2.window.hwnd, 10);
  assert.equal(cycle2.note, undefined);

  // 3-node owner cycle: all disabled.
  const c1 = windowInfo({ hwnd: 20, pid: 51, processName: "loop.exe", title: "C1", enabled: false, owner: 22 });
  const c2 = windowInfo({ hwnd: 21, pid: 51, processName: "loop.exe", title: "C2", enabled: false, owner: 20, appWindow: false });
  const c3 = windowInfo({ hwnd: 22, pid: 51, processName: "loop.exe", title: "C3", enabled: false, owner: 21, appWindow: false });
  const cycle3 = resolveWindow([c1, c2, c3], [c1], "loop");
  assert.equal(cycle3.window.hwnd, 20);
  assert.equal(cycle3.note, undefined);

  // 10-deep modal chain exceeds max 8 hops without hanging.
  const chain = Array.from({ length: 11 }, (_, i) =>
    windowInfo({
      hwnd: 100 + i,
      pid: 52,
      processName: "deep.exe",
      title: `Dialog ${i}`,
      enabled: i === 10,
      owner: i === 0 ? null : 100 + i - 1,
      appWindow: i === 0,
    }),
  );
  const deepResolved = resolveWindow(chain, [chain[0]!], "deep");
  // Cannot reach hop 10 within max 8 hops, so stays safely on root without looping.
  assert.equal(deepResolved.window.hwnd, 100);
});

test("equal-score window matches prefer foreground > non-minimized > Z-order", () => {
  const zFirst = windowInfo({ hwnd: 101, pid: 10, processName: "Notepad.exe", title: "a.txt", foreground: false, minimized: false });
  const fgSecond = windowInfo({ hwnd: 102, pid: 10, processName: "Notepad.exe", title: "b.txt", foreground: true, minimized: false });
  assert.equal(resolveWindow([zFirst, fgSecond], [zFirst, fgSecond], "notepad").window.hwnd, 102);

  const minFirst = windowInfo({ hwnd: 201, pid: 10, processName: "Notepad.exe", title: "min.txt", foreground: false, minimized: true });
  const visibleSecond = windowInfo({ hwnd: 202, pid: 10, processName: "Notepad.exe", title: "vis.txt", foreground: false, minimized: false });
  assert.equal(resolveWindow([minFirst, visibleSecond], [minFirst, visibleSecond], "notepad").window.hwnd, 202);

  const z1 = windowInfo({ hwnd: 301, pid: 10, processName: "Notepad.exe", title: "first.txt", foreground: false, minimized: false });
  const z2 = windowInfo({ hwnd: 302, pid: 10, processName: "Notepad.exe", title: "second.txt", foreground: false, minimized: false });
  assert.equal(resolveWindow([z1, z2], [z1, z2], "notepad").window.hwnd, 301);
});

test("an explicit window must belong to the named app", () => {
  assert.throws(() => resolveWindow([notepad, chrome], [notepad, chrome], "chrome", 1), /does not belong/);
  assert.equal(resolveWindow([notepad, chrome], [notepad, chrome], undefined, 1).window.hwnd, 1);
});

test("nothing is blocked unless the user lists it in blockedApps", () => {
  const config = structuredClone(DEFAULT_CONFIG);
  for (const processName of ["WindowsTerminal.exe", "1Password.exe", "Claude.exe", "regedit.exe", "notepad.exe"]) {
    assert.equal(blockReason(windowInfo({ processName }), config), undefined, processName);
  }
  assert.equal(blockReason(windowInfo({ processName: "pwsh.exe", className: "ConsoleWindowClass" }), config), undefined);
  const blocking = { ...config, blockedApps: ["Claude.exe"] };
  assert.match(blockReason(windowInfo({ processName: "claude.exe" }), blocking)?.message ?? "", /blockedApps/);
});

test("macOS aliases and bundle identities resolve without Windows executable names", () => {
  assert.equal(matchScore(windowInfo({ processName: "Google Chrome" }), "chrome"), 100);
  assert.equal(matchScore(windowInfo({ processName: "Code" }), "vscode"), 100);
  assert.equal(matchScore(windowInfo({ processName: "TextEdit", bundleId: "com.apple.TextEdit" }), "com.apple.TextEdit"), 100);
  assert.equal(matchScore(windowInfo({ processName: "Microsoft Word" }), "word"), 100);
});

test("macOS apps are not blocked unless listed, by name or bundle id", () => {
  for (const processName of ["Terminal", "iTerm2", "Passwords", "Keychain Access", "System Settings", "Codex", "Claude", "ChatGPT"]) {
    assert.equal(blockReason(windowInfo({ processName }), structuredClone(DEFAULT_CONFIG)), undefined, processName);
  }
  const blocking = { ...structuredClone(DEFAULT_CONFIG), blockedApps: ["com.apple.Passwords"] };
  assert.ok(blockReason(windowInfo({ processName: "Passwords", bundleId: "com.apple.Passwords" }), blocking));
});

test("launch_app refuses only apps the user listed in blockedApps", async () => {
  const computer = new Computer({ config: { ...structuredClone(DEFAULT_CONFIG), blockedApps: ["com.apple.terminal"] }, platform: {
    name: "macos", hostRuntime: "macos", helperPath: "", close() {},
    helper: { close() {}, call: async () => { throw new Error("must not call helper"); } },
    installedApps: async () => [{ name: "My command console", id: "/Applications/Console.app", processName: "Renamed", bundleId: "com.apple.Terminal" }],
    launch: async () => { throw new Error("must not launch"); },
  } });
  await assert.rejects(computer.launchApp({ app: "My command" }), /blockedApps/);
});

const prompting = () => ({ ...structuredClone(DEFAULT_CONFIG), approval: "prompt" as const });

test("by default every app is approved without asking", async () => {
  assert.equal(DEFAULT_CONFIG.approval, "all");
  const approvals = new Approvals(structuredClone(DEFAULT_CONFIG), async () => {
    throw new Error("should not ask");
  });
  await approvals.ensure(notepad);
  await approvals.ensure(chrome);
});

test("prompt mode asks once per session and honours an explicit denial", async () => {
  let asked = 0;
  const approvals = new Approvals(prompting(), async () => {
    asked++;
    return "session";
  });
  await approvals.ensure(notepad);
  await approvals.ensure(notepad);
  assert.equal(asked, 1);

  const denying = new Approvals(prompting(), async () => "deny");
  await assert.rejects(denying.ensure(notepad), /declined/);

  const silent = new Approvals(prompting(), async () => undefined);
  await assert.rejects(silent.ensure(notepad), /`open-cu approve notepad.exe`/);
});

test("a dismissed prompt is not reported as the user declining", async () => {
  const dismissed = new Approvals(prompting(), async () => "dismissed");
  const error = await dismissed.ensure(notepad).then(
    () => undefined,
    (reason: Error) => reason,
  );
  assert.ok(error);
  assert.doesNotMatch(error.message, /declined|Do not retry/);
  assert.match(error.message, /closed or could not be shown/);
  assert.match(error.message, /open-cu approval all/);
});

test("approval changes on disk apply without a restart", async () => {
  let onDisk: { approval: "prompt" | "all"; approvedApps: string[] } = { approval: "prompt", approvedApps: [] };
  const approvals = new Approvals(prompting(), async () => undefined, () => onDisk);
  await assert.rejects(approvals.ensure(notepad), /approve/);
  onDisk = { approval: "all", approvedApps: [] };
  await approvals.ensure(notepad);
});

test("policy tightening hot-reload applies immediately from all -> allowlist, prompt, and blockedApps", async () => {
  let onDisk: { approval: "all" | "allowlist" | "prompt"; approvedApps: string[]; blockedApps: string[] } = {
    approval: "all",
    approvedApps: [],
    blockedApps: [],
  };
  const config = structuredClone(DEFAULT_CONFIG);
  let prompted = 0;
  const approvals = new Approvals(
    config,
    async () => {
      prompted += 1;
      return "session";
    },
    () => onDisk,
  );

  // Initially mode is "all" -> allowed without asking.
  await approvals.ensure(notepad);
  assert.equal(prompted, 0);

  // Tighten on disk from "all" -> "allowlist" -> immediately refused!
  onDisk = { approval: "allowlist", approvedApps: ["chrome.exe"], blockedApps: [] };
  await assert.rejects(approvals.ensure(notepad), (err: unknown) => err instanceof ToolError && err.code === "app_not_approved");
  await approvals.ensure(chrome);

  // Tighten via prompt -> asks once; switching back to allowlist clears session grants.
  onDisk = { approval: "prompt", approvedApps: [], blockedApps: [] };
  await approvals.ensure(notepad);
  assert.equal(prompted, 1);
  onDisk = { approval: "allowlist", approvedApps: [], blockedApps: [] };
  await assert.rejects(approvals.ensure(notepad), (err: unknown) => err instanceof ToolError && err.code === "app_not_approved");

  // Direct syncFromConfig & setBlockedApps also apply immediately.
  const direct = new Approvals(structuredClone(DEFAULT_CONFIG));
  await direct.ensure(notepad);
  direct.syncFromConfig({ ...structuredClone(DEFAULT_CONFIG), approval: "allowlist", approvedApps: ["notepad.exe"], blockedApps: [] });
  await direct.ensure(notepad);
  await assert.rejects(direct.ensure(chrome), (err: unknown) => err instanceof ToolError && err.code === "app_not_approved");
  direct.setBlockedApps(["notepad.exe"]);
  await assert.rejects(direct.ensure(notepad), (err: unknown) => err instanceof ToolError && err.code === "app_blocked");
});

test('approval mode "all" approves every app', async () => {
  const config = { ...structuredClone(DEFAULT_CONFIG), approval: "all" as const };
  const approvals = new Approvals(config, async () => {
    throw new Error("should not ask");
  });
  await approvals.ensure(notepad);
  await approvals.ensure(chrome);
  assert.equal(parseApprovalMode("off"), "all");
  assert.equal(parseApprovalMode("ALL"), "all");
  assert.equal(parseApprovalMode("sometimes"), undefined);
});

test('choosing "every app" in the prompt switches the config to "all"', async () => {
  const dir = mkdtempSync(join(tmpdir(), "ocu-config-"));
  const previous = process.env.OCU_CONFIG;
  process.env.OCU_CONFIG = join(dir, "config.json");
  try {
    let asked = 0;
    const approvals = new Approvals(prompting(), async () => {
      asked++;
      return "all";
    });
    await approvals.ensure(notepad);
    await approvals.ensure(chrome);
    assert.equal(asked, 1);
    assert.equal(JSON.parse(readFileSync(process.env.OCU_CONFIG, "utf8")).approval, "all");
    assert.equal(loadConfig().approval, "all");
  } finally {
    if (previous === undefined) delete process.env.OCU_CONFIG;
    else process.env.OCU_CONFIG = previous;
  }
});

test("isWsl, buildWslEnv, and resolveWslWindowsCommand handle WSL2 detection and interop env", () => {
  assert.equal(isWsl({ WSL_DISTRO_NAME: "Ubuntu-24.04" }, "Linux version 6.8.0"), true);
  assert.equal(isWsl({ WSL_INTEROP: "/run/WSL/42_interop" }, "Linux version 6.8.0"), true);
  assert.equal(isWsl({}, "Linux version 5.15.153.1-microsoft-standard-WSL2"), true);
  assert.equal(isWsl({}, "Linux version 6.6.0-Microsoft-custom"), true);
  assert.equal(isWsl({}, "Linux version 6.8.0-generic"), false);
  assert.equal(isWsl({ WSL_DISTRO_NAME: "   " }, "Linux version 6.8.0-generic"), false);

  const wslEnv = buildWslEnv({
    PATH: "/usr/bin",
    WSLENV: "EXISTING/u:OCU_GUARD/u",
    OCU_GUARD: "0",
    OCU_OVERLAY: "0",
    OCU_TRACE: "1",
    UNRELATED: "x",
  });
  assert.equal(wslEnv.WSLENV, "EXISTING/u:OCU_GUARD/u:OCU_OVERLAY:OCU_TRACE");

  const psFallback = resolveWslWindowsCommand(
    "powershell.exe",
    { PATH: "/usr/local/bin:/usr/bin" },
    (p) => p === "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  assert.equal(psFallback, "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe");

  const explorerFallback = resolveWslWindowsCommand(
    "explorer.exe",
    { PATH: "/usr/bin" },
    (p) => p === "/mnt/c/Windows/explorer.exe",
  );
  assert.equal(explorerFallback, "/mnt/c/Windows/explorer.exe");

  const psFromPath = resolveWslWindowsCommand(
    "powershell.exe",
    { PATH: "/custom/win:/usr/bin" },
    (p) => p === "/custom/win/powershell.exe",
  );
  assert.equal(psFromPath, "/custom/win/powershell.exe");
});
