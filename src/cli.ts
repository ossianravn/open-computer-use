#!/usr/bin/env node
// open-cu: MCP server and command line.
//
//   open-cu mcp [--jev|--gemini]                      run the MCP server on stdio
//   open-cu doctor [--json] [--jev|--gemini]          check the helper, guard, approvals and targeting
//   open-cu bench [--mock] [--json] [--out <file>] [--compare <baseline.json>]   run deterministic executor benchmarks
//   open-cu apps [--installed]                        list running (and installed) apps
//   open-cu state <app> [--window id] [--query words] [--screenshot file.jpg] [--annotate] [--offscreen] [--session name]
//   open-cu find <app> <description…> [--limit n] [--jev|--gemini] [--session name]
//   open-cu call <tool> '<json args>' [--jev|--gemini] [--session name]   run any MCP tool once
//   open-cu approve <app> | revoke <app> | approval [prompt|allowlist|all] | config
//   open-cu gemini setup | on [--visual off|auto|always] [--resolution low|medium|high|ultra_high] | off | status
//   open-cu jev setup | on | off | status
//
// Element indices survive between CLI calls: identities are kept atomically in a session-scoped temp file.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Computer, type ToolOutput } from "./computer.ts";
import {
  APPROVAL_MODES,
  type Config,
  configDir,
  configPath,
  GEMINI_VISUAL_MODES,
  type GeminiSettings,
  type GeminiVisualMode,
  IMAGE_RESOLUTIONS,
  type ImageResolution,
  type JevSettings,
  loadConfig,
  parseApprovalMode,
  setApprovalMode,
  updateApprovedApps,
  updateGeminiSettings,
  updateJevSettings,
} from "./config.ts";
import type { DecisionClient } from "./decisions.ts";
import { ToolError, errorMessage } from "./errors.ts";
import { writeFileAtomic } from "./fs-util.ts";
import { DEFAULT_GEMINI_MODEL, GeminiDecisions } from "./gemini.ts";
import { Jev } from "./jev.ts";
import { createPlatform } from "./platform.ts";
import { createFallbackDecisionClient } from "./providers.ts";
import { runStdioServer, VERSION } from "./server.ts";
import { IdentityMap } from "./state.ts";

type Flags = { positional: string[]; options: Map<string, string | true> };

const VALUE_FLAGS = new Set([
  "window",
  "query",
  "screenshot",
  "limit",
  "env-file",
  "model",
  "visual",
  "resolution",
  "session",
  "out",
  "compare",
  "runs",
  "settle-ms",
]);

function parseArgs(argv: string[]): Flags {
  const positional: string[] = [];
  const options = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split("=", 2) as [string, string | undefined];
      const next = argv[i + 1];
      if (inline !== undefined) options.set(name, inline);
      else if (VALUE_FLAGS.has(name) && next !== undefined) {
        options.set(name, next);
        i++;
      } else options.set(name, true);
    } else positional.push(arg);
  }
  return { positional, options };
}

type PersistedIdentityEntry = {
  pid?: number;
  windowGeneration?: string;
  map: ReturnType<IdentityMap["toJSON"]>;
};

type LoadedIdentities = {
  file: string;
  maps: Map<number, IdentityMap>;
  meta: Map<number, { pid?: number; windowGeneration?: string }>;
  beforeSignature: string;
};

function identityFilePath(session: string | undefined): string {
  const safe = session?.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  const filename = safe ? `identities-${safe}.json` : "identities.json";
  return join(tmpdir(), "open-cu", filename);
}

function serializeMaps(maps: Map<number, IdentityMap>): string {
  const entries = [...maps.entries()]
    .sort(([a], [b]) => a - b)
    .map(([hwnd, map]) => [hwnd, map.toJSON()]);
  return JSON.stringify(entries);
}

function loadIdentities(session: string | undefined): LoadedIdentities {
  const file = identityFilePath(session);
  const maps = new Map<number, IdentityMap>();
  const meta = new Map<number, { pid?: number; windowGeneration?: string }>();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      PersistedIdentityEntry | ReturnType<IdentityMap["toJSON"]>
    >;
    for (const [hwndStr, value] of Object.entries(raw)) {
      const hwnd = Number(hwndStr);
      if (!Number.isSafeInteger(hwnd)) continue;
      if (value && typeof value === "object" && "map" in value) {
        maps.set(hwnd, IdentityMap.from(value.map));
        meta.set(hwnd, {
          ...(value.pid !== undefined ? { pid: value.pid } : {}),
          ...(value.windowGeneration !== undefined ? { windowGeneration: value.windowGeneration } : {}),
        });
      } else {
        maps.set(hwnd, IdentityMap.from(value as ReturnType<IdentityMap["toJSON"]>));
      }
    }
  } catch {
    // Missing or unreadable session file starts clean.
  }
  return { file, maps, meta, beforeSignature: serializeMaps(maps) };
}

