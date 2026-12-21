# Configuration

open-cu reads `~/.open-cu/config.json` (or the file named by `OCU_CONFIG`). Every setting is
optional; environment variables override the file. Policy changes (`approval`,
`approvedApps`, `blockedApps`) written to disk take effect on the next call without
restarting the MCP server.

The `open-cu` CLI changes the common settings for you:

| Command | Effect |
|---|---|
| `open-cu approve <app>` | Add the app to `approvedApps` (normalizes `.exe` on Windows and WSL2). |
| `open-cu revoke <app>` | Remove it from `approvedApps`. |
| `open-cu approval [prompt\|allowlist\|all]` | Show or set `approval`. |
| `open-cu gemini setup [--model <id>] [--visual <off\|auto\|always>] [--resolution <low\|medium\|high\|ultra_high>]` | Save `GEMINI_API_KEY` to `~/.open-cu/gemini.env` (atomic write, mode `0600`), turn Gemini Decision 2 targeting on, and verify the key. |
| `open-cu gemini on [--env-file <path>] [--model <id>] [--visual <off\|auto\|always>] [--resolution <low\|medium\|high\|ultra_high>]` | Turn Gemini Decisions API on (and Jev off), optionally setting a key file, model, or visual mode. |
| `open-cu gemini off` | Turn Gemini Decisions API off. |
| `open-cu gemini status` | Show key source, active model, visual mode, and verify reachability. |
| `open-cu jev setup [--model <id>]` | Save `TYPESAFE_API_KEY` to `~/.open-cu/jev.env` and turn Jev on. |
| `open-cu jev on [--env-file <path>] [--model <id>]` | Turn Jev on (and Gemini off), optionally with another key file or model. |
| `open-cu jev off` | Turn Jev off. |
| `open-cu jev status` | Show where the TypeSafe key comes from and check it. |
| `open-cu config` | Print the config file path and effective settings. |
| `open-cu doctor [--json] [--gemini\|--jev]` | Check the helper (version, protocol v2, source hash, capabilities), input guard, permissions, overlay, approvals, targeting provider health, and last connected client. Pass `--json` for machine-readable output. |
| `open-cu state <app> [--window <id>] [--query <words>] [--screenshot <file>] [--annotate] [--offscreen] [--session <name>]` | Read a window's accessibility tree from the CLI; pass `--annotate` (implies screenshot) to draw Set-of-Mark numbered badges matching `element_index` onto the screenshot. |
| `open-cu bench [--mock] [--json] [--out <file>] [--compare <baseline.json>]` | Run the reproducible local benchmark scorecard (`--mock` for synthetic no-desktop benchmarks, `--compare` to diff latency and snapshot counts against a saved `--json` baseline). |

## Settings

```json
{
  "approval": "all",
  "approvedApps": [],
  "blockedApps": [],
  "screenshots": "auto",
  "screenshotMaxEdge": 1366,
  "maxStateLines": 600,
  "maxStateChars": 32000,
  "settleMs": 200,
  "overlay": true,
  "overlayIdleMs": 15000,
  "jev": {
    "enabled": false,
    "envFile": "C:/Users/you/.open-cu/jev.env",
    "model": "jev-latest",
    "minConfidence": 0.5,
    "minPresence": 0.5,
    "maxCandidates": 120,
    "timeoutMs": 4000,
    "destructiveThreshold": 0.8,
    "expectMetThreshold": 0.75,
    "expectNotMetThreshold": 0.25,
    "transactionBudgetMs": 8000
  },
  "gemini": {
    "enabled": false,
    "envFile": "C:/Users/you/.open-cu/gemini.env",
    "model": "gemini-decision-2",
    "minConfidence": 0.5,
    "minPresence": 0.5,
    "maxCandidates": 200,
    "timeoutMs": 5000,
    "destructiveThreshold": 0.8,
    "expectMetThreshold": 0.75,
    "expectNotMetThreshold": 0.25,
    "transactionBudgetMs": 8000,
    "visual": "off",
    "imageResolution": "medium"
  }
}
```

