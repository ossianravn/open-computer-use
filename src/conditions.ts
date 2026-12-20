// Deterministic local wait predicates and adaptive polling (OCU-013).
// Evaluates element, value, text, focus, and window conditions locally with zero
// external model calls.

import { matchScore } from "./apps.ts";
import { ToolError } from "./errors.ts";
import type { WindowInfo } from "./protocol.ts";
import { type ProgressReporter, sleepAbortable, throwIfAborted } from "./runtime.ts";
import type { StateNode, WindowState } from "./state.ts";
import { candidatesFor, lexicalPick, rankLexically } from "./targets.ts";
import { clean, renderLine, roleLabel, type View } from "./view.ts";

export type ConditionSelector = {
  role?: string | undefined;
  name?: string | undefined;
  name_contains?: string | undefined;
  automation_id?: string | undefined;
  within?: string | undefined;
  value?: string | undefined;
  enabled?: boolean | undefined;
};

export type ElementRef = {
  target?: string | undefined;
  element_index?: string | number | undefined;
  selector?: ConditionSelector | undefined;
};

export type ElementCondition =
  | ({ kind: "element_present" } & ElementRef)
  | ({ kind: "element_absent" } & ElementRef)
  | ({ kind: "element_enabled" } & ElementRef)
  | ({ kind: "element_disabled" } & ElementRef)
  | ({ kind: "value_equals"; value: string } & ElementRef)
  | ({ kind: "value_contains"; value: string } & ElementRef)
  | ({ kind: "focused" } & ElementRef);

export type TextCondition =
  | { kind: "text_contains"; text: string; case_sensitive?: boolean | undefined }
  | { kind: "text_absent"; text: string; case_sensitive?: boolean | undefined };

export type WindowCondition =
  | { kind: "window_opened"; app?: string | undefined; window_id?: number | undefined; title_contains?: string | undefined }
  | { kind: "window_closed"; app?: string | undefined; window_id?: number | undefined; title_contains?: string | undefined };

export type StateCondition = ElementCondition | TextCondition;
export type WaitCondition = StateCondition | WindowCondition;

export const WAIT_CONDITION_KINDS = [
  "element_present",
  "element_absent",
  "element_enabled",
  "element_disabled",
  "value_equals",
  "value_contains",
  "text_contains",
  "text_absent",
  "window_opened",
  "window_closed",
  "focused",
] as const;

export type ConditionEvaluation = {
  matched: boolean;
  summary: string;
  matchedNode?: StateNode | undefined;
  matchedWindow?: WindowInfo | undefined;
};

export type WaitDeps = {
  /** Cheap window-inventory polling used by `window_opened` / `window_closed`. */
  listWindows?: () => Promise<WindowInfo[]>;
  /** Accessibility snapshot polling used by element/value/text/focus conditions. */
  snapshotState?: () => Promise<{ state: WindowState; view: View }>;
  /** Optional check for user Esc stop (`stopped_by_user`). */
  isStopped?: () => Promise<boolean> | boolean;
  /** Optional baseline HWNDs already open before waiting for `window_opened`. */
  baselineHwnds?: ReadonlySet<number> | undefined;
};

export type WaitOptions = {
  timeoutMs?: number | undefined;
  /** Optional fixed poll interval; omit for adaptive backoff (50 -> 100 -> 200 -> 250 ms). */
  pollMs?: number | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: ProgressReporter | undefined;
};

export type WaitResult = {
  matched: boolean;
  timedOut: boolean;
  elapsedMs: number;
  polls: number;
  summary: string;
  state?: WindowState | undefined;
  view?: View | undefined;
  matchedNode?: StateNode | undefined;
  matchedWindow?: WindowInfo | undefined;
};

export const ADAPTIVE_POLL_SCHEDULE_MS = [50, 100, 200, 250] as const;
const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
const FULL_TEXT_MAX = 1_000_000;

