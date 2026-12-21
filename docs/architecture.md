# Architecture

```text
 agent (Claude Code, Codex, OpenCode, Antigravity, Gemini CLI, …)   shell-only agent
         │ MCP over stdio (16 tools, annotations, receipts)             │ argv / stdout
         ▼                                                              ▼
 ┌──────────────────────────────── Node (src/) ─────────────────────────────────┐
 │ server.ts     16 MCP tools, ToolAnnotations, structuredContent, AbortSignal  │
 │ cli.ts        same tools via CLI, doctor --json, bench, session identities   │
 │                        └──────────► computer.ts ◄──────────┘                 │
 │  runtime.ts     ExecutionQueue, OperationContext, TraceRecorder, receipts    │
 │  conditions.ts  deterministic local wait_for predicates + adaptive backoff   │
 │  apps.ts        app/window matching, cycle-safe nested modal redirect        │
 │  policy.ts      hot-reloaded blockedApps + per-app approval                  │
 │  state.ts       versioned WindowState, windowGeneration, LRU IdentityMap     │
 │  view.ts        Codex-style tree rendering, maxChars budget, untrusted fence │
 │  targets.ts     candidates, unified ROLE_ALIASES, StructuredSelector, score  │
 │  decisions.ts   resolveSelector, ResolutionCache, ProviderHealth, budgets    │
 │  gemini.ts      Google Gemini Decisions API (gemini-decision-2 + visual)     │
 │  jev.ts         TypeSafe Jev backend (budgeted retries + circuit breaker)    │
 │  providers.ts   active provider selection + FallbackDecisionClient           │
 │  platform.ts    WindowsPlatform, WslWindowsPlatform (WSL2), MacOSPlatform    │
 │  helper.ts      generation-scoped ProcessSession NDJSON client               │
 │  fs-util.ts     atomic temp-file + rename persistence                        │
 └──────────────────────────────────────┬───────────────────────────────────────┘
                                        │ NDJSON over stdio
                 ┌──────────────────────┴───────────────────────┐
                 ▼                                              ▼
 ┌─── ocu-win.exe (native/windows, Rust) ───┐  ┌── ocu-mac (native/macos, Swift) ──┐
 │ Also launched from WSL2 via WSL interop  │  │ macOS 14+ universal (arm64/x86_64)│
 │ uia.rs          cached/scoped UIA + pool │  │ Accessibility.swift  AX batch/pool│
 │ input.rs        SendInput, mutex, clipb. │  │ Input.swift          CGEvent/flock│
 │ capture.rs      PrintWindow, crop, SoM   │  │ Capture.swift        SCK/crop/SoM │
 │ guard.rs        LL hooks: Esc + back-off │  │ InputGuard (tap)     Esc + back-off│
 │ overlay.rs      layered glow + pill      │  │ Overlay.swift        NSPanel reuse│
 │ windows_enum.rs inventory, windowAction  │  │ Windows.swift + Applications.swift│
 │ build.rs        FNV-1a OCU_SOURCE_HASH   │  │                                   │
 └──────────────────────────────────────────┘  └───────────────────────────────────┘
```

Everything above the helper protocol is platform-neutral. Platform adapters live in
`src/platform.ts`: `WindowsPlatform`, `WslWindowsPlatform` (detecting WSL2 and running
`ocu-win.exe` plus `powershell.exe`/`explorer.exe` across WSL interop with `WSLENV`), and
`MacOSPlatform` (running `ocu-mac` on macOS 14+).

## Helper protocol

One JSON object per line in each direction:

```text
→ {"id": 7, "method": "snapshot", "params": {"hwnd": 4851676}}
← {"id": 7, "result": {"snapshotId": 12, "window": {…}, "nodes": [...], "truncated": false, "elapsedMs": 47}}
← {"id": 8, "error": {"code": "user_active", "message": "…", "details": {"delivery": "not_started"}}}
```

Protocol v2 extensions are strictly additive and optional so older v1 helpers remain
compatible (feature presence is advertised in `ping.capabilities`).

