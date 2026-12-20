// Release consistency checks: manifests parse and agree, the skill is well formed,
// the shipped artifacts (bundle and helpers) exist and are newer than their sources,
// and the host helper answers a live protocol ping with matching version & provenance.
// Run: npm run validate
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const problems = [];
const read = (path) => readFileSync(join(root, path), "utf8");
const readOptional = (path) => (existsSync(join(root, path)) ? read(path) : undefined);
const json = (path) => {
  try {
    return JSON.parse(read(path));
  } catch (error) {
    problems.push(`${path}: ${error.message}`);
    return {};
  }
};

const parseCargoPackageVersion = (toml) => {
  let inPackage = false;
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inPackage = line === "[package]";
      continue;
    }
    if (inPackage) {
      const match = line.match(/^version\s*=\s*"([^"]+)"/);
      if (match) return match[1];
    }
  }
  return undefined;
};

const parseFrontmatterValue = (front, key) => {
  const lines = front.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(new RegExp(`^${key}:\\s*(.*)$`));
    if (!match) continue;
    const raw = match[1].trim();
    if (/^[>|][0-9]*[-+]?$/.test(raw)) {
      const folded = raw.startsWith(">");
      const block = [];
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (line.trim() === "") block.push("");
        else if (/^\s+/.test(line)) block.push(line);
        else break;
      }
      const indents = block.filter((l) => l.trim() !== "").map((l) => l.match(/^(\s+)/)?.[1].length ?? 0);
      const minIndent = indents.length ? Math.min(...indents) : 0;
      const stripped = block.map((l) => (l.trim() === "" ? "" : l.slice(minIndent)));
      if (!folded) return stripped.join("\n").trim();
      const paragraphs = [];
      let current = [];
      for (const line of stripped) {
        if (line === "") {
          if (current.length) paragraphs.push(current.join(" "));
          current = [];
        } else {
          current.push(line.trim());
        }
      }
      if (current.length) paragraphs.push(current.join(" "));
      return paragraphs.join("\n\n").trim();
    }
    const parts = [raw];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (/^\s+\S/.test(line)) parts.push(line.trim());
      else break;
    }
    let value = parts.filter(Boolean).join(" ").trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      try {
        value = JSON.parse(value);
      } catch {
        value = value.slice(1, -1).replace(/\\(["\\])/g, "$1");
      }
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1).replace(/''/g, "'");
    }
    return value.trim();
  }
  return "";
};

const pkg = json("package.json");
const portable = json("plugin.json");
const claude = json(".claude-plugin/plugin.json");
const claudeMarket = json(".claude-plugin/marketplace.json");
const codexMarket = json(".agents/plugins/marketplace.json");
const mcp = json("mcp.json");
const antigravity = json(".antigravity-plugin/plugin.json");
const antigravityMcp = json("mcp_config.json");
const gemini = json("gemini-extension.json");
const serverVersion = readOptional("src/server.ts")?.match(/export const VERSION = "([^"]+)"/)?.[1];
const cargoToml = readOptional("native/windows/Cargo.toml");
const cargoVersion = cargoToml !== undefined ? parseCargoPackageVersion(cargoToml) : undefined;
const macSource = readOptional("native/macos/Sources/main.swift") ?? "";
const macVersion = macSource.match(/"version":\s*"([^"]+)"/)?.[1];

