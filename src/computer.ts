// The tool implementations, independent of MCP. The server (server.ts) and the CLI
// (cli.ts) are thin wrappers around this class.

import { readFileSync, statSync } from "node:fs";
import { type Resolved, aliasExe, displayName, matchScore, parseWindowId, resolveWindow } from "./apps.ts";
import {
  isWindowCondition,
  type StateCondition,
  type WaitCondition,
  type WindowCondition,
  waitForCondition,
} from "./conditions.ts";
import { type Config, configPath, LAST_CLIENT_FILE, loadConfig } from "./config.ts";
import {
  createDecisionBudget,
  type DecisionBudget,
  type DecisionClient,
  type DecisionImage,
  ProviderCallError,
  type Resolution,
  ResolutionCache,
  resolveSelector,
  resolveTarget,
  verifyOutcome,
} from "./decisions.ts";
import { ToolError, errorMessage } from "./errors.ts";
import type { HelperCallOptions } from "./helper.ts";
import type { Platform } from "./platform.ts";
import { Approvals, type AskUser, appIdentity, assertNotBlocked, blockReason } from "./policy.ts";
import type {
  DeliveryState,
  ElementActionResult,
  HelperMethod,
  HelperMethods,
  PingResult,
  RawSnapshot,
  Rect,
  ScreenshotAnnotation,
  TextVerificationState,
  WindowActionKind,
  WindowInfo,
} from "./protocol.ts";
import { createFallbackDecisionClient } from "./providers.ts";
import {
  type ActionReceipt,
  type BatchReceipt,
  createOperationId,
  ExecutionQueue,
  type ObservationReceipt,
  type OperationContext,
  type ProgressReporter,
  sleepAbortable,
  type StepReceipt,
  type StructuredReceipt,
  throwIfAborted,
  TraceRecorder,
} from "./runtime.ts";
import { IdentityMap, type StateNode, windowGenerationOf, WindowState } from "./state.ts";
import { type Purpose, type StructuredSelector, describeCandidate, isInteractiveNode } from "./targets.ts";
import {
  type View,
  type ViewDiff,
  buildView,
  clean,
  diffSize,
  diffViews,
  fenceUntrustedText,
  renderDiff,
  renderLine,
  renderView,
  windowHeader,
} from "./view.ts";

export type ToolOutput = {
  text: string;
  images?: { data: string; mimeType: string }[];
  isError?: boolean;
  structured?: StructuredReceipt;
};

export type ToolCallOptions = {
  signal?: AbortSignal | undefined;
  progress?: ProgressReporter | undefined;
};

export type ReturnState = "diff" | "full" | "none";
export type Direction = "up" | "down" | "left" | "right";
export type MouseButton = "left" | "right" | "middle";

type AppArgs = { app?: string | undefined; window?: string | number | undefined };
type ElementArgs = AppArgs & {
  element_index?: string | number | undefined;
  target?: string | undefined;
  selector?: StructuredSelector | undefined;
};
type OutcomeArgs = { return_state?: ReturnState | undefined; expect?: string | undefined };

export type ClickArgs = ElementArgs &
  OutcomeArgs & {
    x?: number | undefined;
    y?: number | undefined;
    click_count?: number | undefined;
    mouse_button?: MouseButton | undefined;
    modifiers?: string[] | undefined;
    click_method?: "auto" | "accessibility" | "physical" | undefined;
  };
export type SetValueArgs = ElementArgs & OutcomeArgs & { value: string };
export type TypeTextArgs = ElementArgs & OutcomeArgs & { text: string };
export type PressKeyArgs = AppArgs & OutcomeArgs & { key: string; repeat?: number | undefined };
export type ScrollArgs = ElementArgs &
  OutcomeArgs & { direction: Direction; pages?: number | undefined; x?: number | undefined; y?: number | undefined };
export type DragArgs = AppArgs & OutcomeArgs & { from_x: number; from_y: number; to_x: number; to_y: number };
export type SecondaryArgs = ElementArgs & OutcomeArgs & { action: string };
export type StateArgs = AppArgs & {
  include_screenshot?: boolean | undefined;
  annotate?: boolean | undefined;
  query?: string | undefined;
  include_offscreen?: boolean | undefined;
  root_element_index?: string | number | undefined;
  include_tree?: boolean | undefined;
  max_chars?: number | undefined;
  region?: Rect | undefined;
};
export type FindArgs = AppArgs & {
  description?: string | undefined;
  selector?: StructuredSelector | undefined;
  purpose?: Purpose | undefined;
  limit?: number | undefined;
};
export type WaitForArgs = AppArgs & {
  condition: WaitCondition["kind"];
  element_index?: string | number | undefined;
  target?: string | undefined;
  selector?: StructuredSelector | undefined;
  value?: string | undefined;
  text?: string | undefined;
  case_sensitive?: boolean | undefined;
  title_contains?: string | undefined;
  timeout_ms?: number | undefined;
  poll_ms?: number | undefined;
  return_state?: ReturnState | undefined;
};
export type WindowActionArgs = AppArgs & {
  action: WindowActionKind;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
};
export type ReadTextArgs = ElementArgs & {
  max_length?: number | undefined;
};
export type ClipboardArgs = {
  action: "read" | "write";
  text?: string | undefined;
  max_length?: number | undefined;
};

export type Step = {
  action:
    | "click"
    | "set_value"
    | "type_text"
    | "press_key"
    | "scroll"
    | "perform_secondary_action"
    | "drag"
    | "wait"
    | "wait_for";
  element_index?: string | number | undefined;
  target?: string | undefined;
  selector?: StructuredSelector | undefined;
  x?: number | undefined;
  y?: number | undefined;
  from_x?: number | undefined;
  from_y?: number | undefined;
  value?: string | undefined;
  text?: string | undefined;
  key?: string | undefined;
  repeat?: number | undefined;
  direction?: Direction | undefined;
  pages?: number | undefined;
  name?: string | undefined;
  mouse_button?: MouseButton | undefined;
  click_count?: number | undefined;
  modifiers?: string[] | undefined;
  click_method?: "auto" | "accessibility" | "physical" | undefined;
  to_x?: number | undefined;
  to_y?: number | undefined;
  ms?: number | undefined;
  condition?: WaitCondition["kind"] | undefined;
  case_sensitive?: boolean | undefined;
  title_contains?: string | undefined;
  timeout_ms?: number | undefined;
  poll_ms?: number | undefined;
};
export type BatchArgs = AppArgs & OutcomeArgs & { actions: Step[]; stop_on_error?: boolean | undefined };

type ElementParams = HelperMethods["elementAction"]["params"];
type ElementActionName = ElementParams["action"];

type InternalContext = OperationContext & {
  budget?: DecisionBudget | undefined;
};

type StepExecResult = {
  summary: string[];
  delivery: DeliveryState;
  pending: boolean;
  nativeOpId?: string | undefined;
  node?: StateNode | undefined;
  targetRef?: ActionReceipt["target"] | undefined;
  progress?: ActionReceipt["progress"] | undefined;
  actionKind?: string | undefined;
  staleRefreshed?: boolean | undefined;
  skipOutcomeSnapshot?: boolean | undefined;
  skipOutcomeSettle?: boolean | undefined;
  textOverride?: string | undefined;
};

/** Roles where a click means "choose this", not "activate this". */
const SELECT_ROLES = new Set(["ListItem", "TreeItem", "TabItem", "RadioButton", "DataItem"]);
const TEXT_ROLES = new Set(["Edit", "Document"]);
const OPAQUE_SURFACE_ROLES = new Set(["Pane", "Custom", "Document", "Image"]);
const NAVIGATING_CLICK_ROLES = new Set(["Button", "SplitButton", "Hyperlink", "TabItem", "MenuItem", "Menu"]);
const FATAL_BATCH_ERRORS = new Set(["stopped_by_user", "cancelled", "window_gone", "app_blocked", "app_not_approved"]);
const MAX_RETAINED_WINDOWS = 32;
const TYPE_TEXT_CHUNK_GRAPHEMES = 200;

export type ComputerOptions = {
  config: Config;
  platform: Platform;
  /** Active decision provider (Gemini Decisions API or TypeSafe Jev). */
  decisions?: DecisionClient | undefined;
  /** Backwards-compatible alias for `decisions`. */
  jev?: DecisionClient | undefined;
  askUser?: AskUser | undefined;
  /** Persisted element identities, so indices survive across CLI invocations. */
  identities?: Map<number, IdentityMap> | undefined;
};

function readRawConfig(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function splitGraphemeChunks(text: string, maxGraphemes = TYPE_TEXT_CHUNK_GRAPHEMES): { chunks: string[]; totalChars: number } {
  if (!text) return { chunks: [], totalChars: 0 };
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const graphemes: string[] = [];
  for (const segment of segmenter.segment(text)) graphemes.push(segment.segment);
  const totalChars = graphemes.length;
  if (totalChars <= maxGraphemes) return { chunks: [text], totalChars };
  const chunks: string[] = [];
  for (let i = 0; i < totalChars; i += maxGraphemes) {
    chunks.push(graphemes.slice(i, i + maxGraphemes).join(""));
  }
  return { chunks, totalChars };
}

function countInteractiveDescendants(node: StateNode): number {
  let count = 0;
  const stack = [...node.children];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (isInteractiveNode(current)) {
      count += 1;
      if (count > 2) return count;
    }
    for (const child of current.children) stack.push(child);
  }
  return count;
}

function intersectRect(a: Rect, b: Rect): Rect | undefined {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const width = x2 - x1;
  const height = y2 - y1;
  return width > 0 && height > 0 ? { x: x1, y: y1, width, height } : undefined;
}

const ACTIONABLE_ANNOTATION_ACTIONS = new Set([
  "invoke",
  "toggle",
  "select",
  "expand",
  "collapse",
  "setValue",
  "scroll",
  "defaultAction",
]);

/**
 * Select on-screen, positive-area interactive elements for Set-of-Mark screenshot badges,
 * clipped/filtered to `region` if provided and capped at `maxAnnotations` (prioritizing
 * focused + enabled interactive controls in view order).
 */
export function buildScreenshotAnnotations(
  state: WindowState,
  view: View | undefined,
  region?: Rect,
  maxAnnotations = 120,
): ScreenshotAnnotation[] {
  if (maxAnnotations <= 0) return [];

  const winRect = state.window.rect;
  const hasWinRect = winRect.width > 0 && winRect.height > 0;
  let clipBounds: Rect | undefined;
  if (region) {
    if (region.width <= 0 || region.height <= 0) return [];
    clipBounds = hasWinRect ? intersectRect(winRect, region) : region;
    if (!clipBounds) return [];
  } else if (hasWinRect) {
    clipBounds = winRect;
  }

  const orderedNodes: StateNode[] = [];
  if (view) {
    for (const line of view.lines) {
      orderedNodes.push(line.node);
      if (line.inline) {
        for (const inlineNode of line.inline) orderedNodes.push(inlineNode);
      }
    }
  } else {
    for (const node of state.byIndex.values()) orderedNodes.push(node);
  }

  const seen = new Set<number>();
  const focused: ScreenshotAnnotation[] = [];
  const enabled: ScreenshotAnnotation[] = [];
  const disabled: ScreenshotAnnotation[] = [];

  for (const node of orderedNodes) {
    if (seen.has(node.index)) continue;
    seen.add(node.index);
    if (node === state.root || node.role === "Window") continue;
    if (node.offscreen) continue;
    if (node.rect.width <= 0 || node.rect.height <= 0) continue;
    const actionable =
      isInteractiveNode(node) || node.actions.some((action) => ACTIONABLE_ANNOTATION_ACTIONS.has(action));
    if (!actionable) continue;

    const clipped = clipBounds ? intersectRect(node.rect, clipBounds) : { ...node.rect };
    if (!clipped) continue;

    const entry: ScreenshotAnnotation = {
      index: node.index,
      rect: clipped,
      role: node.role,
    };
    if (node.focused) focused.push(entry);
    else if (node.enabled) enabled.push(entry);
    else disabled.push(entry);
  }

  return [...focused, ...enabled, ...disabled].slice(0, maxAnnotations);
}

function hasLargeOpaqueSurface(state: WindowState): boolean {
  const winArea = state.window.rect.width * state.window.rect.height;
  if (winArea <= 0) return false;
  for (const node of state.byIndex.values()) {
    if (node === state.root || node.offscreen) continue;
    if (!OPAQUE_SURFACE_ROLES.has(node.role)) continue;
    const area = Math.max(0, node.rect.width) * Math.max(0, node.rect.height);
    if (area / winArea < 0.35) continue;
    if (countInteractiveDescendants(node) <= 2) return true;
  }
  return false;
}

function formatSelector(selector: StructuredSelector): string {
  const parts: string[] = [];
  if (selector.role) parts.push(`role=${selector.role}`);
  if (selector.name) parts.push(`name=${JSON.stringify(selector.name)}`);
  if (selector.name_contains) parts.push(`name_contains=${JSON.stringify(selector.name_contains)}`);
  if (selector.automation_id) parts.push(`automation_id=${JSON.stringify(selector.automation_id)}`);
  if (selector.within) parts.push(`within=${JSON.stringify(selector.within)}`);
  if (selector.value !== undefined) parts.push(`value=${JSON.stringify(selector.value)}`);
  if (selector.enabled !== undefined) parts.push(`enabled=${selector.enabled}`);
  return `{${parts.join(", ")}}`;
}

function isNavigatingKey(key: string | undefined): boolean {
  if (!key) return false;
  const parts = key
    .trim()
    .toLowerCase()
    .split("+")
    .map((p) => p.trim());
  const base = parts[parts.length - 1] ?? "";
  return base === "enter" || base === "return" || base === "escape" || base === "esc" || (parts.includes("alt") && base === "f4");
}

function hasStepElementTargeting(step: Step): boolean {
  return (
    (step.element_index !== undefined && step.element_index !== "") ||
    Boolean(step.target?.trim()) ||
    step.selector !== undefined
  );
}

function isNonNavigatingFieldEdit(step: Step, result: StepExecResult): boolean {
  if (result.pending || result.staleRefreshed) return false;
  if (step.action === "set_value") {
    return result.node?.role === "Edit" || result.node?.role === "Document";
  }
  if (step.action === "type_text") {
    return true;
  }
  if (step.action === "click" || step.action === "perform_secondary_action") {
    if (result.actionKind === "toggle" && result.node?.role === "CheckBox") return true;
    if (result.actionKind === "select" && (result.node?.role === "RadioButton" || result.node?.role === "ListItem")) {
      return true;
    }
  }
  return false;
}