| Method | Purpose |
|---|---|
| `ping` | Protocol v2 provenance and capabilities: `version`, `protocolVersion` (`2`), `platform`, `arch`, `sourceHash` (Windows: 64-bit FNV-1a over `Cargo.toml` + `src/*.rs` from `build.rs`), `pid`, `guardEnabled`, `capabilities[]` (including `screenshot_annotate`), and on macOS `permissions` (`accessibility`, `screenRecording`, `inputMonitoring`). |
| `installedApps` | macOS-only discovery of installed `.app` bundles (Windows/WSL2 queries Start menu apps via PowerShell). |
| `launchApp {id}` | macOS-only `NSWorkspace` launch by bundle id, returning `{ok: true, pid}`. |
| `listWindows {includeAll?}` | Top-level windows: title, class, pid, `processStartTime` (for PID/HWND reuse detection), process name, exe path, macOS `bundleId`, frame, minimized/maximized/enabled/foreground, owner, `appWindow`, DPI. UWP frames report the hosted app's process. |
| `snapshot {hwnd, maxNodes?, maxDepth?, includeOffscreen?, raw?, maxValueLength?, rootElementId?, snapshotId?, timeoutMs?}` | Depth-first accessibility snapshot with role, name, value, automation id, rect, states, available actions, and runtime id. Supports scoped subtree reads (`rootElementId` + `snapshotId`), reports `truncationReason` (`max_nodes` \| `max_depth` \| `timeout`), `visitedNodes`, `scope`, `providerMs`, and `walkMs`. |
| `elementAction {hwnd, elementId, snapshotId?, action, …}` | `invoke`, `toggle`, `select`, `expand`, `collapse`, `setValue` (with value/range readback), `focus`, `scroll`, `scrollIntoView`, `defaultAction`, `showContextMenu`, `readText`, `addToSelection`, `removeFromSelection`. Runs on a bounded reusable MTA worker pool (Windows); returns `pending: true` + `opId` + `delivery: "pending"` instead of blocking when an app opens a modal dialog. |
| `operationStatus {opId, waitMs?}` | Poll or wait briefly for an in-flight or recently finished native element operation in the 64-entry operation registry. |
| `listOperations {activeOnly?}` | Inspect active or recent native operations (`state`: `pending` \| `completed` \| `failed`, timings, result or error). |
| `elementInfo`, `elementAtPoint`, `focusedElement` | Fresh geometry, clickable point, and focus lookup (O(1) runtime-id index lookup on Windows). |
| `activateWindow {hwnd}` | Bring a window to the foreground (checks the Esc stop guard first). |
| `windowAction {hwnd, action, x?, y?, width?, height?}` | Native window management: `activate`, `minimize`, `maximize`, `restore`, `close`, `move`, `resize`. |
| `clipboardGet {maxLength?}`, `clipboardSet {text}` | Read or write the OS clipboard natively (the Node server wraps read output in `<untrusted_ui_content>` boundaries). |
| `click`, `moveMouse`, `drag`, `scroll`, `typeText`, `pressKey` | Physical input serialized via a cross-process Windows named mutex (`Local\open-cu-physical-input-v1`), with RAII held-modifier/button/cursor cleanup, foreground & occlusion checks (including transient popups), cooperative Esc interruption, `delivery` state (`not_started` \| `partial` \| `completed`), `verification` (`verified` \| `unverified` \| `unavailable`), `queueWaitMs`, and `elapsedMs`. |
| `screenshot {hwnd?, maxEdge?, format?, quality?, region?, annotations?}` | Base64 PNG/JPEG image plus `origin`, `scale` (screen = origin + image × scale), optional `region` crop, optional `annotations` (`ScreenshotAnnotation[]`: `{index, rect, role?}`) rendered natively as role-colored Set-of-Mark bounding boxes and numbered badges in Rust and Swift, `annotatedCount` (omitted when `0`), `source` (`window` \| `screen`), `fallbackReason` (`print_window_failed` \| `blank_frame`), `capturedAtMs`, `captureMs`, `encodeMs`, and `bytes`. |
| `overlayShow {hwnd, label, idleMs?}`, `overlayHide` | Show/refresh or immediately hide the blue screen-edge glow and activity pill. |
| `guardStatus`, `clearStop` | Physical-input guard status (`enabled`, `keyboardEnabled`, `mouseEnabled`, `lastPhysicalInputMsAgo`, `lastEscMsAgo`, `stopped`) and stop reset. |