for (const [label, version] of [
  ["plugin.json", portable.version],
  [".claude-plugin/plugin.json", claude.version],
  [".antigravity-plugin/plugin.json", antigravity.version],
  ["gemini-extension.json", gemini.version],
  ["src/server.ts VERSION", serverVersion],
  ["native/windows/Cargo.toml", cargoVersion],
  ["native/macos/Sources/main.swift", macVersion],
]) {
  if (version !== pkg.version) problems.push(`${label} version ${version} differs from package.json ${pkg.version}`);
}
for (const [label, name] of [
  ["plugin.json", portable.name],
  [".claude-plugin/plugin.json", claude.name],
  [".antigravity-plugin/plugin.json", antigravity.name],
  ["gemini-extension.json", gemini.name],
  [".claude-plugin/marketplace.json plugin", claudeMarket.plugins?.[0]?.name],
  [".agents/plugins/marketplace.json plugin", codexMarket.plugins?.[0]?.name],
]) {
  if (name !== "open-cu") problems.push(`${label} name is ${name}, expected open-cu`);
}
if (!mcp.mcpServers?.["open-cu"]?.args?.[0]?.startsWith("${PLUGIN_ROOT}/")) problems.push("mcp.json must start open-cu from ${PLUGIN_ROOT}");
const claudeServer = claude.mcpServers?.["open-cu"];
if (
  claudeServer?.command !== "node" ||
  claudeServer?.args?.[0] !== "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" ||
  claudeServer?.args?.[1] !== "mcp"
) {
  problems.push('.claude-plugin/plugin.json must start open-cu with node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" mcp');
}
// Antigravity reads mcp_config.json (it ignores mcp.json); Gemini CLI reads gemini-extension.json.
if (antigravityMcp.mcpServers?.["open-cu"]?.args?.[0] !== "${PLUGIN_ROOT}/dist/cli.mjs") problems.push("mcp_config.json must start open-cu from ${PLUGIN_ROOT}/dist/cli.mjs");
if (gemini.mcpServers?.["open-cu"]?.args?.[0] !== "${extensionPath}${/}dist${/}cli.mjs") problems.push("gemini-extension.json must start open-cu from ${extensionPath}${/}dist${/}cli.mjs");

const skillPath = "skills/open-cu/SKILL.md";
const skill = readOptional(skillPath) ?? "";
const front = skill.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
if (parseFrontmatterValue(front, "name") !== "open-cu") problems.push(`${skillPath}: frontmatter name must be open-cu`);
if (parseFrontmatterValue(front, "description").length < 40) problems.push(`${skillPath}: frontmatter needs a description`);

const newest = (dir, pattern, extraFiles = []) => {
  let latest = 0;
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (pattern.test(entry.name)) latest = Math.max(latest, statSync(full).mtimeMs);
    }
  };
  walk(join(root, dir));
  for (const file of extraFiles) {
    const full = join(root, file);
    if (existsSync(full)) latest = Math.max(latest, statSync(full).mtimeMs);
  }
  return latest;
};
// A fresh clone writes files in checkout order, not build order. Accept a clean
// committed artifact only if its last commit also contains the latest sources.
// Dirty/untracked sources still require a rebuild; no cross-compilation is needed
// merely to validate the other platform's unchanged, committed binary.
const committedTogether = (path, sourcePaths) => {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    if (git("status", "--porcelain", "--untracked-files=all", "--", path, ...sourcePaths)) return false;
    const artifactCommit = git("log", "-1", "--format=%H", "--", path);
    if (!artifactCommit) return false;
    git("diff", "--quiet", artifactCommit, "HEAD", "--", ...sourcePaths);
    return true;
  } catch { return false; }
};
const artifact = (path, sourceDir, pattern, rebuild, extraFiles = []) => {
  const full = join(root, path);
  if (!existsSync(full)) return problems.push(`${path} is missing; run ${rebuild}`);
  const trackedSources = [sourceDir, ...extraFiles];
  if (statSync(full).mtimeMs < newest(sourceDir, pattern, extraFiles) && !committedTogether(path, trackedSources)) {
    problems.push(`${path} is older than ${trackedSources.join(", ")}; run ${rebuild}`);
  }
};

artifact("dist/cli.mjs", "src", /\.ts$/, "npm run build:js");
artifact("native/windows/bin/ocu-win.exe", "native/windows/src", /\.rs$/, "npm run build:native", [
  "native/windows/Cargo.toml",
  "native/windows/build.rs",
]);