async function saveIdentities(computer: Computer, loaded: LoadedIdentities): Promise<void> {
  if (computer.identityMaps.size === 0) return;
  const afterSignature = serializeMaps(computer.identityMaps);
  const metaChanged = computer.windowMetadata.size > 0;
  // Dirty check: skip extra listWindows RPC and disk write when read-only commands changed nothing.
  if (afterSignature === loaded.beforeSignature && !metaChanged) return;

  const liveWindows = await computer.platform.helper.call("listWindows", { includeAll: true });
  const liveByHwnd = new Map(liveWindows.map((w) => [w.hwnd, w]));
  const currentMeta = computer.windowMetadata;
  const data: Record<string, PersistedIdentityEntry> = {};

  for (const [hwnd, map] of computer.identityMaps) {
    const live = liveByHwnd.get(hwnd);
    if (!live) continue;
    const prev = loaded.meta.get(hwnd);
    const active = currentMeta.get(hwnd);
    // Verify PID so recycled HWNDs never inherit stale element indices.
    if (!active && prev?.pid !== undefined && prev.pid !== live.pid) continue;
    data[String(hwnd)] = {
      pid: active?.pid ?? live.pid,
      ...(active?.windowGeneration ? { windowGeneration: active.windowGeneration } : {}),
      map: map.toJSON(),
    };
  }
  writeFileAtomic(loaded.file, JSON.stringify(data));
}

function print(output: ToolOutput, screenshotPath?: string): void {
  console.log(output.text);
  if (output.isError) process.exitCode = 1;
  const image = output.images?.[0];
  if (image && screenshotPath) {
    writeFileSync(screenshotPath, Buffer.from(image.data, "base64"));
    console.log(`(screenshot saved to ${screenshotPath})`);
  }
}

const USAGE = `open-cu ${VERSION}

Usage:
  open-cu mcp [--gemini|--jev]                        Run the MCP server on stdio
  open-cu doctor [--json] [--gemini|--jev]            Check the helper, input guard, approvals and targeting
  open-cu bench [--mock] [--json] [--out <file>] [--compare <baseline.json>]   Run executor benchmarks (mock or live WinForms fixture)
  open-cu apps [--installed]                          List running apps and their windows
  open-cu state <app> [--window <id>] [--query <words>] [--screenshot <file.jpg>] [--annotate] [--offscreen] [--session <name>]
  open-cu find <app> <description...> [--limit <n>] [--session <name>]
  open-cu call <tool> '<json args>' [--session <name>]   Run one tool, e.g. call click '{"app":"notepad","target":"File menu"}'
  open-cu call <tool> - [--session <name>]               Same, reading the JSON arguments from stdin
  open-cu approve <app>                               Always allow an app
  open-cu revoke <app>                                Remove an app from the allow list
  open-cu approval [prompt|allowlist|all]             Show or set how apps get approved ("all" approves every app)
  open-cu gemini setup [--model <id>] [--visual <off|auto|always>] [--resolution <low|medium|high|ultra_high>]
  open-cu gemini on [--env-file <path>] [--model <id>] [--visual <off|auto|always>] [--resolution <low|medium|high|ultra_high>] | off | status
  open-cu jev setup [--model <id>]                    Turn on TypeSafe Jev targeting: enter your TypeSafe API key (masked) and check it
  open-cu jev on [--env-file <path>] [--model <id>] | off | status
  open-cu config                                      Show the config file path and contents

Flags: --gemini / --no-gemini and --jev / --no-jev override targeting for this run.`;

/** Read a secret without echoing it. Piped input (CI) is read as is. */
async function promptSecret(question: string): Promise<string> {
  if (!process.stdin.isTTY) return readFileSync(0, "utf8").trim();
  process.stdout.write(question);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const done = (error?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value.trim());
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") return done();
        if (char === "\u0003") return done(new Error("Cancelled."));
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on("data", onData);
  });
}

