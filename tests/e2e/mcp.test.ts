// End-to-end: a real MCP client drives the server over stdio against the WinForms
// fixture (fixtures/windows/fixture.ps1). Windows only; needs `npm run build:native`.
// Set OCU_E2E_JEV=1 (TYPESAFE_API_KEY) or OCU_E2E_GEMINI=1 (GEMINI_API_KEY) to also
// exercise decision-model targeting.

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const windows = process.platform === "win32";
const title = `OCU E2E ${process.pid}`;
const root = join(import.meta.dirname, "..", "..");
const withJev = process.env.OCU_E2E_JEV === "1";
const withGemini = process.env.OCU_E2E_GEMINI === "1";
const withDecisions = withGemini || withJev;

let fixture: ChildProcess | undefined;
let client: Client;
const prompts: string[] = [];

type Content = { type: string; text?: string; data?: string };

async function call(
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean; images: number; structured?: Record<string, unknown> }> {
  const result = (await client.callTool({ name, arguments: args })) as {
    content: Content[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
  return {
    text: result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n"),
    isError: !!result.isError,
    images: result.content.filter((part) => part.type === "image").length,
    structured: result.structuredContent,
  };
}

before(async () => {
  if (!windows) return;
  fixture = spawn("pwsh", ["-NoProfile", "-File", join(root, "fixtures", "windows", "fixture.ps1"), "-Title", title], { stdio: "ignore" });
  const configDir = mkdtempSync(join(tmpdir(), "ocu-e2e-"));
  const configFile = join(configDir, "config.json");
  writeFileSync(configFile, JSON.stringify({ approval: "prompt" }));
  const defaultGeminiEnv = join(homedir(), ".open-cu", "gemini.env");
  const defaultJevEnv = join(homedir(), ".open-cu", "jev.env");
  const env: Record<string, string> = { ...(process.env as Record<string, string>), OCU_CONFIG: configFile };
  if (withGemini && !env.GEMINI_API_KEY && !env.GOOGLE_API_KEY && !env.OCU_GEMINI_ENV_FILE && existsSync(defaultGeminiEnv)) {
    env.OCU_GEMINI_ENV_FILE = defaultGeminiEnv;
  }
  if (withJev && !env.TYPESAFE_API_KEY && !env.OCU_ENV_FILE && !env.JEV_9000_ENV_FILE && existsSync(defaultJevEnv)) {
    env.OCU_ENV_FILE = defaultJevEnv;
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, "src", "cli.ts"), "mcp", ...(withGemini ? ["--gemini"] : withJev ? ["--jev"] : [])],
    env,
    stderr: "inherit",
  });
  client = new Client({ name: "ocu-e2e", version: "0.0.0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    prompts.push(request.params.message);
    return { action: "accept", content: { access: "session" } };
  });
  await client.connect(transport);
  for (let i = 0; i < 40; i++) {
    const apps = await call("list_apps", {});
    if (apps.text.includes(title)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("fixture window did not appear");
});

after(async () => {
  await client?.close();
  fixture?.kill();
});

test("lists the fixture window", { skip: !windows }, async () => {
  const apps = await call("list_apps", {});
  assert.match(apps.text, new RegExp(`"${title}"`));
});

test("asks for approval once, then reads the tree", { skip: !windows }, async () => {
  const state = await call("get_app_state", { app: title });
  assert.equal(state.isError, false, state.text);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /Allow open-cu to control pwsh/);
  assert.match(state.text, /text field \((focused, )?settable, string\) Full name/);
  assert.match(state.text, /button Submit/);
  await call("get_app_state", { app: title });
  assert.equal(prompts.length, 1);
});

test("fills the form and reports only the changes", { skip: !windows }, async () => {
  const name = await call("set_value", { app: title, target: "full name", value: "Grace Hopper" });
  assert.match(name.text, /Set \d+ Full name to "Grace Hopper"/);
  assert.match(name.text, /~ \d+ text field .*Value: Grace Hopper/);

  const batch = await call("perform_actions", {
    app: title,
    actions: [
      { action: "set_value", target: "email address", value: "grace@example.com" },
      { action: "click", target: "subscribe to newsletter" },
      { action: "set_value", target: "plan", value: "Team" },
      { action: "click", target: "Green" },
      { action: "click", target: "Submit" },
    ],
  });
  assert.equal(batch.isError, false, batch.text);
  assert.match(batch.text, /Status: submitted Grace Hopper <grace@example.com> plan=Team colour=Green subscribed=True/);
});

test("types shifted, AltGr, accented and emoji characters intact", { skip: !windows }, async () => {
  const text = "Ærø & Co: @{}[]$€ \"quoted\" 50% ~^´ é ü — 🙂 done";
  const typed = await call("type_text", { app: title, target: "notes", text });
  assert.equal(typed.isError, false, typed.text);
  assert.doesNotMatch(typed.text, /did not confirm/);
  assert.ok(typed.text.includes(`Notes, Value: ${text}`), typed.text);
});