const CONDITION_ROLE_ALIASES: Record<string, readonly string[]> = {
  button: ["Button", "SplitButton"],
  "split button": ["SplitButton"],
  field: ["Edit", "ComboBox", "Document"],
  "text field": ["Edit", "Document"],
  edit: ["Edit"],
  input: ["Edit", "ComboBox"],
  textbox: ["Edit"],
  box: ["Edit", "ComboBox", "CheckBox", "List"],
  checkbox: ["CheckBox"],
  "check box": ["CheckBox"],
  check: ["CheckBox"],
  toggle: ["CheckBox", "Button"],
  radio: ["RadioButton"],
  "radio button": ["RadioButton"],
  link: ["Hyperlink"],
  hyperlink: ["Hyperlink"],
  tab: ["TabItem"],
  "tab item": ["TabItem"],
  "tab list": ["Tab"],
  menu: ["MenuItem", "Menu", "MenuBar"],
  "menu bar": ["MenuBar"],
  "menu item": ["MenuItem"],
  item: ["ListItem", "TreeItem", "MenuItem", "DataItem"],
  "list item": ["ListItem"],
  "tree item": ["TreeItem"],
  option: ["ListItem", "RadioButton"],
  dropdown: ["ComboBox"],
  combo: ["ComboBox"],
  "combo box": ["ComboBox"],
  combobox: ["ComboBox"],
  list: ["List", "ListItem"],
  slider: ["Slider"],
  spinner: ["Spinner"],
  row: ["DataItem", "ListItem"],
  text: ["Text"],
  label: ["Text"],
  heading: ["Text"],
  image: ["Image"],
  icon: ["Image", "Button"],
  document: ["Document"],
  window: ["Window"],
  dialog: ["Window"],
  pane: ["Pane"],
  group: ["Group"],
  tree: ["Tree"],
  table: ["Table", "DataGrid"],
  grid: ["DataGrid", "Table"],
  toolbar: ["ToolBar"],
  "status bar": ["StatusBar"],
  "progress bar": ["ProgressBar"],
};

const ROLE_QUALIFIER_KEYS = Object.keys(CONDITION_ROLE_ALIASES).sort((a, b) => b.length - a.length);

export function isWindowCondition(condition: WaitCondition): condition is WindowCondition {
  return condition.kind === "window_opened" || condition.kind === "window_closed";
}

function hasElementRef(ref: ElementRef): boolean {
  return (
    (ref.element_index !== undefined && ref.element_index !== "") ||
    !!ref.target?.trim() ||
    ref.selector !== undefined
  );
}

function nodeValueText(node: StateNode): string {
  if (node.value !== undefined) return clean(node.value, FULL_TEXT_MAX);
  if (node.range !== undefined) return String(node.range.value);
  return "";
}

function matchesRole(node: StateNode, wanted: string): boolean {
  const norm = wanted.trim().toLowerCase();
  if (!norm) return true;
  if (node.role.toLowerCase() === norm) return true;
  if (roleLabel(node).toLowerCase() === norm) return true;
  const aliases = CONDITION_ROLE_ALIASES[norm];
  return aliases ? aliases.includes(node.role) : false;
}

function collectViewNodes(state: WindowState, view: View): StateNode[] {
  const seen = new Set<number>();
  const out: StateNode[] = [];
  const push = (node: StateNode) => {
    if (seen.has(node.index)) return;
    seen.add(node.index);
    out.push(node);
  };
  for (const line of view.lines) {
    push(line.node);
    for (const inline of line.inline ?? []) push(inline);
  }
  // Ensure focused or automation-id nodes remain discoverable even if hoisted/dropped.
  if (state.focused) push(state.focused);
  return out;
}

function matchesSelector(node: StateNode, state: WindowState, selector: ConditionSelector): boolean {
  if (selector.role !== undefined && !matchesRole(node, selector.role)) return false;
  if (selector.name !== undefined && clean(node.name, FULL_TEXT_MAX).toLowerCase() !== clean(selector.name, FULL_TEXT_MAX).toLowerCase()) {
    return false;
  }
  if (selector.name_contains !== undefined) {
    const needle = clean(selector.name_contains, FULL_TEXT_MAX).toLowerCase();
    if (!clean(node.name, FULL_TEXT_MAX).toLowerCase().includes(needle)) return false;
  }
  if (selector.automation_id !== undefined) {
    if ((node.automationId ?? "").trim().toLowerCase() !== selector.automation_id.trim().toLowerCase()) return false;
  }
  if (selector.value !== undefined) {
    if (nodeValueText(node).toLowerCase() !== clean(selector.value, FULL_TEXT_MAX).toLowerCase()) return false;
  }
  if (selector.enabled !== undefined && node.enabled !== selector.enabled) return false;
  if (selector.within !== undefined) {
    const within = clean(selector.within, FULL_TEXT_MAX).toLowerCase();
    const matchedAncestor = state.ancestors(node).some((ancestor) => {
      const aName = clean(ancestor.name, FULL_TEXT_MAX).toLowerCase();
      const aId = (ancestor.automationId ?? "").trim().toLowerCase();
      const aTyped = `${roleLabel(ancestor)} ${aName}`.trim().toLowerCase();
      return (!!aName && aName.includes(within)) || aTyped.includes(within) || (!!aId && aId === within);
    });
    if (!matchedAncestor) return false;
  }
  return true;
}

