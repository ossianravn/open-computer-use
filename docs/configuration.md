# Configuration

open-cu reads `~/.open-cu/config.json` (or the file named by `OCU_CONFIG`). Every setting is
optional; environment variables override the file. The `open-cu` command changes the
common ones for you:

| Command | Effect |
|---|---|
| `open-cu approve <app>` | Add the app to `approvedApps`. |
| `open-cu revoke <app>` | Remove it from `approvedApps`. |
| `open-cu approval [prompt\|allowlist\|all]` | Show or set `approval`. |
| `open-cu gemini setup` | Save a Gemini API key to `~/.open-cu/gemini.env` and turn Gemini Decisions API targeting on. |
| `open-cu gemini on [--env-file <path>] [--model <id>]` | Turn Gemini Decisions API on (and Jev off), optionally with another key file or model. |
| `open-cu gemini off` | Turn Gemini Decisions API off. |
| `open-cu gemini status` | Show where the Gemini key comes from and check it. |
| `open-cu jev setup` | Save a TypeSafe key to `~/.open-cu/jev.env` and turn Jev on. |
| `open-cu jev on [--env-file <path>] [--model <id>]` | Turn Jev on (and Gemini off), optionally with another key file or model. |
| `open-cu jev off` | Turn Jev off. |
| `open-cu jev status` | Show where the TypeSafe key comes from and check it. |
| `open-cu config` | Print the file path and the effective settings. |
| `open-cu doctor` | Check the helper, input guard, overlay, approvals, targeting provider and the last client. |

## Settings

```json
{
  "approval": "all",
  "approvedApps": [],
  "blockedApps": [],
  "screenshots": "auto",
  "screenshotMaxEdge": 1366,
  "maxStateLines": 600,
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
    "timeoutMs": 4000
  },
  "gemini": {
    "enabled": false,
    "envFile": "C:/Users/you/.open-cu/gemini.env",
    "model": "gemini-decision-1",
    "minConfidence": 0.5,
    "minPresence": 0.5,
    "maxCandidates": 120,
    "timeoutMs": 5000
  }
}
```

| Setting | Default | Meaning |
|---|---|---|
| `approval` | `all` | `all`: every app, so the agent is never stopped by a prompt. `prompt`: ask the first time each app is used (or report how to approve it when the client cannot ask). `allowlist`: only `approvedApps`. Apps in `blockedApps` are refused in every mode. |
| `approvedApps` | `[]` | Executable names approved permanently (used by `prompt` and `allowlist`). |
| `blockedApps` | `[]` | Executables or macOS bundle ids to refuse (e.g. `"keepassxc.exe"`, `"com.apple.Passwords"`). Nothing is blocked unless it is listed here. |
| `screenshots` | `auto` | When `get_app_state` attaches a screenshot: `auto` (only when the tree is sparse), `always` or `never`. |
| `screenshotMaxEdge` | `1366` | Longest edge of returned screenshots, in pixels. |
| `maxStateLines` | `600` | Most lines in one rendered state; longer views end with an explicit marker. |
| `settleMs` | `200` | Wait after an action before reading the changes. |
| `overlay` | `true` | Show the blue screen-edge glow and "open-cu is using …" label while the agent works. |
| `overlayIdleMs` | `15000` | Hide the overlay after this long without agent activity. |
| `jev.enabled` | `false` | Resolve `target` descriptions with TypeSafe Jev and check `expect`. |
| `jev.envFile` | — | A `.env` file holding `TYPESAFE_API_KEY`. |
| `jev.model` | `jev-latest` | Pin a model version for stable behaviour. |
| `jev.minConfidence` | `0.5` | Weaker of the two Choice confidences needed to act. |
| `jev.minPresence` | `0.5` | Probability that the described element exists, needed to act. |
| `jev.maxCandidates` | `120` | Options per Choice (capped at 254; the API allows 255 including `none`). |
| `jev.timeoutMs` | `4000` | Per Jev request; one retry. |
| `gemini.enabled` | `false` | Resolve `target` descriptions with Google's Gemini Decisions API and check `expect`. |
| `gemini.envFile` | — | A `.env` file holding `GEMINI_API_KEY` (or `GOOGLE_API_KEY`). |
| `gemini.model` | `gemini-decision-1` | Gemini Decisions model id. |
| `gemini.minConfidence` | `0.5` | Weaker of the two Choice confidences needed to act. |
| `gemini.minPresence` | `0.5` | Probability that the described element exists, needed to act. |
| `gemini.maxCandidates` | `120` | Options per Choice (capped at 254; the API allows 255 including `none`). |
| `gemini.timeoutMs` | `5000` | Per Gemini Decisions request; one retry on transient errors. |

Only one targeting provider should be enabled at a time (`open-cu gemini setup`/`on` automatically disables `jev`, and vice versa).

The Gemini API key is looked up in this order:

1. `GEMINI_API_KEY`
2. `GOOGLE_API_KEY`
3. `gemini.envFile`
4. `OCU_GEMINI_ENV_FILE`
5. `OCU_ENV_FILE`
6. `~/.open-cu/gemini.env`

The Jev key is looked up in this order:

1. `TYPESAFE_API_KEY`
2. `jev.envFile`
3. `OCU_ENV_FILE`
4. `JEV_9000_ENV_FILE`
5. `~/.open-cu/jev.env`

## Environment variables

| Variable | Values | Effect |
|---|---|---|
| `OCU_CONFIG` | path | Use another config file. |
| `OCU_APPROVAL` | `prompt`, `allowlist`, `all` | Override `approval`. |
| `OCU_SCREENSHOTS` | `auto`, `always`, `never` | Override `screenshots`. |
| `OCU_DECISIONS` | `gemini`, `jev`, `off` | Select the active targeting provider for this process. |
| `OCU_GEMINI` | `1` / `0` | Turn Gemini Decisions API on or off for this process. |
| `OCU_GEMINI_MODEL` | model id | Override `gemini.model`. |
| `OCU_GEMINI_ENV_FILE` | path | `.env` file holding `GEMINI_API_KEY` (or `GOOGLE_API_KEY`). |
| `OCU_JEV` | `1` / `0` | Turn Jev on or off for this process. |
| `OCU_JEV_MODEL` | model id | Override `jev.model`. |
| `OCU_ENV_FILE` | path | Shared `.env` file checked by both Gemini and Jev. |
| `OCU_OVERLAY` | `1` / `0` | Turn the overlay on or off. |
| `OCU_OVERLAY_CAPTURE` | `1` | Let screen capture see it, for documentation screenshots. |
| `OCU_GUARD` | `0` | Turn off the physical-input guard (Esc stop and back-off). |
| `OCU_STOP_LATCH_MS` | ms (default 20000) | How long an Esc press keeps actions stopped. |
| `OCU_USER_ACTIVE_MS` | ms (default 700) | How long physical input pauses synthetic input. |
| `OCU_KEY_DELAY_MS` | ms (default 5) | Pause between typed keys. |
| `OCU_WINDOWS_HELPER` | path | Use another `ocu-win.exe`. |
| `OCU_MACOS_HELPER` | path | Use another `ocu-mac` (macOS 14+). |
| `GEMINI_API_KEY` | key | Gemini API key (takes precedence over files; `GOOGLE_API_KEY` is also accepted). |
| `TYPESAFE_API_KEY` | key | The Jev key (takes precedence over files). |

The command-line flags `--gemini`, `--no-gemini`, `--jev` and `--no-jev` override targeting for one run.