function parseGeminiVisualFlags(options: Flags["options"]): Partial<Pick<GeminiSettings, "visual" | "imageResolution">> {
  const out: Partial<Pick<GeminiSettings, "visual" | "imageResolution">> = {};
  const visualRaw = options.get("visual");
  if (typeof visualRaw === "string") {
    const v = visualRaw.trim().toLowerCase() as GeminiVisualMode;
    if (!GEMINI_VISUAL_MODES.includes(v)) {
      throw new Error(`Invalid --visual "${visualRaw}". Use one of: ${GEMINI_VISUAL_MODES.join(", ")}.`);
    }
    out.visual = v;
  }
  const resRaw = options.get("resolution");
  if (typeof resRaw === "string") {
    const r = resRaw.trim().toLowerCase() as ImageResolution;
    if (!IMAGE_RESOLUTIONS.includes(r)) {
      throw new Error(`Invalid --resolution "${resRaw}". Use one of: ${IMAGE_RESOLUTIONS.join(", ")}.`);
    }
    out.imageResolution = r;
  }
  return out;
}

async function providerCommand(
  kind: "jev" | "gemini",
  action: string | undefined,
  options: Flags["options"],
  config: Config,
): Promise<void> {
  const isGemini = kind === "gemini";
  const label = isGemini ? "Gemini Decisions API" : "Jev";
  const keyEnvName = isGemini ? "GEMINI_API_KEY" : "TYPESAFE_API_KEY";
  const envFileName = isGemini ? "gemini.env" : "jev.env";
  const keyUrl = isGemini ? "https://aistudio.google.com/apikey" : "https://console.typesafe.ai/keys";
  const apiOwner = isGemini ? "Google's Gemini Decisions API" : "TypeSafe's API";
  const otherEnabled = isGemini ? config.jev.enabled : config.gemini.enabled;

  const makeClient = (s: GeminiSettings | JevSettings): DecisionClient =>
    isGemini ? new GeminiDecisions(s as GeminiSettings) : new Jev(s as JevSettings);

  const report = async (current: GeminiSettings | JevSettings) => {
    const client = makeClient({ ...current, enabled: true });
    const creds = client.credentials();
    const configuredModel = current.model ?? creds.model ?? (isGemini ? DEFAULT_GEMINI_MODEL : "jev-latest");
    if (!current.enabled) console.log(`${label} targeting: off.`);
    if (isGemini) {
      const g = current as GeminiSettings;
      console.log(
        `Model: ${configuredModel}; visual mode: ${g.visual ?? "off"} (resolution: ${g.imageResolution ?? "medium"}).`,
      );
    }
    if (!creds.source) {
      console.log(`No ${isGemini ? "Gemini" : "TypeSafe"} API key found. Run \`open-cu ${kind} setup\` to add one, or set ${keyEnvName}.`);
      return;
    }
    console.log(`Key: from ${creds.source}.`);
    try {
      const check = await client.verify();
      console.log(`${label} ${current.enabled ? "targeting: on" : "is reachable"}, model ${check.model} answered in ${check.ms} ms.`);
    } catch (error) {
      console.log(`The key did not work: ${errorMessage(error).split("\n")[0]}`);
      process.exitCode = 1;
    }
  };

  switch (action) {
    case "setup": {
      console.log(`${label} picks UI elements from descriptions. Element names from the apps you use are sent to ${apiOwner}.`);
      console.log(`Get a key at ${keyUrl}`);
      const key = await promptSecret(`${isGemini ? "Gemini" : "TypeSafe"} API key (input hidden): `);
      if (!key) throw new Error("No key entered; nothing changed.");
      const file = join(configDir(), envFileName);
      mkdirSync(configDir(), { recursive: true });
      writeFileAtomic(file, `${keyEnvName}=${key}\n`, { mode: 0o600 });
      const model = options.get("model");
      if (isGemini) {
        const visualFlags = parseGeminiVisualFlags(options);
        const change: Partial<GeminiSettings> = {
          enabled: true,
          envFile: file,
          ...(typeof model === "string" ? { model } : {}),
          ...visualFlags,
        };
        updateGeminiSettings(change);
        console.log(
          `Saved to ${file} and turned ${label} targeting on.${otherEnabled ? " Turned Jev off." : ""} New agent sessions use it.`,
        );
        await report({ ...config.gemini, ...change });
      } else {
        const change: Partial<JevSettings> = {
          enabled: true,
          envFile: file,
          ...(typeof model === "string" ? { model } : {}),
        };
        updateJevSettings(change);
        console.log(
          `Saved to ${file} and turned ${label} targeting on.${otherEnabled ? " Turned Gemini off." : ""} New agent sessions use it.`,
        );
        await report({ ...config.jev, ...change });
      }
      return;
    }
    case "on":
    case "off": {
      const envFile = options.get("env-file");
      const model = options.get("model");
      if (isGemini) {
        const visualFlags = parseGeminiVisualFlags(options);
        const change: Partial<GeminiSettings> = {
          enabled: action === "on",
          ...(typeof envFile === "string" ? { envFile } : {}),
          ...(typeof model === "string" ? { model } : {}),
          ...visualFlags,
        };
        updateGeminiSettings(change);
        if (action === "off") {
          console.log(`${label} targeting: off. New agent sessions use name matching only.`);
          return;
        }
        if (otherEnabled) console.log(`Switched targeting from Jev to ${label}.`);
        await report({ ...config.gemini, ...change });
      } else {
        const change: Partial<JevSettings> = {
          enabled: action === "on",
          ...(typeof envFile === "string" ? { envFile } : {}),
          ...(typeof model === "string" ? { model } : {}),
        };
        updateJevSettings(change);
        if (action === "off") {
          console.log(`${label} targeting: off. New agent sessions use name matching only.`);
          return;
        }
        if (otherEnabled) console.log(`Switched targeting from Gemini Decisions API to ${label}.`);
        await report({ ...config.jev, ...change });
      }
      return;
    }
    case "status":
    case undefined:
      await report(isGemini ? config.gemini : config.jev);
      return;
    default:
      throw new Error(
        isGemini
          ? "Usage: open-cu gemini <setup|on|off|status> [--env-file <path>] [--model <id>] [--visual <off|auto|always>] [--resolution <low|medium|high|ultra_high>]"
          : "Usage: open-cu jev <setup|on|off|status> [--env-file <path>] [--model <id>]",
      );
  }
}