| Setting | Default | Meaning |
|---|---|---|
| `approval` | `all` | `all`: every app, so the agent is never stopped by a prompt (`off` is accepted as an alias). `prompt`: ask the first time each app is used via MCP elicitation. `allowlist`: only `approvedApps`. Apps in `blockedApps` are refused in every mode. |
| `approvedApps` | `[]` | Executable names approved permanently (used by `prompt` and `allowlist`). |
| `blockedApps` | `[]` | Executables or macOS bundle IDs to refuse (e.g. `"keepassxc.exe"`, `"com.apple.Passwords"`). Nothing is blocked unless listed here. |
| `screenshots` | `auto` | When `get_app_state` attaches a screenshot: `auto` (sparse trees or large canvas regions), `always`, or `never`. |
| `screenshotMaxEdge` | `1366` | Longest edge of returned screenshots, in pixels. |
| `maxStateLines` | `600` | Maximum lines in one rendered state; longer views prioritize focused and interactive elements and end with a truncation marker. |
| `maxStateChars` | `32000` | Maximum characters in one rendered state (guards token growth on dense trees; minimum `1000`). |
| `settleMs` | `200` | Wait after an action before reading the updated state. |
| `overlay` | `true` | Show the blue screen-edge glow and `"open-cu is using …"` label while the agent works. |
| `overlayIdleMs` | `15000` | Hide the overlay after this many ms without agent activity. |
| `gemini.enabled` | `false` | Resolve `target` descriptions with Google's Gemini Decisions API and check `expect`. |
| `gemini.envFile` | — | A `.env` file holding `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) and optional `GEMINI_DECISION_MODEL`. |
| `gemini.model` | `gemini-decision-2` | Gemini Decisions model ID. Defaults to `gemini-decision-2`; set `"gemini-decision-1"` (or pass `--model gemini-decision-1`) to use Decision 1. |
| `gemini.minConfidence` | `0.5` | Weaker of the forward/reverse Choice confidences needed to act. |
| `gemini.minPresence` | `0.5` | Minimum `noul` probability that the described element exists at all. |
| `gemini.maxCandidates` | `200` | Options per Choice pass (capped at 254; the API allows 255 including `none`). |
| `gemini.timeoutMs` | `5000` | Per Gemini request timeout; bounded by `transactionBudgetMs`, with one retry on retryable errors. |
| `gemini.destructiveThreshold` | `0.8` | Minimum `noul` probability to confirm a vague target intends a destructive action. |
| `gemini.expectMetThreshold` | `0.75` | Minimum `noul` probability for `expect` to report `"likely met"`. |
| `gemini.expectNotMetThreshold` | `0.25` | Maximum `noul` probability for `expect` to report `"likely NOT met"`. |
| `gemini.transactionBudgetMs` | `8000` | Shared deadline across target resolution, destructive confirmation, and `expect` checks in one tool call. |
| `gemini.visual` | `off` | Optional multimodal screenshot input for Gemini Decision 2: `off` (text-only; never sends screenshots), `auto` (attach a window screenshot on empty-diff/unclear `expect` checks and ambiguous picks), or `always` (attach a window screenshot to `expect` checks and ambiguous picks). |
| `gemini.imageResolution` | `medium` | Media resolution for Gemini Decision 2 image blocks: `low`, `medium`, `high`, or `ultra_high`. |
| `jev.enabled` | `false` | Resolve `target` descriptions with TypeSafe Jev and check `expect`. |
| `jev.envFile` | — | A `.env` file holding `TYPESAFE_API_KEY` and optional `TYPESAFE_MODEL`. |
| `jev.model` | `jev-latest` | Pin a Jev model version for stable behaviour. |
| `jev.minConfidence` | `0.5` | Weaker of the two Choice confidences needed to act. |
| `jev.minPresence` | `0.5` | Probability that the described element exists, needed to act. |
| `jev.maxCandidates` | `120` | Options per Choice pass (capped at 254). |
| `jev.timeoutMs` | `4000` | Per Jev request timeout; bounded by `transactionBudgetMs`, with one retry when budget allows. |
| `jev.destructiveThreshold` | `0.8` | Minimum `noul` probability to confirm a vague target intends a destructive action. |
| `jev.expectMetThreshold` | `0.75` | Minimum `noul` probability for `expect` to report `"likely met"`. |
| `jev.expectNotMetThreshold` | `0.25` | Maximum `noul` probability for `expect` to report `"likely NOT met"`. |
| `jev.transactionBudgetMs` | `8000` | Shared deadline across target resolution, destructive confirmation, and `expect` checks in one tool call. |

### Gemini Decision 2 vs. Decision 1 calibration notes

- **`gemini-decision-2` (default)** emits full `[0, 1]` `noul` probabilities (no
  `[0.01, 0.99]` clamping) and spread-aware `score.confidence` clustering (rather than
  single-bin maximum probability). The default thresholds (`minConfidence: 0.5`,
  `minPresence: 0.5`, `destructiveThreshold: 0.8`, `expectMetThreshold: 0.75`,
  `expectNotMetThreshold: 0.25`) work well out of the box; if you tighten `expect` or
  destructive gates on Decision 2, remember extreme values can hit exact `0.0` or `1.0`.
- **`gemini-decision-1`** remains supported via `gemini.model`, `--model gemini-decision-1`,
  `OCU_GEMINI_MODEL`, or `GEMINI_DECISION_MODEL`, without multimodal image inputs.
- **Provider failover:** `open-cu gemini on` turns Jev off (and vice versa) so normal
  setups use one provider. If you manually set both `gemini.enabled: true` and
  `jev.enabled: true` in `config.json` with valid keys for both, open-cu uses Gemini as
  primary and transparently fails over to Jev on outages, rate limits, or auth errors
  (stripping image attachments when falling over to Jev).

### Credential lookup order

**Gemini API key:**
1. `GEMINI_API_KEY`
2. `GOOGLE_API_KEY`
3. `gemini.envFile`
4. `OCU_GEMINI_ENV_FILE`
5. `OCU_ENV_FILE`
6. `~/.open-cu/gemini.env`

**TypeSafe Jev key:**
1. `TYPESAFE_API_KEY`
2. `jev.envFile`
3. `OCU_ENV_FILE`
4. `JEV_9000_ENV_FILE`
5. `~/.open-cu/jev.env`

## Environment variables

| Variable | Values | Effect |
|---|---|---|
| `OCU_CONFIG` | path | Use another config file instead of `~/.open-cu/config.json`. |
| `OCU_APPROVAL` | `prompt`, `allowlist`, `all` (`off`) | Override `approval`. |
| `OCU_SCREENSHOTS` | `auto`, `always`, `never` | Override `screenshots`. |
| `OCU_MAX_STATE_CHARS` | integer (`>= 1000`, default `32000`) | Override `maxStateChars`. |
| `OCU_DECISIONS` | `gemini`, `jev`, `off` (`none`) | Select the active targeting provider for this process. |
| `OCU_GEMINI` | `1` / `0` | Turn Gemini Decisions API on or off for this process. |
| `OCU_GEMINI_MODEL` | model id | Override `gemini.model` (highest precedence for Gemini model). |
| `GEMINI_DECISION_MODEL` | model id | Default Gemini model from environment or `.env` file when `gemini.model` / `OCU_GEMINI_MODEL` is unset. |
| `OCU_GEMINI_BASE_URL` | URL | Override Gemini Decisions API base URL (default `https://generativelanguage.googleapis.com`). |
| `OCU_GEMINI_ENV_FILE` | path | `.env` file holding `GEMINI_API_KEY` (or `GOOGLE_API_KEY`). |
| `OCU_GEMINI_VISUAL` | `off`, `auto`, `always` | Override `gemini.visual` multimodal screenshot mode. |
| `OCU_GEMINI_IMAGE_RESOLUTION` | `low`, `medium`, `high`, `ultra_high` | Override `gemini.imageResolution` for Gemini Decision 2 image blocks. |
| `OCU_JEV` | `1` / `0` | Turn TypeSafe Jev on or off for this process. |
| `OCU_JEV_MODEL` | model id | Override `jev.model` (highest precedence for Jev model). |
| `TYPESAFE_MODEL` | model id | Default Jev model from environment or `.env` file when `jev.model` / `OCU_JEV_MODEL` is unset. |
| `OCU_ENV_FILE` | path | Shared `.env` file checked by both Gemini and Jev. |
| `JEV_9000_ENV_FILE` | path | Reuse a JEV 9000 plugin `.env` file holding `TYPESAFE_API_KEY`. |
| `OCU_TRACE` | `1` / `true` / `yes` | Emit NDJSON per-operation phase-timing trace lines to stderr. |
| `OCU_TRACE_FILE` | path | Append NDJSON per-operation phase-timing trace lines to a file. |
| `OCU_OVERLAY` | `1` / `0` | Turn the screen-edge overlay on or off. |
| `OCU_OVERLAY_CAPTURE` | `1` | Allow screen capture to see the overlay (for documentation screenshots). |
| `OCU_GUARD` | `0` | Disable the physical-input guard (Esc stop and user-activity back-off). |
| `OCU_STOP_LATCH_MS` | ms (default `20000`) | How long an Esc press keeps actions stopped. |
| `OCU_USER_ACTIVE_MS` | ms (default `700`) | How long recent physical input pauses synthetic input. |
| `OCU_KEY_DELAY_MS` | ms (default `5`) | Pause between typed keys. |
| `OCU_WINDOWS_HELPER` | path | Point to another `ocu-win.exe` binary. |
| `OCU_MACOS_HELPER` | path | Point to another `ocu-mac` binary (macOS 14+). |
| `GEMINI_API_KEY` | key | Gemini API key (takes precedence over files; `GOOGLE_API_KEY` is also accepted). |
| `GOOGLE_API_KEY` | key | Alternate environment variable for the Gemini API key. |
| `TYPESAFE_API_KEY` | key | TypeSafe Jev API key (takes precedence over files). |

The command-line flags `--gemini`, `--no-gemini`, `--jev`, and `--no-jev` override
targeting for a single CLI or MCP run. Under WSL2, all `OCU_*` variables are forwarded to
`ocu-win.exe` automatically via `WSLENV`.
