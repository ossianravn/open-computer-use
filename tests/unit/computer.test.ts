import assert from "node:assert/strict";
import { test } from "node:test";
import { Computer } from "../../src/computer.ts";
import { DEFAULT_CONFIG } from "../../src/config.ts";
import type { HelperMethods } from "../../src/protocol.ts";
import { form, snapshot, windowInfo } from "./helpers.ts";

type CallRecord = { method: string; params: unknown };

function mockComputer(overrides: { windowClosedAfterClicks?: number } = {}) {
  const calls: CallRecord[] = [];
  let clicks = 0;
  let snapId = 0;
  let status = "Status: ready";
  const win = windowInfo({ hwnd: 100, pid: 42, title: "Fixture" });

  const isClosed = () => overrides.windowClosedAfterClicks !== undefined && clicks >= overrides.windowClosedAfterClicks;

  const helper = {
    close() {},
    async call<M extends keyof HelperMethods>(method: M, params: HelperMethods[M]["params"]): Promise<HelperMethods[M]["result"]> {
      calls.push({ method, params });
      switch (method) {
        case "listWindows":
          return (isClosed() ? [] : [win]) as HelperMethods[M]["result"];
        case "overlayShow":
          return { ok: true, enabled: true } as HelperMethods[M]["result"];
        case "snapshot":
          if (isClosed()) throw new Error("window_gone");
          return snapshot(form(status), ++snapId, win) as HelperMethods[M]["result"];
        case "elementAction": {
          clicks++;
          status = `Status: click ${clicks}`;
          return { ok: true } as HelperMethods[M]["result"];
        }
        case "screenshot":
          return {
            data: "AA==",
            mimeType: "image/jpeg",
            width: 800,
            height: 600,
            scale: 1,
            origin: win.rect,
            source: "window",
          } as HelperMethods[M]["result"];
        case "drag":
          return { ok: true, foreground: true } as HelperMethods[M]["result"];
        default:
          throw new Error(`Unexpected helper call: ${method}`);
      }
    },
  };

  const computer = new Computer({
    config: { ...structuredClone(DEFAULT_CONFIG), settleMs: 1, overlay: false },
    platform: {
      name: "windows",
      helperPath: "",
      helper,
      installedApps: async () => [],
      launch: async () => undefined,
      close() {},
    },
  });
  return { computer, calls };
}

test("get_app_state snapshots a fresh window only once", async () => {
  const { computer, calls } = mockComputer();
  await computer.getAppState({ app: "fixture" });
  const snapshots = calls.filter((c) => c.method === "snapshot");
  assert.equal(snapshots.length, 1);
});

test("return_state=none skips the post-action snapshot", async () => {
  const { computer, calls } = mockComputer();
  await computer.getAppState({ app: "fixture" });
  calls.length = 0;
  await computer.click({ app: "fixture", target: "Save draft", return_state: "none" });
  const snapshots = calls.filter((c) => c.method === "snapshot");
  assert.equal(snapshots.length, 0);
});

test("perform_actions does not double-snapshot on the final step and handles window close cleanly", async () => {
  const { computer, calls } = mockComputer({ windowClosedAfterClicks: 2 });
  await computer.getAppState({ app: "fixture" });
  calls.length = 0;

  const result = await computer.performActions({
    app: "fixture",
    actions: [
      { action: "click", target: "Save draft" },
      { action: "click", target: "Submit" },
    ],
  });
  assert.doesNotMatch(result.text, /failed/);
  assert.match(result.text, /The window closed\./);
  // Only 1 snapshot between step 1 and step 2; step 2 did not snapshot before outer outcome noticed the close.
  assert.equal(calls.filter((c) => c.method === "snapshot").length, 1);
});

test("perform_actions skips pre-wait snapshot and refreshes after wait", async () => {
  const { computer, calls } = mockComputer();
  await computer.getAppState({ app: "fixture" });
  calls.length = 0;

  await computer.performActions({
    app: "fixture",
    actions: [
      { action: "click", target: "Save draft" },
      { action: "wait", ms: 5 },
      { action: "click", target: "Submit" },
    ],
  });
  // Expected snapshots: 1 after wait (before step 3) + 1 in outer outcome = 2 total (not 4).
  assert.equal(calls.filter((c) => c.method === "snapshot").length, 2);
});

test("drag reuses the fresh window rect from begin() instead of calling listWindows three times", async () => {
  const { computer, calls } = mockComputer();
  await computer.getAppState({ app: "fixture", include_screenshot: true });
  calls.length = 0;

  await computer.drag({ app: "fixture", from_x: 10, from_y: 10, to_x: 50, to_y: 50, return_state: "none" });
  // 1 in begin() + 1 in outcome() = 2 total (previously 4).
  assert.equal(calls.filter((c) => c.method === "listWindows").length, 2);
});