function runBenchCommand(options: Flags["options"]): void {
  const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const benchScript = join(pkgRoot, "scripts", "bench.mjs");
  if (!existsSync(benchScript)) {
    throw new Error(
      `Benchmark script not found at ${benchScript}. Run \`npm run bench\` from a source checkout of open-cu.`,
    );
  }
  const args = [benchScript];
  if (options.has("mock")) args.push("--mock");
  if (options.has("json")) args.push("--json");
  const out = options.get("out");
  if (typeof out === "string") args.push("--out", out);
  const compare = options.get("compare");
  if (typeof compare === "string") args.push("--compare", compare);
  const runs = options.get("runs");
  if (typeof runs === "string") args.push("--runs", runs);
  const settleMs = options.get("settle-ms");
  if (typeof settleMs === "string") args.push("--settle-ms", settleMs);

  const res = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (res.error) throw res.error;
  if (typeof res.status === "number" && res.status !== 0) process.exitCode = res.status;
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const [command, ...rest] = positional;
  const jevFlag = options.has("jev") ? true : options.has("no-jev") ? false : undefined;
  const geminiFlag = options.has("gemini") ? true : options.has("no-gemini") ? false : undefined;
  const overrides: { jev?: boolean; gemini?: boolean } = {};
  if (jevFlag !== undefined) overrides.jev = jevFlag;
  if (geminiFlag !== undefined) overrides.gemini = geminiFlag;
  const config = loadConfig(overrides);

  switch (command) {
    case "mcp":
      await runStdioServer(config);
      return;
    case "bench":
      runBenchCommand(options);
      return;
    case "approve":
    case "revoke": {
      const exe = rest[0]?.trim().toLowerCase();
      if (!exe) throw new Error(`Usage: open-cu ${command} <app>`);
      const targetPlatform = createPlatform();
      const isWindowsTarget = targetPlatform.name === "windows";
      targetPlatform.close();
      const name = isWindowsTarget && !exe.endsWith(".exe") ? `${exe}.exe` : exe;
      const apps = updateApprovedApps((list) =>
        command === "approve" ? [...new Set([...list, name])] : list.filter((app) => app !== name),
      );
      console.log(`Approved apps: ${apps.join(", ") || "none"}`);
      return;
    }
    case "approval": {
      if (!rest[0]) {
        console.log(`Approval mode: ${config.approval}`);
        return;
      }
      const mode = parseApprovalMode(rest[0]);
      if (!mode) throw new Error(`Usage: open-cu approval <${APPROVAL_MODES.join("|")}>`);
      setApprovalMode(mode);
      const meaning = {
        prompt: "ask the first time each app is used",
        allowlist: "only apps approved with `open-cu approve`",
        all: "every app is approved (only apps in blockedApps are refused)",
      }[mode];
      console.log(`Approval mode: ${mode} (${meaning}).`);
      return;
    }
    case "jev":
      await providerCommand("jev", rest[0], options, config);
      return;
    case "gemini":
      await providerCommand("gemini", rest[0], options, config);
      return;
    case "config":
      console.log(configPath());
      console.log(JSON.stringify(config, null, 2));
      return;
    case undefined:
    case "help":
    case "--help":
      console.log(USAGE);
      return;
  }

  const session = typeof options.get("session") === "string" ? (options.get("session") as string) : undefined;
  const loadedIdentities = loadIdentities(session);
  const platform = createPlatform();
  const computer = new Computer({
    config,
    platform,
    decisions: createFallbackDecisionClient(config),
    identities: loadedIdentities.maps,
  });
  try {
    const window = options.get("window");
    const windowArg = typeof window === "string" ? { window } : {};
    switch (command) {
      case "doctor":
        print(await computer.doctor({ json: options.has("json") }));
        break;
      case "apps":
        print(await computer.listApps({ include_installed: options.has("installed") }));
        break;
      case "state": {
        const query = options.get("query");
        const screenshot = options.get("screenshot");
        const annotate = options.has("annotate");
        print(
          await computer.getAppState({
            app: rest[0],
            ...windowArg,
            ...(typeof query === "string" ? { query } : {}),
            ...(screenshot || annotate ? { include_screenshot: true } : {}),
            ...(annotate ? { annotate: true } : {}),
            include_offscreen: options.has("offscreen"),
          }),
          typeof screenshot === "string" ? screenshot : undefined,
        );
        break;
      }
      case "find": {
        const limitRaw = options.get("limit");
        const limit = typeof limitRaw === "string" ? Number.parseInt(limitRaw, 10) : undefined;
        print(
          await computer.findElement({
            app: rest[0],
            ...windowArg,
            description: rest.slice(1).join(" "),
            ...(limit !== undefined && Number.isInteger(limit) ? { limit } : {}),
          }),
        );
        break;
      }
      case "call": {
        const [tool, json] = rest;
        // "-" reads the arguments from stdin, which avoids shell quoting of JSON.
        const raw = json === "-" ? readFileSync(0, "utf8") : json;
        const args = raw ? JSON.parse(raw) : {};
        const methods: Record<string, (args: never) => Promise<ToolOutput>> = {
          list_apps: (a) => computer.listApps(a),
          launch_app: (a) => computer.launchApp(a),
          get_app_state: (a) => computer.getAppState(a),
          find_element: (a) => computer.findElement(a),
          wait_for: (a) => computer.waitFor(a),
          read_text: (a) => computer.readText(a),
          click: (a) => computer.click(a),
          set_value: (a) => computer.setValue(a),
          type_text: (a) => computer.typeText(a),
          press_key: (a) => computer.pressKey(a),
          scroll: (a) => computer.scroll(a),
          drag: (a) => computer.drag(a),
          perform_secondary_action: (a) => computer.secondaryAction(a),
          window_action: (a) => computer.windowAction(a),
          clipboard: (a) => computer.clipboard(a),
          perform_actions: (a) => computer.performActions(a),
        };
        const method = tool ? methods[tool] : undefined;
        if (!method) throw new Error(`Unknown tool ${tool}. Tools: ${Object.keys(methods).join(", ")}`);
        print(
          await method(args as never),
          typeof options.get("screenshot") === "string" ? (options.get("screenshot") as string) : undefined,
        );
        break;
      }
      default:
        console.log(USAGE);
        process.exitCode = 1;
    }
    await saveIdentities(computer, loadedIdentities).catch(() => undefined);
  } finally {
    platform.close();
  }
}

main().catch((error) => {
  console.error(error instanceof ToolError ? `${error.message} [${error.code}]` : `Error: ${errorMessage(error)}`);
  process.exitCode = 1;
});
