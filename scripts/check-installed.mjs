// Connect to an installed open-cu MCP server the way a client does, verify its version,
// 16-tool surface, read-only annotations, and run the read-only list_apps tool.
// Used to verify plugin installations.
// Run: node scripts/check-installed.mjs <path to the installed dist/cli.mjs>
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const EXPECTED_TOOLS = [
  "list_apps",
  "launch_app",
  "get_app_state",
  "find_element",
  "click",
  "set_value",
  "type_text",
  "press_key",
  "scroll",
  "drag",
  "perform_secondary_action",
  "perform_actions",
  "wait_for",
  "window_action",
  "read_text",
  "clipboard",
];

const READ_ONLY_TOOLS = ["list_apps", "get_app_state", "find_element", "wait_for", "read_text"];

const cli = process.argv[2];
if (!cli) {
  console.error("Usage: node scripts/check-installed.mjs <installed dist/cli.mjs>");
  process.exit(2);
}

let expectedVersion;
for (const pkgPath of [
  resolve(dirname(resolve(cli)), "..", "package.json"),
  resolve(dirname(fileURLToPath(import.meta.url)), "..", "package.json"),
]) {
  if (!existsSync(pkgPath)) continue;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof parsed.version === "string" && parsed.version) {
      expectedVersion = parsed.version;
      break;
    }
  } catch {
    // Try next candidate.
  }
}

const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], stderr: "pipe" });
const client = new Client({ name: "open-cu-install-check", version: "0.0.0" });
const problems = [];

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const result = await client.callTool({ name: "list_apps", arguments: {} });
  const text = result.content.find((part) => part.type === "text")?.text ?? "";
  const server = client.getServerVersion();

  console.log(`server: ${server?.name} ${server?.version}`);
  console.log(`tools (${tools.length}): ${tools.map((tool) => tool.name).join(", ")}`);
  console.log(`list_apps: ${result.isError ? "error" : "ok"}, ${Math.max(0, text.split("\n").length - 1)} app line(s)`);

  if (expectedVersion && server?.version !== expectedVersion) {
    problems.push(`server version ${server?.version} differs from package.json ${expectedVersion}`);
  }
  if (tools.length < 16) {
    problems.push(`expected at least 16 tools, got ${tools.length}`);
  }
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const name of EXPECTED_TOOLS) {
    if (!byName.has(name)) problems.push(`missing expected tool ${name}`);
  }
  for (const name of READ_ONLY_TOOLS) {
    const tool = byName.get(name);
    if (tool && tool.annotations?.readOnlyHint !== true) {
      problems.push(`tool ${name} should have annotations.readOnlyHint === true`);
    }
  }
  if (result.isError) {
    problems.push(`list_apps failed: ${text}`);
  }
} finally {
  await client.close().catch(() => undefined);
}

if (problems.length) {
  console.error(`check-installed: ${problems.length} problem(s)\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
