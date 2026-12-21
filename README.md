# open-cu

![open-cu: computer use for every agent. Claude Code, Codex, OpenCode, Antigravity, Gemini CLI and any MCP client on Windows, macOS and WSL2.](docs/assets/header.jpg)

[![Version 0.3.0](https://img.shields.io/badge/version-v0.3.0-D4572A)](#compatibility-and-status) [![Claude Code plugin](https://img.shields.io/badge/Claude_Code-plugin-D97757?logo=claude&logoColor=white)](#claude-code) [![Codex plugin](https://img.shields.io/badge/Codex-plugin-202020)](#codex) [![OpenCode v2 plugin](https://img.shields.io/badge/OpenCode_v2-plugin-343434)](#opencode-v2) [![Antigravity plugin](https://img.shields.io/badge/Antigravity-plugin-4285F4)](#antigravity) [![Gemini CLI extension](https://img.shields.io/badge/Gemini_CLI-extension-8E75B2)](#gemini-cli) [![Any MCP client](https://img.shields.io/badge/MCP-any_client-5A5A5A)](#any-other-mcp-client) [![Windows 10/11](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4)](#install) [![macOS 14+](https://img.shields.io/badge/macOS-14%2B-000000?logo=apple&logoColor=white)](#install) [![Node.js 22.18+](https://img.shields.io/badge/Node.js-22.18%2B-5FA04E?logo=nodedotjs&logoColor=white)](#install) [![MIT license](https://img.shields.io/badge/license-MIT-3568C8)](LICENSE)

**Let your coding agent use the apps on your computer.**

open-cu (Open Computer Use) lets **Claude Code, Codex, OpenCode, Antigravity, Gemini CLI
or any MCP client** read and operate Windows, macOS and **WSL2** desktop apps. It can open
an app, read its accessibility tree, click buttons, fill in forms, wait locally for UI
conditions, manage windows, read full text or clipboard content, and report back only what
changed. It speaks the same compact tree grammar as OpenAI's Codex Computer Use, stays
open source, and works with any agent. With optional **Gemini Decision 2**
(`gemini-decision-2`) or **TypeSafe Jev** targeting, your agent can simply *describe* what
to click—or use deterministic structured `selector` queries with zero model calls.

**16 tools** · **Window reads in ~50 ms** · **Diffs, not dumps** · **Works out of the box** · **Optional Gemini Decision 2 / Jev targeting**

**Contents** · [See it work](#see-it-work) · [Install](#install) · [First steps](#first-steps) · [Gemini Decision 2 / Jev targeting](#faster-targeting-with-gemini-decision-2-or-jev-optional) · [Tools](#what-your-agent-can-do) · [Safety](#safety-and-privacy) · [Troubleshooting](#troubleshooting)

## See it work

A real run on a PC set to Danish (output condensed). The agent names the buttons in
English, and the decision model finds the Danish ones: *Syv*, *Multiplicer med*,
*Er lig med*. The whole sequence is one tool call, and the screenshot was captured by
open-cu afterwards.

<table>
<tr>
<td>

```text
perform_actions(app: "calculator",
  click: "the 7 key", "multiply",
         "the 6 key", "equals",
  expect: "the display shows 42")

"the 7 key" → 44 button Syv
"multiply"  → 32 button Multiplicer med
"the 6 key" → 43 button Seks
"equals"    → 35 button Er lig med
  confidence 1.00 each, 231–359 ms
  Clicked via UI Automation (invoke)

Changes:
+ 52 text Udtryk er 7 × 6=
~ 12 text Skærm er 42
Expectation: likely met (p=0.96)
```

</td>
<td width="220">
<img src="docs/assets/calculator-42.jpg" width="200" alt="Windows Calculator showing 7 × 6 = 42, captured by open-cu after the run">
</td>
</tr>
</table>

Without a decision model, the agent can read the window and act by element number
(`click(app: "calculator", element_index: 44)`) or by a zero-model structured selector
(`click(app: "calculator", selector: { role: "button", automation_id: "num7Button" })`).
All three targeting modes work out of the box.

## Install

You need **Windows 10 or 11 (x64)** (native or **WSL2**), or **macOS 14+ (Apple silicon
or Intel)**, [Node.js 22.18+ with npm](https://nodejs.org/en/download),
[Git](https://git-scm.com/downloads), and your agent app. There is nothing to build:
the plugin ships both native helpers ready to run. On macOS, grant the permissions
described below before using the tools.

Choose your client:

| Client | Start here |
|---|---|
| **Claude Code** | [Paste two slash commands into your session](#claude-code) |
| **Codex** | [Register the marketplace, then install in Plugins](#codex) |
| **OpenCode v2** | [Run one install command](#opencode-v2) |
| **Antigravity** (app, IDE and `agy` CLI) | [Run one install command](#antigravity) |
| **Gemini CLI** | [Run one install command](#gemini-cli) |
| **Anything else that speaks MCP** | [Add one server entry](#any-other-mcp-client) |

### WSL2 (Windows host)

If your coding agent runs inside **WSL2**, open-cu detects WSL automatically and spawns
the shipped Windows helper (`native/windows/bin/ocu-win.exe`) over WSL Windows interop—no
separate Windows daemon required. Make sure WSL interop is enabled (`[interop] enabled=true`
in `/etc/wsl.conf`) and that `ocu-win.exe` is executable (`chmod +x` if needed). `OCU_*`
environment variables are forwarded to the Windows helper via `WSLENV`.

### macOS permissions

Run `open-cu doctor` from the same app that runs your MCP server. In
**System Settings → Privacy & Security**, enable **Accessibility** for that app (your agent or terminal),
and **Screen & System Audio Recording** for screenshots. Some macOS versions label
this **Screen Recording**. If the Esc guard is unavailable, also enable **Input
Monitoring** for the host app. Restart the MCP session after changing permissions.

The helper reports each missing permission and does not approve itself. Reading the
Accessibility tree does not require Screen Recording; screenshots do. Actions remain
disabled if the Esc guard cannot start. Use `cmd` shortcuts on macOS, such as `cmd+s`.

The macOS helper is ad-hoc signed, not Developer ID signed or notarized. Distribution
through downloaded ZIP files may require the user's Gatekeeper approval. Building it
locally requires Xcode Command Line Tools (`npm run build:native`).

### Claude Code

**Inside an interactive Claude Code session**

Paste each command into Claude Code's prompt and press Enter. These are slash commands
for Claude Code, not terminal commands.

1. Add this plugin's GitHub marketplace:

   ```text
   /plugin marketplace add ossianravn/open-computer-use
   ```

2. Open the open-cu install screen:

   ```text
   /plugin install open-cu@open-cu
   ```

3. Select **Install for you (user scope)** to make it available in all your projects,
   and complete the installation.
4. If Claude asks you to reload, enter:

   ```text
   /reload-plugins
   ```

**Ready when** `/plugin` → **Installed** shows **open-cu** enabled, and `/mcp` lists
`open-cu` as connected. Continue with [First steps](#first-steps).

<details>
<summary>Claude Desktop: install through the Code tab's plugin browser</summary>

Use a **local** session in the **Code** tab. Register the marketplace once, in your
terminal:

```sh
claude plugin marketplace add ossianravn/open-computer-use
```

Then, in Claude Desktop:

1. Click **+** beside the prompt box → **Plugins** → **Add plugin**.
2. Find **open-cu** and open it.
3. Select your **user account** as the install scope and complete the installation.
4. Open **+** → **Plugins** → **Manage plugins** to confirm it is enabled.

A user-scope installation made in a Claude Code session is shared with local Claude
Desktop sessions on the same computer. Cloud sessions cannot operate your desktop.

</details>

<details>
<summary>Prefer terminal commands?</summary>

Run these one at a time in PowerShell or your terminal:

```sh
claude plugin marketplace add ossianravn/open-computer-use
```

```sh
claude plugin install open-cu@open-cu
```

Start a new Claude Code session, or enter `/reload-plugins` in an open one.

</details>

### Codex

**In the desktop app**

1. Open a local Codex chat and paste this request. Codex uses its own command-line tool
   to register the marketplace for your user account:

   ```text
   Add the open-cu plugin marketplace for me by running:
   codex plugin marketplace add ossianravn/open-computer-use

   Then run codex plugin marketplace list and confirm that
   open-cu is registered.
   ```

2. Restart the desktop app and open **Plugins**. Select the **Open Computer Use**
   marketplace, open the **open-cu** plugin and click its **+** install button.
3. Start a new chat and paste:

   ```text
   Use open-cu's list_apps tool to show which apps are open.
   ```

**Ready when** Codex lists your open windows. Continue with [First steps](#first-steps).

<details>
<summary>Codex CLI: install from your terminal</summary>

Run these one at a time:

```sh
codex plugin marketplace add ossianravn/open-computer-use
```

```sh
codex plugin add open-cu@open-cu
```

Start a new Codex session and use the `list_apps` request above.

</details>

### OpenCode v2

Run these in your terminal, one at a time:

1. Install the plugin for your user account:

   ```sh
   opencode plugin add github:ossianravn/open-computer-use
   ```

2. Restart OpenCode's background service so it loads the plugin:

   ```sh
   opencode service restart
   ```

3. Check the connection:

   ```sh
   opencode mcp list
   ```

**Ready when** you see `✓ open-cu  connected`. Open OpenCode in your project and
continue with [First steps](#first-steps). The plugin adds both the tools and the
open-cu skill, which teaches the agent the workflow. OpenCode v1 is not supported.

You can also ask OpenCode to run these commands for you.

### Antigravity

Antigravity's app, IDE and `agy` CLI share one plugin folder
(`~/.gemini/config/plugins`), so one install covers all three.

1. Install the plugin from your terminal:

   ```sh
   agy plugin install https://github.com/ossianravn/open-computer-use
   ```

2. Check it:

   ```sh
   agy plugin list
   ```

**Ready when** the list shows `open-cu (enabled, 0.3.0)` with **1 skill, 1 MCP server**.
Start a new conversation; `/mcp` lists `open-cu`. Continue with
[First steps](#first-steps).

If you already installed open-cu as a Gemini CLI extension or a Claude Code plugin,
`agy plugin import gemini` or `agy plugin import claude` brings it over instead.

### Gemini CLI

> [!NOTE]
> On a free or Google One plan, Google replaced Gemini CLI with Antigravity CLI in
> June 2026. Use the [Antigravity](#antigravity) steps instead.

1. Install the extension from your terminal, and accept when Gemini CLI lists the MCP
   server and skill it adds:

   ```sh
   gemini extensions install https://github.com/ossianravn/open-computer-use
   ```

2. Start Gemini CLI again. In a session, enter:

   ```text
   /mcp
   ```

**Ready when** `/mcp` shows `open-cu` connected and `/skills list` includes `open-cu`.
Gemini CLI keeps local MCP servers disconnected in folders you have not trusted; trust
the folder when it asks. Continue with [First steps](#first-steps).

### Any other MCP client

open-cu is a standard stdio MCP server. Add this entry to your client's MCP
configuration. Most clients use this `mcpServers` shape; some name the key differently.

```json
{
  "mcpServers": {
    "open-cu": {
      "command": "npx",
      "args": ["--yes", "github:ossianravn/open-computer-use", "mcp"]
    }
  }
}
```

The first start downloads open-cu (about 10 seconds); later starts reuse npm's cache.
You can also invoke the published npm package directly (`"args": ["--yes", "@ossianravn/open-cu", "mcp"]`).
For agents that also load skills, copy [skills/open-cu/SKILL.md](skills/open-cu/SKILL.md)
into the client's skills folder.

**No MCP at all?** Every tool also runs from the command line, and element numbers carry
over between calls. For example, to read Calculator's window:

```sh
npx --yes @ossianravn/open-cu state calculator
# or directly from GitHub:
npx --yes github:ossianravn/open-computer-use state calculator
```

`call <tool> -` runs any tool with its JSON arguments read from stdin, which avoids
shell quoting.

## First steps

**1. Ask for something small.** Paste into your agent:

```text
Use open-cu to open Calculator and work out 7 × 6 by clicking its
buttons. Tell me what the display shows.
```

**2. There is nothing to approve.** By default the agent may use every app, so it is
never stopped halfway by a permission prompt. Nothing is blocked either: terminals,
browsers and other agent apps all work. Prefer to be asked the first time each app is
used? Run `open-cu approval prompt`. If your client can't show that prompt, the agent
tells you how to approve the app instead.

**3. Watch it work.** While the agent works, a blue glow outlines your screen with a
label at the top, so you always know when an agent is in control:

<img src="docs/assets/overlay.png" width="520" alt="The open-cu overlay: a blue glow along the screen edge and a dark label reading 'open-cu is using Fixture · Esc to stop'">

The agent launches Calculator, presses the buttons through the native accessibility
interface (your mouse pointer doesn't move), and reports `42`. Press **Esc** at any
time to stop it.

> [!TIP]
> **The `open-cu` command.** Commands in this README written as `open-cu …` need the
> command installed once:
>
> ```sh
> npm install -g @ossianravn/open-cu
> # or directly from GitHub:
> npm install -g github:ossianravn/open-computer-use
> ```
>
> Or skip the install and start each command with
> `npx --yes @ossianravn/open-cu` (or `npx --yes github:ossianravn/open-computer-use`)
> instead of `open-cu`.
>
> Useful commands:
>
> - `open-cu doctor` (or `open-cu doctor --json`) checks the helper, guard, permissions, approvals, and targeting provider.
> - `open-cu bench` runs the built-in local performance scorecard (`--mock` for no-desktop CI checks, `--compare <baseline.json>` for regression diffs).
> - `open-cu approval all` approves every app.
> - `open-cu approval prompt` goes back to asking.

## Faster targeting with Gemini Decision 2 or Jev (optional)

Most of an agent's computer-use time goes into reading. To click "Save", it fetches the
window's whole element tree, finds the right line, then acts. With either Google's
**Gemini Decision 2** (`gemini-decision-2`, default Gemini model) or
[TypeSafe Jev](https://docs.typesafe.ai) turned on, the agent can pass
`target: "the Save button"` and act in one call. Both are fast zero-output judgment
models that return calibrated probabilities in a few hundred milliseconds.

- **Gemini Decision 2 (`gemini-decision-2`)** is a first-class alternative to Jev:
  **$0.10 / 1M input tokens, $0 output** (with a free tier in AI Studio), full `[0, 1]`
  calibrated probabilities, up to 200 default candidates per pass (capped at 254), and
  optional **multimodal visual mode** (`gemini.visual: "auto"` or `"always"`) for visual
  `expect` checks when the accessibility diff is empty or unclear and for disambiguating
  unlabeled icon buttons. `gemini-decision-1` remains selectable via `--model gemini-decision-1`.
- **It only acts on a clear match.** The model is asked twice with the options in opposite
  orders, plus whether the element exists at all. Anything uncertain returns a short
  list of candidates and changes nothing.
- **It checks destructive picks.** When a description lands on *Delete*, *Send*, *Buy*,
  *Slet*, *Löschen*, *Supprimer* and the like without naming it, the model decides whether
  the description really means that ("wipe all the data" → *Delete all data*: yes; "the
  button on the far right": no). Without a model, the agent has to name it explicitly.
- **It checks outcomes.** Add `expect: "a Save As dialog opens"` and the model reports
  whether the observed changes (and, with `gemini.visual`, the window screenshot) show it.
- **It handles any language.** English descriptions match a Danish Calculator, as shown
  above.
- **Resilient by default.** Both providers enforce a shared transaction budget, a
  per-provider circuit breaker, and clean fallback to local lexical matching (or automatic
  Gemini → Jev failover when both are enabled in config).

**Set up Gemini Decision 2:** get a key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey),
then run this in your terminal and paste the key at the hidden prompt:

```sh
open-cu gemini setup
```

It saves `GEMINI_API_KEY` to `~/.open-cu/gemini.env`, enables `gemini-decision-2`
targeting and makes a test request. Pass `--visual auto` (or `OCU_GEMINI_VISUAL=auto`)
to opt into multimodal window screenshots on empty-diff `expect` checks and ambiguous
picks, or `--model gemini-decision-1` if you prefer Decision 1. You can also export
`GEMINI_API_KEY` (or `GOOGLE_API_KEY`) and run `open-cu gemini on` (or `OCU_GEMINI=1` / `--gemini`).

**Or set up TypeSafe Jev:** get a key at [console.typesafe.ai/keys](https://console.typesafe.ai/keys),
then run:

```sh
open-cu jev setup
```

It saves the key to `~/.open-cu/jev.env`, turns Jev on and makes a test request.
Already using the JEV 9000 plugin? Run `open-cu jev on --env-file <path to its config.env>`
to reuse that key.

**Ready when** setup prints `targeting: on, model … answered in … ms`. Start a new agent
session to use it.

**Privacy and cost:** element names, roles, states and context from the apps you use, plus
the agent's target text, are sent to your chosen provider (`generativelanguage.googleapis.com`
or `api.typesafe.ai`). **Screenshots are off by default** (`gemini.visual: "off"`) and are
only sent to Gemini if you explicitly opt in (`auto` or `always`). Both models produce
zero output tokens, so a lookup costs a fraction of a cent. `open-cu gemini off` or
`open-cu jev off` turns it off; without a decision model, structured `selector` queries and
name matching run locally and nothing leaves your computer.

More detail in [docs/jev.md](docs/jev.md).

## What your agent can do

| Tool | What it does |
|---|---|
| `list_apps` | Open apps and their windows; `include_installed` adds installed apps *(read-only)* |
| `launch_app` | Start an app by installed name (localized names work), program name or path |
| `get_app_state` | Read a window as numbered lines (`query`, `root_element_index`, `max_chars`, `region`), plus plain or Set-of-Mark numbered-badge screenshots (`annotate: true`) *(read-only)* |
| `find_element` | Rank the elements matching a description or structured `selector`, without acting *(read-only)* |
| `click` | By `element_index`, structured `selector`, `target` description, or screenshot `(x, y)` |
| `set_value` | Replace a field, combo box or slider value, and verify that it took |
| `type_text` | Type text with any keyboard layout, accents, emoji and grapheme-safe chunking |
| `press_key` | Keys and shortcuts such as `ctrl+s` / `cmd+s`, `Return`, `Page_Down`, `F5` |
| `scroll` | Scroll a list, document, element or screenshot point |
| `drag` | Drag between two screenshot points |
| `perform_secondary_action` | Expand, Collapse, Show Menu, Toggle, Select, Focus, Scroll Into View, Invoke, Read Text |
| `perform_actions` | Smart batch execution of steps (including `wait` and `wait_for`) with one combined diff and per-step receipts |
| `wait_for` | Wait locally with adaptive polling (0 model calls) for element, value, text, focus or window conditions *(read-only)* |
| `window_action` | Manage windows directly: `activate`, `minimize`, `maximize`, `restore`, `close`, `move`, `resize` |
| `read_text` | Read full text from an element or document, fenced in `<untrusted_ui_content>` boundaries *(read-only)* |
| `clipboard` | Read (`action: "read"`, fenced) or write (`action: "write"`) the OS clipboard |

Highlights across the tool surface:

- **Set-of-Mark numbered screenshots (`annotate: true`).** Pass `annotate: true` to
  `get_app_state` (or `open-cu state <app> --annotate`) to draw crisp role-colored
  bounding boxes and numbered badges matching `element_index` onto the screenshot—ideal
  for unlabeled icon toolbars and visual grounding.
- **Structured `selector` targeting (0 model calls).** Pass
  `selector: { role, name, name_contains, automation_id, within, value, enabled }` on
  action, `find_element`, `read_text`, and `wait_for` calls for deterministic targeting
  without an external API call.
- **Local `wait_for` conditions.** Replace agent polling loops with a single `wait_for`
  call (or `wait_for` step inside `perform_actions`) using adaptive backoff
  (`50 → 100 → 200 → 250 ms`).
- **Smart batching.** `perform_actions` skips redundant intermediate tree reads between
  independent field edits and wait steps, cutting snapshot count and wall-clock time while
  still refreshing on navigation, dialogs, or errors.
- **Structured receipts & tool annotations.** Every tool emits calibrated MCP
  `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`)
  and returns machine-readable `structuredContent` receipts (delivery state, operation ID,
  per-step status, phase timings, observation metadata) alongside human-readable text.

The agent reads a window as compact, numbered lines. The format is the same as Codex
Computer Use, so models already know it:

```text
Window: "Sign up", App: MyApp (pid 20632, window 4851676).
2 text field (focused, settable, string) Full name, ID: fullName
5 checkbox (unchecked) Subscribe to newsletter
7 combo box (collapsed, settable, string) Plan, Value: Free, Secondary Actions: Expand
18 button Submit
```

After each action it gets only the lines that changed:

```text
Clicked 18 Submit via UI Automation (invoke).
~ 16 text Status: submitted
```

Element numbers stay the same for as long as an element exists. Web pages in Chrome and
Edge work too, with links written inline: `see [Personal computer](#87).`

## Safety and privacy

- **Every app is allowed by default**, so the agent is never blocked midway.
  `open-cu approval prompt` asks you the first time each app is used, and
  `open-cu approval allowlist` allows only apps you list with `open-cu approve`. Policy
  changes on disk take effect immediately without restarting the server. Agents have no
  tool for approving apps.
- **Nothing is blocked by default.** Terminals, password managers, system tools, other
  agent apps (Claude, ChatGPT, Codex) and OS shortcuts (the Windows key, Spotlight, app
  switching) all work. To keep the agent out of an app, add its executable (or macOS
  bundle id) to `"blockedApps"` in the config.
- **You can see when it's working.** A blue glow around the screen, with the label
  "open-cu is using *App* · Esc to stop", appears while an agent uses an app. It fades
  out after 15 seconds without activity.
  - It never takes focus or blocks a click.
  - It is hidden from screenshots, so the agent never sees it.
  - Turn it off with `"overlay": false` in the config or `OCU_OVERLAY=0`.
- **You stay in charge.** Pressing **Esc** stops every action for 20 seconds and hides
  the overlay at once. The agent also backs off while you are using the keyboard or
  mouse, and never silently replays partially delivered physical input. Only timestamps
  are kept, never your keystrokes.
- **Prompt-injection hygiene.** Invisible zero-width, bidi override and control characters
  are stripped from rendered UI text, full text/clipboard reads are fenced inside
  `<untrusted_ui_content>` tags, and the agent is instructed to treat on-screen text as
  data, not instructions.
- **Everything runs locally** except optional Gemini Decision 2 or Jev lookups.
  Settings live in `~/.open-cu/config.json`; see [docs/configuration.md](docs/configuration.md).

## How it works

```text
your agent ──MCP──▶ open-cu (Node) ──▶ native helper (NDJSON over stdio)
                    16 tools, queue,     Windows / WSL2: Rust / UI Automation (ocu-win.exe)
                    wait_for, diffs,     macOS 14+: Swift / Accessibility + ScreenCaptureKit (ocu-mac)
                    Gemini 2 / Jev
```

The Windows Rust helper reads windows through UI Automation in a single cached request per
read (supporting scoped subtree reads, cropped and Set-of-Mark annotated screenshots,
window actions, clipboard and cross-process physical input serialization). The macOS Swift
helper uses Accessibility, CGEvent input and ScreenCaptureKit. Both act through native accessibility actions first
and fall back to real mouse and keyboard input only when needed, always reporting how an
action was delivered. The Node server adds the 16-tool MCP surface, execution queue,
approvals, stable element numbers, local `wait_for`, diffs, structured receipts, and
optional Gemini Decision 2 / Jev targeting.

- **Design:** [docs/architecture.md](docs/architecture.md).
- **Codex Computer Use study and related projects:** [docs/research.md](docs/research.md).

## Troubleshooting

| What you see | What to do |
|---|---|
| `node` or `npm` not found | Install Node.js 22.18+ and reopen your client so it picks up the new PATH. |
| Tools missing after installing | Start a new session. Claude Code: `/plugin` → **Installed**, then `/reload-plugins`. OpenCode: `opencode service restart`, then `opencode mcp list`. Antigravity: `agy plugin list` must show **1 MCP server**. Gemini CLI: restart it, then `/mcp`. |
| `wsl_interop_disabled` / `helper_not_executable` | In WSL2, ensure `[interop] enabled=true` in `/etc/wsl.conf` (then `wsl --shutdown`) and run `chmod +x` on `ocu-win.exe` if needed. |
| `app_not_approved` | Only in `prompt` or `allowlist` mode: run `open-cu approve <app>.exe`, or `open-cu approval all` to go back to the default. |
| `app_blocked` | You listed that app in `blockedApps`; do that step yourself or remove it from the list. |
| `stopped_by_user` | Someone pressed Esc. Tell the agent when to continue. |
| `user_active` | You kept typing or clicking for several seconds; open-cu waits for you first, then the agent retries safely. |
| `target_ambiguous` | Several elements matched. The reply lists them; pick one by `element_index`, pass a structured `selector`, or describe it more precisely. |
| `Gemini targeting unavailable` / `Jev targeting unavailable` | Run `open-cu gemini status` / `open-cu jev status`; `setup` adds or replaces the key. |
| `unsupported_platform` | open-cu supports Windows 10/11 (native and WSL2) and macOS 14+. Native Linux desktop has no helper yet. |
| `accessibility_permission` / `screen_recording_permission` | Enable the named permission for the host app in macOS Privacy & Security, then restart the MCP session. |
| `input_guard_unavailable` | Enable Accessibility and, if needed, Input Monitoring for the host app; actions require a working Esc guard. |
| Your antivirus flags `ocu-win.exe` | It is unsigned and watches for your Esc key to stop the agent. Rebuild it from source with `npm run build:native` if you prefer. |

`open-cu doctor` (or `open-cu doctor --json`) shows the helper version/protocol/capabilities,
input guard, approvals, active decision provider, and last connected client.

## Update or remove

| Client | Update | Remove |
|---|---|---|
| Claude Code | `claude plugin marketplace update open-cu`, then `claude plugin update open-cu@open-cu` | `claude plugin uninstall open-cu@open-cu` |
| Codex | `codex plugin marketplace upgrade`, then reinstall from **Plugins** or `codex plugin add open-cu@open-cu` | `codex plugin remove open-cu@open-cu` |
| OpenCode v2 | `opencode plugin update`, then `opencode service restart` | `opencode plugin remove github:ossianravn/open-computer-use` |
| Antigravity | `agy plugin install https://github.com/ossianravn/open-computer-use` again | `agy plugin uninstall open-cu` |
| Gemini CLI | `gemini extensions update open-cu` | `gemini extensions uninstall open-cu` |
| npx config | Picks up new versions when npm's cache refreshes | Remove the server entry |
| `open-cu` command | `npm install -g @ossianravn/open-cu` (or `github:ossianravn/open-computer-use`) | `npm uninstall -g @ossianravn/open-cu` |

Removing the plugin leaves your settings and API keys in `~/.open-cu`. Delete that
folder to remove them too.

## Compatibility and status

**v0.3.0** targets Windows 10/11 (native and WSL2) and macOS 14+ (Apple silicon and Intel).
GitHub plugin installs have been verified on Windows 11 in isolated profiles over MCP across:

- Claude Code 2.1.288
- Codex CLI 0.160.0
- OpenCode 2.0.18
- Antigravity CLI (`agy` 1.5.27)
- npx and global npm (npm 11.17)

Gemini CLI support follows its documented extension format (`gemini-extension.json`).

Test coverage spans:

- **TypeScript unit & MCP contract suites (`npm test`)** — covering state, view rendering,
  policy hot-reload, helper generation isolation, local wait conditions, Gemini Decision 2
  & Jev clients, structured selectors, Set-of-Mark annotations, runtime batching,
  validation, and the full 16-tool MCP contract over an in-memory client/server transport.
- **Rust unit tests (`cargo test --manifest-path native/windows/Cargo.toml`)** — covering
  Windows helper protocol v2, Set-of-Mark screenshot annotation rendering, input guard,
  window enumeration, capture, and UIA helpers.
- **Live desktop E2E suites (`npm run test:e2e`)** — driving isolated WinForms (Windows)
  and AppKit (macOS) fixtures through a real MCP client, plus live runs in Calculator,
  Windows 11 Notepad and Chrome.
- **Local benchmark runner (`npm run bench` / `open-cu bench`)** — measuring batch
  latency, snapshot counts, helper calls, Set-of-Mark screenshot overhead, and response
  sizes in `--mock` or live fixture mode, with `--compare <baseline.json>` regression diffs.

On macOS, `native/macos/Sources/` has full protocol v2 parity and Set-of-Mark screenshot
annotation sources for `v0.3.0`; the committed ad-hoc-signed universal `ocu-mac` binary
still comes from the prior protocol v1 Mac build, with universal binary rebuild and live
E2E verification pending on a macOS 14+ contributor host. Native Linux desktop still has
no helper (WSL2 uses the Windows helper). Full verification history and known gaps are in
[docs/compatibility.md](docs/compatibility.md).

The package follows [Agent Plugins 1.0](https://agent-plugins.org/specification), with
native manifests for Claude Code, Codex, Antigravity and Gemini CLI, and an adapter for
OpenCode v2.

## Development

<details>
<summary>Build, test and contribute from a checkout</summary>

You need Node.js 22.18+ and, for the helper, a Rust toolchain on Windows or Xcode
Command Line Tools on macOS.

```sh
git clone https://github.com/ossianravn/open-computer-use.git
cd open-computer-use
npm install
npm run build:all
npm run check
npm test
cargo test --manifest-path native/windows/Cargo.toml
npm run test:e2e
npm run bench -- --mock
npm run validate
```

| Command | Purpose |
|---|---|
| `npm run build:all` | Build the host native helper and bundled CLI (`dist/cli.mjs`). Artifacts are committed, so installs need no build. |
| `npm run check` | Type-check with TypeScript 7 (`tsc --noEmit`). |
| `npm test` | Run TypeScript unit and MCP contract test suites (no desktop needed). |
| `cargo test --manifest-path native/windows/Cargo.toml` | Run Windows Rust helper unit tests. |
| `npm run test:e2e` | Drive the host fixture (WinForms or AppKit) through a real MCP client. Set `OCU_E2E_JEV=1` to include Jev. |
| `npm run bench` | Run the reproducible local benchmark scorecard (`--mock` for synthetic mode, `--json` for machine output, `--compare <baseline.json>` for regression diffs). |
| `npm run validate` | Verify manifest versions, Cargo/Swift sync, skill frontmatter, artifact freshness, and live host helper `ping` provenance. |
| `node scripts/check-installed.mjs <cli.mjs>` | Connect to an installed copy over MCP and verify version, 16 tools, annotations, and `list_apps`. |
| `node src/cli.ts <command>` | Run from source without building. |

Contributor notes: [AGENTS.md](AGENTS.md). Design: [docs/architecture.md](docs/architecture.md).

</details>

## License and credits

[MIT](LICENSE). The design draws on public documentation and on studies of
[openai/codex](https://github.com/openai/codex),
[iFurySt/open-computer-use](https://github.com/iFurySt/open-computer-use) and
[amontlabs/lcu](https://github.com/amontlabs/lcu). No OpenAI code is used. See
[docs/research.md](docs/research.md).
