#!/usr/bin/env node
// open-cu: MCP server and command line.
//
//   open-cu mcp [--jev|--gemini]        run the MCP server on stdio
//   open-cu doctor [--jev|--gemini]     check the helper, guard, approvals and targeting
//   open-cu apps [--installed]          list running (and installed) apps
//   open-cu state <app> [--window id] [--query words] [--screenshot file.jpg] [--offscreen]
//   open-cu find <app> <description…> [--limit n] [--jev|--gemini]
//   open-cu call <tool> '<json args>' [--jev|--gemini]   run any MCP tool once
//   open-cu approve <app> | revoke <app> | approval [prompt|allowlist|all] | config
//   open-cu gemini setup | on | off | status
//   open-cu jev setup | on | off | status
//
// Element indices survive between CLI calls: identities are kept in a temp file.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Computer, type ToolOutput } from "./computer.ts";
import {
  APPROVAL_MODES,
  type Config,
  configDir,
  configPath,
  loadConfig,
  parseApprovalMode,
  setApprovalMode,
  updateApprovedApps,
  updateGeminiSettings,
  updateJevSettings,
} from "./config.ts";
import type { DecisionClient } from "./decisions.ts";
import { ToolError, errorMessage } from "./errors.ts";
import { GeminiDecisions } from "./gemini.ts";
import { Jev } from "./jev.ts";
import { createPlatform } from "./platform.ts";
import { createDecisionClient } from "./providers.ts";
import { runStdioServer, VERSION } from "./server.ts";
import { IdentityMap } from "./state.ts";

type Flags = { positional: string[]; options: Map<string, string | true> };

function parseArgs(argv: string[]): Flags {
  const positional: string[] = [];
  const options = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split("=", 2) as [string, string | undefined];
      const next = argv[i + 1];
      if (inline !== undefined) options.set(name, inline);
      else if (["window", "query", "screenshot", "limit", "env-file", "model"].includes(name) && next !== undefined) {
        options.set(name, next);
        i++;
      } else options.set(name, true);
    } else positional.push(arg);
  }
  return { positional, options };
}

const identityFile = join(tmpdir(), "open-cu", "identities.json");

function loadIdentities(): Map<number, IdentityMap> {
  try {
    const data = JSON.parse(readFileSync(identityFile, "utf8")) as Record<string, ReturnType<IdentityMap["toJSON"]>>;
    return new Map(Object.entries(data).map(([hwnd, map]) => [Number(hwnd), IdentityMap.from(map)]));
  } catch {
    return new Map();
  }
}

async function saveIdentities(computer: Computer): Promise<void> {
  if (computer.identityMaps.size === 0) return;
  const live = new Set((await computer.platform.helper.call("listWindows", { includeAll: true })).map((w) => w.hwnd));
  const data = Object.fromEntries([...computer.identityMaps].filter(([hwnd]) => live.has(hwnd)).map(([hwnd, map]) => [hwnd, map.toJSON()]));
  mkdirSync(join(tmpdir(), "open-cu"), { recursive: true });
  writeFileSync(identityFile, JSON.stringify(data));
}

function print(output: ToolOutput, screenshotPath?: string): void {
  console.log(output.text);
  const image = output.images?.[0];
  if (image && screenshotPath) {
    writeFileSync(screenshotPath, Buffer.from(image.data, "base64"));
    console.log(`(screenshot saved to ${screenshotPath})`);
  }
}