function parseExactTarget(raw: string): { text: string; roles?: readonly string[] } {
  const lower = clean(raw, 300).toLowerCase();
  for (const key of ROLE_QUALIFIER_KEYS) {
    if (lower.endsWith(` ${key}`) && lower.length > key.length + 1) {
      return { text: lower.slice(0, -(key.length + 1)).trim(), roles: CONDITION_ROLE_ALIASES[key] };
    }
    if (lower.startsWith(`${key} `) && lower.length > key.length + 1) {
      return { text: lower.slice(key.length + 1).trim(), roles: CONDITION_ROLE_ALIASES[key] };
    }
  }
  return { text: lower };
}

function resolveRefNodes(ref: ElementRef, state: WindowState, view: View): StateNode[] {
  if (ref.element_index !== undefined && ref.element_index !== "") {
    const parsed =
      typeof ref.element_index === "number"
        ? ref.element_index
        : Number.parseInt(String(ref.element_index).trim(), 10);
    if (!Number.isInteger(parsed)) {
      throw new ToolError("bad_params", `element_index must be a number, not "${ref.element_index}".`);
    }
    const node = state.byIndex.get(parsed);
    return node ? [node] : [];
  }

  if (ref.selector !== undefined) {
    const hasField =
      ref.selector.role !== undefined ||
      ref.selector.name !== undefined ||
      ref.selector.name_contains !== undefined ||
      ref.selector.automation_id !== undefined ||
      ref.selector.within !== undefined ||
      ref.selector.value !== undefined ||
      ref.selector.enabled !== undefined;
    if (!hasField) {
      throw new ToolError("bad_params", "selector must specify at least one field.");
    }
    const pool = ref.selector.automation_id !== undefined ? state.nodes : collectViewNodes(state, view);
    return pool.filter((node) => matchesSelector(node, state, ref.selector!));
  }

  const target = ref.target?.trim();
  if (!target) {
    throw new ToolError("bad_params", "Pass element_index, target, or selector for this condition.");
  }

  const nodes = collectViewNodes(state, view);
  const { text, roles } = parseExactTarget(target);
  const exactFull = target.toLowerCase();
  const exactMatches = nodes.filter((node) => {
    const name = clean(node.name, FULL_TEXT_MAX).toLowerCase();
    if (!name) return false;
    if (roles) return name === text && roles.includes(node.role);
    return name === exactFull;
  });
  if (exactMatches.length > 0) return exactMatches;

  const ranked = rankLexically(candidatesFor(state, view, target, "find"));
  const pick = lexicalPick(ranked);
  return pick ? [pick.node] : [];
}

function findMatchingText(state: WindowState, view: View, text: string, caseSensitive: boolean): StateNode | undefined {
  const needle = caseSensitive ? text : text.toLowerCase();
  const matches = (value: string) => (caseSensitive ? value.includes(needle) : value.toLowerCase().includes(needle));

  for (const line of view.lines) {
    if (matches(line.text)) return line.node;
  }
  for (const node of state.byIndex.values()) {
    if (node.name && matches(clean(node.name, FULL_TEXT_MAX))) return node;
    if (node.value && matches(clean(node.value, FULL_TEXT_MAX))) return node;
  }
  return undefined;
}

