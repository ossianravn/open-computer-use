import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import {
  evaluateConditionOnState,
  evaluateWindowCondition,
  type WaitCondition,
  waitForCondition,
} from "../../src/conditions.ts";
import { ToolError } from "../../src/errors.ts";
import { HelperClient } from "../../src/helper.ts";
import type { Screenshot, WindowInfo } from "../../src/protocol.ts";
import {
  createScreenshotMapping,
  DEFAULT_MAX_IDENTITY_HISTORY,
  IdentityMap,
  toScreen,
  windowGenerationOf,
  WindowState,
} from "../../src/state.ts";
import { buildView } from "../../src/view.ts";
import { form, snapshot, windowInfo } from "./helpers.ts";

/**
 * Create a tiny fake Node helper script that speaks the NDJSON protocol so we can test
 * real child-process generation isolation, timeouts, broken pipes, error.details, and aborts.
 */
function createFakeHelperScript(dir: string): { script: string; stateFile: string } {
  const script = join(dir, "fake-helper.mjs");
  const stateFile = join(dir, "spawn-count.txt");
  writeFileSync(
    script,
    [
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      "const stateFile = process.argv[2];",
      "const spawnNum = (existsSync(stateFile) ? Number(readFileSync(stateFile, 'utf8')) : 0) + 1;",
      "writeFileSync(stateFile, String(spawnNum));",
      "const rl = createInterface({ input: process.stdin });",
      "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
      "rl.on('line', (line) => {",
      "  const req = JSON.parse(line);",
      "  if (req.method === 'ping') {",
      "    if (process.env.FAKE_MODE === 'hang_first' && spawnNum === 1) {",
      "      // Stay wedged until killed; gen 2 will answer after a short delay while gen 1 exits.",
      "      return;",
      "    }",
      "    const delay = process.env.FAKE_MODE === 'hang_first' && spawnNum === 2 ? 120 : 0;",
      "    setTimeout(() => send({ id: req.id, result: { version: '0.2.2', platform: 'windows', pid: process.pid } }), delay);",
      "    return;",
      "  }",
      "  if (req.method === 'guardStatus') {",
      "    if (process.env.FAKE_MODE === 'slow_guard') {",
      "      setTimeout(() => send({ id: req.id, result: { enabled: true, lastPhysicalInputMsAgo: null, lastEscMsAgo: null, stopped: false } }), 120);",
      "      return;",
      "    }",
      "    send({ id: req.id, result: { enabled: true, lastPhysicalInputMsAgo: null, lastEscMsAgo: null, stopped: false } });",
      "    return;",
      "  }",
      "  if (req.method === 'clearStop') {",
      "    send({ id: req.id, error: { code: 'activation_failed', message: 'Window refused focus.', details: { delivery: 'not_started', activeHwnd: 999 } } });",
      "    return;",
      "  }",
      "  send({ id: req.id, result: { ok: true } });",
      "});",
    ].join("\n"),
    "utf8",
  );
  return { script, stateFile };
}

// ------------------------------------------------------------------ HelperClient (OCU-004)