const USAGE = `open-cu ${VERSION}

Usage:
  open-cu mcp [--gemini|--jev]     Run the MCP server on stdio
  open-cu doctor [--gemini|--jev]  Check the helper, input guard, approvals and targeting
  open-cu apps [--installed]       List running apps and their windows
  open-cu state <app> [--window <id>] [--query <words>] [--screenshot <file.jpg>] [--offscreen]
  open-cu find <app> <description...> [--limit <n>]
  open-cu call <tool> '<json args>'   Run one tool, e.g. call click '{"app":"notepad","target":"File menu"}'
  open-cu call <tool> -               Same, reading the JSON arguments from stdin
  open-cu approve <app>            Always allow an app
  open-cu revoke <app>             Remove an app from the allow list
  open-cu approval [prompt|allowlist|all]   Show or set how apps get approved ("all" approves every app)
  open-cu gemini setup             Turn on Gemini Decisions API targeting: enter your Gemini API key (masked) and check it
  open-cu gemini on [--env-file <path>] [--model <id>] | off | status
  open-cu jev setup                Turn on TypeSafe Jev targeting: enter your TypeSafe API key (masked) and check it
  open-cu jev on [--env-file <path>] [--model <id>] | off | status
  open-cu config                   Show the config file path and contents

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
  const settings = isGemini ? config.gemini : config.jev;
  const otherEnabled = isGemini ? config.jev.enabled : config.gemini.enabled;
  const makeClient = (s: Config["jev"]): DecisionClient => (isGemini ? new GeminiDecisions(s) : new Jev(s));
  const save = isGemini ? updateGeminiSettings : updateJevSettings;

  const report = async (current: Config["jev"]) => {
    const client = makeClient({ ...current, enabled: true });
    const { source } = client.credentials();
    if (!current.enabled) console.log(`${label} targeting: off.`);
    if (!source) {
      console.log(`No ${isGemini ? "Gemini" : "TypeSafe"} API key found. Run \`open-cu ${kind} setup\` to add one, or set ${keyEnvName}.`);
      return;
    }
    console.log(`Key: from ${source}.`);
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
      writeFileSync(file, `${keyEnvName}=${key}\n`, { mode: 0o600 });
      const model = options.get("model");
      const change = { enabled: true, envFile: file, ...(typeof model === "string" ? { model } : {}) };
      save(change);
      console.log(
        `Saved to ${file} and turned ${label} targeting on.${otherEnabled ? ` Turned ${isGemini ? "Jev" : "Gemini"} off.` : ""} New agent sessions use it.`,
      );
      await report({ ...settings, ...change });
      return;
    }
    case "on":
    case "off": {
      const envFile = options.get("env-file");
      const model = options.get("model");
      const change = {
        enabled: action === "on",
        ...(typeof envFile === "string" ? { envFile } : {}),
        ...(typeof model === "string" ? { model } : {}),
      };
      save(change);
      if (action === "off") {
        console.log(`${label} targeting: off. New agent sessions use name matching only.`);
        return;
      }
      if (otherEnabled) console.log(`Switched targeting from ${isGemini ? "Jev" : "Gemini Decisions API"} to ${label}.`);
      await report({ ...settings, ...change });
      return;
    }
    case "status":
    case undefined:
      await report(settings);
      return;
    default:
      throw new Error(`Usage: open-cu ${kind} <setup|on|off|status> [--env-file <path>] [--model <id>]`);
  }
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
    case "approve":
    case "revoke": {
      const exe = rest[0]?.trim().toLowerCase();
      if (!exe) throw new Error(`Usage: open-cu ${command} <app>`);
      const name = process.platform === "win32" && !exe.endsWith(".exe") ? `${exe}.exe` : exe;
      const apps = updateApprovedApps((list) => (command === "approve" ? [...new Set([...list, name])] : list.filter((app) => app !== name)));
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

  const platform = createPlatform();
  const computer = new Computer({ config, platform, decisions: createDecisionClient(config), identities: loadIdentities() });
  try {
    const window = options.get("window");
    const windowArg = typeof window === "string" ? { window } : {};
    switch (command) {
      case "doctor":
        print(await computer.doctor());
        break;
      case "apps":
        print(await computer.listApps({ include_installed: options.has("installed") }));
        break;
      case "state": {
        const query = options.get("query");
        const screenshot = options.get("screenshot");
        print(
          await computer.getAppState({
            app: rest[0],
            ...windowArg,
            ...(typeof query === "string" ? { query } : {}),
            ...(screenshot ? { include_screenshot: true } : {}),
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
          click: (a) => computer.click(a),
          set_value: (a) => computer.setValue(a),
          type_text: (a) => computer.typeText(a),
          press_key: (a) => computer.pressKey(a),
          scroll: (a) => computer.scroll(a),
          drag: (a) => computer.drag(a),
          perform_secondary_action: (a) => computer.secondaryAction(a),
          perform_actions: (a) => computer.performActions(a),
        };
        const method = tool ? methods[tool] : undefined;
        if (!method) throw new Error(`Unknown tool ${tool}. Tools: ${Object.keys(methods).join(", ")}`);
        print(await method(args as never), typeof options.get("screenshot") === "string" ? (options.get("screenshot") as string) : undefined);
        break;
      }
      default:
        console.log(USAGE);
        process.exitCode = 1;
    }
    await saveIdentities(computer).catch(() => undefined);
  } finally {
    platform.close();
  }
}

main().catch((error) => {
  console.error(error instanceof ToolError ? `${error.message} [${error.code}]` : `Error: ${errorMessage(error)}`);
  process.exitCode = 1;
});