// OCU_MAC_REBUILD_PENDING=1 lets a non-Mac host commit Swift source changes; only the
// stale macOS binary is downgraded to a warning (never a main.swift version mismatch).
const macPending = process.platform !== "darwin" && process.env.OCU_MAC_REBUILD_PENDING === "1";
const beforeMacArtifact = problems.length;
artifact("native/macos/bin/ocu-mac", "native/macos/Sources", /\.swift$/, "npm run build:native on macOS");
if (macPending && problems.length > beforeMacArtifact) {
  for (const problem of problems.splice(beforeMacArtifact)) console.warn(`validate: pending macOS rebuild: ${problem}`);
}

// Compute the deterministic 64-bit FNV-1a hash identically to native/windows/build.rs.
const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV_PRIME = 0x00000100000001b3n;
const U64_MASK = 0xffffffffffffffffn;
const fnv1aUpdate = (hash, bytes) => {
  let h = hash;
  for (const byte of bytes) {
    h ^= BigInt(byte);
    h = (h * FNV_PRIME) & U64_MASK;
  }
  return h;
};
const computeWindowsSourceHash = () => {
  const winDir = join(root, "native/windows");
  const hashFile = (hash, relPath, fullPath) => {
    let h = fnv1aUpdate(hash, Buffer.from(relPath, "utf8"));
    h = fnv1aUpdate(h, [0]);
    h = fnv1aUpdate(h, readFileSync(fullPath));
    return fnv1aUpdate(h, [0xff]);
  };
  let hash = FNV_OFFSET_BASIS;
  hash = hashFile(hash, "Cargo.toml", join(winDir, "Cargo.toml"));
  const rsFiles = readdirSync(join(winDir, "src"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".rs"))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of rsFiles) {
    hash = hashFile(hash, `src/${name}`, join(winDir, "src", name));
  }
  return hash.toString(16).padStart(16, "0");
};

const pingHelper = (relPath) => {
  const full = join(root, relPath);
  if (!existsSync(full)) return;
  const run = spawnSync(full, [], {
    input: '{"id":1,"method":"ping","params":{}}\n',
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, OCU_GUARD: "0", OCU_OVERLAY: "0" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  if (run.error) {
    problems.push(`${relPath} ping failed to start: ${run.error.message}`);
    return;
  }
  const line = (run.stdout ?? "").split(/\r?\n/).find((l) => l.trim().startsWith("{"));
  if (!line) {
    const errSnippet = (run.stderr ?? "").trim().slice(0, 200);
    problems.push(`${relPath} ping returned no JSON response (status ${run.status ?? "unknown"})${errSnippet ? `: ${errSnippet}` : ""}`);
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    problems.push(`${relPath} ping returned invalid JSON: ${error.message}`);
    return;
  }
  if (parsed.error) {
    problems.push(`${relPath} ping returned error: ${parsed.error.code ?? "error"} ${parsed.error.message ?? ""}`.trim());
    return;
  }
  const result = parsed.result ?? {};
  if (result.version !== pkg.version) {
    problems.push(`${relPath} ping version ${result.version} differs from package.json ${pkg.version}`);
  }
  const expectsProtocolV2 = process.platform === "win32" || macSource.includes("protocolVersion") || result.protocolVersion !== undefined;
  if (expectsProtocolV2 && !(typeof result.protocolVersion === "number" && result.protocolVersion >= 2)) {
    problems.push(`${relPath} ping protocolVersion is ${result.protocolVersion}, expected >= 2`);
  }
  if (process.platform === "win32" && existsSync(join(root, "native/windows/build.rs"))) {
    const expectedHash = computeWindowsSourceHash();
    if (result.sourceHash !== expectedHash) {
      problems.push(`${relPath} ping sourceHash ${result.sourceHash} differs from Windows sources (${expectedHash}); run npm run build:native`);
    }
  }
};

if (process.env.OCU_SKIP_HELPER_PING !== "1") {
  if (process.platform === "win32") {
    pingHelper("native/windows/bin/ocu-win.exe");
  } else if (process.platform === "darwin" && !macPending) {
    pingHelper("native/macos/bin/ocu-mac");
  }
}

if (problems.length) {
  console.error(`validate: ${problems.length} problem(s)\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(`validate: open-cu ${pkg.version} manifests, skill and artifacts are consistent (${relative(process.cwd(), root) || "."}).`);
