# Compatibility record

What has actually been exercised, on which versions, and what has not. Update this when a
host, runtime or install path changes.

## Installation from GitHub (11 October 2026)

All checks ran on Windows 11 Pro 10.0.26200 (x64) with Node 24.19.0 and npm 11.17.0,
installing from `github.com/ossianravn/open-computer-use`. Each client used an isolated
profile, so the user's own configuration was not touched:

| Client | Profile isolation |
|---|---|
| Claude Code | `CLAUDE_CONFIG_DIR` |
| Codex | `CODEX_HOME` |
| OpenCode | `XDG_*` folders and its own service port (4199) |
| npx and npm | a private cache and prefix |

After installing, `scripts/check-installed.mjs` connected to the **installed** copy over
MCP stdio and ran the read-only `list_apps` against the live helper.

| Route | Version | Commands | Result |
|---|---|---|---|
| Claude Code | 2.1.288 | `claude plugin marketplace add ossianravn/open-computer-use`, `claude plugin install open-cu@open-cu` | Installed (user scope). `claude mcp list` showed `plugin:open-cu:open-cu … Connected`. `claude plugin details` found skill `open-cu` and MCP server `open-cu`. Installed-server check passed. |
| Codex CLI | 0.160.0 | `codex plugin marketplace add ossianravn/open-computer-use`, `codex plugin add open-cu@open-cu` | Installed and enabled. `codex mcp list` showed `open-cu` with `PLUGIN_ROOT` resolved. The skill file is present in the installed plugin. Installed-server check passed. |
| OpenCode | 2.0.18 | `opencode plugin add github:ossianravn/open-computer-use`, then `opencode service restart` | Added to the profile's `opencode.json`. Plugins load only after the background service restarts. Then `opencode mcp list` showed `✓ open-cu connected`, and the server's skill list contains `open-cu`. Installed-server check passed. |
| npx (any MCP client) | npm 11.17.0 | `npx --yes github:ossianravn/open-computer-use doctor` | Fetched and ran in about 11 s with a cold cache. Installed-server check passed. |
| npm global | npm 11.17.0 | `npm install -g github:ossianravn/open-computer-use` | `open-cu` command installed (7.6 s); `--help` and `approval` ran. |

Manifests: `claude plugin validate` passed for `.claude-plugin/marketplace.json`, both
default and `--strict`. For `.claude-plugin/plugin.json` it passed, with one expected
`--strict` warning that the contributor `CLAUDE.md` is not loaded as plugin context.

## Antigravity and Gemini CLI (10 December 2026)

Same machine. Manifest formats checked against antigravity.google/docs/build-plugins
and geminicli.com/docs/extensions/reference on this date.