Error codes are stable strings (`element_unavailable`, `element_disabled`, `stale_snapshot`,
`window_gone`, `point_occluded`, `activation_failed`, `input_blocked`, `stopped_by_user`,
`user_active`, `too_many_pending_operations`, `timeout`, `unsupported`, …). Structured
`RpcError.details` carries delivery metadata (`delivery: "not_started" | "partial" | "unknown"`,
`completedChars`, `totalChars`, `opId`) so the Node layer never replays partial physical input.

### Why these Windows choices

- **One cached subtree request per snapshot.** `ElementFromHandleBuildCache` with
  `TreeScope_Subtree` fetches every property in one cross-process round trip; `rootElementId`
  uses `BuildUpdatedCache` for fast subtree refreshes. The default view filters
  `IsOffscreen = false` inside UIA so providers like Chromium skip off-screen content.
- **Patterns before pixels.** Invoke, Toggle, SelectionItem, ExpandCollapse, RangeValue,
  and Value work on background windows and never move the pointer.
- **Cross-process input serialization & RAII safety.** Physical input acquires a named
  mutex (`Local\open-cu-physical-input-v1`, recovering cleanly from `WAIT_ABANDONED`) and
  guarantees modifier keys, mouse buttons, and cursor position are released on any error
  or Esc abort.
- **`PrintWindow(PW_RENDERFULLCONTENT)` with RAII GDI & Set-of-Mark rendering.** Captures
  the window's own pixels without leaking overlapping windows, restores `SelectObject`
  before `GetDIBits`, supports optional `region` cropping, renders post-resize Set-of-Mark
  numbered element badges (`annotations`) with built-in 5×7 bitmap digits and overlap
  avoidance (zero extra crates), and reports explicit `fallbackReason` whenever screen
  fallback is needed.
- **Per-monitor DPI awareness (`PER_MONITOR_AWARE_V2`)** so UIA rectangles, window rects,
  `SendInput`, and screenshots share one physical-pixel coordinate space.
- **Bounded MTA worker pool & operation registry.** Blocking UIA actions run on a
  16-worker reusable MTA pool tracked in a 64-entry registry (`operationStatus` /
  `listOperations`) rather than spawning unbounded threads.

## Helper lifecycle & runtime (`helper.ts`, `runtime.ts`, `fs-util.ts`)

- **Generation-scoped helper sessions (`helper.ts`).** Each spawned helper process lives
  in an isolated `ProcessSession` with a monotonic `generation`. Late `exit`, `error`, or
  `stdout` events from a retired helper process can never reject calls on its replacement.
  Broken `stdin` writes fail immediately (`helper_write_failed`); timeouts detach and
  terminate the child (`SIGTERM`, plus 2 s `SIGKILL` on non-Windows); caller `AbortSignal`
  cancels without killing a healthy helper.
- **Context isolation & execution queue (`runtime.ts`).** Top-level state-reading and
  mutating tool calls acquire a lease on `ExecutionQueue` (with `AbortSignal` support while
  queued) and thread an explicit `OperationContext` (`operationId`, `tool`, `signal`,
  `progress`, `trace`, optional `batch`, `helperGeneration`). There is no ambient shared
  batch state on `Computer`. Leases release at `pending: true` boundaries so newly opened
  modal dialogs remain immediately operable.
- **Phase timings & structured receipts (`runtime.ts`).** `TraceRecorder` tracks
  `queueMs`, `windowsMs`, `snapshotMs`, `resolveMs`, `deliverMs`, `waitMs`, `outcomeMs`,
  `captureMs`, `renderMs`, `totalMs`, `helperCalls`, `snapshots`, `windowInventories`,
  `providerCalls`, and `responseBytes`. Every action returns an `ActionReceipt` or
  `BatchReceipt` in MCP `structuredContent` alongside text output, and optionally streams
  NDJSON traces via `OCU_TRACE=1` or `OCU_TRACE_FILE`.
- **Atomic file writes (`fs-util.ts`).** Config files, `.env` credential files, CLI
  session identities, and `last-client.json` write through `writeFileAtomic` (temp file in
  the same directory + atomic rename, with safe fallback if Windows refuses an in-place rename).

## State model (`state.ts`)