test("HelperClient generation-scoped restart never fails replacement pending call when old child exits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ocu-helper-"));
  try {
    const { script, stateFile } = createFakeHelperScript(dir);
    const client = new HelperClient(process.execPath, { ...process.env, FAKE_MODE: "hang_first" }, { args: [script, stateFile] });
    assert.equal(client.generation, 0);

    try {
      // Ensure Gen 1 has booted and recorded spawnNum=1 before triggering its hang.
      await client.call("guardStatus", {}, { timeoutMs: 3_000 });
      assert.equal(client.generation, 1);

      // Gen 1 hangs -> times out and detaches.
      await assert.rejects(
        client.call("ping", {}, { timeoutMs: 80 }),
        (error: unknown) =>
          error instanceof ToolError &&
          error.code === "helper_timeout" &&
          error.details?.delivery === "unknown" &&
          error.details?.helperGeneration === 1,
      );
      assert.equal(client.generation, 1);

      // Immediately start Gen 2 call while Gen 1's exit event settles asynchronously;
      // Gen 2 answers after 120 ms and must NOT be rejected by Gen 1 exiting.
      const res = await client.call("ping", {}, { timeoutMs: 3_000 });
      assert.equal(client.generation, 2);
      assert.equal(res.version, "0.2.2");
    } finally {
      client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HelperClient rejects immediately on stdin.write error and isolates late retired events deterministically", async () => {
  type FakeChild = EventEmitter & {
    stdin: Writable;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    kill: (signal?: NodeJS.Signals | number) => boolean;
  };

  const spawned: FakeChild[] = [];
  let failWritesOnNext = true;

  const fakeSpawn = (() => {
    const emitter = new EventEmitter() as FakeChild;
    const shouldFailWrite = failWritesOnNext;
    failWritesOnNext = false;

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        if (shouldFailWrite) {
          callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
          return;
        }
        const req = JSON.parse(chunk.toString("utf8")) as { id: number; method: string };
        if (spawned.length === 2 && req.method === "ping") {
          // Leave gen 2 hanging so we can time it out and emit late events from it while gen 3 is pending!
          callback();
          return;
        }
        callback();
        setTimeout(() => {
          stdout.write(`${JSON.stringify({ id: req.id, result: { version: "0.2.2", platform: "windows", pid: spawned.length } })}\n`);
        }, 30);
      },
    });

    emitter.stdin = stdin;
    emitter.stdout = stdout;
    emitter.stderr = stderr;
    emitter.exitCode = null;
    emitter.signalCode = null;
    emitter.killed = false;
    emitter.kill = () => {
      emitter.killed = true;
      return true;
    };
    spawned.push(emitter);
    return emitter as unknown as ChildProcessWithoutNullStreams;
  }) as unknown as typeof import("node:child_process").spawn;

  const client = new HelperClient("fake-helper", process.env, { spawn: fakeSpawn });
  try {
    // 1. Broken stdin pipe rejects immediately (well before the 5000ms timeout) with helper_write_failed.
    const start = performance.now();
    await assert.rejects(
      client.call("ping", {}, { timeoutMs: 5_000 }),
      (error: unknown) =>
        error instanceof ToolError &&
        error.code === "helper_write_failed" &&
        error.details?.delivery === "not_started" &&
        error.details?.helperGeneration === 1,
    );
    assert.ok(performance.now() - start < 1_000, "stdin.write error must reject immediately, not wait for timeout");
    assert.equal(client.generation, 1);

    // 2. Gen 2 hangs and times out.
    await assert.rejects(
      client.call("ping", {}, { timeoutMs: 40 }),
      (error: unknown) =>
        error instanceof ToolError &&
        error.code === "helper_timeout" &&
        error.details?.delivery === "unknown" &&
        error.details?.helperGeneration === 2,
    );
    assert.equal(client.generation, 2);

    // 3. Gen 3 starts a pending ping; WHILE it is in flight, retired Gen 2 emits late stdout, error, and exit!
    const pendingGen3 = client.call("ping", {}, { timeoutMs: 2_000 });
    assert.equal(client.generation, 3);
    const retiredGen2 = spawned[1]!;
    retiredGen2.stdout.write(`${JSON.stringify({ id: 3, error: { code: "poison", message: "retired reply" } })}\n`);
    retiredGen2.emit("error", new Error("late error from retired process"));
    retiredGen2.exitCode = 1;
    retiredGen2.emit("exit", 1, null);

    // Gen 3 MUST ignore all retired Gen 2 events and resolve cleanly!
    const res = await pendingGen3;
    assert.equal(res.version, "0.2.2");
    assert.equal(res.pid, 3);
  } finally {
    client.close();
  }
});