test("element indices stay valid and unknown ones fail clearly", { skip: !windows }, async () => {
  const state = await call("get_app_state", { app: title });
  const save = state.text.match(/^(\d+) button Save draft/m);
  assert.ok(save, state.text);
  const click = await call("click", { app: title, element_index: save[1] });
  assert.match(click.text, /Status: draft saved/);
  const missing = await call("click", { app: title, element_index: 99999 });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /element_not_found/);
});

test("coordinates need a screenshot, then map onto the window", { skip: !windows }, async () => {
  const noShot = await call("click", { app: title, x: 10, y: 10 });
  assert.equal(noShot.isError, true);
  assert.match(noShot.text, /no_screenshot/);
  const state = await call("get_app_state", { app: title, include_screenshot: true });
  assert.equal(state.images, 1);
  assert.match(state.text, /Screenshot: \d+×\d+ px/);
});

test("Set-of-Mark annotate=true draws numbered element badges on live screenshots", { skip: !windows }, async () => {
  const state = await call("get_app_state", { app: title, include_screenshot: true, annotate: true });
  assert.equal(state.isError, false, state.text);
  assert.equal(state.images, 1);
  assert.match(state.text, /Screenshot: \d+×\d+ px \(Set-of-Mark: \d+ numbered badges matching element_index\)/);
  const obs = state.structured?.observation as { annotatedCount?: number } | undefined;
  assert.ok(typeof obs?.annotatedCount === "number" && obs.annotatedCount > 0, `Expected annotatedCount > 0, got ${JSON.stringify(obs)}`);
});

test("vague targets do nothing and list candidates", { skip: !windows }, async () => {
  const vague = await call("click", { app: title, target: "button" });
  assert.equal(vague.isError, true);
  assert.match(vague.text, /target_ambiguous/);
  assert.match(vague.text, /Closest candidates/);
});

test("decision model resolves a paraphrased target", { skip: !windows || !withDecisions }, async () => {
  const found = await call("find_element", { app: title, description: "the button that keeps my progress without sending anything" });
  assert.match(found.text, withGemini ? /by Gemini/ : /by Jev/);
  assert.match(found.text, /Best match: element \d+/);
  assert.match(found.text.split("\n")[1] ?? "", /Save draft/);
  const guarded = await call("click", { app: title, target: "the button on the far right" });
  assert.equal(guarded.isError, true);
  assert.match(guarded.text, /"delete"/);
});

test("structured selector, wait_for, read_text, window_action, and structured batch receipts work live", { skip: !windows }, async () => {
  const setBySelector = await call("set_value", {
    app: title,
    selector: { role: "text field", name: "Full name" },
    value: "Ada Lovelace",
  });
  assert.equal(setBySelector.isError, false, setBySelector.text);
  assert.match(setBySelector.text, /selector match/);
  assert.equal(setBySelector.structured?.status, "ok");

  const waited = await call("wait_for", {
    app: title,
    condition: "value_equals",
    selector: { role: "text field", name: "Full name" },
    value: "Ada Lovelace",
    timeout_ms: 2000,
  });
  assert.equal(waited.isError, false, waited.text);
  assert.equal(waited.structured?.status, "ok");
  assert.match(waited.text, /Condition "value_equals" met/);

  const read = await call("read_text", {
    app: title,
    selector: { role: "text field", name: "Full name" },
  });
  assert.equal(read.isError, false, read.text);
  assert.match(read.text, /<untrusted_ui_content/);
  assert.match(read.text, /Ada Lovelace/);

  const focused = await call("window_action", { app: title, action: "activate" });
  assert.equal(focused.isError, false, focused.text);

  const failedBatch = await call("perform_actions", {
    app: title,
    actions: [
      { action: "click", element_index: 99999 },
      { action: "click", target: "Save draft" },
    ],
  });
  assert.equal(failedBatch.isError, true, "failed batch must set MCP isError=true");
  assert.equal(failedBatch.structured?.status, "failed");
  assert.equal(failedBatch.structured?.failedStep, 1);
  assert.equal(failedBatch.structured?.skippedSteps, 1);
});

test("live Gemini Decision 2 evaluates expect verdict after submitting form", { skip: !windows || !withGemini }, async () => {
  const clicked = await call("click", {
    app: title,
    selector: { role: "button", name: "Submit" },
    expect: "the status shows Ada Lovelace was submitted",
  });
  assert.equal(clicked.isError, false, clicked.text);
  assert.match(clicked.text, /Expectation "the status shows Ada Lovelace was submitted": likely met \(Gemini p=/);
});
