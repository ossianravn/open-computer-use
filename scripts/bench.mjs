#!/usr/bin/env node
// Deterministic local executor benchmark for open-cu.
//
// Modes:
//   node scripts/bench.mjs --mock [--runs N] [--settle-ms MS] [--json] [--out FILE] [--compare BASELINE.json]
//     Fast CI-safe synthetic executor probe reproducing Section 4.2 scenarios plus
//     Set-of-Mark annotated screenshots and window_action/read_text/clipboard composites.
//
//   node scripts/bench.mjs [--runs N] [--json] [--out FILE] [--compare BASELINE.json]
//     Live Windows WinForms fixture mode (uses fixtures/windows/fixture.ps1 with scratch OCU_CONFIG).

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Computer } from "../src/computer.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { createPlatform } from "../src/platform.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

function readGitCommit() {
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function parseCli(argv) {
  const opts = {
    mock: false,
    json: false,
    out: undefined,
    compare: undefined,
    runs: 3,
    settleMs: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mock") opts.mock = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (arg.startsWith("--out=")) opts.out = arg.slice(6);
    else if (arg === "--compare" && argv[i + 1]) opts.compare = argv[++i];
    else if (arg.startsWith("--compare=")) opts.compare = arg.slice(10);
    else if (arg === "--runs" && argv[i + 1]) opts.runs = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
    else if (arg.startsWith("--runs=")) opts.runs = Math.max(1, Number.parseInt(arg.slice(7), 10) || 1);
    else if (arg === "--settle-ms" && argv[i + 1]) opts.settleMs = Math.max(0, Number.parseInt(argv[++i], 10));
    else if (arg.startsWith("--settle-ms=")) opts.settleMs = Math.max(0, Number.parseInt(arg.slice(12), 10));
  }
  return opts;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function buildMockFixtureTree(state) {
  const nodes = [];
  let id = 0;
  const add = (spec, parent, depth) => {
    const nodeId = id++;
    nodes.push({
      id: nodeId,
      parent,
      depth,
      rect: { x: 20, y: 20 + nodeId * 24, width: 160, height: 22 },
      enabled: true,
      offscreen: false,
      focused: false,
      focusable: false,
      actions: [],
      ...spec,
    });
    return nodeId;
  };

  const winId = add({ role: "Window", name: "OCU Bench Fixture", runtimeId: "100.0" }, -1, 0);
  const paneId = add({ role: "Pane", runtimeId: "100.1" }, winId, 1);

  for (let i = 1; i <= 8; i++) {
    add(
      {
        role: "Edit",
        name: `Field ${i}`,
        automationId: `field_${i}`,
        value: state.fields[i - 1],
        focusable: true,
        actions: ["setValue", "readText"],
        runtimeId: `100.field.${i}`,
      },
      paneId,
      2,
    );
  }
  add(
    {
      role: "CheckBox",
      name: "Subscribe",
      automationId: "subscribe",
      toggleState: state.checked ? "on" : "off",
      focusable: true,
      actions: ["toggle"],
      runtimeId: "100.chk.1",
    },
    paneId,
    2,
  );
  add(
    {
      role: "RadioButton",
      name: "Priority High",
      automationId: "priority_high",
      selected: state.radio,
      focusable: true,
      actions: ["select"],
      runtimeId: "100.radio.1",
    },
    paneId,
    2,
  );
  add(
    {
      role: "Button",
      name: "Save draft",
      automationId: "saveDraft",
      focusable: true,
      actions: ["invoke"],
      runtimeId: "100.btn.save",
    },
    paneId,
    2,
  );
  add(
    {
      role: "Button",
      name: "Submit",
      automationId: "submitBtn",
      focusable: true,
      actions: ["invoke"],
      runtimeId: "100.btn.submit",
    },
    paneId,
    2,
  );
  add(
    {
      role: "Text",
      name: state.status,
      automationId: "status",
      runtimeId: "100.txt.status",
    },
    paneId,
    2,
  );
  return nodes;
}

function createMockHarness(settleMs) {
  const win = {
    hwnd: 100,
    title: "OCU Bench Fixture",
    className: "WindowsForms10.Window",
    pid: 4242,
    processStartTime: 1700000000000,
    processName: "fixture.exe",
    exePath: "C:\\fixture.exe",
    rect: { x: 0, y: 0, width: 640, height: 480 },
    minimized: false,
    maximized: false,
    foreground: true,
    enabled: true,
    owner: null,
    appWindow: true,
    dpi: 96,
  };

  const state = {
    fields: Array.from({ length: 8 }, () => ""),
    checked: false,
    radio: false,
    clicks: 0,
    status: "Status: ready",
    clipboard: "initial bench clipboard",
    snapId: 0,
    waitFlipAtSnapshot: 0,
  };

  const counters = {
    helperCalls: 0,
    snapshots: 0,
    windowInventories: 0,
    providerCalls: 0,
    responseBytes: 0,
  };

  const resetCounters = () => {
    counters.helperCalls = 0;
    counters.snapshots = 0;
    counters.windowInventories = 0;
    counters.providerCalls = 0;
    counters.responseBytes = 0;
  };

  let lastNodes = [];

  const helper = {
    generation: 1,
    close() {},
    async call(method, params) {
      counters.helperCalls += 1;
      switch (method) {
        case "listWindows":
          counters.windowInventories += 1;
          return [win];
        case "overlayShow":
          return { ok: true, enabled: true };
        case "guardStatus":
          return { enabled: true, lastPhysicalInputMsAgo: null, lastEscMsAgo: null, stopped: false };
        case "snapshot": {
          counters.snapshots += 1;
          state.snapId += 1;
          if (state.waitFlipAtSnapshot > 0 && counters.snapshots >= state.waitFlipAtSnapshot) {
            state.status = "Status: async ready";
          }
          lastNodes = buildMockFixtureTree(state);
          return { snapshotId: state.snapId, window: win, nodes: lastNodes, truncated: false, elapsedMs: 1 };
        }
        case "elementAction": {
          const node = lastNodes.find((n) => n.id === params.elementId);
          if (params.action === "setValue" && node?.automationId?.startsWith("field_")) {
            const idx = Number(node.automationId.slice(6)) - 1;
            state.fields[idx] = params.value ?? "";
            return { ok: true, delivery: "completed", value: state.fields[idx] };
          }
          if (params.action === "readText") {
            const text = node?.automationId?.startsWith("field_")
              ? (state.fields[Number(node.automationId.slice(6)) - 1] ?? "")
              : (node?.value ?? node?.name ?? "");
            return { ok: true, delivery: "completed", text };
          }
          if (params.action === "toggle") {
            state.checked = !state.checked;
            return { ok: true, delivery: "completed" };
          }
          if (params.action === "select") {
            state.radio = true;
            return { ok: true, delivery: "completed" };
          }
          state.clicks += 1;
          state.status = `Status: click ${state.clicks}`;
          return { ok: true, delivery: "completed" };
        }
        case "screenshot": {
          const annotations = Array.isArray(params?.annotations) ? params.annotations : [];
          return {
            data: "AA==",
            mimeType: "image/jpeg",
            width: 640,
            height: 480,
            scale: 1,
            origin: win.rect,
            source: "window",
            bytes: 2,
            ...(annotations.length > 0 ? { annotatedCount: annotations.length } : {}),
          };
        }
        case "windowAction":
          return { ok: true, window: win, closed: params?.action === "close" };
        case "clipboardGet":
          return { text: state.clipboard, length: state.clipboard.length };
        case "clipboardSet":
          state.clipboard = String(params?.text ?? "");
          return { ok: true, length: state.clipboard.length };
        default:
          throw new Error(`Unexpected mock helper call: ${method}`);
      }
    },
  };

  const fakeDecisions = {
    provider: "gemini",
    label: "Gemini",
    settings: { ...DEFAULT_CONFIG.gemini, enabled: true },
    credentials: () => ({ apiKey: "mock", model: "gemini-decision-2", source: "mock" }),
    status: () => ({ provider: "gemini", label: "Gemini", enabled: true, ready: true, model: "gemini-decision-2" }),
    health: () => ({ state: "closed", consecutiveFailures: 0, cooldownRemainingMs: 0 }),
    supportsVisual: () => true,
    isReady: () => true,
    verify: async () => ({ model: "gemini-decision-2", ms: 1 }),
    pickCandidate: async (_s, _target, _purpose, candidates, opts) => {
      opts?.onCall?.();
      counters.providerCalls += 1;
      const save = candidates.find((c) => c.node.name === "Save draft") ?? candidates[0];
      return {
        decision: "pick",
        method: "gemini",
        candidate: save,
        ranked: [{ candidate: save, probability: 0.96 }],
        confidence: 0.96,
        presence: 0.99,
        agree: true,
      };
    },
    confirmDestructive: async () => 0.95,
    verifyOutcome: async () => ({ probability: 0.95, ms: 1, provider: "gemini", label: "Gemini" }),
  };

  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    settleMs,
    overlay: true,
    screenshots: "never",
    gemini: { ...DEFAULT_CONFIG.gemini, enabled: true },
  };

  const computer = new Computer({
    config,
    platform: {
      name: "windows",
      hostRuntime: "windows",
      helperPath: "",
      helper,
      installedApps: async () => [],
      launch: async () => undefined,
      close() {},
    },
    decisions: fakeDecisions,
  });

  return { computer, state, counters, resetCounters };
}

async function runScenario(name, runs, fn) {
  const wallTimes = [];
  let lastMetrics = null;
  for (let r = 0; r < runs; r++) {
    const start = performance.now();
    const metrics = await fn();
    const wallMs = Math.round(performance.now() - start);
    wallTimes.push(wallMs);
    lastMetrics = { ...metrics, wallMs };
  }
  return {
    scenario: name,
    runs,
    wallMs: lastMetrics.wallMs,
    p50Ms: percentile(wallTimes, 50),
    p95Ms: percentile(wallTimes, 95),
    snapshots: lastMetrics.snapshots,
    helperCalls: lastMetrics.helperCalls,
    windowInventories: lastMetrics.windowInventories,
    providerCalls: lastMetrics.providerCalls,
    responseBytes: lastMetrics.responseBytes,
  };
}

async function runMockSuite(opts) {
  const settleMs = opts.settleMs ?? 20;
  const scenarios = [
    [
      "10 separate clicks (index, diff)",
      async () => {
        const { computer, counters, resetCounters } = createMockHarness(settleMs);
        const init = await computer.getAppState({ app: "fixture" });
        const saveIdx = Number(init.text.match(/(\d+) button Save draft/)?.[1]);
        resetCounters();
        let bytes = 0;
        for (let i = 0; i < 10; i++) {
          const out = await computer.click({ app: "fixture", element_index: saveIdx, return_state: "diff" });
          bytes += Buffer.byteLength(out.text, "utf8");
        }
        return { ...counters, responseBytes: bytes };
      },
    ],
    [
      "10-click batch (index, diff)",
      async () => {
        const { computer, counters, resetCounters } = createMockHarness(settleMs);
        const init = await computer.getAppState({ app: "fixture" });
        const saveIdx = Number(init.text.match(/(\d+) button Save draft/)?.[1]);
        resetCounters();
        const out = await computer.performActions({
          app: "fixture",
          actions: Array.from({ length: 10 }, () => ({ action: "click", element_index: saveIdx })),
          return_state: "diff",
        });
        return { ...counters, responseBytes: Buffer.byteLength(out.text, "utf8") };
      },
    ],
    [
      "10-field smart batch (index, diff)",
      async () => {
        const { computer, counters, resetCounters } = createMockHarness(settleMs);
        const init = await computer.getAppState({ app: "fixture" });
        const fieldIdxs = [];
        for (let i = 1; i <= 8; i++) {
          fieldIdxs.push(Number(init.text.match(new RegExp(`(\\d+) text field .*Field ${i}`))?.[1]));
        }
        const chkIdx = Number(init.text.match(/(\d+) checkbox .*Subscribe/)?.[1]);
        const radioIdx = Number(init.text.match(/(\d+) radio button .*Priority High/)?.[1]);
        resetCounters();
        const actions = [
          ...fieldIdxs.map((idx, i) => ({ action: "set_value", element_index: idx, value: `val-${i + 1}` })),
          { action: "click", element_index: chkIdx },
          { action: "click", element_index: radioIdx },
        ];
        const out = await computer.performActions({ app: "fixture", actions, return_state: "diff" });
        return { ...counters, responseBytes: Buffer.byteLength(out.text, "utf8") };
      },
    ],
    [
      "10 separate clicks (exact target, diff)",
      async () => {
        const { computer, counters, resetCounters } = createMockHarness(settleMs);
        await computer.getAppState({ app: "fixture" });
        resetCounters();
        let bytes = 0;
        for (let i = 0; i < 10; i++) {
          const out = await computer.click({ app: "fixture", target: "Save draft", return_state: "diff" });
          bytes += Buffer.byteLength(out.text, "utf8");
        }
        return { ...counters, responseBytes: bytes };
      },
    ],
    [
      "10-click batch (structured selector, 0 model calls)",
      async () => {
        const { computer, counters, resetCounters } = createMockHarness(settleMs);
        await computer.getAppState({ app: "fixture" });
        resetCounters();
        const out = await computer.performActions({
          app: "fixture",
          actions: Array.from({ length: 10 }, () => ({
            action: "click",
            selector: { role: "Button", automation_id: "saveDraft" },
          })),
          return_state: "diff",
        });
        return { ...counters, responseBytes: Buffer.byteLength(out.text, "utf8") };
      },
    ],
    [
      "10-click batch (semantic target + ResolutionCache)",
      async () => {
        const { computer, counters, resetCounters } = createMockHarness(settleMs);
        await computer.getAppState({ app: "fixture" });
        resetCounters();
        const out = await computer.performActions({
          app: "fixture",
          actions: Array.from({ length: 10 }, () => ({
            action: "click",
            target: "keep a work in progress copy",
          })),
          return_state: "diff",
        });
        return { ...counters, responseBytes: Buffer.byteLength(out.text, "utf8") };
      },
    ],
    [
      "wait_for local text_contains (flips on poll 2)",
      async () => {
        const { computer, state, counters, resetCounters } = createMockHarness(settleMs);
        await computer.getAppState({ app: "fixture" });
        resetCounters();
        state.waitFlipAtSnapshot = 2;
        const out = await computer.waitFor({
          app: "fixture",
          condition: "text_contains",
          text: "async ready",
          timeout_ms: 2000,
          poll_ms: 10,
        });
        if (out.isError) throw new Error(`wait_for failed: ${out.text}`);
        return { ...counters, responseBytes: Buffer.byteLength(out.text, "utf8") };
      },
    ],
    [
      "Set-of-Mark annotated screenshot (mock)",
      async () => {
        const { computer, counters, resetCounters } = createMockHarness(settleMs);
        resetCounters();
        const out = await computer.getAppState({ app: "fixture", include_screenshot: true, annotate: true });
        if (out.isError) throw new Error(`annotated getAppState failed: ${out.text}`);
        if (!out.structured?.observation?.annotatedCount) {
          throw new Error(`Expected annotatedCount > 0, got: ${out.text}`);
        }
        const imgBytes = (out.images ?? []).reduce((sum, img) => sum + Buffer.byteLength(img.data, "utf8"), 0);
        return { ...counters, responseBytes: Buffer.byteLength(out.text, "utf8") + imgBytes };
      },
    ],
    [
      "window_action + read_text + clipboard",
      async () => {
        const { computer, state, counters, resetCounters } = createMockHarness(settleMs);
        state.fields[0] = "Benchmark field value";
        await computer.getAppState({ app: "fixture" });
        resetCounters();
        const actOut = await computer.windowAction({ app: "fixture", action: "activate" });
        const readOut = await computer.readText({
          app: "fixture",
          selector: { role: "Edit", automation_id: "field_1" },
        });
        const writeClip = await computer.clipboard({ action: "write", text: "Benchmark field value" });
        const readClip = await computer.clipboard({ action: "read" });
        if (actOut.isError || readOut.isError || writeClip.isError || readClip.isError) {
          throw new Error("window_action + read_text + clipboard scenario failed");
        }
        const bytes =
          Buffer.byteLength(actOut.text, "utf8") +
          Buffer.byteLength(readOut.text, "utf8") +
          Buffer.byteLength(writeClip.text, "utf8") +
          Buffer.byteLength(readClip.text, "utf8");
        return { ...counters, responseBytes: bytes };
      },
    ],
  ];

  const results = [];
  for (const [name, fn] of scenarios) {
    results.push(await runScenario(name, opts.runs, fn));
  }
  return {
    version: readPackageVersion(),
    gitCommit: readGitCommit(),
    mode: "mock",
    platform: process.platform,
    node: process.version,
    settleMs,
    runs: opts.runs,
    timestamp: new Date().toISOString(),
    results,
  };
}

async function runLiveWindowsSuite(opts) {
  if (process.platform !== "win32") {
    throw new Error("Live benchmark mode currently targets Windows WinForms fixture. Pass --mock on non-Windows hosts.");
  }
  const scratchDir = mkdtempSync(join(tmpdir(), "ocu-bench-"));
  const scratchConfigPath = join(scratchDir, "config.json");
  writeFileSync(scratchConfigPath, JSON.stringify({ approval: "all", overlay: false, screenshots: "never" }));
  const prevConfigEnv = process.env.OCU_CONFIG;
  process.env.OCU_CONFIG = scratchConfigPath;

  const title = `OCU Bench ${process.pid}`;
  const fixturePath = join(ROOT, "fixtures", "windows", "fixture.ps1");
  const child = spawn("pwsh", ["-NoProfile", "-File", fixturePath, "-Title", title], {
    stdio: "ignore",
    windowsHide: false,
  });

  const platform = createPlatform();
  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    approval: "all",
    overlay: false,
    screenshots: "never",
    ...(opts.settleMs !== undefined ? { settleMs: opts.settleMs } : {}),
  };
  const computer = new Computer({ config, platform, decisions: undefined });

  const sumTimings = (outputs) => {
    let snapshots = 0;
    let helperCalls = 0;
    let windowInventories = 0;
    let providerCalls = 0;
    let responseBytes = 0;
    for (const out of outputs) {
      const t = out.structured?.timings;
      if (t) {
        snapshots += t.snapshots ?? 0;
        helperCalls += t.helperCalls ?? 0;
        windowInventories += t.windowInventories ?? 0;
        providerCalls += t.providerCalls ?? 0;
      }
      responseBytes += Buffer.byteLength(out.text, "utf8");
      for (const img of out.images ?? []) {
        responseBytes += Buffer.byteLength(img.data, "utf8");
      }
    }
    return { snapshots, helperCalls, windowInventories, providerCalls, responseBytes };
  };

  try {
    const waitWin = await computer.waitFor({
      condition: "window_opened",
      title_contains: title,
      timeout_ms: 15_000,
    });
    if (waitWin.isError) throw new Error(`Fixture window did not open: ${waitWin.text}`);
    const hwnd = waitWin.structured?.target?.windowId;
    const init = await computer.getAppState({ window: hwnd });
    const nameIdx = Number(init.text.match(/(\d+) text field .*Full name/)?.[1]);
    const emailIdx = Number(init.text.match(/(\d+) text field .*Email address/)?.[1]);
    const notesIdx = Number(init.text.match(/(\d+) text field .*Notes/)?.[1]);
    const subIdx = Number(init.text.match(/(\d+) checkbox .*Subscribe/)?.[1]);
    const saveIdx = Number(init.text.match(/(\d+) button .*Save draft/)?.[1]);
    const submitIdx = Number(init.text.match(/(\d+) button .*Submit/)?.[1]);

    const scenarios = [
      [
        "live: smart batch form fill (4 fields + submit)",
        async () => {
          const out = await computer.performActions({
            window: hwnd,
            actions: [
              { action: "set_value", element_index: nameIdx, value: "Ada Lovelace" },
              { action: "set_value", element_index: emailIdx, value: "ada@example.com" },
              { action: "set_value", element_index: notesIdx, value: "Bench run" },
              { action: "click", element_index: subIdx },
              { action: "click", element_index: submitIdx },
            ],
          });
          return sumTimings([out]);
        },
      ],
      [
        "live: 5 separate clicks (index, diff)",
        async () => {
          const outs = [];
          for (let i = 0; i < 5; i++) {
            outs.push(await computer.click({ window: hwnd, element_index: saveIdx }));
          }
          return sumTimings(outs);
        },
      ],
      [
        "live: 5-click batch (structured selector)",
        async () => {
          const out = await computer.performActions({
            window: hwnd,
            actions: Array.from({ length: 5 }, () => ({
              action: "click",
              selector: { role: "Button", name: "Save draft" },
            })),
          });
          return sumTimings([out]);
        },
      ],
      [
        "live: wait_for text_contains (immediate)",
        async () => {
          const out = await computer.waitFor({
            window: hwnd,
            condition: "text_contains",
            text: "Status:",
            timeout_ms: 2000,
          });
          return sumTimings([out]);
        },
      ],
      [
        "live: get_app_state screenshot (plain)",
        async () => {
          const out = await computer.getAppState({ window: hwnd, include_screenshot: true });
          if (out.isError || !out.images?.length) throw new Error(`Plain screenshot failed: ${out.text}`);
          return sumTimings([out]);
        },
      ],
      [
        "live: get_app_state screenshot (Set-of-Mark annotate)",
        async () => {
          const out = await computer.getAppState({ window: hwnd, include_screenshot: true, annotate: true });
          if (out.isError || !out.images?.length) throw new Error(`Annotated screenshot failed: ${out.text}`);
          return sumTimings([out]);
        },
      ],
    ];

    const results = [];
    for (const [name, fn] of scenarios) {
      results.push(await runScenario(name, opts.runs, fn));
    }
    return {
      version: readPackageVersion(),
      gitCommit: readGitCommit(),
      mode: "live-windows",
      platform: process.platform,
      node: process.version,
      settleMs: config.settleMs,
      runs: opts.runs,
      timestamp: new Date().toISOString(),
      results,
    };
  } finally {
    platform.close();
    try {
      child.kill();
    } catch {
      // Already exited.
    }
    if (prevConfigEnv === undefined) delete process.env.OCU_CONFIG;
    else process.env.OCU_CONFIG = prevConfigEnv;
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

function loadBaseline(filePath) {
  const raw = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.results)) {
    throw new Error(`Baseline file ${filePath} is not a valid JSON benchmark scorecard (missing results array).`);
  }
  return parsed;
}