test("HelperClient parses error.details into ToolError and supports AbortSignal without killing helper", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ocu-helper-abort-"));
  try {
    const { script, stateFile } = createFakeHelperScript(dir);
    const client = new HelperClient(process.execPath, { ...process.env, FAKE_MODE: "slow_guard" }, { args: [script, stateFile] });
    try {
      // Pre-aborted signal fails before spawn with delivery=not_started.
      await assert.rejects(
        client.call("ping", {}, { signal: AbortSignal.abort() }),
        (error: unknown) =>
          error instanceof ToolError &&
          error.code === "cancelled" &&
          error.details?.delivery === "not_started",
      );
      assert.equal(client.generation, 0);

      // error.details from JSON-RPC error frame is preserved.
      await assert.rejects(
        client.call("clearStop", {}),
        (error: unknown) =>
          error instanceof ToolError &&
          error.code === "activation_failed" &&
          error.details?.delivery === "not_started" &&
          error.details?.activeHwnd === 999,
      );
      assert.equal(client.generation, 1);

      // Mid-flight AbortSignal rejects with delivery=unknown and keeps generation 1 alive.
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 25);
      await assert.rejects(
        client.call("guardStatus", {}, { timeoutMs: 3_000, signal: controller.signal }),
        (error: unknown) =>
          error instanceof ToolError &&
          error.code === "cancelled" &&
          error.details?.delivery === "unknown",
      );
      // Wait for aborted call's late reply to pass and confirm generation 1 still serves calls.
      await new Promise((r) => setTimeout(r, 140));
      const ping = await client.call("ping", {}, 2_000);
      assert.equal(client.generation, 1);
      assert.equal(ping.version, "0.2.2");
    } finally {
      client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ WindowState, IdentityMap & ScreenshotMapping

test("WindowState tracks windowGeneration, helperGeneration changes, truncation metadata, and duplicate runtimeIds", () => {
  const win1 = windowInfo({ hwnd: 55, pid: 700, processName: "App.exe", processStartTime: 1700000000000 });
  assert.equal(windowGenerationOf(win1), "55:700:1700000000000");
  const winNoStart = windowInfo({ hwnd: 55, pid: 700, processName: "App.exe" });
  assert.equal(windowGenerationOf(winNoStart), "55:700:app.exe");

  const state = new WindowState(win1);
  const dupSpec = {
    role: "Window",
    name: "DupTest",
    runtimeId: "1.0",
    children: [
      { role: "Button", name: "First", runtimeId: "1.dup", actions: ["invoke"] as never[] },
      { role: "Button", name: "Second", runtimeId: "1.dup", actions: ["invoke"] as never[] },
      { role: "Button", name: "Third", runtimeId: "1.dup", actions: ["invoke"] as never[] },
    ],
  };

  const snap1 = snapshot(dupSpec, 1, win1);
  snap1.truncated = true;
  snap1.truncationReason = "max_nodes";
  snap1.visitedNodes = 1500;
  snap1.scope = "subtree";
  snap1.rootElementId = 0;

  const info1 = state.update(snap1, 1);
  assert.equal(info1.helperGenerationChanged, false);
  assert.equal(state.helperGeneration, 1);
  assert.equal(state.windowGeneration, "55:700:1700000000000");
  assert.equal(state.truncationReason, "max_nodes");
  assert.equal(state.visitedNodes, 1500);
  assert.equal(state.scope, "subtree");
  assert.equal(state.byIndex.size, 4);
  assert.equal(state.helperIds.size, 4);

  const buttons1 = state.nodes.filter((n) => n.role === "Button");
  assert.equal(buttons1.length, 3);
  assert.deepEqual(buttons1.map((b) => b.name), ["First", "Second", "Third"]);
  assert.equal(new Set(buttons1.map((b) => b.index)).size, 3);
  assert.deepEqual(buttons1.map((b) => state.helperIds.get(b.index)), [1, 2, 3]);

  // Second snapshot on a new helper generation preserves duplicate indices AND reports helperGenerationChanged.
  const snap2 = snapshot(dupSpec, 2, win1);
  const info2 = state.update(snap2, 2);
  assert.equal(info2.helperGenerationChanged, true);
  assert.equal(state.helperGeneration, 2);
  const buttons2 = state.nodes.filter((n) => n.role === "Button");
  assert.deepEqual(
    buttons2.map((b) => b.index),
    buttons1.map((b) => b.index),
  );
});

test("IdentityMap bounds historical entries at 4096 with LRU eviction while never evicting live snapshot indices", () => {
  assert.equal(DEFAULT_MAX_IDENTITY_HISTORY, 4096);
  const identities = new IdentityMap();
  const state = new WindowState(windowInfo(), identities);

  // Snapshot 1: permanent nodes + 2500 transient nodes.
  const batch1 = Array.from({ length: 2500 }, (_, i) => ({
    role: "Text",
    name: `Old ${i}`,
    runtimeId: `old.${i}`,
  }));
  state.update(
    snapshot({
      role: "Window",
      name: "LRU",
      runtimeId: "live.root",
      children: [{ role: "Button", name: "KeepMe", runtimeId: "live.keep", actions: ["invoke"] }, ...batch1],
    }, 1),
  );
  const keepIndex = state.nodes.find((n) => n.name === "KeepMe")!.index;
  assert.equal(identities.size, 2502);

  // Snapshot 2: same permanent nodes + 2500 new transient nodes -> total 5002 -> pruned to 4096.
  const batch2 = Array.from({ length: 2500 }, (_, i) => ({
    role: "Text",
    name: `New ${i}`,
    runtimeId: `new.${i}`,
  }));
  state.update(
    snapshot({
      role: "Window",
      name: "LRU",
      runtimeId: "live.root",
      children: [{ role: "Button", name: "KeepMe", runtimeId: "live.keep", actions: ["invoke"] }, ...batch2],
    }, 2),
  );
  assert.equal(identities.size, 4096);
  // Live nodes kept their exact indices; oldest dead keys (old.0) were evicted, newest dead keys (old.2499) retained.
  assert.equal(state.nodes.find((n) => n.name === "KeepMe")!.index, keepIndex);
  assert.equal(identities.has("rt:old.0"), false);
  assert.equal(identities.has("rt:old.2499"), true);
  assert.equal(identities.has("rt:new.0"), true);

  // A single live snapshot larger than maxHistory never evicts live entries.
  const smallMap = new IdentityMap(10);
  const bigLive = new WindowState(windowInfo(), smallMap);
  bigLive.update(
    snapshot({
      role: "Window",
      name: "Big",
      runtimeId: "big.root",
      children: Array.from({ length: 15 }, (_, i) => ({ role: "Text", name: `T${i}`, runtimeId: `big.${i}` })),
    }),
  );
  assert.equal(smallMap.size, 16);
  // Round-trip serialization honors maxHistory cap.
  const roundTripped = IdentityMap.from(identities.toJSON(), 4096);
  assert.equal(roundTripped.size, 4096);
});

test("ScreenshotMapping stores capture provenance and toScreen validates windowGeneration, DPI, resize, and bounds", () => {
  const win = windowInfo({
    hwnd: 100,
    pid: 42,
    processName: "fixture.exe",
    processStartTime: 1700000001000,
    dpi: 96,
    rect: { x: 10, y: 20, width: 800, height: 600 },
  });
  const state = new WindowState(win);
  state.update(snapshot(form(), 7, win), 1);

  // No screenshot yet.
  assert.throws(() => state.toScreen(10, 10), (err: unknown) => err instanceof ToolError && err.code === "no_screenshot");

  const shot: Screenshot = {
    data: "AA==",
    mimeType: "image/jpeg",
    width: 400,
    height: 300,
    scale: 2,
    origin: { x: 10, y: 20, width: 800, height: 600 },
    source: "screen",
    fallbackReason: "print_window_failed",
    capturedAtMs: 1700000005000,
  };
  const mapping = createScreenshotMapping(1, shot, state);
  state.screenshot = mapping;
  assert.equal(mapping.source, "screen");
  assert.equal(mapping.fallbackReason, "print_window_failed");
  assert.equal(mapping.takenAt, 1700000005000);
  assert.equal(mapping.dpi, 96);
  assert.equal(mapping.snapshotId, 7);
  assert.equal(mapping.windowGeneration, "100:42:1700000001000");

  // Window moved (same size, DPI, generation) -> translates accurately.
  const moved: WindowInfo = { ...win, rect: { x: 100, y: 50, width: 800, height: 600 } };
  assert.deepEqual(toScreen(mapping, 50, 25, moved), { x: 200, y: 100 });

  // Out of bounds.
  assert.throws(() => state.toScreen(401, 10), (err: unknown) => err instanceof ToolError && err.code === "bad_coordinates");

  // Window closed.
  assert.throws(() => toScreen(mapping, 10, 10, undefined), (err: unknown) => err instanceof ToolError && err.code === "window_gone");

  // Window resized.
  const resized: WindowInfo = { ...win, rect: { x: 10, y: 20, width: 900, height: 600 } };
  assert.throws(() => toScreen(mapping, 10, 10, resized), (err: unknown) => err instanceof ToolError && err.code === "screenshot_stale");

  // DPI changed (e.g. moved to a 150% HiDPI display).
  const dpiChanged: WindowInfo = { ...win, dpi: 144 };
  assert.throws(
    () => toScreen(mapping, 10, 10, dpiChanged),
    (err: unknown) => err instanceof ToolError && err.code === "screenshot_stale" && /DPI changed/.test(err.message),
  );

  // windowGeneration changed (same HWND reused by a new processStartTime / PID).
  const recycled: WindowInfo = { ...win, processStartTime: 1700000099999 };
  assert.throws(
    () => toScreen(mapping, 10, 10, recycled),
    (err: unknown) => err instanceof ToolError && err.code === "screenshot_stale" && /identity changed/.test(err.message),
  );
});

// ------------------------------------------------------------------ Deterministic Wait Conditions (OCU-013)

test("evaluateConditionOnState and evaluateWindowCondition cover all 11 wait condition kinds", () => {
  const spec = form("Status: ready", [
    { role: "Button", name: "Publish", runtimeId: "42.90", actions: ["invoke"], enabled: false },
    { role: "Edit", name: "Notes", value: "Draft Alpha", runtimeId: "42.91", actions: ["setValue"], focusable: true, focused: true, automationId: "notesBox" },
    {
      role: "Group",
      name: "Footer",
      runtimeId: "42.92",
      children: [{ role: "Button", name: "Confirm", runtimeId: "42.93", actions: ["invoke"], enabled: true }],
    },
  ]);
  const state = new WindowState(windowInfo());
  state.update(snapshot(spec));
  const view = buildView(state);

  const publishNode = state.nodes.find((n) => n.name === "Publish")!;
  const notesNode = state.nodes.find((n) => n.name === "Notes")!;

  // 1. element_present (by element_index, target, and selector with within)
  assert.equal(evaluateConditionOnState({ kind: "element_present", element_index: publishNode.index }, state, view).matched, true);
  assert.equal(evaluateConditionOnState({ kind: "element_present", target: "Save draft" }, state, view).matched, true);
  assert.equal(evaluateConditionOnState({ kind: "element_present", selector: { role: "button", name: "Confirm", within: "Footer" } }, state, view).matched, true);
  assert.equal(evaluateConditionOnState({ kind: "element_present", target: "Nonexistent widget" }, state, view).matched, false);

  // 2. element_absent
  assert.equal(evaluateConditionOnState({ kind: "element_absent", target: "Loading spinner" }, state, view).matched, true);
  assert.equal(evaluateConditionOnState({ kind: "element_absent", element_index: publishNode.index }, state, view).matched, false);

  // 3. element_enabled
  assert.equal(evaluateConditionOnState({ kind: "element_enabled", target: "Save draft" }, state, view).matched, true);
  assert.equal(evaluateConditionOnState({ kind: "element_enabled", target: "Publish" }, state, view).matched, false);

  // 4. element_disabled
  assert.equal(evaluateConditionOnState({ kind: "element_disabled", target: "Publish" }, state, view).matched, true);
  assert.equal(evaluateConditionOnState({ kind: "element_disabled", target: "Save draft" }, state, view).matched, false);

  // 5. value_equals
  assert.equal(evaluateConditionOnState({ kind: "value_equals", selector: { automation_id: "notesBox" }, value: "Draft Alpha" }, state, view).matched, true);
  assert.equal(evaluateConditionOnState({ kind: "value_equals", element_index: notesNode.index, value: "Draft" }, state, view).matched, false);

  // 6. value_contains
  assert.equal(evaluateConditionOnState({ kind: "value_contains", target: "Notes", value: "Alpha" }, state, view).matched, true);
  assert.equal(evaluateConditionOnState({ kind: "value_contains", target: "Notes", value: "Beta" }, state, view).matched, false);

  // 7. text_contains (case-insensitive default + case_sensitive: true)
  assert.equal(evaluateConditionOnState({ kind: "text_contains", text: "status: READY" }, state, view).matched, true);
  assert.equal(evaluateConditionOnState({ kind: "text_contains", text: "status: READY", case_sensitive: true }, state, view).matched, false);
  assert.equal(evaluateConditionOnState({ kind: "text_contains", text: "Status: ready", case_sensitive: true }, state, view).matched, true);

  // 8. text_absent
  assert.equal(evaluateConditionOnState({ kind: "text_absent", text: "Uploading..." }, state, view).matched, true);
  assert.equal(evaluateConditionOnState({ kind: "text_absent", text: "Status: ready" }, state, view).matched, false);

  // 9. focused
  assert.equal(evaluateConditionOnState({ kind: "focused", target: "Notes" }, state, view).matched, true);
  assert.equal(evaluateConditionOnState({ kind: "focused", target: "Save draft" }, state, view).matched, false);
  assert.equal(evaluateConditionOnState({ kind: "focused" }, state, view).matched, true);

  // 10. window_opened
  const main = windowInfo({ hwnd: 1, pid: 10, processName: "notepad.exe", title: "Untitled - Notepad" });
  const dialog = windowInfo({ hwnd: 2, pid: 10, processName: "notepad.exe", title: "Save As", owner: 1 });
  const baseline = new Set([1]);
  assert.equal(evaluateWindowCondition({ kind: "window_opened", app: "notepad" }, [main], baseline).matched, false);
  const opened = evaluateWindowCondition({ kind: "window_opened", app: "notepad", title_contains: "save as" }, [main, dialog], baseline);
  assert.equal(opened.matched, true);
  assert.equal(opened.matchedWindow?.hwnd, 2);

  // 11. window_closed
  assert.equal(evaluateWindowCondition({ kind: "window_closed", window_id: 2 }, [main, dialog], baseline).matched, false);
  assert.equal(evaluateWindowCondition({ kind: "window_closed", window_id: 2 }, [main], baseline).matched, true);
  assert.throws(() => evaluateWindowCondition({ kind: "window_closed" }, [main]), ToolError);
});

test("waitForCondition uses adaptive backoff, cheap listWindows polling, handles timeout, abort, and stopped_by_user", async () => {
  // 1. State transition with adaptive backoff (50 -> 100 -> ...) and progress reporting.
  const pollTimes: number[] = [];
  const progressCalls: number[] = [];
  const state = new WindowState(windowInfo());
  let snapCount = 0;

  const matched = await waitForCondition(
    {
      snapshotState: async () => {
        pollTimes.push(performance.now());
        snapCount += 1;
        state.update(snapshot(form(snapCount >= 3 ? "Status: completed" : "Status: working"), snapCount));
        return { state, view: buildView(state) };
      },
    },
    { kind: "text_contains", text: "Status: completed" },
    {
      timeoutMs: 2_000,
      onProgress: (elapsed) => progressCalls.push(elapsed),
    },
  );
  assert.equal(matched.matched, true);
  assert.equal(matched.timedOut, false);
  assert.equal(matched.polls, 3);
  assert.equal(progressCalls.length, 2);
  // First gap ~50ms, second gap ~100ms -> adaptive backoff increases interval.
  const gap1 = pollTimes[1]! - pollTimes[0]!;
  const gap2 = pollTimes[2]! - pollTimes[1]!;
  assert.ok(gap1 >= 30, `Expected first adaptive interval >=30ms, got ${gap1}`);
  assert.ok(gap2 >= 70, `Expected second adaptive interval >=70ms, got ${gap2}`);

  // 2. Cheap listWindows-only polling for window_opened (never calls snapshotState).
  let listCalls = 0;
  let snapshotCalled = false;
  const mainWin = windowInfo({ hwnd: 10, pid: 1, processName: "notepad.exe", title: "Main" });
  const modalWin = windowInfo({ hwnd: 11, pid: 1, processName: "notepad.exe", title: "Save As", owner: 10 });
  const winWait = await waitForCondition(
    {
      listWindows: async () => {
        listCalls += 1;
        return listCalls >= 2 ? [mainWin, modalWin] : [mainWin];
      },
      snapshotState: async () => {
        snapshotCalled = true;
        throw new Error("snapshotState must not be called for window conditions");
      },
      baselineHwnds: new Set([10]),
    },
    { kind: "window_opened", title_contains: "Save As" },
    { timeoutMs: 1_000, pollMs: 10 },
  );
  assert.equal(winWait.matched, true);
  assert.equal(winWait.matchedWindow?.hwnd, 11);
  assert.equal(snapshotCalled, false);

  // 3. Timeout returns timedOut: true with latest state/view preserved.
  const cond: WaitCondition = { kind: "text_contains", text: "Never arrives" };
  const timedOut = await waitForCondition(
    {
      snapshotState: async () => {
        state.update(snapshot(form("Status: still waiting"), ++snapCount));
        return { state, view: buildView(state) };
      },
    },
    cond,
    { timeoutMs: 45, pollMs: 15 },
  );
  assert.equal(timedOut.matched, false);
  assert.equal(timedOut.timedOut, true);
  assert.ok(timedOut.polls >= 2);
  assert.ok(timedOut.state);
  assert.ok(timedOut.view);

  // 4. AbortSignal cancels immediately.
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(
    waitForCondition(
      {
        snapshotState: async () => {
          state.update(snapshot(form("Status: waiting"), ++snapCount));
          return { state, view: buildView(state) };
        },
      },
      { kind: "text_contains", text: "Done" },
      { timeoutMs: 5_000, pollMs: 100, signal: controller.signal },
    ),
    (error: unknown) => error instanceof ToolError && error.code === "cancelled",
  );

  // 5. stopped_by_user aborts immediately when guard signals Esc.
  let checks = 0;
  await assert.rejects(
    waitForCondition(
      {
        isStopped: () => ++checks >= 2,
        snapshotState: async () => {
          state.update(snapshot(form("Status: waiting"), ++snapCount));
          return { state, view: buildView(state) };
        },
      },
      { kind: "text_contains", text: "Done" },
      { timeoutMs: 5_000, pollMs: 10 },
    ),
    (error: unknown) => error instanceof ToolError && error.code === "stopped_by_user",
  );
});