function shouldRefreshBetweenSteps(step: Step, result: StepExecResult, nextStep: Step): boolean {
  // Rule (a) wait / wait_for always manage their own post-wait observation.
  if (nextStep.action === "wait") return false;
  if (nextStep.action === "wait_for") {
    if (nextStep.condition && isWindowCondition({ kind: nextStep.condition } as WaitCondition)) return false;
    return false;
  }

  // Always refresh on pending operations, stale-handle retry, or navigating keys (Enter/Escape/Return).
  if (result.pending || result.staleRefreshed) return true;
  if (step.action === "press_key" && isNavigatingKey(step.key)) return true;

  // Always refresh after navigating clicks (button/link/tab/menu or coordinate clicks).
  if (step.action === "click") {
    const isNavigatingClick = !result.node || NAVIGATING_CLICK_ROLES.has(result.node.role);
    if (isNavigatingClick) return true;
  }

  // Rule (a): next step does not need an updated element tree (press_key or untargeted type_text).
  if (nextStep.action === "press_key") return false;
  if (nextStep.action === "type_text" && !hasStepElementTargeting(nextStep)) return false;

  // Rule (b): next step targets by element_index AND current step was a non-navigating synchronous field edit.
  const nextTargetsByIndex = nextStep.element_index !== undefined && nextStep.element_index !== "";
  if (nextTargetsByIndex && isNonNavigatingFieldEdit(step, result)) return false;

  return true;
}

function observationOf(state: WindowState): ObservationReceipt {
  return {
    windowId: state.hwnd,
    windowGeneration: state.windowGeneration,
    snapshotId: state.snapshotId,
    helperGeneration: state.helperGeneration,
    truncated: state.truncated,
    ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
    ...(state.visitedNodes !== undefined ? { visitedNodes: state.visitedNodes } : {}),
    ...(state.scope ? { scope: state.scope } : {}),
    ...(state.screenshot?.source ? { screenshotSource: state.screenshot.source } : {}),
    ...(state.screenshot?.fallbackReason ? { screenshotFallbackReason: state.screenshot.fallbackReason } : {}),
  };
}

function targetRefOf(state: WindowState, node?: StateNode): ActionReceipt["target"] {
  return {
    windowId: state.hwnd,
    windowGeneration: state.windowGeneration,
    app: state.window.processName,
    ...(node ? { elementIndex: node.index, elementName: clean(node.name, 120) || undefined, role: node.role } : {}),
  };
}

function buildWaitCondition(args: WaitForArgs): WaitCondition {
  switch (args.condition) {
    case "window_opened":
    case "window_closed":
      return {
        kind: args.condition,
        ...(args.app ? { app: args.app } : {}),
        ...(parseWindowId(args.window) !== undefined ? { window_id: parseWindowId(args.window) } : {}),
        ...(args.title_contains ? { title_contains: args.title_contains } : {}),
      };
    case "text_contains":
    case "text_absent":
      if (!args.text) throw new ToolError("bad_params", `${args.condition} requires non-empty \`text\`.`);
      return {
        kind: args.condition,
        text: args.text,
        ...(args.case_sensitive !== undefined ? { case_sensitive: args.case_sensitive } : {}),
      };
    case "value_equals":
    case "value_contains":
      if (args.value === undefined) throw new ToolError("bad_params", `${args.condition} requires \`value\`.`);
      return {
        kind: args.condition,
        value: args.value,
        ...(args.element_index !== undefined ? { element_index: args.element_index } : {}),
        ...(args.target !== undefined ? { target: args.target } : {}),
        ...(args.selector !== undefined ? { selector: args.selector } : {}),
      };
    case "element_present":
    case "element_absent":
    case "element_enabled":
    case "element_disabled":
    case "focused":
      return {
        kind: args.condition,
        ...(args.element_index !== undefined ? { element_index: args.element_index } : {}),
        ...(args.target !== undefined ? { target: args.target } : {}),
        ...(args.selector !== undefined ? { selector: args.selector } : {}),
      };
    default:
      throw new ToolError("bad_params", `Unknown wait_for condition "${String(args.condition)}".`);
  }
}

export class Computer {
  readonly config: Config;
  readonly platform: Platform;
  readonly decisions: DecisionClient | undefined;
  readonly approvals: Approvals;
  private readonly queue = new ExecutionQueue();
  private readonly resolutionCache = new ResolutionCache();
  private readonly states = new Map<number, WindowState>();
  private readonly views = new Map<number, View>();
  private readonly identities: Map<number, IdentityMap>;
  private screenshotCounter = 0;
  private lastConfigPath: string;
  private lastConfigRaw: string | undefined;
  private cachedCapabilities: { generation: number; caps: Set<string> } | undefined;

  constructor(options: ComputerOptions) {
    this.config = options.config;
    this.platform = options.platform;
    this.decisions =
      "decisions" in options
        ? options.decisions
        : "jev" in options
          ? options.jev
          : createFallbackDecisionClient(options.config);
    this.lastConfigPath = configPath();
    this.lastConfigRaw = readRawConfig(this.lastConfigPath);
    this.approvals = new Approvals(options.config, options.askUser, () => {
      this.syncPolicyFromDisk();
      return this.config;
    });
    this.identities = options.identities ?? new Map();
  }

  /** Pick up edits to approval, approvedApps, and blockedApps on disk without overwriting in-memory test configs. */
  private syncPolicyFromDisk(): void {
    const path = configPath();
    const raw = readRawConfig(path);
    if (raw === undefined) {
      this.lastConfigPath = path;
      this.lastConfigRaw = undefined;
      return;
    }
    if (path === this.lastConfigPath && raw === this.lastConfigRaw) return;
    this.lastConfigPath = path;
    this.lastConfigRaw = raw;
    try {
      const fresh = loadConfig();
      this.approvals.syncFromConfig(fresh);
    } catch {
      // Keep the settings the server started with.
    }
  }

  private get helper() {
    return this.platform.helper;
  }

  private helperGeneration(): number {
    return this.helper.generation ?? 0;
  }

  private get accessibilityName(): string {
    return this.platform.name === "macos" ? "macOS Accessibility" : "UI Automation";
  }

  get identityMaps(): Map<number, IdentityMap> {
    return this.identities;
  }

  /** Latest tracked window metadata (PID and generation) for CLI session persistence. */
  get windowMetadata(): Map<number, { pid: number; windowGeneration: string }> {
    const out = new Map<number, { pid: number; windowGeneration: string }>();
    for (const [hwnd, state] of this.states) {
      out.set(hwnd, { pid: state.window.pid, windowGeneration: state.windowGeneration });
    }
    return out;
  }

  private createContext(tool: string, callOptions?: ToolCallOptions): InternalContext {
    const operationId = createOperationId(tool);
    const trace = new TraceRecorder(operationId, tool);
    const budget = this.decisions
      ? createDecisionBudget(this.decisions.settings.transactionBudgetMs ?? 8000, callOptions?.signal)
      : undefined;
    return {
      operationId,
      tool,
      ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
      ...(callOptions?.progress ? { progress: callOptions.progress } : {}),
      trace,
      helperGeneration: this.helperGeneration(),
      ...(budget ? { budget } : {}),
    };
  }

  private async runSerialized(
    tool: string,
    callOptions: ToolCallOptions | undefined,
    fn: (ctx: InternalContext) => Promise<ToolOutput>,
  ): Promise<ToolOutput> {
    const ctx = this.createContext(tool, callOptions);
    const lease = await this.queue.acquire(ctx.signal);
    ctx.trace.add("queueMs", lease.queueMs);
    try {
      return await fn(ctx);
    } finally {
      lease.release();
    }
  }

  private async callHelper<M extends HelperMethod>(
    ctx: InternalContext,
    method: M,
    params: HelperMethods[M]["params"],
    options?: number | HelperCallOptions,
  ): Promise<HelperMethods[M]["result"]> {
    ctx.trace.recordHelperCall(method);
    const opts: HelperCallOptions =
      typeof options === "number"
        ? { timeoutMs: options, signal: ctx.signal }
        : { ...options, signal: options?.signal ?? ctx.signal };
    const hasOpts = opts.timeoutMs !== undefined || opts.signal !== undefined;
    const result = hasOpts ? await this.helper.call(method, params, opts) : await this.helper.call(method, params);
    ctx.helperGeneration = this.helperGeneration();
    return result;
  }

  private async isGuardStopped(): Promise<boolean> {
    try {
      const guard = await this.helper.call("guardStatus", {});
      return Boolean(guard.stopped);
    } catch {
      return false;
    }
  }

  private async assertNotStopped(): Promise<void> {
    if (await this.isGuardStopped()) {
      throw new ToolError(
        "stopped_by_user",
        "The user pressed Escape to stop open-cu. Stop and check with the user before continuing.",
        { delivery: "not_started" },
      );
    }
  }

  // ---------------------------------------------------------------- windows

  private async windows(ctx: InternalContext): Promise<{ all: WindowInfo[]; apps: WindowInfo[] }> {
    const all = await ctx.trace.measure("windowsMs", () => this.callHelper(ctx, "listWindows", { includeAll: true }));
    return { all, apps: all.filter((window) => window.appWindow) };
  }

  /** Resolve, police and approve the target window; snapshot it if it is new. */
  private async open(
    args: AppArgs,
    ctx: InternalContext,
    options: { snapshot?: boolean; autoRestore?: boolean } = {},
  ): Promise<{ state: WindowState; resolved: Resolved; all: WindowInfo[]; restoreNote?: string }> {
    throwIfAborted(ctx.signal, "not_started");
    this.syncPolicyFromDisk();
    const { all, apps } = await this.windows(ctx);
    if (this.states.size > MAX_RETAINED_WINDOWS) {
      const live = new Set(all.map((w) => w.hwnd));
      for (const [hwnd, existing] of this.states) {
        if (!live.has(hwnd)) {
          this.resolutionCache.invalidateWindow(existing.windowGeneration);
          this.resolutionCache.invalidateWindow(hwnd);
          this.states.delete(hwnd);
          this.views.delete(hwnd);
          this.identities.delete(hwnd);
        }
      }
    }
    const resolved = resolveWindow(all, apps, args.app, parseWindowId(args.window));
    assertNotBlocked(resolved.window, this.config);
    await this.approvals.ensure(resolved.window);

    const currentHelperGen = this.helperGeneration();
    const nextWindowGen = windowGenerationOf(resolved.window);
    let state = this.states.get(resolved.window.hwnd);
    if (state && (state.windowGeneration !== nextWindowGen || state.helperGeneration !== currentHelperGen)) {
      this.resolutionCache.invalidateWindow(state.windowGeneration);
      this.resolutionCache.invalidateWindow(state.hwnd);
      if (state.windowGeneration !== nextWindowGen) {
        this.identities.delete(resolved.window.hwnd);
      }
      this.states.delete(resolved.window.hwnd);
      this.views.delete(resolved.window.hwnd);
      state = undefined;
    }
    if (!state) {
      let identities = this.identities.get(resolved.window.hwnd);
      if (!identities) {
        identities = new IdentityMap();
        this.identities.set(resolved.window.hwnd, identities);
      }
      state = new WindowState(resolved.window, identities, currentHelperGen);
      this.states.set(resolved.window.hwnd, state);
    }
    state.window = resolved.window;

    let restoreNote: string | undefined;
    if ((options.autoRestore ?? true) && state.window.minimized) {
      const activated = await ctx.trace.measure("deliverMs", () =>
        this.callHelper(ctx, "activateWindow", { hwnd: state.hwnd }),
      );
      if (activated?.window) state.window = activated.window;
      const restoreWait = this.config.settleMs > 50 ? 250 : this.config.settleMs;
      await ctx.trace.measure("waitMs", () => sleepAbortable(restoreWait, ctx.signal));
      restoreNote = "Restored minimized window.";
    }

    this.touch(state, ctx);
    if ((options.snapshot ?? true) && !state.root) await this.refresh(state, ctx);
    return { state, resolved, all, ...(restoreNote ? { restoreNote } : {}) };
  }

  /** Keep the "agent is using your computer" overlay up on this window's screen. */
  private touch(state: WindowState, ctx: InternalContext): void {
    if (!this.config.overlay) return;
    ctx.trace.recordHelperCall("overlayShow");
    this.helper
      .call("overlayShow", { hwnd: state.hwnd, label: displayName(state.window), idleMs: this.config.overlayIdleMs })
      .catch(() => undefined);
  }

  private async refresh(
    state: WindowState,
    ctx: InternalContext,
    options: { includeOffscreen?: boolean; rootElementId?: number; snapshotId?: number } = {},
  ): Promise<View> {
    const includeOffscreen = options.includeOffscreen ?? false;
    const params: HelperMethods["snapshot"]["params"] = {
      hwnd: state.hwnd,
      includeOffscreen,
      ...(options.rootElementId !== undefined ? { rootElementId: options.rootElementId } : {}),
      ...(options.snapshotId !== undefined ? { snapshotId: options.snapshotId } : {}),
    };
    let snapshot = await ctx.trace.measure("snapshotMs", () => this.callHelper(ctx, "snapshot", params));
    // Chromium (Chrome, Edge, Electron apps) builds its page tree only once an
    // accessibility client asks; the first read shows browser chrome alone. Stop
    // immediately if no Document/WebArea exists, use O(N) check, and honor cancel/Esc.
    if (
      state.snapshotId === 0 &&
      options.rootElementId === undefined &&
      snapshot.window.className.startsWith("Chrome_WidgetWin")
    ) {
      const analyzeDocs = (nodes: RawSnapshot["nodes"]) => {
        const docIds = new Set<number>();
        for (const node of nodes) {
          if (node.role === "Document" || node.role === "WebArea") docIds.add(node.id);
        }
        if (docIds.size === 0) return { hasDoc: false, hasContent: false };
        for (const node of nodes) {
          if (docIds.has(node.parent)) return { hasDoc: true, hasContent: true };
        }
        return { hasDoc: true, hasContent: false };
      };
      let docState = analyzeDocs(snapshot.nodes);
      for (let attempt = 0; attempt < 16 && docState.hasDoc && !docState.hasContent; attempt++) {
        throwIfAborted(ctx.signal, "not_started");
        await this.assertNotStopped();
        await ctx.trace.measure("waitMs", () => sleepAbortable(250, ctx.signal));
        snapshot = await ctx.trace.measure("snapshotMs", () => this.callHelper(ctx, "snapshot", params));
        docState = analyzeDocs(snapshot.nodes);
      }
    }
    const updateInfo = state.update(snapshot, this.helperGeneration());
    if (updateInfo.windowGenerationChanged) {
      this.resolutionCache.invalidateWindow(state.hwnd);
    }
    const view = await ctx.trace.measure("renderMs", async () => buildView(state));
    this.views.set(state.hwnd, view);
    return view;
  }

  private view(state: WindowState): View {
    return this.views.get(state.hwnd) ?? buildView(state);
  }