/** Pure local evaluation of element, value, text, and focus conditions against a WindowState + View. */
export function evaluateConditionOnState(
  condition: StateCondition,
  state: WindowState,
  view: View,
): ConditionEvaluation {
  switch (condition.kind) {
    case "element_present": {
      const matches = resolveRefNodes(condition, state, view);
      const first = matches[0];
      return first
        ? { matched: true, matchedNode: first, summary: `Element present: ${renderLine(first)}` }
        : { matched: false, summary: "Element not present." };
    }
    case "element_absent": {
      const matches = resolveRefNodes(condition, state, view);
      const first = matches[0];
      return !first
        ? { matched: true, summary: "Element is absent." }
        : { matched: false, matchedNode: first, summary: `Element still present: ${renderLine(first)}` };
    }
    case "element_enabled": {
      const matches = resolveRefNodes(condition, state, view);
      const enabled = matches.find((node) => node.enabled);
      return enabled
        ? { matched: true, matchedNode: enabled, summary: `Element is enabled: ${renderLine(enabled)}` }
        : {
            matched: false,
            matchedNode: matches[0],
            summary: matches[0] ? `Element is still disabled: ${renderLine(matches[0])}` : "Element not present.",
          };
    }
    case "element_disabled": {
      const matches = resolveRefNodes(condition, state, view);
      const disabled = matches.find((node) => !node.enabled);
      return disabled
        ? { matched: true, matchedNode: disabled, summary: `Element is disabled: ${renderLine(disabled)}` }
        : {
            matched: false,
            matchedNode: matches[0],
            summary: matches[0] ? `Element is still enabled: ${renderLine(matches[0])}` : "Element not present.",
          };
    }
    case "value_equals": {
      const matches = resolveRefNodes(condition, state, view);
      const expected = clean(condition.value, FULL_TEXT_MAX);
      const hit = matches.find((node) => nodeValueText(node) === expected);
      return hit
        ? { matched: true, matchedNode: hit, summary: `Value equals ${JSON.stringify(expected)} on ${renderLine(hit)}` }
        : {
            matched: false,
            matchedNode: matches[0],
            summary: matches[0]
              ? `Value is ${JSON.stringify(nodeValueText(matches[0]))}, waiting for ${JSON.stringify(expected)}.`
              : "Element not present.",
          };
    }
    case "value_contains": {
      const matches = resolveRefNodes(condition, state, view);
      const expected = clean(condition.value, FULL_TEXT_MAX);
      const hit = matches.find((node) => nodeValueText(node).includes(expected));
      return hit
        ? { matched: true, matchedNode: hit, summary: `Value contains ${JSON.stringify(expected)} on ${renderLine(hit)}` }
        : {
            matched: false,
            matchedNode: matches[0],
            summary: matches[0]
              ? `Value ${JSON.stringify(nodeValueText(matches[0]))} does not contain ${JSON.stringify(expected)}.`
              : "Element not present.",
          };
    }
    case "text_contains": {
      if (!condition.text) throw new ToolError("bad_params", "text_contains requires non-empty `text`.");
      const hit = findMatchingText(state, view, condition.text, condition.case_sensitive ?? false);
      return hit
        ? { matched: true, matchedNode: hit, summary: `Found text ${JSON.stringify(condition.text)}.` }
        : { matched: false, summary: `Text ${JSON.stringify(condition.text)} not found.` };
    }
    case "text_absent": {
      if (!condition.text) throw new ToolError("bad_params", "text_absent requires non-empty `text`.");
      const hit = findMatchingText(state, view, condition.text, condition.case_sensitive ?? false);
      return !hit
        ? { matched: true, summary: `Text ${JSON.stringify(condition.text)} is absent.` }
        : { matched: false, matchedNode: hit, summary: `Text ${JSON.stringify(condition.text)} is still present.` };
    }
    case "focused": {
      if (!hasElementRef(condition)) {
        const focused = state.focused && state.focused !== state.root ? state.focused : undefined;
        return focused
          ? { matched: true, matchedNode: focused, summary: `Focused element: ${renderLine(focused)}` }
          : { matched: false, summary: "No element is focused." };
      }
      const matches = resolveRefNodes(condition, state, view);
      const focused = matches.find((node) => node.focused);
      return focused
        ? { matched: true, matchedNode: focused, summary: `Element is focused: ${renderLine(focused)}` }
        : {
            matched: false,
            matchedNode: matches[0],
            summary: matches[0] ? `Element is not focused: ${renderLine(matches[0])}` : "Element not present.",
          };
    }
  }
}

function matchesWindowCriteria(window: WindowInfo, condition: WindowCondition): boolean {
  if (condition.window_id !== undefined && window.hwnd !== condition.window_id) return false;
  if (condition.app?.trim() && matchScore(window, condition.app) === 0) return false;
  if (condition.title_contains?.trim()) {
    const needle = clean(condition.title_contains, 200).toLowerCase();
    if (!clean(window.title, 400).toLowerCase().includes(needle)) return false;
  }
  return true;
}