`WindowState` holds the latest snapshot of one window along with `windowGeneration`
(`"${hwnd}:${pid}:${processStartTime ?? processName}"`), `helperGeneration`,
`truncationReason`, `visitedNodes`, and `scope`. When a window handle is reused by a new
process or the helper restarts, state is cleanly recreated instead of serving stale handles.

Each element receives a stable **index** from `IdentityMap`, keyed by its runtime id (with
intra-snapshot duplicate disambiguation `#dup1`, `#dup2`, … or path fallback):

- indices stay stable across refreshes for as long as the element exists;
- historical dead entries are bounded by an LRU cap (`4096`), never evicting indices alive
  in the latest snapshot;
- diffs report only genuine changes;
- the CLI persists session identities atomically in a temp file so indices survive across
  CLI commands.

`ScreenshotMapping` stores capture provenance (`source`, `fallbackReason`, `takenAt`,
`dpi`, `snapshotId`, `windowGeneration`) and refuses coordinate translation if the window
was resized, moved across DPI scales, or replaced since the capture.

## Rendering & untrusted content hygiene (`view.ts`)

The tree becomes Codex-style lines:

```text
<index> <role> (<states>) <name>, Value: …, Description: …, Shortcut: …, Secondary Actions: …, ID: …
```

| Transform | Behavior |
|---|---|
| Drop chrome and invisible elements | Title bars (including UWP/WinUI ones), scroll bars, separators, zero-size unnamed leaves. |
| Hoist unnamed wrappers | Unnamed `Pane`/`Group` containers with no actions disappear; children move up. |
| Drop echo labels | Redundant `text` labels immediately before the control they name. |
| Merge plain text runs and inline links | Splits become one line: `86 text … see [Personal computer](#87).` Text nodes carrying `value`, `helpText`, `!enabled`, or `selected` are never merged away. |
| Prompt-injection hygiene | `clean()` strips invisible zero-width characters (`U+200B–200F`, `U+2060–206F`, `U+FEFF`), Unicode bidi overrides/isolates (`U+202A–202E`, `U+2066–2069`), and C0/C1 controls. `fenceUntrustedText()` wraps `read_text` and `clipboard` reads in escaped `<untrusted_ui_content source="…">` tags. |
| Budgeted views & scoping | `buildView(state, { rootIndex? })` scopes rendering to a subtree. `renderView` enforces both `maxLines` and `maxChars` (`32000` default), prioritizing focused + ancestors → interactive → remaining lines, and emits explicit view + snapshot `truncationReason` markers. Multi-term `query` filters match AND-first with an automatic OR fallback note. |

`diffViews` compares two views by index, ignoring pure focus moves (reported on a dedicated
line). When more than 60 lines or 60% of the view change, an action returns the full view
instead of a diff.

## Local wait conditions (`conditions.ts`)

`wait_for` (and `wait_for` steps inside `perform_actions`) evaluates 11 deterministic
predicates locally with zero external model calls:

- **Element/value/focus conditions:** `element_present`, `element_absent`,
  `element_enabled`, `element_disabled`, `value_equals`, `value_contains`, `focused`
  (addressable by `element_index`, `selector`, or `target`).
- **Text conditions:** `text_contains`, `text_absent` (case-insensitive by default,
  optional `case_sensitive`).
- **Window conditions:** `window_opened`, `window_closed` (polled cheaply via
  `listWindows` only, without taking snapshots).

`waitForCondition` uses adaptive backoff (`50 → 100 → 200 → 250 ms`), supports
`AbortSignal`, emits MCP progress notifications, and aborts immediately with
`stopped_by_user` if the user presses Esc.

## Actions, smart batching & decision targeting (`computer.ts`, `decisions.ts`, `gemini.ts`, `jev.ts`)

Every action runs through the same pipeline:

1. **Resolve window (`apps.ts`).** Equal-score matches break ties by foreground →
   non-minimized → Z-order. Disabled main windows follow a cycle-safe loop (up to 8 hops)
   through nested modal dialogs to the active top dialog.
2. **Hot-reloaded policy (`policy.ts`).** Re-reads `config.json` from disk so tightening
   `approval`, `approvedApps`, or `blockedApps` applies immediately without restart.
