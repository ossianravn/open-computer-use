import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
// @ts-ignore JS adapter module
import { parseFrontmatterField } from "../../opencode/index.mjs";

type Fixture = {
  root: string;
  write: (name: string, text: string) => void;
  git: (...args: string[]) => void;
  validate: (env?: NodeJS.ProcessEnv) => ReturnType<typeof spawnSync>;
  cleanup: () => void;
};

function createFixture(version = "0.2.2"): Fixture {
  const root = mkdtempSync(join(tmpdir(), "ocu-validate-"));
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const validate = (env?: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, [join(root, "scripts/validate.mjs")], {
      encoding: "utf8",
      env: { ...process.env, OCU_SKIP_HELPER_PING: "1", OCU_MAC_REBUILD_PENDING: "", ...env },
    });
  const old = new Date("2020-01-01");
  const newer = new Date("2020-01-02");

  for (const file of ["package.json", "plugin.json", ".antigravity-plugin/plugin.json"]) {
    write(file, JSON.stringify({ name: "open-cu", version }));
  }
  write(
    ".claude-plugin/plugin.json",
    JSON.stringify({
      name: "open-cu",
      version,
      mcpServers: { "open-cu": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs", "mcp"] } },
    }),
  );
  for (const file of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
    write(file, JSON.stringify({ plugins: [{ name: "open-cu" }] }));
  }
  write("mcp.json", JSON.stringify({ mcpServers: { "open-cu": { command: "node", args: ["${PLUGIN_ROOT}/dist/cli.mjs", "mcp"] } } }));
  write("mcp_config.json", JSON.stringify({ mcpServers: { "open-cu": { command: "node", args: ["${PLUGIN_ROOT}/dist/cli.mjs", "mcp"] } } }));
  write(
    "gemini-extension.json",
    JSON.stringify({ name: "open-cu", version, mcpServers: { "open-cu": { command: "node", args: ["${extensionPath}${/}dist${/}cli.mjs", "mcp"] } } }),
  );
  write("skills/open-cu/SKILL.md", "---\nname: open-cu\ndescription: This test fixture has a sufficiently long skill description.\n---\n");
  write("src/server.ts", `export const VERSION = "${version}";`);
  write("native/windows/Cargo.toml", `[package]\nname = "ocu-win"\nversion = "${version}"\nedition = "2024"\n`);
  write("native/windows/build.rs", "fn main() {}\n");
  write("native/windows/src/main.rs", "// fixture source\n");
  write("native/macos/Sources/main.swift", `let ping = ["version": "${version}"]`);
  for (const file of ["dist/cli.mjs", "native/windows/bin/ocu-win.exe", "native/macos/bin/ocu-mac"]) {
    write(file, "fixture artifact");
    utimesSync(join(root, file), old, old);
  }
  for (const file of [
    "src/server.ts",
    "native/windows/Cargo.toml",
    "native/windows/build.rs",
    "native/windows/src/main.rs",
    "native/macos/Sources/main.swift",
  ]) {
    utimesSync(join(root, file), newer, newer);
  }
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(import.meta.dirname, "../../scripts/validate.mjs"), join(root, "scripts/validate.mjs"));
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");

  return {
    root,
    write,
    git,
    validate,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("artifact validation accepts clean checkouts but rejects changed sources until rebuilt", () => {
  const fixture = createFixture("0.2.2");
  try {
    assert.equal(fixture.validate().status, 0, "checkout order must not invalidate committed artifacts");
    fixture.write("native/windows/src/main.rs", "// changed source\n");
    assert.equal(fixture.validate().status, 1, "dirty source needs a rebuild");
    fixture.git("add", ".");
    fixture.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "source without artifact");
    assert.equal(fixture.validate().status, 1, "a later source-only commit must also fail");
    fixture.write("native/windows/bin/ocu-win.exe", "rebuilt artifact");
    assert.equal(fixture.validate().status, 0, "a fresh rebuild satisfies the check");
    fixture.write("native/windows/build.rs", "fn main() { /* changed */ }\n");
    assert.equal(fixture.validate().status, 1, "dirty build.rs needs a Windows rebuild");
    fixture.write("native/windows/bin/ocu-win.exe", "rebuilt artifact 2");
    assert.equal(fixture.validate().status, 0, "rebuilding after build.rs change satisfies the check");
    fixture.write("native/macos/Sources/new.swift", "// new untracked source\n");
    assert.equal(fixture.validate().status, 1, "untracked sources need a rebuild too");
  } finally {
    fixture.cleanup();
  }
});

test("validation rejects Cargo.toml version mismatch and bad .claude-plugin mcpServers", () => {
  const fixture = createFixture("0.2.2");
  try {
    fixture.write("native/windows/Cargo.toml", '[package]\nname = "ocu-win"\nversion = "0.1.0"\nedition = "2024"\n');
    fixture.write("native/windows/bin/ocu-win.exe", "rebuilt artifact");
    const cargoRes = fixture.validate();
    assert.equal(cargoRes.status, 1, "Cargo.toml version mismatch must fail");
    assert.match(String(cargoRes.stderr), /Cargo\.toml version 0\.1\.0 differs from package\.json 0\.2\.2/);

    fixture.write("native/windows/Cargo.toml", '[package]\nname = "ocu-win"\nversion = "0.2.2"\nedition = "2024"\n');
    fixture.write("native/windows/bin/ocu-win.exe", "rebuilt artifact 2");
    assert.equal(fixture.validate().status, 0);

    fixture.write(".claude-plugin/plugin.json", JSON.stringify({ name: "open-cu", version: "0.2.2" }));
    const claudeRes = fixture.validate();
    assert.equal(claudeRes.status, 1, "missing .claude-plugin mcpServers must fail");
    assert.match(String(claudeRes.stderr), /\.claude-plugin\/plugin\.json/);
  } finally {
    fixture.cleanup();
  }
});

test("OCU_MAC_REBUILD_PENDING=1 allows stale ocu-mac binary on non-macOS but still rejects main.swift version mismatch", () => {
  const fixture = createFixture("0.2.2");
  try {
    // Stale macOS binary with matching version is allowed when OCU_MAC_REBUILD_PENDING=1 on non-darwin.
    fixture.write("native/macos/Sources/main.swift", 'let ping = ["version": "0.2.2"] // edited\n');
    const staleRes = fixture.validate({ OCU_MAC_REBUILD_PENDING: "1" });
    if (process.platform !== "darwin") {
      assert.equal(staleRes.status, 0, "OCU_MAC_REBUILD_PENDING=1 should allow stale ocu-mac binary on non-macOS");
      assert.match(String(staleRes.stderr), /pending macOS rebuild/);
    }

    // Version mismatch in main.swift MUST fail even when OCU_MAC_REBUILD_PENDING=1.
    fixture.write("native/macos/Sources/main.swift", 'let ping = ["version": "0.2.1"]\n');
    const mismatchRes = fixture.validate({ OCU_MAC_REBUILD_PENDING: "1" });
    assert.equal(mismatchRes.status, 1, "OCU_MAC_REBUILD_PENDING=1 must NEVER swallow main.swift version mismatch");
    assert.match(String(mismatchRes.stderr), /main\.swift version 0\.2\.1 differs from package\.json 0\.2\.2/);
  } finally {
    fixture.cleanup();
  }
});

test("live Windows helper ping verifies version, protocolVersion >= 2, and FNV-1a sourceHash", { skip: process.platform !== "win32" }, () => {
  const repoRoot = join(import.meta.dirname, "../..");
  const repoVersion = (JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string }).version;
  const fixture = createFixture(repoVersion);
  try {
    // Copy the real Windows sources and rebuilt binary so live ping + FNV-1a sourceHash match end-to-end.
    copyFileSync(join(repoRoot, "native/windows/Cargo.toml"), join(fixture.root, "native/windows/Cargo.toml"));
    copyFileSync(join(repoRoot, "native/windows/build.rs"), join(fixture.root, "native/windows/build.rs"));
    for (const file of readdirSync(join(repoRoot, "native/windows/src"))) {
      if (file.endsWith(".rs")) {
        copyFileSync(join(repoRoot, "native/windows/src", file), join(fixture.root, "native/windows/src", file));
      }
    }
    copyFileSync(join(repoRoot, "native/windows/bin/ocu-win.exe"), join(fixture.root, "native/windows/bin/ocu-win.exe"));
    const now = new Date();
    utimesSync(join(fixture.root, "native/windows/bin/ocu-win.exe"), now, now);

    const passRes = fixture.validate({ OCU_SKIP_HELPER_PING: "0" });
    assert.equal(passRes.status, 0, `live helper ping should pass: ${String(passRes.stderr)}`);

    // Mutate a Rust source file and touch binary timestamp: sourceHash check MUST catch the stale binary!
    fixture.write("native/windows/src/main.rs", "// tampered source\n");
    const future = new Date(Date.now() + 5_000);
    utimesSync(join(fixture.root, "native/windows/bin/ocu-win.exe"), future, future);
    const hashRes = fixture.validate({ OCU_SKIP_HELPER_PING: "0" });
    assert.equal(hashRes.status, 1, "sourceHash mismatch must fail live ping validation");
    assert.match(String(hashRes.stderr), /ping sourceHash .* differs from Windows sources/);
  } finally {
    fixture.cleanup();
  }
});

test("opencode adapter parses plain, quoted, folded, and literal YAML frontmatter descriptions", () => {
  assert.equal(
    parseFrontmatterField("---\nname: open-cu\ndescription: Plain description text.\n---\n# Body", "description"),
    "Plain description text.",
  );
  assert.equal(
    parseFrontmatterField('---\nname: open-cu\ndescription: "Double \\"quoted\\" text."\n---\n', "description"),
    'Double "quoted" text.',
  );
  assert.equal(
    parseFrontmatterField("---\nname: open-cu\ndescription: 'Single ''quoted'' text.'\n---\n", "description"),
    "Single 'quoted' text.",
  );
  assert.equal(
    parseFrontmatterField("---\nname: open-cu\ndescription: >-\n  Folded line one\n  and line two.\n---\n", "description"),
    "Folded line one and line two.",
  );
  assert.equal(
    parseFrontmatterField("---\nname: open-cu\ndescription: |\n  Literal one\n  Literal two\n---\n", "description"),
    "Literal one\nLiteral two",
  );
  assert.equal(
    parseFrontmatterField("---\nname: open-cu\ndescription:\n  Indented continuation\n  across lines.\n---\n", "description"),
    "Indented continuation across lines.",
  );
});