| Route | Version | Commands | Result |
|---|---|---|---|
| Antigravity CLI | `agy` 1.5.27 | `agy plugin validate .`; `agy plugin install <clean copy>` and `agy plugin install https://github.com/ossianravn/open-computer-use`, each with `USERPROFILE`/`HOME` set to a temp folder | Loads from `.antigravity-plugin/plugin.json` + `mcp_config.json`; `agy plugin list` shows `open-cu (enabled, 0.2.2)`, 1 skill, 1 MCP server. Installed-server check passed. `validate --strict` reports only the three expected warnings for other hosts' files (`AGENTS.md`, `mcp.json`, root `plugin.json`). |
| Gemini CLI | not installed | — | Not exercised live. `gemini-extension.json` follows the documented format (`${extensionPath}${/}dist${/}cli.mjs`; the extension's `skills/` folder is discovered by Gemini CLI). |

Found on the way: before `mcp_config.json` existed, `agy plugin install` counted
`mcp.json`, yet `agy plugin validate` reported no runtime MCP server because Antigravity
reads `mcp.json` only behind its `enable-agent-plugins-spec` flag. Adding `mcp_config.json`
resolved this.

## Platform & runtime upgrade (20 December 2026)

Windows 11 host (`ocu-win.exe` v0.2.2, protocol v2, Node 24.19.0, Rust 1.90.0):

- **Native Windows helper (`ocu-win.exe`):** rebuilt with Rust `cargo build --release` (0 warnings) and
  verified via **18/18** Rust unit tests (`cargo test --manifest-path native/windows/Cargo.toml`)
  and live `ping` provenance (`version: "0.2.2"`, `protocolVersion: 2`, deterministic
  FNV-1a `sourceHash` from `build.rs`, all 8 protocol v2 capabilities: `delivery_status`,
  `operation_registry`, `scoped_snapshot`, `screenshot_region`, `physical_input_mutex`,
  `process_start_time`, `window_action`, `clipboard`).
- **Node MCP server & CLI (16 tools):** upgraded with `ExecutionQueue`, `OperationContext`,
  `TraceRecorder`, deterministic `wait_for`, `window_action`, `read_text`, `clipboard`,
  structured `selector` targeting, `structuredContent` receipts, calibrated MCP
  `ToolAnnotations`, prompt-injection boundary fencing (`<untrusted_ui_content>`),
  **Gemini Decision 2** (`gemini-decision-2` default + optional multimodal `gemini.visual`),
  `ProviderHealth` circuit breaker, `FallbackDecisionClient`, `doctor --json`, and
  `open-cu bench`.
- **Verification & live benchmark:**
  - `npm run check` (`tsc --noEmit`): passed (0 errors).
  - `npm test`: **100/100** unit & real-MCP contract tests passed.
  - `OCU_E2E_GEMINI=1 npm run test:e2e`: **10/10** live Windows WinForms E2E tests passed (including live `gemini-decision-2` paraphrased target resolution, destructive guard, structured selectors, `wait_for`, `read_text`, `window_action`, failed-batch `isError`+`structuredContent`, and live `expect` verdict; plus live multimodal image+text `gemini-decision-2` verification in 366 ms with 0 output tokens).
  - `node scripts/bench.mjs` (live Windows WinForms fixture, 3 runs, `settleMs: 200`): 4-field + submit smart batch **278 ms p50** (1 snapshot, 8 helper calls, 0 provider calls); 5 separate clicks **1,173 ms p50** (5 snapshots, 20 helper calls); `wait_for text_contains` (immediate) **22 ms p50** (1 snapshot, 2 helper calls).
  - `node scripts/check-installed.mjs dist/cli.mjs`: passed (16 tools, calibrated annotations, `list_apps` ok).
- **Release validation (`scripts/validate.mjs` & `scripts/check-installed.mjs`):** now
  verifies `native/windows/Cargo.toml` version sync, `Cargo.toml`/`build.rs` freshness,
  `.claude-plugin/plugin.json` `mcpServers`, live host helper `ping` version + protocol v2
  + `sourceHash`, 16-tool surface, and read-only annotations. `OCU_MAC_REBUILD_PENDING=1`
  allows only `ocu-mac` binary staleness on non-Mac hosts and never suppresses version
  mismatches in `main.swift`.

### WSL2 support

`src/platform.ts` detects WSL2 (`WSL_DISTRO_NAME`, `WSL_INTEROP`, or `/proc/version`
matching `microsoft`) and selects `WslWindowsPlatform`:

- Executes the shipped Windows helper (`native/windows/bin/ocu-win.exe`), `powershell.exe`,
  and `explorer.exe` across WSL Windows interop with `cwd: "/mnt/c"` and canonical
  `/mnt/c/Windows/...` fallbacks.
- Forwards all `OCU_*` environment variables via `WSLENV`.
- Checks `/proc/sys/fs/binfmt_misc/WSLInterop` and executable permissions up front,
  returning actionable `wsl_interop_disabled` / `helper_not_executable` errors if misconfigured.
- WSL detection, `WSLENV` forwarding, and command resolution are unit-tested; live WSL2
  distro E2E execution has not yet been recorded on a WSL2 host.

## v0.3.0 release update (21 December 2026)

- **Windows Set-of-Mark screenshot renderer (`ocu-win.exe` v0.3.0):** added native
  post-resize Set-of-Mark rendering (`screenshot_annotate` capability) in `capture.rs`
  with role-colored 2 px bounding boxes, built-in 5×7 bitmap digits at 2× scale, and
  badge overlap avoidance (zero new crate dependencies). Exposed via
  `get_app_state(annotate: true)` and `open-cu state <app> --annotate`, returning
  `annotatedCount` in text and `structuredContent.observation.annotatedCount` (degrading
  cleanly on helpers without `screenshot_annotate`).
- **macOS Swift protocol v2 parity & 5 bug fixes (`native/macos/Sources/`, pending Mac
  contributor rebuild):** upgraded Swift sources to `0.3.0` protocol v2 parity
  (`AXUIElementCopyMultipleAttributeValues` batching, bounded `AXChildren`, cached AX app
  contexts, 16-worker `OperationRegistry`, `flock()` physical-input mutex, `UCKeyTranslate`
  semantic shortcuts, `windowAction`, `clipboardGet`/`clipboardSet`, `region` crop +
  Set-of-Mark `Capture.swift`) and fixed 5 audited bugs (non-finite JSON sanitization +
  encode-error fallback, redundant child `AXRole` IPC, reusable `Overlay.swift` `NSPanel`s
  + `OCU_OVERLAY_CAPTURE`, thread-safe CoreGraphics display metrics replacing
  off-main-thread `NSScreen.screens`, and best-effort `restoreCursor` + virtual Return/Tab
  keycodes). Universal `ocu-mac` binary rebuild (`npm run build:native`) and live E2E
  verification remain pending on a macOS 14+ contributor host.
- **Expanded benchmark scorecard (`open-cu bench --compare`):** added `version` +
  `gitCommit` scorecard headers, `--compare <baseline.json>` regression delta columns,
  mock Set-of-Mark and `window_action`/`read_text`/`clipboard` scenarios, and paired plain
  vs. Set-of-Mark live screenshot overhead scenarios.
- **Packaging & documentation:** bumped manifests, `package.json`, `package-lock.json`,
  and native helpers to `0.3.0`; documented `@ossianravn/open-cu` on npm alongside GitHub
  plugin installs; fixed `clipboard` tool docs to `action: "read" | "write"`; updated
  `tests/unit/validate.test.ts` live helper ping check to read the version dynamically
  from `package.json`.

- **Verification & live benchmark (Windows 11 x64, `ocu-win.exe` v0.3.0, protocol v2, `sourceHash: "7a1c003bbd24e458"`, 9 capabilities including `screenshot_annotate`, Node 24.19.0, Rust 1.90.0):**
  - `npm run check` (`tsc --noEmit`): passed (0 errors).
  - `npm test`: **102/102** TypeScript unit & real-MCP contract tests passed (including Set-of-Mark annotations, region/tree scoping, legacy fallback, and dynamic live Windows helper ping).
  - `cargo test --manifest-path native/windows/Cargo.toml`: **22/22** Rust unit tests passed (0 warnings, including 4 Set-of-Mark bitmap/outline/overlap tests).
  - `OCU_E2E_GEMINI=1 npm run test:e2e`: **11/11** live Windows WinForms E2E tests passed (9 macOS cases skipped on Windows), including live `get_app_state(annotate: true)` Set-of-Mark verification (`128 ms`) and live `gemini-decision-2` `expect` verdict (`462 ms`).
  - `OCU_MAC_REBUILD_PENDING=1 npm run validate`: passed (manifests, skill frontmatter, JS bundle, and live `ocu-win.exe` v0.3.0 `ping` + FNV-1a `sourceHash` verified; expected warning for pending macOS universal binary rebuild).
  - `npm pack` (`@ossianravn/open-cu@0.3.0`, 1.3 MB tarball / 3.9 MB unpacked / 25 files) unpacked into a clean temp folder + `node scripts/check-installed.mjs`: passed (`open-cu 0.3.0`, 16 tools, calibrated annotations, `list_apps` ok, `doctor --json` verified). `agy plugin validate .` and `claude plugin validate .claude-plugin/marketplace.json` passed.
  - **Published npm registry check (`@ossianravn/open-cu@0.3.0`, `latest`, commit `2287a27`, shasum `4d57e433...`):** cold `npm install --prefix <tmp>` with a fresh cache completed in **1.56 s**; running `doctor --json` and `scripts/check-installed.mjs` directly against the downloaded registry copy verified `ocu-win.exe` v0.3.0 (`sourceHash: "7a1c003bbd24e458"`, 9 capabilities), `open-cu 0.3.0`, 16 tools, calibrated annotations, and live `list_apps`.
  - `node scripts/bench.mjs --runs 3` (live Windows WinForms fixture, `settleMs: 200`):
    - `live: get_app_state screenshot (plain)`: **135 ms p50** (1 snapshot, 3 helper calls, 37,954 bytes).
    - `live: get_app_state screenshot (Set-of-Mark annotate)`: **133 ms p50** (1 snapshot, 3 helper calls, 65,703 bytes — negligible latency overhead).
    - `live: smart batch form fill (4 fields + submit)`: **420 ms p50** (1 snapshot, 8 helper calls, 0 provider calls).
    - `live: 5 separate clicks (index, diff)`: **1,543 ms p50** (5 snapshots, 20 helper calls).
    - `live: 5-click batch (structured selector)`: **1,178 ms p50** (5 snapshots, 12 helper calls, 0 provider calls).
    - `live: wait_for text_contains (immediate)`: **97 ms p50** (1 snapshot, 2 helper calls).
  - `node scripts/bench.mjs --mock --runs 3` (`settleMs: 20`): 9/9 scenarios passed (`10-field smart batch` **32 ms p50**, 1 snapshot vs. `10 separate clicks` **317 ms p50**, 10 snapshots; `Set-of-Mark annotated screenshot (mock)` **5 ms p50**).

## macOS port (20 October 2026 — protocol v2 rebuild pending)

Host: macOS 26.6 (25G72), Apple silicon, Node 24.15.0. The shipped `native/macos/bin/ocu-mac`
targets macOS 14+ as an ad-hoc-signed universal `arm64`/`x86_64` executable (`lipo -archs`
and `codesign --verify` passed).

In that macOS verification run:

- `npm run check`, unit tests, `npm run validate`, and 9 live AppKit fixture E2E cases
  passed (window discovery, installed-app launch, AX form actions and batches, Unicode
  typing, Command shortcuts, stable indices, stale snapshots, secondary text reads,
  helper-restart identities, screenshots, coordinates, physical clicking/dragging, resize
  rejection, scrolling, sheet controls, overlay, and foreign Esc guard latch).
- Fresh tarball packaging (`npm pack`) + `scripts/check-installed.mjs` passed against the
  installed CLI, and a restricted-permission run verified explicit Accessibility and Screen
  Recording errors.

**Pending on a Mac host:** the committed `native/macos/bin/ocu-mac` binary (`ce07762`,
20 October 2026) predates the 8 November Swift commit (`ec66b4a`) and currently
implements protocol v1. Rebuilding the macOS universal binary on a Mac
host (and bringing `ocu-mac` to protocol v2 parity for `windowAction`, `clipboard*`,
`operationStatus`, scoped `snapshot`, and `region` capture, plus AX attribute batching)
is pending access to a macOS build machine. On Windows/Linux, Swift edits can be validated with
`OCU_MAC_REBUILD_PENDING=1 npm run validate`, which warns about the pending macOS rebuild
without skipping version checks.

## Not yet exercised

- **WSL2 live distro E2E:** unit-tested on Windows; full end-to-end execution inside a live
  WSL2 distro is pending.
- **macOS protocol v2 rebuild & Intel / macOS 14 live hosts:** universal binary rebuild on
  macOS is pending; Intel and macOS 14 remain build targets rather than live-tested hosts.
- **Antigravity in a live conversation:** CLI install and installed-server MCP checks
  passed; live App/IDE conversation screens have not been clicked through.
- **Gemini CLI live install:** manifest validated against documented schema; not installed
  and run live yet.
- **Codex desktop & Claude Desktop GUIs:** CLI paths (which share user-scope installs)
  passed; desktop GUI plugin browsers have not been clicked through.
- **Approval dialog in real clients:** Claude Code 2.1.288 and OpenCode 2.0.18 advertise
  MCP elicitation; the dialog flow itself was exercised with an SDK test client. Observed
  14 October 2026: Claude Code 2.1.299 in Claude Desktop cancelled elicitation prompts
  unseen—since v0.2.1 approval defaults to `all` and dismissed prompts are never treated
  as denials.
- **Native Linux desktop:** the server starts, but desktop tools report `unsupported_platform`
  (no Linux AT-SPI helper yet). WSL2 is supported via the Windows helper.
- **Code signing / notarization:** `ocu-win.exe` is unsigned and `ocu-mac` is ad-hoc
  signed (not Developer ID signed or notarized).

## Live desktop functional evidence (Windows 11)

- **WinForms fixture E2E (`npm run test:e2e`):** drives the isolated WinForms fixture over
  a real MCP client (approval flow, form filling, batches, Shift/AltGr/accented/emoji
  typing, stable indices, coordinate guards, ambiguity handling, and optional Jev checks).
- **Live apps:**
  - Windows Calculator (UWP, Danish UI) with English targets.
  - Windows 11 Notepad (WinUI): typing, saving, and save-format dialog.
  - Chrome with a throwaway profile on Wikipedia: snapshots, inline links, scrolling, and
    target resolution.
- **Overlay** (3455×2040 monitor at 250% scaling): renders glow + label, click-through
  hit-test lands on app beneath, hidden from `list_apps`, fades out after idle, and
  excluded from screenshots by default.