  /**
   * Physical input with safe user_active retry:
   * ONLY auto-retry when delivery is explicitly "not_started" (or when a legacy helper omits
   * details on non-streaming single-shot calls). NEVER replay when delivery is "partial" or "unknown".
   */
  private async input<M extends "click" | "typeText" | "pressKey" | "scroll" | "drag">(
    ctx: InternalContext,
    method: M,
    params: HelperMethods[M]["params"],
    options?: HelperCallOptions,
  ): Promise<HelperMethods[M]["result"]> {
    const isStreaming =
      method === "typeText" ||
      method === "drag" ||
      (method === "pressKey" && ((params as HelperMethods["pressKey"]["params"]).repeat ?? 1) > 1);
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(ctx.signal, "not_started");
      try {
        return await ctx.trace.measure("deliverMs", () => this.callHelper(ctx, method, params, options));
      } catch (error) {
        if (!(error instanceof ToolError) || error.code !== "user_active" || attempt >= 6) throw error;
        const delivery = error.details?.delivery as DeliveryState | undefined;
        const canRetry = delivery === "not_started" || (!isStreaming && delivery === undefined);
        if (!canRetry) throw error;
        await ctx.trace.measure("waitMs", () => sleepAbortable(700, ctx.signal));
      }
    }
  }

  // ---------------------------------------------------------------- elements

  private node(state: WindowState, index: string | number): StateNode {
    const parsed = typeof index === "number" ? index : Number.parseInt(String(index).trim(), 10);
    if (!Number.isInteger(parsed)) throw new ToolError("bad_params", `element_index must be a number, not "${index}".`);
    const node = state.byIndex.get(parsed);
    if (!node) {
      throw new ToolError(
        "element_not_found",
        `Element ${parsed} is not in the current state of this window (it may have closed). Call get_app_state and use a current index.`,
      );
    }
    return node;
  }

  private async elementCall(
    ctx: InternalContext,
    state: WindowState,
    node: StateNode,
    action: ElementActionName,
    extra: Omit<ElementParams, "hwnd" | "elementId" | "action"> = {},
  ): Promise<{ result: ElementActionResult; staleRefreshed: boolean }> {
    const attempt = () =>
      ctx.trace.measure("deliverMs", () =>
        this.callHelper(ctx, "elementAction", {
          hwnd: state.hwnd,
          elementId: state.helperIds.get(node.index)!,
          snapshotId: state.snapshotId,
          action,
          ...extra,
        }),
      );
    try {
      return { result: await attempt(), staleRefreshed: false };
    } catch (error) {
      if (!(error instanceof ToolError) || !["element_unavailable", "stale_snapshot", "no_snapshot"].includes(error.code)) {
        throw error;
      }
      const delivery = error.details?.delivery as DeliveryState | undefined;
      if (delivery === "partial" || delivery === "unknown") throw error;
      // The element moved under us (or the helper restarted) before delivery. Same identity, fresh handle.
      await this.refresh(state, ctx);
      if (!state.byIndex.has(node.index)) {
        throw new ToolError(
          "element_gone",
          `Element ${node.index} no longer exists. The new state is available via get_app_state.`,
          { delivery: "not_started" },
        );
      }
      return { result: await attempt(), staleRefreshed: true };
    }
  }

  private async captureVisualImage(
    ctx: InternalContext,
    state: WindowState,
    resolution: DecisionImage["resolution"],
  ): Promise<DecisionImage | undefined> {
    if (ctx.signal?.aborted || ctx.budget?.isExpired()) return undefined;
    try {
      const shot = await ctx.trace.measure("captureMs", () =>
        this.callHelper(ctx, "screenshot", {
          hwnd: state.hwnd,
          maxEdge: 1024,
          format: "jpeg",
          quality: 75,
        }),
      );
      return { data: shot.data, mimeType: shot.mimeType, resolution };
    } catch {
      return undefined;
    }
  }

  private async resolve(ctx: InternalContext, state: WindowState, target: string, purpose: Purpose): Promise<Resolution> {
    // Resolve against fresh state: the agent describes what is on screen now.
    if (Date.now() - state.takenAt > 1500) await this.refresh(state, ctx);
    const resolveOpts = {
      budget: ctx.budget,
      signal: ctx.signal,
      cache: this.resolutionCache,
      onProviderCall: () => ctx.trace.recordProviderCall(),
    };
    let resolution = await ctx.trace.measure("resolveMs", () =>
      resolveTarget(state, this.view(state), target, purpose, this.decisions, resolveOpts),
    );
    // Optional Gemini Decision 2 visual disambiguation on ambiguous picks.
    const visualMode = this.config.gemini.visual ?? "off";
    if (
      resolution.decision === "ambiguous" &&
      this.decisions?.isReady() &&
      this.decisions.supportsVisual() &&
      (visualMode === "auto" || visualMode === "always") &&
      (!ctx.budget || !ctx.budget.isExpired()) &&
      !ctx.signal?.aborted
    ) {
      const imageResolution =
        this.config.gemini.imageResolution === "low" ? "high" : (this.config.gemini.imageResolution ?? "high");
      const image = await this.captureVisualImage(ctx, state, imageResolution);
      if (image) {
        try {
          resolution = await ctx.trace.measure("resolveMs", () =>
            resolveTarget(state, this.view(state), target, purpose, this.decisions, { ...resolveOpts, image }),
          );
        } catch (error) {
          if (error instanceof ProviderCallError && error.kind === "cancelled") {
            throw new ToolError("cancelled", "Operation cancelled by caller.", { delivery: "not_started" });
          }
          // Fall back to the text-only ambiguity result.
        }
      }
    }
    return resolution;
  }

  private providerLabel(method: Resolution["method"]): string {
    return method === "gemini" ? "Gemini" : "Jev";
  }

  private resolutionNote(target: string, resolution: Resolution, isSelector = false): string {
    const picked = resolution.candidate!;
    const how =
      resolution.method === "jev" || resolution.method === "gemini"
        ? `${this.providerLabel(resolution.method)}${resolution.cached ? ", cached" : ""}${resolution.visual ? ", visual" : ""}, confidence ${resolution.confidence?.toFixed(2)}, presence ${resolution.presence?.toFixed(2)}, ${resolution.ms} ms`
        : `${isSelector ? "selector" : resolution.method === "exact" ? "exact name" : "lexical"} match, ${resolution.ms} ms`;
    return `Target "${target}" → ${renderLine(picked.node)} (${how}).${resolution.reason ? ` ${resolution.reason}` : ""}`;
  }

  private ambiguity(target: string, resolution: Resolution, state?: WindowState, limit = 6): ToolError {
    const shown = resolution.ranked.filter(
      (entry, position) => position < 2 || entry.probability === undefined || entry.probability >= 0.02,
    );
    const lines = shown
      .slice(0, limit)
      .map(
        ({ candidate, probability }) =>
          `  ${describeCandidate(candidate)}${probability !== undefined ? `  (p=${probability.toFixed(2)})` : ""}`,
      );
    const head =
      resolution.decision === "absent"
        ? `No element matches "${target}".`
        : `Could not pick a single element for "${target}".`;
    const truncNote = state?.truncated
      ? ` Snapshot was truncated${state.truncationReason ? ` (${state.truncationReason})` : ""}${state.visitedNodes !== undefined ? ` after visiting ${state.visitedNodes} nodes` : ""}; the target may lie outside the captured tree.`
      : "";
    const body = lines.length ? `\nClosest candidates:\n${lines.join("\n")}` : "";
    return new ToolError(
      resolution.decision === "absent" ? "target_not_found" : "target_ambiguous",
      `${head}${resolution.reason ? ` ${resolution.reason}` : ""}${truncNote}${body}\nNothing was done. Retry with element_index, selector, or a more specific target.`,
      { delivery: "not_started" },
    );
  }

  private async pick(
    ctx: InternalContext,
    state: WindowState,
    args: ElementArgs,
    purpose: Purpose,
  ): Promise<{ node: StateNode; note?: string }> {
    if (args.element_index !== undefined && args.element_index !== "") {
      return { node: this.node(state, args.element_index) };
    }
    if (args.selector !== undefined) {
      if (Date.now() - state.takenAt > 1500) await this.refresh(state, ctx);
      const resolution = await ctx.trace.measure("resolveMs", async () =>
        resolveSelector(state, this.view(state), args.selector!, purpose),
      );
      const label = formatSelector(args.selector);
      if (resolution.decision !== "pick" || !resolution.candidate) throw this.ambiguity(label, resolution, state);
      return { node: resolution.candidate.node, note: this.resolutionNote(label, resolution, true) };
    }
    if (args.target?.trim()) {
      const resolution = await this.resolve(ctx, state, args.target.trim(), purpose);
      if (resolution.decision !== "pick" || !resolution.candidate) throw this.ambiguity(args.target, resolution, state);
      return { node: resolution.candidate.node, note: this.resolutionNote(args.target.trim(), resolution) };
    }
    throw new ToolError(
      "bad_params",
      "Pass element_index (from get_app_state), selector, or target (a short description of the element).",
      { delivery: "not_started" },
    );
  }

  /** Screen point for screenshot coordinates, corrected for window moves/DPI/generation. */
  private async toScreen(
    ctx: InternalContext,
    state: WindowState,
    x: number,
    y: number,
    currentWindow?: WindowInfo,
  ): Promise<{ x: number; y: number }> {
    // Outside a batch, begin() just refreshed state.window via listWindows.
    const current =
      currentWindow ??
      (ctx.batch
        ? (await ctx.trace.measure("windowsMs", () => this.callHelper(ctx, "listWindows", { includeAll: true }))).find(
            (w) => w.hwnd === state.hwnd,
          )
        : state.window);
    return state.toScreen(x, y, current);
  }

  private async fetchElementInfo(ctx: InternalContext, state: WindowState, node: StateNode) {
    const attempt = () =>
      this.callHelper(ctx, "elementInfo", {
        hwnd: state.hwnd,
        elementId: state.helperIds.get(node.index)!,
        snapshotId: state.snapshotId,
      });
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof ToolError) || !["element_unavailable", "stale_snapshot", "no_snapshot"].includes(error.code)) {
        throw error;
      }
      await this.refresh(state, ctx);
      if (!state.byIndex.has(node.index)) {
        throw new ToolError("element_gone", `Element ${node.index} no longer exists. The new state is available via get_app_state.`);
      }
      return attempt();
    }
  }

  private async centerOf(ctx: InternalContext, state: WindowState, node: StateNode): Promise<{ x: number; y: number }> {
    let info = await this.fetchElementInfo(ctx, state, node);
    if (info.node.offscreen && node.actions.includes("scrollIntoView")) {
      await this.elementCall(ctx, state, node, "scrollIntoView");
      await ctx.trace.measure("waitMs", () => sleepAbortable(100, ctx.signal));
      info = await this.fetchElementInfo(ctx, state, node);
    }
    if (info.clickablePoint) return info.clickablePoint;
    const { x, y, width, height } = info.node.rect;
    if (width <= 0 || height <= 0) {
      throw new ToolError("no_position", `Element ${node.index} has no on-screen position. Scroll it into view first.`);
    }
    return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
  }

  // ---------------------------------------------------------------- outcomes

  private async check(
    ctx: InternalContext,
    state: WindowState,
    action: string,
    expected: string,
    diff: ViewDiff,
    focusedLine: string | undefined,
    windows: string[],
    options: { windowClosed?: boolean } = {},
  ): Promise<{ text: string; expect?: ActionReceipt["expect"] }> {
    if (!this.decisions?.isReady()) {
      return {
        text: `Expectation "${expected}" not checked: ${this.decisions?.status().reason ?? "no decision model is enabled (run `open-cu gemini setup` or `open-cu jev setup`)"}. Read the changes above.`,
      };
    }
    const metThreshold = this.decisions.settings.expectMetThreshold ?? 0.75;
    const notMetThreshold = this.decisions.settings.expectNotMetThreshold ?? 0.25;
    const visualMode = this.config.gemini.visual ?? "off";
    const canVisual = !options.windowClosed && this.decisions.supportsVisual() && visualMode !== "off";
    const imgRes = this.config.gemini.imageResolution ?? "medium";
    const baseOpts = {
      budget: ctx.budget,
      signal: ctx.signal,
      onProviderCall: () => ctx.trace.recordProviderCall(),
    };
    const effectiveWindows = options.windowClosed ? ["The window closed.", ...windows] : windows;

    try {
      let verdict;
      if (canVisual && (visualMode === "always" || diffSize(diff) === 0)) {
        const image = await this.captureVisualImage(ctx, state, imgRes);
        verdict = await ctx.trace.measure("outcomeMs", () =>
          verifyOutcome(this.decisions!, state, action, expected, diff, focusedLine, effectiveWindows, {
            ...baseOpts,
            ...(image ? { image } : {}),
          }),
        );
      } else {
        verdict = await ctx.trace.measure("outcomeMs", () =>
          verifyOutcome(this.decisions!, state, action, expected, diff, focusedLine, effectiveWindows, baseOpts),
        );
        if (
          canVisual &&
          visualMode === "auto" &&
          verdict.probability > notMetThreshold &&
          verdict.probability < metThreshold &&
          (!ctx.budget || !ctx.budget.isExpired()) &&
          !ctx.signal?.aborted
        ) {
          const image = await this.captureVisualImage(ctx, state, imgRes);
          if (image) {
            verdict = await ctx.trace.measure("outcomeMs", () =>
              verifyOutcome(this.decisions!, state, action, expected, diff, focusedLine, effectiveWindows, {
                ...baseOpts,
                image,
              }),
            );
          }
        }
      }
      const p = verdict.probability;
      const verdictKind: "met" | "not_met" | "unclear" =
        p >= metThreshold ? "met" : p <= notMetThreshold ? "not_met" : "unclear";
      const label = verdictKind === "met" ? "likely met" : verdictKind === "not_met" ? "likely NOT met" : "unclear";
      return {
        text: `Expectation "${expected}": ${label} (${verdict.label}${verdict.visual ? ", visual" : ""} p=${p.toFixed(2)}, ${verdict.ms} ms).`,
        expect: {
          verdict: verdictKind,
          probability: p,
          provider: verdict.provider,
          ...(verdict.visual ? { visual: true } : {}),
        },
      };
    } catch (error) {
      if (error instanceof ProviderCallError && error.kind === "cancelled") {
        throw new ToolError("cancelled", "Operation cancelled by caller.", { delivery: "completed" });
      }
      return {
        text: `Expectation "${expected}" not checked: ${this.decisions.label} failed (${errorMessage(error).split("\n")[0]}).`,
      };
    }
  }

  /** Wait for the UI, re-read it, describe what changed, and build a structured ActionReceipt. */
  private async outcome(
    ctx: InternalContext,
    state: WindowState,
    before: View,
    beforeWindows: WindowInfo[],
    step: StepExecResult,
    args: OutcomeArgs,
  ): Promise<ToolOutput> {
    const mode = args.return_state ?? "diff";
    if (!step.skipOutcomeSettle) {
      await ctx.trace.measure("waitMs", () =>
        sleepAbortable(this.config.settleMs + (step.pending ? 400 : 0), ctx.signal),
      );
    }
    const lines = [...step.summary];
    const { all } = await this.windows(ctx);
    let expectReceipt: ActionReceipt["expect"];
    let observation: ObservationReceipt | undefined;

    if (!all.some((w) => w.hwnd === state.hwnd)) {
      this.resolutionCache.invalidateWindow(state.windowGeneration);
      this.resolutionCache.invalidateWindow(state.hwnd);
      this.states.delete(state.hwnd);
      this.views.delete(state.hwnd);
      this.identities.delete(state.hwnd);
      lines.push("The window closed.");
      const remaining = all.filter((w) => w.pid === state.window.pid && w.title);
      const remainingNotes: string[] = [];
      if (remaining.length) {
        const note = `Other windows of this app: ${remaining.map((w) => `${w.hwnd} "${clean(w.title, 60)}"`).join(", ")}.`;
        lines.push(note);
        remainingNotes.push(note);
      }
      if (args.expect?.trim()) {
        const emptyDiff: ViewDiff = { added: [], removed: [...before.byIndex.values()], changed: [] };
        const checked = await this.check(
          ctx,
          state,
          step.summary.join(" "),
          args.expect.trim(),
          emptyDiff,
          undefined,
          remainingNotes,
          { windowClosed: true },
        );
        lines.push(checked.text);
        expectReceipt = checked.expect;
      }
      const text = lines.join("\n");
      const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
      const receipt: ActionReceipt = {
        status: step.pending ? "pending" : "ok",
        operationId: ctx.operationId,
        tool: ctx.tool,
        delivery: step.delivery,
        ...(step.nativeOpId ? { nativeOpId: step.nativeOpId } : {}),
        ...(step.targetRef ? { target: step.targetRef } : { target: targetRefOf(state, step.node) }),
        ...(step.progress ? { progress: step.progress } : {}),
        ...(expectReceipt ? { expect: expectReceipt } : {}),
        timings,
      };
      return { text, structured: receipt };
    }

    const known = new Set(beforeWindows.map((w) => w.hwnd));
    const sameAppHwnds = new Set(beforeWindows.filter((w) => w.pid === state.window.pid).map((w) => w.hwnd));
    sameAppHwnds.add(state.hwnd);
    const opened = all.filter(
      (w) =>
        !known.has(w.hwnd) &&
        w.title &&
        (w.pid === state.window.pid || (w.owner !== null && sameAppHwnds.has(w.owner)) || (w.foreground && !w.appWindow)),
    );
    const windowNotes = opened.map(
      (w) =>
        `New window: ${w.hwnd} "${clean(w.title, 80)}"${w.owner || !w.appWindow ? " (dialog)" : ""}. Pass window=${w.hwnd} to work in it.`,
    );

    if (mode === "none" && !args.expect?.trim()) {
      // Caller does not need the updated tree; mark cached state stale so the next call refreshes.
      state.takenAt = 0;
      lines.push(...windowNotes);
      observation = observationOf(state);
    } else {
      const after = step.skipOutcomeSnapshot ? this.view(state) : await this.refresh(state, ctx);
      observation = observationOf(state);
      const diff = await ctx.trace.measure("renderMs", async () => diffViews(before, after));
      if (mode === "full" || (mode === "diff" && diffSize(diff) > Math.max(60, after.lines.length * 0.6))) {
        lines.push(
          await ctx.trace.measure("renderMs", async () =>
            renderView(after, state, { maxLines: this.config.maxStateLines, maxChars: this.config.maxStateChars }),
          ),
        );
      } else if (mode === "diff") {
        lines.push(await ctx.trace.measure("renderMs", async () => renderDiff(diff)));
        if (after.focusedLine && after.focusedLine !== before.focusedLine) {
          lines.push(`The focused element is: ${after.focusedLine}`);
        }
      }
      lines.push(...windowNotes);
      if (args.expect?.trim()) {
        const checked = await this.check(
          ctx,
          state,
          step.summary.join(" "),
          args.expect.trim(),
          diff,
          after.focusedLine,
          windowNotes,
        );
        lines.push(checked.text);
        expectReceipt = checked.expect;
      }
    }

    const text = lines.join("\n");
    const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
    const receipt: ActionReceipt = {
      status: step.pending ? "pending" : "ok",
      operationId: ctx.operationId,
      tool: ctx.tool,
      delivery: step.delivery,
      ...(step.nativeOpId ? { nativeOpId: step.nativeOpId } : {}),
      ...(step.targetRef ? { target: step.targetRef } : { target: targetRefOf(state, step.node) }),
      ...(step.progress ? { progress: step.progress } : {}),
      ...(observation ? { observation } : {}),
      ...(expectReceipt ? { expect: expectReceipt } : {}),
      timings,
    };
    return { text, structured: receipt };
  }

  private async begin(
    args: AppArgs,
    ctx: InternalContext,
  ): Promise<{ state: WindowState; before: View; beforeWindows: WindowInfo[]; note?: string }> {
    if (ctx.batch) {
      this.touch(ctx.batch.state, ctx);
      return { state: ctx.batch.state, before: this.view(ctx.batch.state), beforeWindows: [] };
    }
    const { state, resolved, all, restoreNote } = await this.open(args, ctx);
    // Act on what is there now: re-read when the last observation is not fresh.
    if (Date.now() - state.takenAt > 1500) await this.refresh(state, ctx);
    const note = [resolved.note, restoreNote].filter(Boolean).join(" ");
    return { state, before: this.view(state), beforeWindows: all, ...(note ? { note } : {}) };
  }

  // ---------------------------------------------------------------- internal step executors

  /** Click an element the cheapest reliable way; returns how it was delivered. */
  private async clickNode(
    ctx: InternalContext,
    state: WindowState,
    node: StateNode,
    args: ClickArgs,
  ): Promise<{ how: string; pending: boolean; delivery: DeliveryState; nativeOpId?: string; actionKind: string; staleRefreshed: boolean }> {
    const button = args.mouse_button ?? "left";
    const count = args.click_count ?? 1;
    const plain = button === "left" && count === 1 && !args.modifiers?.length;
    const method = args.click_method ?? "auto";
    if (method !== "physical" && plain) {
      const has = (action: string) => node.actions.includes(action as never);
      let action: "invoke" | "toggle" | "select" | "expand" | "collapse" | "defaultAction" | "focus" | undefined;
      if (has("select") && SELECT_ROLES.has(node.role)) action = "select";
      else if (has("toggle")) action = "toggle";
      else if (has("invoke") && node.role !== "ComboBox") action = "invoke";
      else if (has("expand")) action = "expand";
      else if (has("collapse")) action = "collapse";
      else if (has("select")) action = "select";
      else if (has("defaultAction")) action = "defaultAction";
      else if (TEXT_ROLES.has(node.role) && node.focusable) action = "focus";
      if (action) {
        const { result, staleRefreshed } = await this.elementCall(ctx, state, node, action);
        return {
          how: `via ${this.accessibilityName} (${action})${result.pending ? "; the app is still handling it (it may have opened a modal dialog)" : ""}`,
          pending: !!result.pending,
          delivery: result.delivery ?? (result.pending ? "pending" : "completed"),
          ...(result.opId ? { nativeOpId: result.opId } : {}),
          actionKind: action,
          staleRefreshed,
        };
      }
      if (method === "accessibility") {
        throw new ToolError(
          "unsupported",
          `Element ${node.index} has no accessibility action for a click. Use click_method "physical".`,
          { delivery: "not_started" },
        );
      }
    }
    if (method === "accessibility") {
      throw new ToolError("unsupported", "Accessibility clicks are left single clicks without modifiers.", {
        delivery: "not_started",
      });
    }
    const point = await this.centerOf(ctx, state, node);
    const res = await this.input(ctx, "click", { ...point, hwnd: state.hwnd, button, count, modifiers: args.modifiers ?? [] });
    return {
      how: `with a physical ${button} ${count > 1 ? `${count}× ` : ""}click at its center`,
      pending: false,
      delivery: res.delivery ?? "completed",
      actionKind: "physical_click",
      staleRefreshed: false,
    };
  }

  private async execClick(
    ctx: InternalContext,
    state: WindowState,
    args: ClickArgs,
    note?: string,
  ): Promise<StepExecResult> {
    const summary: string[] = note ? [note] : [];
    if (args.x !== undefined && args.y !== undefined) {
      const point = await this.toScreen(ctx, state, args.x, args.y);
      const res = await this.input(ctx, "click", {
        ...point,
        hwnd: state.hwnd,
        button: args.mouse_button ?? "left",
        count: args.click_count ?? 1,
        modifiers: args.modifiers ?? [],
      });
      summary.push(`Clicked at (${args.x}, ${args.y}) in the screenshot.`);
      return {
        summary,
        delivery: res.delivery ?? "completed",
        pending: false,
        actionKind: "coordinate_click",
        targetRef: targetRefOf(state),
      };
    }
    const { node, note: resolved } = await this.pick(ctx, state, args, "click");
    if (resolved) summary.push(resolved);
    const result = await this.clickNode(ctx, state, node, args);
    summary.push(`Clicked ${node.index} ${clean(node.name) || node.role} ${result.how}.`);
    return {
      summary,
      delivery: result.delivery,
      pending: result.pending,
      nativeOpId: result.nativeOpId,
      node,
      targetRef: targetRefOf(state, node),
      actionKind: result.actionKind,
      staleRefreshed: result.staleRefreshed,
    };
  }

  /** Pick an option of a combo box or list by its visible name, searching both children and root popups. */
  private async chooseOption(ctx: InternalContext, state: WindowState, node: StateNode, value: string): Promise<string> {
    if (node.actions.includes("expand")) {
      await this.elementCall(ctx, state, node, "expand");
      await ctx.trace.measure("waitMs", () => sleepAbortable(150, ctx.signal));
      await this.refresh(state, ctx);
    }
    const wanted = value.trim().toLowerCase();
    const seen = new Set<number>();
    const options: StateNode[] = [];
    const addOption = (candidate: StateNode) => {
      if (seen.has(candidate.index)) return;
      seen.add(candidate.index);
      options.push(candidate);
    };
    const collect = (parent: StateNode) => {
      for (const child of parent.children) {
        if (child.actions.includes("select") || child.role === "ListItem") addOption(child);
        collect(child);
      }
    };
    const refreshedNode = state.byIndex.get(node.index) ?? node;
    collect(refreshedNode);
    // Also search window-root popup List / ListItem nodes (WPF, WinUI, WinForms DropDown popups).
    if (state.root) {
      for (const rootChild of state.root.children) {
        if (rootChild.index === refreshedNode.index) continue;
        if (rootChild.role === "List" || rootChild.role === "ListItem" || rootChild.role === "Menu" || rootChild.role === "Window") {
          if (rootChild.role === "ListItem" && (rootChild.actions.includes("select") || clean(rootChild.name))) {
            addOption(rootChild);
          }
          collect(rootChild);
        }
      }
    }
    const option =
      options.find((candidate) => clean(candidate.name).toLowerCase() === wanted) ??
      options.find((candidate) => clean(candidate.name).toLowerCase().startsWith(wanted));
    if (!option) {
      if (node.actions.includes("collapse") || node.actions.includes("expand")) {
        await this.elementCall(ctx, state, node, "collapse").catch(() => undefined);
      }
      const names = options
        .slice(0, 15)
        .map((candidate) => clean(candidate.name))
        .filter(Boolean);
      throw new ToolError(
        "option_not_found",
        `No option "${value}" in ${node.index}.${names.length ? ` Options: ${names.join(", ")}.` : ""}`,
        { delivery: "not_started" },
      );
    }
    await this.elementCall(ctx, state, option, "select");
    if (state.byIndex.get(node.index)?.expandState === "expanded") {
      await this.elementCall(ctx, state, node, "collapse").catch(() => undefined);
    }
    return `Selected option ${JSON.stringify(clean(option.name))} in ${node.index} ${clean(node.name) || node.role}.`;
  }

  /** Chunked, grapheme-safe keyboard typing with dynamic timeout, cancellation, progress, and partial-delivery tracking. */
  private async deliverTypeText(
    ctx: InternalContext,
    hwnd: number,
    text: string,
  ): Promise<{
    characters: number;
    completedChars: number;
    totalChars: number;
    unicodePackets: number;
    unconfirmed: number;
    foreground: boolean;
    verification: TextVerificationState;
    delivery: DeliveryState;
  }> {
    const { chunks, totalChars } = splitGraphemeChunks(text, TYPE_TEXT_CHUNK_GRAPHEMES);
    if (chunks.length === 0) {
      return {
        characters: 0,
        completedChars: 0,
        totalChars: 0,
        unicodePackets: 0,
        unconfirmed: 0,
        foreground: true,
        verification: "verified",
        delivery: "completed",
      };
    }

    let completedChars = 0;
    let unicodePackets = 0;
    let unconfirmed = 0;
    let foreground = true;
    let verification: TextVerificationState = "verified";

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      if (ctx.signal?.aborted) {
        if (completedChars > 0) {
          throw new ToolError(
            "cancelled",
            `Typing cancelled after ${completedChars} of ${totalChars} characters; do not replay the typed prefix.`,
            { delivery: "partial", completedChars, totalChars },
          );
        }
        throw new ToolError("cancelled", "Operation cancelled by caller.", {
          delivery: "not_started",
          completedChars: 0,
          totalChars,
        });
      }

      const chunkTimeoutMs = Math.max(15_000, chunk.length * 20 + 5_000);
      try {
        const res = await this.input(ctx, "typeText", { text: chunk, hwnd }, { timeoutMs: chunkTimeoutMs });
        const chunkCompleted = res.completedChars ?? res.characters ?? [...chunk].length;
        completedChars += chunkCompleted;
        unicodePackets += res.unicodePackets ?? 0;
        unconfirmed += res.unconfirmed ?? 0;
        if (res.foreground === false) foreground = false;
        const chunkVerif: TextVerificationState = res.verification ?? (res.unconfirmed > 0 ? "unverified" : "verified");
        if (chunkVerif === "unverified") verification = "unverified";
        else if (chunkVerif === "unavailable" && verification !== "unverified") verification = "unavailable";

        if (chunks.length > 1) {
          ctx.progress?.(completedChars, totalChars, `Typed ${completedChars}/${totalChars} characters`);
        }
      } catch (error) {
        const toolErr = error instanceof ToolError ? error : new ToolError("type_failed", errorMessage(error));
        const chunkPartial = typeof toolErr.details?.completedChars === "number" ? toolErr.details.completedChars : 0;
        const totalCompleted = completedChars + chunkPartial;
        if (totalCompleted > 0) {
          throw new ToolError(
            toolErr.code,
            `${toolErr.message} (${totalCompleted} of ${totalChars} characters already typed; inspect the field before continuing so you do not duplicate the typed prefix.)`,
            { ...(toolErr.details ?? {}), delivery: "partial", completedChars: totalCompleted, totalChars },
          );
        }
        throw new ToolError(toolErr.code, toolErr.message, {
          ...(toolErr.details ?? {}),
          completedChars: 0,
          totalChars,
        });
      }
    }

    return {
      characters: completedChars,
      completedChars,
      totalChars,
      unicodePackets,
      unconfirmed,
      foreground,
      verification,
      delivery: "completed",
    };
  }

  private async execSetValue(
    ctx: InternalContext,
    state: WindowState,
    args: SetValueArgs,
    note?: string,
  ): Promise<StepExecResult> {
    const summary: string[] = note ? [note] : [];
    const { node, note: resolved } = await this.pick(ctx, state, args, "set_value");
    if (resolved) summary.push(resolved);

    if (node.actions.includes("setValue")) {
      const { result, staleRefreshed } = await this.elementCall(ctx, state, node, "setValue", { value: args.value });
      const pending = !!result.pending;
      summary.push(
        `Set ${node.index} ${clean(node.name) || node.role} to ${JSON.stringify(clean(args.value, 120))}` +
          `${pending ? " (the app is still handling it)" : ""}.`,
      );
      if (typeof result.value === "string" && result.value.trim() !== args.value.trim()) {
        summary.push(`Warning: the element now reads ${JSON.stringify(clean(result.value, 120))}, not the requested value.`);
      }
      return {
        summary,
        delivery: result.delivery ?? (pending ? "pending" : "completed"),
        pending,
        nativeOpId: result.opId,
        node,
        targetRef: targetRefOf(state, node),
        actionKind: "setValue",
        staleRefreshed,
      };
    }
    if (node.role === "ComboBox" || node.role === "List") {
      summary.push(await this.chooseOption(ctx, state, node, args.value));
      return {
        summary,
        delivery: "completed",
        pending: false,
        node,
        targetRef: targetRefOf(state, node),
        actionKind: "chooseOption",
      };
    }
    if (node.focusable) {
      const { staleRefreshed } = await this.elementCall(ctx, state, node, "focus");
      await this.input(ctx, "pressKey", { key: this.platform.name === "macos" ? "cmd+a" : "ctrl+a", hwnd: state.hwnd });
      if (args.value === "") {
        await this.input(ctx, "pressKey", { key: "BackSpace", hwnd: state.hwnd });
        summary.push(`Element ${node.index} has no settable value; focused it, selected all and pressed BackSpace to clear it.`);
        return {
          summary,
          delivery: "completed",
          pending: false,
          node,
          targetRef: targetRefOf(state, node),
          actionKind: "keyboard_clear",
          staleRefreshed,
        };
      }
      const typed = await this.deliverTypeText(ctx, state.hwnd, args.value);
      summary.push(
        `Element ${node.index} has no settable value; focused it, selected all and typed ${typed.characters} characters instead.`,
      );
      if (!typed.foreground) {
        summary.push("Warning: the target window was not in the foreground during typing; verify the field below.");
      }
      if (typed.unconfirmed > 0) {
        summary.push(`Warning: the app did not confirm ${typed.unconfirmed} of them in time; check the text below.`);
      }
      return {
        summary,
        delivery: typed.delivery,
        pending: false,
        node,
        targetRef: targetRefOf(state, node),
        progress: {
          completedChars: typed.completedChars,
          totalChars: typed.totalChars,
          unconfirmed: typed.unconfirmed,
          verification: typed.verification,
        },
        actionKind: "keyboard_set_value",
        staleRefreshed,
      };
    }
    throw new ToolError("not_settable", `Element ${node.index} (${node.role}) cannot hold a value. Use click or type_text.`, {
      delivery: "not_started",
    });
  }

  private async execTypeText(
    ctx: InternalContext,
    state: WindowState,
    args: TypeTextArgs,
    note?: string,
  ): Promise<StepExecResult> {
    const summary: string[] = note ? [note] : [];
    let targetNode: StateNode | undefined;
    let staleRefreshed = false;
    if (
      (args.element_index !== undefined && args.element_index !== "") ||
      args.target?.trim() ||
      args.selector !== undefined
    ) {
      const { node, note: resolved } = await this.pick(ctx, state, args, "type");
      targetNode = node;
      if (resolved) summary.push(resolved);
      const focusRes = await this.elementCall(ctx, state, node, "focus");
      staleRefreshed = focusRes.staleRefreshed;
      summary.push(`Focused ${node.index} ${clean(node.name) || node.role}.`);
    }
    const typed = await this.deliverTypeText(ctx, state.hwnd, args.text);
    summary.push(`Typed ${typed.characters} characters.`);
    if (!typed.foreground) {
      summary.push("Warning: the target window was not in the foreground during typing; verify the text below.");
    }
    if (typed.unconfirmed > 0) {
      summary.push(`Warning: the app did not confirm ${typed.unconfirmed} of them in time; check the text below.`);
    }
    return {
      summary,
      delivery: typed.delivery,
      pending: false,
      node: targetNode,
      targetRef: targetRefOf(state, targetNode),
      progress: {
        completedChars: typed.completedChars,
        totalChars: typed.totalChars,
        unconfirmed: typed.unconfirmed,
        verification: typed.verification,
      },
      actionKind: "typeText",
      staleRefreshed,
    };
  }

  private async execPressKey(
    ctx: InternalContext,
    state: WindowState,
    args: PressKeyArgs,
    note?: string,
  ): Promise<StepExecResult> {
    const res = await this.input(ctx, "pressKey", { key: args.key, hwnd: state.hwnd, repeat: args.repeat ?? 1 });
    const summary = [
      ...(note ? [note] : []),
      `Pressed ${args.key}${(args.repeat ?? 1) > 1 ? ` ×${args.repeat}` : ""}.`,
      ...(res.foreground === false ? ["Warning: the target window was not in the foreground during key press."] : []),
    ];
    return {
      summary,
      delivery: res.delivery ?? "completed",
      pending: false,
      targetRef: targetRefOf(state),
      actionKind: "pressKey",
    };
  }

  private scrollable(state: WindowState, node: StateNode): StateNode | undefined {
    if (node.actions.includes("scroll")) return node;
    return state.ancestors(node).find((ancestor) => ancestor.actions.includes("scroll"));
  }

  private async execScroll(
    ctx: InternalContext,
    state: WindowState,
    args: ScrollArgs,
    note?: string,
  ): Promise<StepExecResult> {
    const summary: string[] = note ? [note] : [];
    const pages = Math.max(args.pages ?? 1, 0.1);
    const notches = Math.max(1, Math.round(pages * 5));
    const wheel = (point: { x: number; y: number }) => {
      const vertical = args.direction === "up" || args.direction === "down";
      const sign = args.direction === "down" || args.direction === "right" ? 1 : -1;
      return this.input(ctx, "scroll", {
        ...point,
        hwnd: state.hwnd,
        dx: vertical ? 0 : sign * notches,
        dy: vertical ? sign * notches : 0,
      });
    };
    if (args.x !== undefined && args.y !== undefined) {
      const res = await wheel(await this.toScreen(ctx, state, args.x, args.y));
      summary.push(`Scrolled ${args.direction} at (${args.x}, ${args.y}).`);
      return {
        summary,
        delivery: res.delivery ?? "completed",
        pending: false,
        targetRef: targetRefOf(state),
        actionKind: "scroll",
      };
    }
    const { node, note: resolved } = await this.pick(ctx, state, args, "scroll");
    if (resolved) summary.push(resolved);
    const container = this.scrollable(state, node);
    if (container) {
      const whole = Number.isInteger(pages);
      const { result, staleRefreshed } = await this.elementCall(ctx, state, container, "scroll", {
        direction: args.direction,
        page: whole,
        amount: whole ? pages : Math.max(1, Math.round(pages * 4)),
      });
      summary.push(
        `Scrolled ${container.index} ${clean(container.name) || container.role} ${args.direction} by ${pages} page(s) via ${this.accessibilityName}.`,
      );
      return {
        summary,
        delivery: result.delivery ?? "completed",
        pending: !!result.pending,
        nativeOpId: result.opId,
        node: container,
        targetRef: targetRefOf(state, container),
        actionKind: "scroll",
        staleRefreshed,
      };
    }
    const res = await wheel(await this.centerOf(ctx, state, node));
    summary.push(`Scrolled ${args.direction} with the mouse wheel over ${node.index}.`);
    return {
      summary,
      delivery: res.delivery ?? "completed",
      pending: false,
      node,
      targetRef: targetRefOf(state, node),
      actionKind: "scroll",
    };
  }

  private async execDrag(
    ctx: InternalContext,
    state: WindowState,
    args: DragArgs,
    note?: string,
  ): Promise<StepExecResult> {
    const current = ctx.batch
      ? (await ctx.trace.measure("windowsMs", () => this.callHelper(ctx, "listWindows", { includeAll: true }))).find(
          (w) => w.hwnd === state.hwnd,
        )
      : state.window;
    if (!current) throw new ToolError("window_gone", "The window has closed.", { delivery: "not_started" });
    const from = await this.toScreen(ctx, state, args.from_x, args.from_y, current);
    const to = await this.toScreen(ctx, state, args.to_x, args.to_y, current);
    const res = await this.input(ctx, "drag", { from, to, hwnd: state.hwnd });
    const summary = [
      ...(note ? [note] : []),
      `Dragged from (${args.from_x}, ${args.from_y}) to (${args.to_x}, ${args.to_y}).`,
    ];
    return {
      summary,
      delivery: res.delivery ?? "completed",
      pending: false,
      targetRef: targetRefOf(state),
      actionKind: "drag",
    };
  }

  private async execSecondaryAction(
    ctx: InternalContext,
    state: WindowState,
    args: SecondaryArgs,
    note?: string,
  ): Promise<StepExecResult> {
    const summary: string[] = note ? [note] : [];
    const { node, note: resolved } = await this.pick(ctx, state, args, "secondary");
    if (resolved) summary.push(resolved);
    const name = args.action.trim().toLowerCase().replace(/[\s_-]+/g, " ");
    const label = `${node.index} ${clean(node.name) || node.role}`;
    const scroll = name.match(/^scroll (up|down|left|right)$/);
    if (scroll) {
      const container = this.scrollable(state, node) ?? node;
      const { result, staleRefreshed } = await this.elementCall(ctx, state, container, "scroll", {
        direction: scroll[1] as Direction,
        page: true,
        amount: 1,
      });
      summary.push(`Scrolled ${container.index} ${scroll[1]} one page.`);
      return {
        summary,
        delivery: result.delivery ?? "completed",
        pending: !!result.pending,
        nativeOpId: result.opId,
        node: container,
        targetRef: targetRefOf(state, container),
        actionKind: "scroll",
        staleRefreshed,
      };
    }
    if (["show menu", "context menu", "show context menu", "right click", "menu"].includes(name)) {
      try {
        const { result, staleRefreshed } = await this.elementCall(ctx, state, node, "showContextMenu");
        summary.push(`Opened the context menu of ${label}.`);
        return {
          summary,
          delivery: result.delivery ?? "completed",
          pending: !!result.pending,
          nativeOpId: result.opId,
          node,
          targetRef: targetRefOf(state, node),
          actionKind: "showContextMenu",
          staleRefreshed,
        };
      } catch (error) {
        // Only fall back to physical right-click when the element does not support showContextMenu.
        // Never swallow stopped_by_user, window_gone, cancelled, or other errors!
        if (!(error instanceof ToolError) || error.code !== "unsupported") throw error;
        const res = await this.input(ctx, "click", {
          ...(await this.centerOf(ctx, state, node)),
          hwnd: state.hwnd,
          button: "right",
        });
        summary.push(`Right-clicked ${label}.`);
        return {
          summary,
          delivery: res.delivery ?? "completed",
          pending: false,
          node,
          targetRef: targetRefOf(state, node),
          actionKind: "right_click",
        };
      }
    }
    if (name === "read text") {
      const { result, staleRefreshed } = await this.elementCall(ctx, state, node, "readText", { maxLength: 20_000 });
      const fenced = fenceUntrustedText(label, result.text ?? "");
      return {
        summary: [...summary, `Text of ${label}:`],
        textOverride: `${[...summary, `Text of ${label}:`].join("\n")}\n${fenced}`,
        delivery: result.delivery ?? "completed",
        pending: false,
        node,
        targetRef: targetRefOf(state, node),
        actionKind: "readText",
        staleRefreshed,
      };
    }
    const mapping: Record<string, ElementActionName> = {
      expand: "expand",
      collapse: "collapse",
      toggle: "toggle",
      select: "select",
      "add to selection": "addToSelection",
      "remove from selection": "removeFromSelection",
      focus: "focus",
      raise: "focus",
      "scroll into view": "scrollIntoView",
      "scroll to visible": "scrollIntoView",
      invoke: "invoke",
      press: "invoke",
      "default action": "defaultAction",
    };
    const action = mapping[name];
    if (!action) {
      throw new ToolError(
        "unknown_action",
        `Unknown secondary action "${args.action}". Use one listed in the element's line, or: Expand, Collapse, Scroll Up/Down/Left/Right, Show Menu, Toggle, Select, Focus, Scroll Into View, Invoke, Read Text.`,
        { delivery: "not_started" },
      );
    }
    const { result, staleRefreshed } = await this.elementCall(ctx, state, node, action);
    const pending = !!result.pending;
    summary.push(`Performed ${args.action} on ${label}${pending ? " (the app is still handling it)" : ""}.`);
    return {
      summary,
      delivery: result.delivery ?? (pending ? "pending" : "completed"),
      pending,
      nativeOpId: result.opId,
      node,
      targetRef: targetRefOf(state, node),
      actionKind: action,
      staleRefreshed,
    };
  }

  // ---------------------------------------------------------------- tools

  async listApps(args: { include_installed?: boolean | undefined } = {}, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    const ctx = this.createContext("list_apps", callOptions);
    this.syncPolicyFromDisk();
    const { all, apps } = await this.windows(ctx);
    const groups = new Map<number, WindowInfo[]>();
    for (const window of apps) groups.set(window.pid, [...(groups.get(window.pid) ?? []), window]);
    const lines = ["Running apps (pass the name as `app`, or a window id as `window`):"];
    for (const windows of groups.values()) {
      const first = windows[0]!;
      const identity = appIdentity(first);
      const tags: string[] = [];
      const block = blockReason(first, this.config);
      if (block) tags.push("blocked");
      else if (this.approvals.isApproved(identity)) tags.push("approved");
      if (block) {
        // The user blocked this app; its window titles stay private.
        lines.push(`- ${displayName(first)} — ${identity.exe} [blocked]`);
        continue;
      }
      const dialogs = all.filter(
        (w) => w.pid === first.pid && w.owner && windows.some((main) => main.hwnd === w.owner) && w.title,
      );
      const listed = [...windows, ...dialogs]
        .map(
          (w) =>
            `${w.hwnd} "${clean(w.title, 70)}"${w.owner ? " (dialog)" : ""}${w.minimized ? " (minimized)" : ""}${w.foreground ? " (foreground)" : ""}`,
        )
        .join("; ");
      lines.push(`- ${displayName(first)} — ${identity.exe}${tags.length ? ` [${tags.join(", ")}]` : ""} — windows: ${listed}`);
    }
    if (args.include_installed) {
      const installed = await this.platform.installedApps();
      lines.push("", `Installed apps (${installed.length}; start one with launch_app):`);
      lines.push(...installed.map((app) => `- ${app.name}`));
    }
    const text = lines.join("\n");
    ctx.trace.finish(Buffer.byteLength(text, "utf8"));
    return { text };
  }

  async launchApp(args: { app: string }, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    const ctx = this.createContext("launch_app", callOptions);
    throwIfAborted(ctx.signal, "not_started");
    this.syncPolicyFromDisk();
    await this.assertNotStopped();

    const name = args.app.trim();
    if (!name) throw new ToolError("bad_params", "Pass the app name to launch.");
    // A path (C:\Tools\app.exe) is started as is; a name is looked up among installed apps.
    const isPath = /[\\/]/.test(name);
    const installed = isPath ? [] : await this.platform.installedApps();
    const lower = name.toLowerCase();
    const alias = aliasExe(name, this.platform.name)?.toLowerCase();
    const matches = installed.filter(
      (app) =>
        app.name.toLowerCase() === lower ||
        app.id.toLowerCase() === lower ||
        app.bundleId?.toLowerCase() === lower ||
        (alias && app.processName?.toLowerCase() === alias),
    );
    // Start-menu names are localized ("Lommeregner"); package ids are not ("Microsoft.WindowsCalculator…").
    const compact = lower.replace(/\s+/g, "");
    const byId = (app: { id: string }) =>
      (app.id.split("!")[0] ?? "")
        .toLowerCase()
        .split(/[._]/)
        .some((part) => part === compact || part === `windows${compact}`);
    const loose = matches.length
      ? matches
      : installed
          .filter((app) => app.name.toLowerCase().includes(lower))
          .concat(installed.filter((app) => !app.name.toLowerCase().includes(lower) && byId(app)));
    if (loose.length > 1 && !matches.length) {
      throw new ToolError(
        "app_ambiguous",
        `Several installed apps match "${name}": ${loose.slice(0, 8).map((app) => app.name).join(", ")}. Use the exact name.`,
      );
    }
    const base = name.split(/[\\/]/).pop() ?? name;
    const program =
      loose[0]?.processName ??
      aliasExe(base, this.platform.name) ??
      (this.platform.name === "macos" || /\.exe$/i.test(base) ? base : `${base}.exe`);
    const fake: WindowInfo = {
      hwnd: 0,
      title: name,
      className: "",
      pid: 0,
      processName: program,
      exePath: null,
      bundleId: loose[0]?.bundleId,
      rect: { x: 0, y: 0, width: 0, height: 0 },
      minimized: false,
      maximized: false,
      foreground: false,
      enabled: true,
      owner: null,
      appWindow: true,
      dpi: 96,
    };
    assertNotBlocked(fake, this.config);
    const beforeList = await ctx.trace.measure("windowsMs", () =>
      this.callHelper(ctx, "listWindows", { includeAll: true }),
    );
    const before = new Set(beforeList.map((w) => w.hwnd));
    const fallbackProgram = isPath ? name : (alias ?? name);
    const launched = await ctx.trace.measure("deliverMs", () =>
      this.platform.launch(loose[0] ?? { program: fallbackProgram }),
    );

    const matchesRequestedApp = (w: WindowInfo): boolean => {
      if (launched && typeof launched.pid === "number") return w.pid === launched.pid;
      if (before.has(w.hwnd)) return false;
      if (matchScore(w, name) > 0 || matchScore(w, program) > 0 || matchScore(w, base) > 0) return true;
      if (loose[0]) {
        if (matchScore(w, loose[0].name) > 0) return true;
        if (loose[0].processName && matchScore(w, loose[0].processName) > 0) return true;
        if (loose[0].bundleId && w.bundleId?.toLowerCase() === loose[0].bundleId.toLowerCase()) return true;
      }
      return false;
    };

    let waited = 0;
    for (let attempt = 0; waited < 15_000; attempt++) {
      throwIfAborted(ctx.signal, "completed");
      await this.assertNotStopped();
      const delay = attempt < 4 ? 100 : 250;
      await ctx.trace.measure("waitMs", () => sleepAbortable(delay, ctx.signal));
      waited += delay;
      const list = await ctx.trace.measure("windowsMs", () => this.callHelper(ctx, "listWindows", {}));
      const fresh = list.filter(matchesRequestedApp);
      const window = fresh.find((w) => blockReason(w, this.config) === undefined) ?? fresh[0];
      if (window) {
        assertNotBlocked(window, this.config);
        const text = `Started ${loose[0]?.name ?? name}: window ${window.hwnd} "${clean(window.title, 80)}" (${window.processName}). Call get_app_state with window=${window.hwnd} to read it.`;
        const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
        const receipt: ActionReceipt = {
          status: "ok",
          operationId: ctx.operationId,
          tool: "launch_app",
          delivery: "completed",
          target: {
            windowId: window.hwnd,
            windowGeneration: windowGenerationOf(window),
            app: window.processName,
          },
          timings,
        };
        return { text, structured: receipt };
      }
    }
    const text = `Asked ${this.platform.name === "macos" ? "macOS" : "Windows"} to start ${loose[0]?.name ?? name}, but no matching new window appeared within 15 s. It may already be running; call list_apps.`;
    const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
    return {
      text,
      structured: {
        status: "ok",
        operationId: ctx.operationId,
        tool: "launch_app",
        delivery: "completed",
        timings,
      },
    };
  }

  async getAppState(args: StateArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("get_app_state", callOptions, async (ctx) => {
      const { state, resolved, restoreNote } = await this.open(args, ctx, { snapshot: false });
      const includeTree = args.include_tree ?? true;
      const annotate = args.annotate === true && args.include_screenshot !== false;
      const lines: string[] = [];
      if (resolved.note) lines.push(resolved.note);
      if (restoreNote) lines.push(restoreNote);

      let view: View | undefined;
      if (includeTree) {
        const includeOffscreen = args.include_offscreen ?? false;
        if (args.root_element_index !== undefined && args.root_element_index !== "") {
          let freshlySnapshotted = false;
          if (!state.root) {
            await this.refresh(state, ctx, { includeOffscreen });
            freshlySnapshotted = true;
          }
          const rootNode = this.node(state, args.root_element_index);
          const helperId = state.helperIds.get(rootNode.index);
          if (!freshlySnapshotted && helperId !== undefined && state.snapshotId > 0) {
            try {
              await this.refresh(state, ctx, {
                includeOffscreen,
                rootElementId: helperId,
                snapshotId: state.snapshotId,
              });
            } catch (error) {
              if (
                !(error instanceof ToolError) ||
                !["element_unavailable", "stale_snapshot", "no_snapshot", "unsupported"].includes(error.code)
              ) {
                throw error;
              }
              await this.refresh(state, ctx, { includeOffscreen });
            }
          }
          view =
            state.scope === "subtree"
              ? this.view(state)
              : await ctx.trace.measure("renderMs", async () => buildView(state, { rootIndex: rootNode.index }));
        } else {
          view = await this.refresh(state, ctx, { includeOffscreen });
        }
        lines.push(
          await ctx.trace.measure("renderMs", async () =>
            renderView(view!, state, {
              maxLines: this.config.maxStateLines,
              maxChars: args.max_chars ?? this.config.maxStateChars,
              query: args.query,
            }),
          ),
        );
      } else {
        if (annotate) {
          view = state.root
            ? this.view(state)
            : await this.refresh(state, ctx, { includeOffscreen: args.include_offscreen ?? false });
        }
        lines.push(windowHeader(state));
        lines.push("(Accessibility tree omitted because include_tree=false.)");
      }

      const others = resolved.others.filter((w) => w.hwnd !== state.hwnd);
      if (others.length) {
        lines.push(
          `Other windows of this app: ${others.map((w) => `${w.hwnd} "${clean(w.title, 60)}"${w.owner ? " (dialog)" : ""}`).join(", ")}.`,
        );
      }

      const named = view ? view.lines.filter((line) => clean(line.node.name)).length : 0;
      const wantShot =
        annotate ||
        (args.include_screenshot ??
          (!includeTree
            ? true
            : this.config.screenshots === "always"
              ? true
              : this.config.screenshots === "never"
                ? false
                : named < 8 || hasLargeOpaqueSurface(state)));
      const images: ToolOutput["images"] = [];
      let screenshotSource: "window" | "screen" | undefined;
      let screenshotFallbackReason: string | undefined;
      let annotatedCount: number | undefined;
      if (wantShot) {
        const annotations = annotate ? buildScreenshotAnnotations(state, view, args.region) : [];
        try {
          const shot = await ctx.trace.measure("captureMs", () =>
            this.callHelper(ctx, "screenshot", {
              hwnd: state.hwnd,
              maxEdge: this.config.screenshotMaxEdge,
              ...(args.region ? { region: args.region } : {}),
              ...(annotations.length ? { annotations } : {}),
            }),
          );
          screenshotSource = shot.source;
          screenshotFallbackReason = shot.fallbackReason;
          if (shot.annotatedCount && shot.annotatedCount > 0) {
            annotatedCount = shot.annotatedCount;
          }
          const somTag = annotatedCount
            ? ` (Set-of-Mark: ${annotatedCount} numbered badges matching element_index)`
            : "";
          if (!args.region) {
            state.setScreenshot(++this.screenshotCounter, shot);
            lines.push(
              `Screenshot: ${shot.width}×${shot.height} px${somTag}. Coordinates for click/scroll/drag are pixels in this image.`,
            );
          } else {
            lines.push(
              `Screenshot (region ${args.region.x},${args.region.y} ${args.region.width}×${args.region.height}): ${shot.width}×${shot.height} px${somTag}.`,
            );
          }
          if (annotate && annotations.length > 0 && !annotatedCount) {
            lines.push("(Set-of-Mark annotations were not supported by the connected helper.)");
          }
          if (shot.source === "screen") {
            const reason = shot.fallbackReason ? ` (${shot.fallbackReason})` : "";
            lines.push(
              `Warning: window capture fell back to screen pixels${reason}; overlapping windows may appear in this image.`,
            );
          }
          images.push({ data: shot.data, mimeType: shot.mimeType });
        } catch (error) {
          lines.push(`Screenshot unavailable: ${errorMessage(error)}`);
        }
      }
      if (this.decisions?.settings.enabled) {
        const status = this.decisions.status();
        if (!status.ready) lines.push(`${status.label} targeting unavailable: ${status.reason}`);
      }

      const text = lines.join("\n");
      const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
      const observation: ObservationReceipt = {
        ...observationOf(state),
        ...(screenshotSource ? { screenshotSource } : {}),
        ...(screenshotFallbackReason ? { screenshotFallbackReason } : {}),
        ...(annotatedCount !== undefined ? { annotatedCount } : {}),
      };
      const receipt: ActionReceipt = {
        status: "ok",
        operationId: ctx.operationId,
        tool: "get_app_state",
        delivery: "completed",
        target: targetRefOf(state),
        observation,
        timings,
      };
      return { text, images, structured: receipt };
    });
  }

  async findElement(args: FindArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("find_element", callOptions, async (ctx) => {
      const { state } = await this.open(args, ctx);
      const purpose = args.purpose ?? "find";
      let resolution: Resolution;
      let queryLabel: string;
      let isSelector = false;

      if (args.selector !== undefined) {
        isSelector = true;
        queryLabel = formatSelector(args.selector);
        if (Date.now() - state.takenAt > 1500) await this.refresh(state, ctx);
        resolution = await ctx.trace.measure("resolveMs", async () =>
          resolveSelector(state, this.view(state), args.selector!, purpose),
        );
      } else if (args.description?.trim()) {
        queryLabel = args.description.trim();
        resolution = await this.resolve(ctx, state, queryLabel, purpose);
      } else {
        throw new ToolError("bad_params", "Pass `description` or `selector` to find_element.");
      }

      const limit = Math.min(Math.max(args.limit ?? 5, 1), 20);
      const how =
        resolution.method === "jev" || resolution.method === "gemini"
          ? `${this.providerLabel(resolution.method)}${resolution.cached ? ", cached" : ""}${resolution.visual ? ", visual" : ""} (${resolution.ms} ms, presence ${resolution.presence?.toFixed(2)}${resolution.agree === false ? ", orders disagreed" : ""})`
          : `${isSelector ? "selector" : resolution.method === "exact" ? "exact name" : "lexical"} match (${resolution.ms} ms)`;
      const lines = [`Matches for "${queryLabel}" by ${how}:`];
      const shown = resolution.ranked.filter(
        (entry, position) => position === 0 || entry.probability === undefined || entry.probability >= 0.02,
      );
      if (!shown.length) lines.push("  none");
      for (const { candidate, probability } of shown.slice(0, limit)) {
        lines.push(`  ${describeCandidate(candidate)}${probability !== undefined ? `  (p=${probability.toFixed(2)})` : ""}`);
      }
      if (resolution.decision === "pick" && resolution.candidate) {
        lines.push(`Best match: element ${resolution.candidate.node.index}.`);
      } else if (resolution.reason) {
        lines.push(resolution.reason);
      }
      if (state.truncated && resolution.decision !== "pick") {
        lines.push(
          `Note: snapshot was truncated${state.truncationReason ? ` (${state.truncationReason})` : ""}; some elements were not examined.`,
        );
      }
      const text = lines.join("\n");
      const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
      const receipt: ActionReceipt = {
        status: "ok",
        operationId: ctx.operationId,
        tool: "find_element",
        delivery: "completed",
        target: targetRefOf(state, resolution.candidate?.node),
        observation: observationOf(state),
        timings,
      };
      return { text, structured: receipt };
    });
  }

  async click(args: ClickArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("click", callOptions, async (ctx) => {
      const { state, before, beforeWindows, note } = await this.begin(args, ctx);
      const step = await this.execClick(ctx, state, args, note);
      return this.outcome(ctx, state, before, beforeWindows, step, args);
    });
  }

  async setValue(args: SetValueArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("set_value", callOptions, async (ctx) => {
      const { state, before, beforeWindows, note } = await this.begin(args, ctx);
      const step = await this.execSetValue(ctx, state, args, note);
      return this.outcome(ctx, state, before, beforeWindows, step, args);
    });
  }

  async typeText(args: TypeTextArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("type_text", callOptions, async (ctx) => {
      const { state, before, beforeWindows, note } = await this.begin(args, ctx);
      const step = await this.execTypeText(ctx, state, args, note);
      return this.outcome(ctx, state, before, beforeWindows, step, args);
    });
  }

  async pressKey(args: PressKeyArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("press_key", callOptions, async (ctx) => {
      const { state, before, beforeWindows, note } = await this.begin(args, ctx);
      const step = await this.execPressKey(ctx, state, args, note);
      return this.outcome(ctx, state, before, beforeWindows, step, args);
    });
  }

  async scroll(args: ScrollArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("scroll", callOptions, async (ctx) => {
      const { state, before, beforeWindows, note } = await this.begin(args, ctx);
      const step = await this.execScroll(ctx, state, args, note);
      return this.outcome(ctx, state, before, beforeWindows, step, args);
    });
  }

  async drag(args: DragArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("drag", callOptions, async (ctx) => {
      const { state, before, beforeWindows, note } = await this.begin(args, ctx);
      const step = await this.execDrag(ctx, state, args, note);
      return this.outcome(ctx, state, before, beforeWindows, step, args);
    });
  }

  async secondaryAction(args: SecondaryArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("perform_secondary_action", callOptions, async (ctx) => {
      const { state, before, beforeWindows, note } = await this.begin(args, ctx);
      const step = await this.execSecondaryAction(ctx, state, args, note);
      if (step.textOverride !== undefined) {
        const timings = ctx.trace.finish(Buffer.byteLength(step.textOverride, "utf8"));
        const receipt: ActionReceipt = {
          status: "ok",
          operationId: ctx.operationId,
          tool: "perform_secondary_action",
          delivery: step.delivery,
          target: step.targetRef ?? targetRefOf(state, step.node),
          observation: observationOf(state),
          timings,
        };
        return { text: step.textOverride, structured: receipt };
      }
      return this.outcome(ctx, state, before, beforeWindows, step, args);
    });
  }

  async readText(args: ReadTextArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("read_text", callOptions, async (ctx) => {
      const { state, resolved, restoreNote } = await this.open(args, ctx);
      if (Date.now() - state.takenAt > 1500) await this.refresh(state, ctx);
      const { node, note: resolvedNote } = await this.pick(ctx, state, args, "find");
      const maxLength = Math.max(1, Math.min(args.max_length ?? 20_000, 200_000));
      const { result } = await this.elementCall(ctx, state, node, "readText", { maxLength });
      const label = `${node.index} ${clean(node.name) || node.role}`;
      const header = [resolved.note, restoreNote, resolvedNote, `Text of ${label}:`].filter(Boolean);
      const fenced = fenceUntrustedText(label, result.text ?? "");
      const text = `${header.join("\n")}\n${fenced}`;
      const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
      const receipt: ActionReceipt = {
        status: "ok",
        operationId: ctx.operationId,
        tool: "read_text",
        delivery: result.delivery ?? "completed",
        target: targetRefOf(state, node),
        observation: observationOf(state),
        timings,
      };
      return { text, structured: receipt };
    });
  }

  async windowAction(args: WindowActionArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("window_action", callOptions, async (ctx) => {
      const { state, resolved } = await this.open(args, ctx, { snapshot: false, autoRestore: false });
      const params: HelperMethods["windowAction"]["params"] = {
        hwnd: state.hwnd,
        action: args.action,
        ...(args.x !== undefined ? { x: args.x } : {}),
        ...(args.y !== undefined ? { y: args.y } : {}),
        ...(args.width !== undefined ? { width: args.width } : {}),
        ...(args.height !== undefined ? { height: args.height } : {}),
      };

      const gen = this.helperGeneration();
      const knownNoWindowAction =
        this.cachedCapabilities?.generation === gen && !this.cachedCapabilities.caps.has("window_action");

      let result: { ok: true; window?: WindowInfo; closed?: boolean };
      if (knownNoWindowAction) {
        result = await this.fallbackWindowAction(ctx, state, args.action);
      } else {
        try {
          result = await ctx.trace.measure("deliverMs", () => this.callHelper(ctx, "windowAction", params));
        } catch (error) {
          if (error instanceof ToolError && (error.code === "unknown_method" || error.code === "unsupported")) {
            result = await this.fallbackWindowAction(ctx, state, args.action);
          } else {
            throw error;
          }
        }
      }

      const lines: string[] = [];
      if (resolved.note) lines.push(resolved.note);

      const closed = args.action === "close" || Boolean(result.closed);
      if (closed) {
        this.resolutionCache.invalidateWindow(state.windowGeneration);
        this.resolutionCache.invalidateWindow(state.hwnd);
        this.states.delete(state.hwnd);
        this.views.delete(state.hwnd);
        this.identities.delete(state.hwnd);
        lines.push(`Closed window ${state.hwnd} ("${clean(state.window.title, 80)}").`);
      } else {
        if (result.window) state.window = result.window;
        lines.push(`Performed window action "${args.action}" on window ${state.hwnd} ("${clean(state.window.title, 80)}").`);
      }

      const text = lines.join("\n");
      const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
      const receipt: ActionReceipt = {
        status: "ok",
        operationId: ctx.operationId,
        tool: "window_action",
        delivery: "completed",
        target: targetRefOf(state),
        ...(!closed ? { observation: observationOf(state) } : {}),
        timings,
      };
      return { text, structured: receipt };
    });
  }

  private async fallbackWindowAction(
    ctx: InternalContext,
    state: WindowState,
    action: WindowActionKind,
  ): Promise<{ ok: true; window?: WindowInfo; closed?: boolean }> {
    if (action === "activate" || action === "restore") {
      const activated = await ctx.trace.measure("deliverMs", () =>
        this.callHelper(ctx, "activateWindow", { hwnd: state.hwnd }),
      );
      return { ok: true, ...(activated?.window ? { window: activated.window } : {}) };
    }
    throw new ToolError(
      "unsupported",
      `The connected helper does not support windowAction "${action}". Rebuild or upgrade the native helper.`,
      { delivery: "not_started" },
    );
  }

  async clipboard(args: ClipboardArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("clipboard", callOptions, async (ctx) => {
      throwIfAborted(ctx.signal, "not_started");
      await this.assertNotStopped();
      if (args.action === "read") {
        const res = await ctx.trace.measure("deliverMs", () =>
          this.callHelper(ctx, "clipboardGet", args.max_length !== undefined ? { maxLength: args.max_length } : {}),
        );
        const header = res.truncated
          ? `Clipboard text (${res.length} chars, truncated):`
          : `Clipboard text (${res.length} chars):`;
        const text = `${header}\n${fenceUntrustedText("clipboard", res.text)}`;
        const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
        const receipt: ActionReceipt = {
          status: "ok",
          operationId: ctx.operationId,
          tool: "clipboard",
          delivery: "completed",
          timings,
        };
        return { text, structured: receipt };
      }
      if (args.action === "write") {
        if (typeof args.text !== "string") {
          throw new ToolError("bad_params", "clipboard write requires `text`.", { delivery: "not_started" });
        }
        const res = await ctx.trace.measure("deliverMs", () =>
          this.callHelper(ctx, "clipboardSet", { text: args.text! }),
        );
        const text = `Wrote ${res.length} character(s) to the clipboard.`;
        const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
        const receipt: ActionReceipt = {
          status: "ok",
          operationId: ctx.operationId,
          tool: "clipboard",
          delivery: "completed",
          timings,
        };
        return { text, structured: receipt };
      }
      throw new ToolError("bad_params", `Unknown clipboard action "${String(args.action)}". Use "read" or "write".`, {
        delivery: "not_started",
      });
    });
  }

  private async runWaitForCore(
    ctx: InternalContext,
    args: WaitForArgs,
    options: { batchState?: WindowState; baselineHwnds?: ReadonlySet<number> } = {},
  ): Promise<{
    matched: boolean;
    timedOut: boolean;
    elapsedMs: number;
    polls: number;
    summary: string;
    state?: WindowState;
    beforeView?: View;
    afterView?: View;
    matchedNode?: StateNode;
    matchedWindow?: WindowInfo;
    note?: string;
  }> {
    const condition = buildWaitCondition(args);
    if (isWindowCondition(condition)) {
      this.syncPolicyFromDisk();
      let baseline = options.baselineHwnds;
      const winCond = condition as WindowCondition;
      const hasFilter = Boolean(winCond.app?.trim() || winCond.window_id !== undefined || winCond.title_contains?.trim());
      if (winCond.kind === "window_opened" && !hasFilter && !baseline) {
        const initial = await this.windows(ctx);
        baseline = new Set(initial.all.map((w) => w.hwnd));
      }
      const res = await ctx.trace.measure("waitMs", () =>
        waitForCondition(
          {
            listWindows: async () => (await this.windows(ctx)).all,
            isStopped: () => this.isGuardStopped(),
            ...(baseline ? { baselineHwnds: baseline } : {}),
          },
          winCond,
          {
            timeoutMs: args.timeout_ms,
            pollMs: args.poll_ms,
            signal: ctx.signal,
            onProgress: ctx.progress,
          },
        ),
      );
      return {
        matched: res.matched,
        timedOut: res.timedOut,
        elapsedMs: res.elapsedMs,
        polls: res.polls,
        summary: res.summary,
        ...(res.matchedWindow ? { matchedWindow: res.matchedWindow } : {}),
      };
    }

    let state: WindowState;
    let note: string | undefined;
    if (options.batchState) {
      state = options.batchState;
    } else {
      const opened = await this.open(args, ctx, { snapshot: false });
      state = opened.state;
      note = [opened.resolved.note, opened.restoreNote].filter(Boolean).join(" ") || undefined;
    }
    const beforeView = state.root ? this.view(state) : undefined;
    const stateCond = condition as StateCondition;
    const res = await ctx.trace.measure("waitMs", () =>
      waitForCondition(
        {
          snapshotState: async () => {
            const view = await this.refresh(state, ctx);
            return { state, view };
          },
          isStopped: () => this.isGuardStopped(),
        },
        stateCond,
        {
          timeoutMs: args.timeout_ms,
          pollMs: args.poll_ms,
          signal: ctx.signal,
          onProgress: ctx.progress,
        },
      ),
    );
    return {
      matched: res.matched,
      timedOut: res.timedOut,
      elapsedMs: res.elapsedMs,
      polls: res.polls,
      summary: res.summary,
      state,
      ...(beforeView ? { beforeView } : {}),
      ...(res.view ? { afterView: res.view } : {}),
      ...(res.matchedNode ? { matchedNode: res.matchedNode } : {}),
      ...(note ? { note } : {}),
    };
  }

  async waitFor(args: WaitForArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    return this.runSerialized("wait_for", callOptions, async (ctx) => {
      const res = await this.runWaitForCore(ctx, args);
      const lines: string[] = [];
      if (res.note) lines.push(res.note);

      if (res.timedOut) {
        const msg = `Timed out after ${res.elapsedMs} ms (${res.polls} poll(s)) waiting for ${args.condition}: ${res.summary}`;
        lines.push(`${msg} [wait_timeout]`);
        const text = lines.join("\n");
        const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
        const receipt: ActionReceipt = {
          status: "failed",
          operationId: ctx.operationId,
          tool: "wait_for",
          delivery: "completed",
          ...(res.state ? { target: targetRefOf(res.state, res.matchedNode), observation: observationOf(res.state) } : {}),
          error: { code: "wait_timeout", message: msg },
          timings,
        };
        return { text, isError: true, structured: receipt };
      }

      lines.push(`Condition "${args.condition}" met in ${res.elapsedMs} ms (${res.polls} poll(s)): ${res.summary}`);
      const mode = args.return_state ?? "diff";
      if (res.state && res.afterView && mode !== "none") {
        if (mode === "full" || !res.beforeView) {
          lines.push(
            await ctx.trace.measure("renderMs", async () =>
              renderView(res.afterView!, res.state!, {
                maxLines: this.config.maxStateLines,
                maxChars: this.config.maxStateChars,
              }),
            ),
          );
        } else {
          const diff = await ctx.trace.measure("renderMs", async () => diffViews(res.beforeView!, res.afterView!));
          lines.push(await ctx.trace.measure("renderMs", async () => renderDiff(diff)));
          if (res.afterView.focusedLine && res.afterView.focusedLine !== res.beforeView.focusedLine) {
            lines.push(`The focused element is: ${res.afterView.focusedLine}`);
          }
        }
      }

      const text = lines.join("\n");
      const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
      const receipt: ActionReceipt = {
        status: "ok",
        operationId: ctx.operationId,
        tool: "wait_for",
        delivery: "completed",
        ...(res.state
          ? { target: targetRefOf(res.state, res.matchedNode), observation: observationOf(res.state) }
          : res.matchedWindow
            ? {
                target: {
                  windowId: res.matchedWindow.hwnd,
                  windowGeneration: windowGenerationOf(res.matchedWindow),
                  app: res.matchedWindow.processName,
                },
              }
            : {}),
        timings,
      };
      return { text, structured: receipt };
    });
  }

  /** Run several steps against one window and report once at the end with structured receipts. */
  async performActions(args: BatchArgs, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    if (!args.actions.length) throw new ToolError("bad_params", "Pass at least one action.", { delivery: "not_started" });
    return this.runSerialized("perform_actions", callOptions, async (ctx) => {
      const { state, before, beforeWindows, note } = await this.begin(args, ctx);
      const summary: string[] = note ? [note] : [];
      const quiet: OutcomeArgs = { return_state: "none" };
      const scope = { app: args.app, window: state.hwnd };
      const baselineHwnds = new Set(beforeWindows.map((w) => w.hwnd));

      ctx.batch = {
        window: state.window,
        state,
        pendingOps: [],
        allowlistChecked: true,
      };

      const stepReceipts: StepReceipt[] = [];
      let completedSteps = 0;
      let failedStep: number | undefined;
      let skippedSteps = 0;
      let lastPending = false;
      let lastDelivery: DeliveryState = "not_started";
      let lastError: { code: string; message: string; details?: Record<string, unknown> } | undefined;
      let cancelled = false;
      let lastExecutedAction: Step["action"] | undefined;
      let lastWaitForSnapshotted = false;

      try {
        for (let position = 0; position < args.actions.length; position++) {
          const step = args.actions[position]!;
          const nextStep = args.actions[position + 1];
          const isLast = !nextStep;
          const label = `Step ${position + 1} (${step.action})`;
          const stepStart = performance.now();

          if (ctx.signal?.aborted) {
            cancelled = true;
            lastDelivery = "not_started";
            lastError = { code: "cancelled", message: "Operation cancelled by caller.", details: { delivery: "not_started" } };
            failedStep ??= position + 1;
            stepReceipts.push({
              step: position + 1,
              action: step.action,
              status: "cancelled",
              delivery: "not_started",
              errorCode: "cancelled",
              message: lastError.message,
              elapsedMs: 0,
            });
            summary.push(`${label} cancelled: ${lastError.message}`);
            for (let j = position + 1; j < args.actions.length; j++) {
              skippedSteps += 1;
              stepReceipts.push({ step: j + 1, action: args.actions[j]!.action, status: "skipped", elapsedMs: 0 });
            }
            if (skippedSteps > 0) summary.push(`Stopped; ${skippedSteps} step(s) not run.`);
            break;
          }

          this.touch(state, ctx);
          try {
            const element = { element_index: step.element_index, target: step.target, selector: step.selector };
            let stepResult: StepExecResult;
            let waitForSnapshotted = false;

            switch (step.action) {
              case "click":
                stepResult = await this.execClick(ctx, state, {
                  ...scope,
                  ...element,
                  ...quiet,
                  x: step.x,
                  y: step.y,
                  mouse_button: step.mouse_button,
                  click_count: step.click_count,
                  modifiers: step.modifiers,
                  click_method: step.click_method,
                });
                break;
              case "set_value":
                stepResult = await this.execSetValue(ctx, state, {
                  ...scope,
                  ...element,
                  ...quiet,
                  value: step.value ?? step.text ?? "",
                });
                break;
              case "type_text":
                stepResult = await this.execTypeText(ctx, state, {
                  ...scope,
                  ...element,
                  ...quiet,
                  text: step.text ?? step.value ?? "",
                });
                break;
              case "press_key":
                if (!step.key) throw new ToolError("bad_params", "press_key needs `key`.", { delivery: "not_started" });
                stepResult = await this.execPressKey(ctx, state, { ...scope, ...quiet, key: step.key, repeat: step.repeat });
                break;
              case "scroll":
                stepResult = await this.execScroll(ctx, state, {
                  ...scope,
                  ...element,
                  ...quiet,
                  direction: step.direction ?? "down",
                  pages: step.pages,
                  x: step.x,
                  y: step.y,
                });
                break;
              case "perform_secondary_action":
                stepResult = await this.execSecondaryAction(ctx, state, {
                  ...scope,
                  ...element,
                  ...quiet,
                  action: step.name ?? step.value ?? "",
                });
                break;
              case "drag": {
                const fromX = step.from_x ?? step.x;
                const fromY = step.from_y ?? step.y;
                const toX = step.to_x;
                const toY = step.to_y;
                if (
                  fromX === undefined ||
                  fromY === undefined ||
                  toX === undefined ||
                  toY === undefined ||
                  !Number.isFinite(fromX) ||
                  !Number.isFinite(fromY) ||
                  !Number.isFinite(toX) ||
                  !Number.isFinite(toY)
                ) {
                  throw new ToolError(
                    "invalid_args",
                    "drag step requires numeric from_x/from_y (or x/y) and to_x/to_y coordinates.",
                    { delivery: "not_started" },
                  );
                }
                stepResult = await this.execDrag(ctx, state, {
                  ...scope,
                  ...quiet,
                  from_x: fromX,
                  from_y: fromY,
                  to_x: toX,
                  to_y: toY,
                });
                break;
              }
              case "wait": {
                const ms = Math.min(Math.max(step.ms ?? 500, 0), 10_000);
                await ctx.trace.measure("waitMs", () => sleepAbortable(ms, ctx.signal));
                if (!isLast && nextStep.action !== "wait" && nextStep.action !== "wait_for") {
                  await this.refresh(state, ctx);
                }
                stepResult = {
                  summary: [`Waited ${ms} ms.`],
                  delivery: "completed",
                  pending: false,
                  actionKind: "wait",
                };
                break;
              }
              case "wait_for": {
                if (!step.condition) {
                  throw new ToolError("invalid_args", "wait_for step requires `condition`.", { delivery: "not_started" });
                }
                const waitRes = await this.runWaitForCore(
                  ctx,
                  {
                    ...scope,
                    condition: step.condition,
                    element_index: step.element_index,
                    target: step.target,
                    selector: step.selector,
                    value: step.value,
                    text: step.text,
                    case_sensitive: step.case_sensitive,
                    title_contains: step.title_contains,
                    timeout_ms: step.timeout_ms,
                    poll_ms: step.poll_ms,
                    return_state: "none",
                  },
                  { batchState: state, baselineHwnds },
                );
                if (waitRes.timedOut) {
                  throw new ToolError(
                    "wait_timeout",
                    `Timed out after ${waitRes.elapsedMs} ms waiting for ${step.condition}: ${waitRes.summary}`,
                    { delivery: "completed", elapsedMs: waitRes.elapsedMs, polls: waitRes.polls },
                  );
                }
                waitForSnapshotted = Boolean(waitRes.afterView);
                stepResult = {
                  summary: [`Condition "${step.condition}" met in ${waitRes.elapsedMs} ms: ${waitRes.summary}`],
                  delivery: "completed",
                  pending: false,
                  node: waitRes.matchedNode,
                  actionKind: "wait_for",
                };
                break;
              }
            }

            completedSteps += 1;
            lastPending = stepResult.pending;
            lastDelivery = stepResult.delivery;
            lastExecutedAction = step.action;
            lastWaitForSnapshotted = waitForSnapshotted;
            if (stepResult.pending && stepResult.nativeOpId) ctx.batch.pendingOps.push(stepResult.nativeOpId);

            const stepText = (stepResult.textOverride ?? stepResult.summary.join(" ")).replace(/\n+/g, " ");
            summary.push(`${label}: ${stepText}`);
            stepReceipts.push({
              step: position + 1,
              action: step.action,
              status: stepResult.pending ? "pending" : "ok",
              delivery: stepResult.delivery,
              ...(stepResult.nativeOpId ? { nativeOpId: stepResult.nativeOpId } : {}),
              message: stepText,
              elapsedMs: Math.round(performance.now() - stepStart),
            });

            ctx.progress?.(position + 1, args.actions.length, `${label}: ok`);

            // Smart batch observation boundary planner (OCU-014): settle + refresh between steps
            // ONLY when the next step actually depends on a refreshed tree or current step may navigate.
            if (!isLast && step.action !== "wait" && step.action !== "wait_for" && shouldRefreshBetweenSteps(step, stepResult, nextStep)) {
              const stepSettle = Math.min(this.config.settleMs, 120) + (stepResult.pending ? 300 : 0);
              await ctx.trace.measure("waitMs", () => sleepAbortable(stepSettle, ctx.signal));
              await this.refresh(state, ctx);
            }
          } catch (error) {
            const isToolErr = error instanceof ToolError;
            const errorCode = isToolErr ? error.code : "internal_error";
            const msg = errorMessage(error);
            const details = isToolErr ? error.details : undefined;
            const errDelivery = (details?.delivery as DeliveryState | undefined) ?? "unknown";
            const isCancelled = errorCode === "cancelled";
            if (isCancelled) cancelled = true;

            failedStep ??= position + 1;
            lastDelivery = errDelivery;
            lastError = { code: errorCode, message: msg, ...(details ? { details } : {}) };
            summary.push(`${label} failed: ${msg}`);
            stepReceipts.push({
              step: position + 1,
              action: step.action,
              status: isCancelled ? "cancelled" : "failed",
              delivery: errDelivery,
              errorCode,
              message: msg,
              elapsedMs: Math.round(performance.now() - stepStart),
            });

            // Unconditionally halt on fatal safety/lifecycle errors EVEN WHEN stop_on_error: false!
            const mustStop = FATAL_BATCH_ERRORS.has(errorCode) || (args.stop_on_error ?? true);
            if (mustStop) {
              for (let j = position + 1; j < args.actions.length; j++) {
                skippedSteps += 1;
                stepReceipts.push({
                  step: j + 1,
                  action: args.actions[j]!.action,
                  status: "skipped",
                  elapsedMs: 0,
                });
              }
              if (skippedSteps > 0) summary.push(`Stopped; ${skippedSteps} step(s) not run.`);
              break;
            }
          }
        }
      } finally {
        ctx.batch = undefined;
      }

      const hasFailure = failedStep !== undefined;
      const batchStatus: BatchReceipt["status"] = cancelled
        ? "cancelled"
        : hasFailure
          ? completedSteps > 0
            ? "partial"
            : "failed"
          : lastPending
            ? "pending"
            : "ok";
      const isError = batchStatus === "failed" || batchStatus === "partial" || batchStatus === "cancelled";

      // Skip outer settle + snapshot when 0 steps completed, or when the last executed step was wait / wait_for.
      const skipOuterObserve =
        completedSteps === 0 ||
        (!hasFailure && (lastExecutedAction === "wait" || lastExecutedAction === "wait_for"));

      if (completedSteps === 0) {
        const text = summary.join("\n");
        const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
        const batchReceipt: BatchReceipt = {
          status: batchStatus,
          operationId: ctx.operationId,
          tool: "perform_actions",
          target: {
            windowId: state.hwnd,
            windowGeneration: state.windowGeneration,
            app: state.window.processName,
          },
          totalSteps: args.actions.length,
          completedSteps,
          ...(failedStep !== undefined ? { failedStep } : {}),
          skippedSteps,
          delivery: lastDelivery,
          steps: stepReceipts,
          observation: observationOf(state),
          ...(lastError ? { error: lastError } : {}),
          timings,
        };
        return { text, isError, structured: batchReceipt };
      }

      if (skipOuterObserve && !args.expect?.trim()) {
        // Last step was wait or wait_for: skip redundant outer settle and outer snapshot!
        const lines = [...summary];
        const mode = args.return_state ?? "diff";
        if (lastExecutedAction === "wait_for" && lastWaitForSnapshotted && mode !== "none") {
          const after = this.view(state);
          const diff = await ctx.trace.measure("renderMs", async () => diffViews(before, after));
          if (mode === "full" || (mode === "diff" && diffSize(diff) > Math.max(60, after.lines.length * 0.6))) {
            lines.push(
              await ctx.trace.measure("renderMs", async () =>
                renderView(after, state, { maxLines: this.config.maxStateLines, maxChars: this.config.maxStateChars }),
              ),
            );
          } else {
            lines.push(await ctx.trace.measure("renderMs", async () => renderDiff(diff)));
            if (after.focusedLine && after.focusedLine !== before.focusedLine) {
              lines.push(`The focused element is: ${after.focusedLine}`);
            }
          }
        } else if (lastExecutedAction === "wait") {
          state.takenAt = 0;
        }
        const text = lines.join("\n");
        const timings = ctx.trace.finish(Buffer.byteLength(text, "utf8"));
        const batchReceipt: BatchReceipt = {
          status: batchStatus,
          operationId: ctx.operationId,
          tool: "perform_actions",
          target: {
            windowId: state.hwnd,
            windowGeneration: state.windowGeneration,
            app: state.window.processName,
          },
          totalSteps: args.actions.length,
          completedSteps,
          ...(failedStep !== undefined ? { failedStep } : {}),
          skippedSteps,
          delivery: lastDelivery,
          steps: stepReceipts,
          observation: observationOf(state),
          ...(lastError ? { error: lastError } : {}),
          timings,
        };
        return { text, ...(isError ? { isError: true } : {}), structured: batchReceipt };
      }

      const outcomeRes = await this.outcome(
        ctx,
        state,
        before,
        beforeWindows,
        {
          summary,
          delivery: lastDelivery,
          pending: lastPending,
          skipOutcomeSettle: skipOuterObserve,
          skipOutcomeSnapshot: lastExecutedAction === "wait_for" && lastWaitForSnapshotted,
        },
        args,
      );
      const actionRec = outcomeRes.structured as ActionReceipt | undefined;
      const batchReceipt: BatchReceipt = {
        status: batchStatus,
        operationId: ctx.operationId,
        tool: "perform_actions",
        target: {
          windowId: state.hwnd,
          windowGeneration: state.windowGeneration,
          app: state.window.processName,
        },
        totalSteps: args.actions.length,
        completedSteps,
        ...(failedStep !== undefined ? { failedStep } : {}),
        skippedSteps,
        delivery: lastDelivery,
        steps: stepReceipts,
        ...(actionRec?.observation ? { observation: actionRec.observation } : {}),
        ...(lastError ? { error: lastError } : {}),
        timings: actionRec?.timings ?? ctx.trace.finish(Buffer.byteLength(outcomeRes.text, "utf8")),
      };
      return {
        text: outcomeRes.text,
        ...(outcomeRes.images ? { images: outcomeRes.images } : {}),
        ...(isError ? { isError: true } : {}),
        structured: batchReceipt,
      };
    });
  }

  async doctor(options: { json?: boolean } = {}, callOptions?: ToolCallOptions): Promise<ToolOutput> {
    const ctx = this.createContext("doctor", callOptions);
    this.syncPolicyFromDisk();
    const lines: string[] = [];
    const ping: PingResult = await this.callHelper(ctx, "ping", {});
    if (ping.capabilities) {
      this.cachedCapabilities = { generation: this.helperGeneration(), caps: new Set(ping.capabilities) };
    }

    let built = "n/a";
    if (this.platform.helperPath) {
      try {
        built = new Date(statSync(this.platform.helperPath).mtimeMs).toISOString().replace("T", " ").slice(0, 19);
      } catch {
        built = "n/a";
      }
    }

    const hostRuntime = this.platform.hostRuntime ?? this.platform.name;
    const helperName = ping.platform === "macos" ? "ocu-mac" : "ocu-win";
    const metaParts = [
      ping.platform,
      ...(ping.arch ? [ping.arch] : []),
      ...(ping.protocolVersion !== undefined ? [`protocol v${ping.protocolVersion}`] : []),
      ...(ping.sourceHash ? [`src ${ping.sourceHash}`] : []),
    ];
    lines.push(`Host runtime: ${hostRuntime}`);
    lines.push(`Helper: ${helperName} ${ping.version} (${metaParts.join(", ")}) at ${this.platform.helperPath || "n/a"}, built ${built} UTC`);
    if (ping.capabilities?.length) {
      lines.push(`Helper capabilities: ${ping.capabilities.join(", ")}`);
    }
    if (ping.permissions) {
      lines.push(
        `macOS permissions: Accessibility ${ping.permissions.accessibility ? "granted" : "missing"}; Screen Recording ${ping.permissions.screenRecording ? "granted" : "missing"}; Input Monitoring ${ping.permissions.inputMonitoring ? "granted" : "missing"}.`,
      );
      if (!ping.permissions.accessibility || !ping.permissions.screenRecording) {
        lines.push(
          "Enable missing permissions for the app running open-cu in System Settings > Privacy & Security, then restart the MCP session.",
        );
      }
    }
    const guard = await this.callHelper(ctx, "guardStatus", {});
    lines.push(`Input guard: ${guard.enabled ? "on (physical Esc stops actions; user activity pauses input)" : "off"}`);
    lines.push(
      `Overlay: ${this.config.overlay ? `on (blue screen-edge glow while the agent works; hides after ${this.config.overlayIdleMs / 1000} s idle)` : "off"}`,
    );
    lines.push(
      `Approval mode: ${this.config.approval}; approved apps: ${this.config.approvedApps.join(", ") || "none"}; blocked apps: ${this.config.blockedApps.join(", ") || "none"}`,
    );
    const status = this.decisions?.status();
    const health = this.decisions?.health();
    const visualMode = this.config.gemini.visual ?? "off";
    const imageResolution = this.config.gemini.imageResolution ?? "medium";
    lines.push(
      `Targeting: ${
        status
          ? status.ready
            ? `${status.label} ready (model ${status.model}${status.provider === "gemini" ? `, visual=${visualMode}, resolution=${imageResolution}` : ""}; circuit=${health?.state ?? "closed"})`
            : `${status.label} unavailable (${status.reason})`
          : "off (name matching only; run `open-cu gemini setup` or `open-cu jev setup` to enable)"
      }`,
    );
    if (this.config.gemini.enabled && this.config.jev.enabled) {
      lines.push("Note: both gemini.enabled and jev.enabled are true in config.json (failover mode: Gemini primary -> Jev secondary).");
    }
    const windows = ping.permissions?.accessibility === false ? [] : await this.callHelper(ctx, "listWindows", {});
    lines.push(`Visible app windows: ${windows.length}`);

    let lastClient: { at: string; client?: { name: string; version: string }; elicitation: boolean; capabilities?: string[] } | undefined;
    try {
      lastClient = JSON.parse(readFileSync(LAST_CLIENT_FILE, "utf8")) as typeof lastClient;
      lines.push(
        `Last MCP client: ${lastClient?.client?.name ?? "unknown"} ${lastClient?.client?.version ?? ""} at ${lastClient?.at}; ` +
          (lastClient?.elicitation
            ? "it says it can show approval prompts (only used in prompt mode)."
            : "it cannot show approval prompts (only used in prompt mode)."),
      );
    } catch {
      lines.push("Last MCP client: none recorded yet.");
    }

    const report: Record<string, unknown> = {
      hostRuntime,
      helper: {
        name: helperName,
        path: this.platform.helperPath || null,
        builtUtc: built,
        version: ping.version,
        protocolVersion: ping.protocolVersion ?? 1,
        platform: ping.platform,
        arch: ping.arch ?? null,
        sourceHash: ping.sourceHash ?? null,
        pid: ping.pid ?? null,
        capabilities: ping.capabilities ?? [],
        ...(ping.permissions ? { permissions: ping.permissions } : {}),
      },
      guard,
      overlay: { enabled: this.config.overlay, idleMs: this.config.overlayIdleMs },
      policy: {
        approval: this.config.approval,
        approvedApps: this.config.approvedApps,
        blockedApps: this.config.blockedApps,
      },
      targeting: status
        ? {
            ...status,
            ...(status.provider === "gemini" ? { visual: visualMode, imageResolution } : {}),
            ...(health ? { health } : {}),
          }
        : { enabled: false, ready: false, provider: null, visual: visualMode, imageResolution },
      visibleAppWindows: windows.length,
      lastClient: lastClient ?? null,
    };

    const text = options.json ? JSON.stringify(report, null, 2) : lines.join("\n");
    ctx.trace.finish(Buffer.byteLength(text, "utf8"));
    return { text, structured: report };
  }
}