function buildComparison(report, baseline, baselinePath) {
  const baseByName = new Map(baseline.results.map((entry) => [entry.scenario, entry]));
  const deltas = report.results.map((current) => {
    const prev = baseByName.get(current.scenario);
    if (!prev) {
      return { scenario: current.scenario, matched: false };
    }
    return {
      scenario: current.scenario,
      matched: true,
      wallDeltaMs: current.wallMs - prev.wallMs,
      p50DeltaMs: current.p50Ms - prev.p50Ms,
      p95DeltaMs: current.p95Ms - prev.p95Ms,
      snapshotsDelta: current.snapshots - prev.snapshots,
      helperCallsDelta: current.helperCalls - prev.helperCalls,
      responseBytesDelta: current.responseBytes - prev.responseBytes,
    };
  });
  return {
    baselinePath,
    baselineVersion: baseline.version ?? null,
    baselineCommit: baseline.gitCommit ?? null,
    baselineTimestamp: baseline.timestamp ?? null,
    matchedScenarios: deltas.filter((d) => d.matched).length,
    deltas,
  };
}

function fmtDelta(value) {
  if (value > 0) return `+${value}`;
  return String(value);
}

function formatMarkdown(report) {
  const versionMeta = `\`v${report.version}\`${report.gitCommit ? ` (\`${report.gitCommit}\`)` : ""}`;
  const comparison = report.comparison;
  const deltaByScenario = comparison ? new Map(comparison.deltas.map((d) => [d.scenario, d])) : undefined;

  const lines = [
    `# open-cu Executor Benchmark (${report.mode})`,
    "",
    `- Version: ${versionMeta} · Platform: \`${report.platform}\` · Node \`${report.node}\` · Runs: ${report.runs} · \`settleMs\`: ${report.settleMs} ms`,
    `- Timestamp: ${report.timestamp}`,
  ];
  if (comparison) {
    const baseTag = [
      comparison.baselineVersion ? `v${comparison.baselineVersion}` : null,
      comparison.baselineCommit ? comparison.baselineCommit : null,
    ]
      .filter(Boolean)
      .join(" @ ");
    lines.push(
      `- Baseline: \`${comparison.baselinePath}\`${baseTag ? ` (${baseTag})` : ""} · Matched scenarios: ${comparison.matchedScenarios}/${report.results.length}`,
    );
  }
  lines.push("");

  if (comparison) {
    lines.push(
      "| Scenario | Wall (ms) | p50 (ms) | Δ p50 (ms) | p95 (ms) | Snapshots | Δ Snapshots | Helper calls | Window inv. | Provider calls | Response bytes |",
      "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    );
  } else {
    lines.push(
      "| Scenario | Wall (ms) | p50 (ms) | p95 (ms) | Snapshots | Helper calls | Window inv. | Provider calls | Response bytes |",
      "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    );
  }

  for (const r of report.results) {
    if (deltaByScenario) {
      const d = deltaByScenario.get(r.scenario);
      const p50Col = d?.matched ? fmtDelta(d.p50DeltaMs) : "new";
      const snapCol = d?.matched ? fmtDelta(d.snapshotsDelta) : "new";
      lines.push(
        `| ${r.scenario} | ${r.wallMs} | ${r.p50Ms} | ${p50Col} | ${r.p95Ms} | ${r.snapshots} | ${snapCol} | ${r.helperCalls} | ${r.windowInventories} | ${r.providerCalls} | ${r.responseBytes} |`,
      );
    } else {
      lines.push(
        `| ${r.scenario} | ${r.wallMs} | ${r.p50Ms} | ${r.p95Ms} | ${r.snapshots} | ${r.helperCalls} | ${r.windowInventories} | ${r.providerCalls} | ${r.responseBytes} |`,
      );
    }
  }

  if (comparison) {
    const matched = comparison.deltas.filter((d) => d.matched);
    const totalP50Delta = matched.reduce((sum, d) => sum + d.p50DeltaMs, 0);
    const totalSnapDelta = matched.reduce((sum, d) => sum + d.snapshotsDelta, 0);
    lines.push(
      "",
      `Comparison summary (${matched.length} matched scenario(s)): total Δ p50 = ${fmtDelta(totalP50Delta)} ms, total Δ snapshots = ${fmtDelta(totalSnapDelta)}.`,
    );
  }

  return `${lines.join("\n")}\n`;
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  const baseline = opts.compare ? loadBaseline(opts.compare) : undefined;
  const report = opts.mock ? await runMockSuite(opts) : await runLiveWindowsSuite(opts);
  if (baseline && opts.compare) {
    report.comparison = buildComparison(report, baseline, opts.compare);
  }
  const output = opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatMarkdown(report);
  if (opts.out) {
    writeFileSync(opts.out, output, "utf8");
    process.stderr.write(`Wrote benchmark scorecard to ${opts.out}\n`);
  }
  process.stdout.write(output);
}

main().catch((error) => {
  console.error(`bench failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