3. **Target resolution (`targets.ts`, `decisions.ts`).** Supports `element_index`,
   deterministic 0-model `selector` (`resolveSelector`), exact role-aware names, validated
   LRU `ResolutionCache` hits, or decision models (`gemini-decision-2` default in
   `gemini.ts` with optional multimodal `gemini.visual`, or TypeSafe Jev in `jev.ts`, with
   `FallbackDecisionClient` failover and lexical fallback).
4. **Delivery.** Accessibility patterns first (select → toggle → invoke → expand/collapse
   → default action → focus → physical click). Physical retries on `user_active` occur
   only when `delivery === "not_started"`—partial input is never replayed.
5. **Smart batching (`perform_actions`).** Runs steps under a single isolated
   `BatchContext`, skipping intermediate post-step snapshots and long settles between
   independent synchronous field edits or before `wait`/`wait_for` steps, halting
   unconditionally on safety/fatal errors (`stopped_by_user`, `cancelled`, `window_gone`,
   `app_blocked`, `app_not_approved`), and returning `isError: true` plus `BatchReceipt` on
   any failed or partial batch.
6. **Outcome check.** Waits `settleMs`, diffs state, reports new dialogs/focus, and
   optionally checks `expect` (including screenshot-assisted verification with Gemini
   Decision 2 when `gemini.visual` is `"auto"` or `"always"`).

## Overlay

While an agent uses an app, the helper shows a blue glow around the edges of that
window's monitor, plus a label at the top centre: `"open-cu is using <App> · Esc to stop"`.

- **Trigger:** `overlayShow { hwnd, label, idleMs }` on resolved app windows and batch steps.
- **Lifetime:** fades in, gently breathes, and fades out after `idleMs` (15 s default);
  Esc hides it immediately (`overlayHide`).
- **Never in the way:** click-through (`WS_EX_TRANSPARENT` + `WS_EX_NOACTIVATE` on Windows;
  nonactivating `NSPanel` on macOS), excluded from screen capture (`WDA_EXCLUDEFROMCAPTURE`
  on Windows; excluded in ScreenCaptureKit on macOS), and omitted from `listWindows` and
  occlusion checks. `OCU_OVERLAY_CAPTURE=1` makes it capturable for docs.
- **Off switch:** `"overlay": false` in config or `OCU_OVERLAY=0`.

## Typing

`typeText` types the way a keyboard does so WinUI and complex desktop apps never drop or
scramble characters:

1. Maps characters through the target window's keyboard layout to real keys plus Shift or
   AltGr, falling back to Unicode packets only for layout-untypable characters (emoji,
   dead keys, other scripts).
2. Groups characters by modifier state and verifies each group landed before switching
   modifiers, using truthful readback (`verified` | `unverified` | `unavailable`).
3. Long text is split on grapheme boundaries into bounded chunks with cooperative Esc
   checks (`<= 10 ms` polling) and `maxDurationMs`, returning exact `completedChars` /
   `totalChars` and `delivery: "partial"` if interrupted rather than replaying.

## Policy (`policy.ts`)

- **Blocks:** none built in. Only executables or macOS bundle IDs listed in `blockedApps`
  are refused; `list_apps` marks them `[blocked]` without window titles.
- **Approval:** `all` (default, `off` accepted as alias), `prompt` (MCP elicitation where
  supported; dismissed/cancelled prompts are never treated as denials), or `allowlist`.
  There is no MCP tool that approves apps.
- **Input guard:** physical Esc latches a 20 s stop; physical keyboard/mouse activity
  within 700 ms causes `user_active`. Only timestamps are stored, never keystrokes.

## WSL2 interop (`platform.ts`)

When Node runs on Linux inside WSL2 (`isWsl()` checks `WSL_DISTRO_NAME`, `WSL_INTEROP`,
and `/proc/version`), `selectPlatform()` instantiates `WslWindowsPlatform`:

- verifies `/proc/sys/fs/binfmt_misc/WSLInterop` (or `WSL_INTEROP`) is active and that
  `native/windows/bin/ocu-win.exe` is executable;
- forwards every `OCU_*` environment variable to Windows child processes via `WSLENV`;
- runs `ocu-win.exe`, `powershell.exe`, and `explorer.exe` with `cwd: "/mnt/c"` and
  canonical `/mnt/c/Windows/...` path fallbacks to avoid UNC path warnings.