/** Pure local evaluation of `window_opened` and `window_closed` against a window list. */
export function evaluateWindowCondition(
  condition: WindowCondition,
  windows: readonly WindowInfo[],
  baselineHwnds: ReadonlySet<number> = new Set(),
): ConditionEvaluation {
  const hasFilter =
    condition.window_id !== undefined || !!condition.app?.trim() || !!condition.title_contains?.trim();

  if (condition.kind === "window_opened") {
    const opened = windows.find((window) => !baselineHwnds.has(window.hwnd) && matchesWindowCriteria(window, condition));
    return opened
      ? {
          matched: true,
          matchedWindow: opened,
          summary: `Window opened: ${opened.hwnd} "${clean(opened.title, 80)}" (${opened.processName}).`,
        }
      : { matched: false, summary: "No matching new window has opened yet." };
  }

  if (!hasFilter) {
    throw new ToolError("bad_params", "window_closed requires app, window_id, or title_contains.");
  }
  const stillOpen = windows.find((window) => matchesWindowCriteria(window, condition));
  return !stillOpen
    ? { matched: true, summary: "Matching window has closed." }
    : {
        matched: false,
        matchedWindow: stillOpen,
        summary: `Window still open: ${stillOpen.hwnd} "${clean(stillOpen.title, 80)}" (${stillOpen.processName}).`,
      };
}

/**
 * Poll deterministically until `condition` matches, the timeout expires, the caller
 * aborts via `signal`, or the user presses Escape (`stopped_by_user`).
 *
 * Uses cheap `listWindows`-only polling for `window_opened`/`window_closed` and adaptive
 * backoff (`50 -> 100 -> 200 -> 250 ms`) by default.
 */
export async function waitForCondition(
  deps: WaitDeps,
  condition: WaitCondition,
  options: WaitOptions = {},
): Promise<WaitResult> {
  const windowMode = isWindowCondition(condition);
  if (windowMode && !deps.listWindows) {
    throw new ToolError("bad_params", `Condition "${condition.kind}" requires listWindows.`);
  }
  if (!windowMode && !deps.snapshotState) {
    throw new ToolError("bad_params", `Condition "${condition.kind}" requires snapshotState.`);
  }

  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
  const fixedPollMs = options.pollMs !== undefined ? Math.max(1, options.pollMs) : undefined;
  const baseline = deps.baselineHwnds ?? new Set<number>();
  const startedAt = performance.now();
  const deadline = startedAt + timeoutMs;

  let polls = 0;
  let lastState: WindowState | undefined;
  let lastView: View | undefined;
  let lastEval: ConditionEvaluation = { matched: false, summary: "Condition not yet evaluated." };

  const checkStopped = async () => {
    if (deps.isStopped && (await deps.isStopped())) {
      throw new ToolError(
        "stopped_by_user",
        "The user pressed Escape to stop open-cu. Stop and check with the user before continuing.",
        { delivery: "not_started" },
      );
    }
  };

  while (true) {
    throwIfAborted(options.signal, "not_started");
    await checkStopped();

    polls += 1;
    if (windowMode) {
      const windows = await deps.listWindows!();
      lastEval = evaluateWindowCondition(condition, windows, baseline);
    } else {
      const snap = await deps.snapshotState!();
      lastState = snap.state;
      lastView = snap.view;
      lastEval = evaluateConditionOnState(condition, snap.state, snap.view);
    }

    const elapsedMs = Math.round(performance.now() - startedAt);
    if (lastEval.matched) {
      return {
        matched: true,
        timedOut: false,
        elapsedMs,
        polls,
        summary: lastEval.summary,
        ...(lastState ? { state: lastState } : {}),
        ...(lastView ? { view: lastView } : {}),
        ...(lastEval.matchedNode ? { matchedNode: lastEval.matchedNode } : {}),
        ...(lastEval.matchedWindow ? { matchedWindow: lastEval.matchedWindow } : {}),
      };
    }

    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      return {
        matched: false,
        timedOut: true,
        elapsedMs,
        polls,
        summary: lastEval.summary,
        ...(lastState ? { state: lastState } : {}),
        ...(lastView ? { view: lastView } : {}),
        ...(lastEval.matchedNode ? { matchedNode: lastEval.matchedNode } : {}),
        ...(lastEval.matchedWindow ? { matchedWindow: lastEval.matchedWindow } : {}),
      };
    }

    options.onProgress?.(elapsedMs, timeoutMs, lastEval.summary);
    const nextInterval =
      fixedPollMs ?? ADAPTIVE_POLL_SCHEDULE_MS[Math.min(polls - 1, ADAPTIVE_POLL_SCHEDULE_MS.length - 1)]!;
    const delayMs = Math.min(nextInterval, Math.max(1, Math.ceil(remainingMs)));
    await sleepAbortable(delayMs, options.signal);
  }
}