## macOS helper

`native/macos/Sources/` implements the NDJSON protocol v2 helper in Swift 5 using public
macOS APIs (`AXUIElement`, `CGEvent`, `ScreenCaptureKit`, `Carbon.HIToolbox`,
`NSWorkspace`, `NSPanel`). `npm run build:native` on macOS produces an ad-hoc-signed
universal `native/macos/bin/ocu-mac` (`arm64` + `x86_64`, macOS 14+). `OCU_MACOS_HELPER`
can point to a local build.

- **Windows, display metrics & AX context reuse (`Windows.swift`):** Core Graphics window
  IDs paired with `NSRunningApplication` process/bundle identities, `processStartTime`,
  and frame/title-matched AX windows. Display bounds and scale use thread-safe CoreGraphics
  queries (`CGGetActiveDisplayList`, `CGDisplayBounds`, `CGDisplayCopyDisplayMode`)
  instead of touching AppKit `NSScreen` off the main thread. Application `AXUIElement`
  handles (and `AXManualAccessibility`) are cached per `(pid, launchTime)` and window AX
  elements are reused across multi-step operations. Implements `windowAction` (`activate`,
  `minimize`, `maximize`, `restore`, `close`, `move`, `resize`).
- **Accessibility batching & `OperationRegistry` (`Accessibility.swift`, `RPC.swift`):**
  Fetches scalar AX properties in one IPC call per element via
  `AXUIElementCopyMultipleAttributeValues` (skipping `.axError` values), bounds
  `AXChildren` reads, sanitizes non-finite numbers before JSON serialization (with a
  guaranteed valid JSON error fallback), sets a system-wide AX messaging timeout, and
  supports scoped `snapshot` (`rootElementId`, `snapshotId`, `timeoutMs`). Blocking
  `elementAction` calls run behind a bounded 16-worker concurrency gate tracked in a
  64-entry `OperationRegistry` (`operationStatus`, `listOperations`) returning `pending` +
  `opId` when dialogs block.
- **Physical input, guard & clipboard (`Input.swift`):** Prefers native AX actions over
  mouse input; a listen-only event tap enforces the Esc stop guard (actions fail closed if
  the guard cannot start) and `ping` reports `accessibility`, `screenRecording`, and
  `inputMonitoring` preflight status. Serializes physical input across processes via a
  `flock()` mutex (`PhysicalInputLease`), translates semantic keyboard shortcuts through
  the active keyboard layout via `UCKeyTranslate` on the main thread (including trailing
  `+` chords), sends Return/Tab via virtual keycodes, tracks truthful `delivery` /
  `verification` / `completedChars`, and implements `clipboardGet` / `clipboardSet` via
  `NSPasteboard.general` on the main thread.
- **Screenshots & reusable overlay (`Capture.swift`, `Overlay.swift`):** `ScreenCaptureKit`
  captures windows independently of overlapping windows under a unified capture deadline
  (`scale` = display points per image pixel), supporting optional `region` cropping and
  Set-of-Mark `annotations` (role-colored bounding boxes and numbered badges returning
  `annotatedCount`) plus capture/encode telemetry. `Overlay.swift` reuses its 4 edge + 1
  banner nonactivating click-through `NSPanel`s across `show`/`hide` cycles and honors
  `OCU_OVERLAY_CAPTURE=1`.
- **Protocol v2 build status:** `native/macos/Sources/` has full `v0.3.0` protocol v2
  parity and Set-of-Mark rendering, while the committed `native/macos/bin/ocu-mac` binary
  (built from the earlier protocol v1 tree) is awaiting universal binary rebuild
  (`npm run build:native`) and live E2E verification on a macOS 14+ contributor host. Older
  v1 helpers degrade cleanly on Node via `ping.capabilities` feature negotiation.

API references: [AXIsProcessTrusted](https://developer.apple.com/documentation/applicationservices/1460720-axisprocesstrusted),
[CGEvent](https://developer.apple.com/documentation/coregraphics/cgevent),
[ScreenCaptureKit screenshots](https://developer.apple.com/documentation/screencapturekit/scscreenshotmanager).
