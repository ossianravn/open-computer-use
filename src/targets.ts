// Finding the element an agent describes in words ("the Save button", "email field")
// or via a structured selector ({ role, name, automation_id, within, ... }).
//
// Candidates come from the rendered view. A lexical scorer ranks them without any
// model; when a decision provider (Gemini Decisions API or TypeSafe Jev) is enabled
// it makes the final pick (see decisions.ts). Either way the resolver only acts on a
// clear winner and otherwise returns the shortlist.

import type { StateNode, WindowState } from "./state.ts";
import { clean, queryTerms, renderLine, roleLabel, type View } from "./view.ts";

export type Purpose = "click" | "set_value" | "scroll" | "type" | "secondary" | "find";

export type Candidate = {
  node: StateNode;
  /** The element as the agent sees it, without the index. */
  description: string;
  /** Named ancestors, nearest first: "list Favourite colour › window OCU Fixture". */
  context: string;
  /** Rough position in the window, in words. */
  position: string;
  lexical: number;
};

export type StructuredSelector = {
  role?: string | undefined;
  name?: string | undefined;
  name_contains?: string | undefined;
  automation_id?: string | undefined;
  within?: string | undefined;
  value?: string | undefined;
  enabled?: boolean | undefined;
};

/**
 * Unified dictionary mapping natural-language role words, `view.ts` rendered role labels,
 * and UIA/AX role names to canonical UIA control types.
 */
export const ROLE_ALIASES: Record<string, readonly string[]> = {
  button: ["Button", "SplitButton"],
  "split button": ["SplitButton"],
  splitbutton: ["SplitButton"],
  field: ["Edit", "ComboBox", "Document"],
  "text field": ["Edit", "Document"],
  textfield: ["Edit", "Document"],
  input: ["Edit", "ComboBox"],
  textbox: ["Edit", "Document"],
  "text box": ["Edit", "Document"],
  searchbox: ["Edit", "ComboBox"],
  box: ["Edit", "ComboBox", "CheckBox", "List"],
  edit: ["Edit"],
  checkbox: ["CheckBox"],
  "check box": ["CheckBox"],
  check: ["CheckBox"],
  radio: ["RadioButton"],
  "radio button": ["RadioButton"],
  radiobutton: ["RadioButton"],
  link: ["Hyperlink"],
  hyperlink: ["Hyperlink"],
  tab: ["TabItem"],
  "tab item": ["TabItem"],
  tabitem: ["TabItem"],
  "tab list": ["Tab"],
  tablist: ["Tab"],
  menu: ["Menu", "MenuBar", "MenuItem"],
  "menu bar": ["MenuBar"],
  menubar: ["MenuBar"],
  "menu item": ["MenuItem"],
  menuitem: ["MenuItem"],
  item: ["ListItem", "TreeItem", "MenuItem", "DataItem"],
  "list item": ["ListItem"],
  listitem: ["ListItem"],
  option: ["ListItem", "RadioButton"],
  dropdown: ["ComboBox"],
  "drop down": ["ComboBox"],
  "combo box": ["ComboBox"],
  combobox: ["ComboBox"],
  combo: ["ComboBox"],
  list: ["List", "ListItem"],
  toggle: ["CheckBox", "Button"],
  switch: ["CheckBox", "Button"],
  icon: ["Image", "Button"],
  image: ["Image"],
  img: ["Image"],
  slider: ["Slider"],
  range: ["Slider"],
  spinner: ["Spinner"],
  spinbutton: ["Spinner"],
  heading: ["Text", "Header", "HeaderItem"],
  header: ["Header", "HeaderItem"],
  "column header": ["HeaderItem"],
  headeritem: ["HeaderItem"],
  row: ["DataItem", "ListItem"],
  dataitem: ["DataItem"],
  cell: ["DataItem", "Text", "Edit", "Custom", "Cell"],
  "tree item": ["TreeItem"],
  treeitem: ["TreeItem"],
  tree: ["Tree"],
  document: ["Document"],
  doc: ["Document"],
  dialog: ["Window", "Pane", "Dialog"],
  modal: ["Window", "Pane", "Dialog"],
  window: ["Window"],
  pane: ["Pane"],
  panel: ["Pane"],
  group: ["Group"],
  text: ["Text"],
  label: ["Text"],
  "static text": ["Text"],
  toolbar: ["ToolBar"],
  "tool bar": ["ToolBar"],
  tooltip: ["ToolTip"],
  "tool tip": ["ToolTip"],
  grid: ["DataGrid"],
  datagrid: ["DataGrid"],
  "data grid": ["DataGrid"],
  table: ["Table"],
  calendar: ["Calendar"],
  progressbar: ["ProgressBar"],
  "progress bar": ["ProgressBar"],
  statusbar: ["StatusBar"],
  "status bar": ["StatusBar"],
  scrollbar: ["ScrollBar"],
  "scroll bar": ["ScrollBar"],
  appbar: ["AppBar"],
  "app bar": ["AppBar"],
  "zoom view": ["SemanticZoom"],
  semanticzoom: ["SemanticZoom"],
  custom: ["Custom"],
};

/**
 * Role tokens that are purely structural role words during lexical scoring (avoiding
 * false name-skip on ordinary label words like "edit", "text", "label", "check", "document").
 */
const LEXICAL_ROLE_WORDS = new Set([
  "button",
  "splitbutton",
  "field",
  "textfield",
  "box",
  "input",
  "textbox",
  "searchbox",
  "checkbox",
  "check",
  "toggle",
  "switch",
  "radio",
  "radiobutton",
  "link",
  "hyperlink",
  "tab",
  "tabitem",
  "tablist",
  "menu",
  "menubar",
  "menuitem",
  "item",
  "listitem",
  "treeitem",
  "option",
  "dropdown",
  "combobox",
  "combo",
  "list",
  "slider",
  "spinner",
  "row",
  "heading",
  "image",
  "icon",
]);

/** Normalize a role label, alias, or UIA control type to canonical UIA role names. */
export function normalizeRole(input: string | undefined): readonly string[] | undefined {
  if (!input) return undefined;
  const spaced = input.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!spaced) return undefined;
  const direct = ROLE_ALIASES[spaced];
  if (direct) return direct;
  const compact = spaced.replace(/\s+/g, "");
  return ROLE_ALIASES[compact];
}

const INTERACTIVE_ACTIONS = new Set([
  "invoke",
  "toggle",
  "select",
  "expand",
  "collapse",
  "setValue",
  "defaultAction",
]);

const INTERACTIVE_ROLES = new Set([
  "Button",
  "SplitButton",
  "Hyperlink",
  "MenuItem",
  "ListItem",
  "TabItem",
  "TreeItem",
  "CheckBox",
  "RadioButton",
  "ComboBox",
  "Edit",
  "Slider",
  "Spinner",
  "DataItem",
  "HeaderItem",
  "Document",
]);

/** Whether a node represents an interactive control (rather than static text or a passive container). */
export function isInteractiveNode(node: StateNode): boolean {
  return (
    node.actions.some((action) => INTERACTIVE_ACTIONS.has(action)) ||
    node.focusable ||
    INTERACTIVE_ROLES.has(node.role)
  );
}

/** Normalized bounding box [xPct, yPct, wPct, hPct] relative to the window frame (0–100). */
export function normalizedBounds(node: StateNode, state: WindowState): [number, number, number, number] | undefined {
  const frame = state.window.rect;
  const { x, y, width, height } = node.rect;
  if (width <= 0 || height <= 0 || frame.width <= 0 || frame.height <= 0) return undefined;
  const round1 = (value: number) => Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
  return [
    round1(((x - frame.x) / frame.width) * 100),
    round1(((y - frame.y) / frame.height) * 100),
    round1((width / frame.width) * 100),
    round1((height / frame.height) * 100),
  ];
}

const FILLER = new Set(["the", "a", "an", "on", "in", "of", "to", "for", "and", "or", "click", "press", "tap", "select", "that", "this", "with"]);

const CLICKABLE_ROLES = new Set([
  "Button", "SplitButton", "Hyperlink", "MenuItem", "ListItem", "TabItem", "TreeItem", "CheckBox",
  "RadioButton", "ComboBox", "Edit", "DataItem", "HeaderItem", "Image", "Document", "Slider", "Spinner",
]);

export function wantsNode(node: StateNode, purpose: Purpose): boolean {
  const has = (action: string) => node.actions.includes(action as never);
  switch (purpose) {
    case "set_value":
      return has("setValue") || (node.role === "ComboBox" || (node.role === "Edit" && node.focusable));
    case "scroll":
      return has("scroll") || node.role === "List" || node.role === "Document" || node.role === "Tree";
    case "type":
      return node.role === "Edit" || node.role === "Document" || node.role === "ComboBox" || node.focusable;
    case "click":
    case "secondary":
      return (
        has("invoke") || has("toggle") || has("select") || has("expand") || has("collapse") || has("defaultAction") ||
        node.focusable || CLICKABLE_ROLES.has(node.role) || (node.role === "Text" && !!clean(node.name))
      );
    case "find":
      return true;
  }
}

function position(node: StateNode, state: WindowState): string {
  const frame = state.window.rect;
  const { x, y, width, height } = node.rect;
  if (width <= 0 || height <= 0 || frame.width <= 0 || frame.height <= 0) return "";
  const fx = (x + width / 2 - frame.x) / frame.width;
  const fy = (y + height / 2 - frame.y) / frame.height;
  const vertical = fy < 0.33 ? "top" : fy < 0.66 ? "middle" : "bottom";
  const horizontal = fx < 0.33 ? "left" : fx < 0.66 ? "center" : "right";
  return vertical === "middle" && horizontal === "center" ? "center" : `${vertical} ${horizontal}`;
}

function buildContext(
  node: StateNode,
  state: WindowState,
  windowTitle: string,
  cache: Map<number | null, string>,
): string {
  const cached = cache.get(node.parentIndex);
  if (cached !== undefined) return cached;
  const value = state
    .ancestors(node)
    // The window's own name (and browser panes repeating it) says nothing new.
    .filter((ancestor) => {
      const name = clean(ancestor.name);
      return name && !windowTitle.startsWith(name);
    })
    .slice(0, 3)
    .map((ancestor) => `${roleLabel(ancestor)} ${clean(ancestor.name, 60)}`)
    .join(" › ");
  cache.set(node.parentIndex, value);
  return value;
}

type PreparedTarget = {
  wanted: string;
  compact: string;
  requestedRoles: Set<string>;
  terms: { term: string; roles?: readonly string[]; boundary?: RegExp }[];
};

function prepareTarget(target: string): PreparedTarget {
  const wanted = target.trim().toLowerCase();
  const compact = wanted.replace(/\s+/g, "");
  const requestedRoles = new Set<string>();
  const terms = queryTerms(target)
    .filter((term) => !FILLER.has(term))
    .map((term) => {
      const roles = LEXICAL_ROLE_WORDS.has(term) ? normalizeRole(term) : undefined;
      if (roles) {
        for (const role of roles) requestedRoles.add(role);
        return { term, roles };
      }
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return { term, boundary: new RegExp(`(^|\\W)${escaped}`) };
    });
  return { wanted, compact, requestedRoles, terms };
}

function lexicalScore(prepared: PreparedTarget, candidate: Omit<Candidate, "lexical">, purpose: Purpose): number {
  const node = candidate.node;
  const name = clean(node.name).toLowerCase();
  const value = node.value ? clean(node.value).toLowerCase() : "";
  const automationId = node.automationId ? node.automationId.toLowerCase() : "";
  const helpText = node.helpText ? node.helpText.toLowerCase() : "";
  const contextLower = candidate.context ? candidate.context.toLowerCase() : "";
  let score = 0;
  if (name && name === prepared.wanted) score += 8;
  else if (name && prepared.compact.length >= 4 && name.replace(/\s+/g, "") === prepared.compact) score += 6;
  for (const { term, roles, boundary } of prepared.terms) {
    if (roles) {
      if (roles.includes(node.role)) score += 1.5;
      continue;
    }
    if (name === term) score += 4;
    else if (boundary && boundary.test(name)) score += 3;
    else if (name.includes(term)) score += 1.5;
    if (value && value.includes(term)) score += 1;
    if (automationId && automationId.includes(term)) score += 1.5;
    if (helpText && helpText.includes(term)) score += 0.75;
    if (contextLower && contextLower.includes(term)) score += 0.5;
  }
  if (score > 0 && purpose !== "find" && !isInteractiveNode(node) && !prepared.requestedRoles.has(node.role)) {
    // Prefer interactive controls over passive static Text on mutating actions when a role was requested
    // or when an interactive control competes with a label.
    if (prepared.requestedRoles.size > 0) score *= 0.65;
    else score *= 0.85;
  }
  if (score > 0 && !node.enabled) score *= 0.6;
  if (score > 0 && node.offscreen) score *= 0.8;
  return score;
}

export function candidatesFor(state: WindowState, view: View, target: string, purpose: Purpose): Candidate[] {
  const seen = new Set<number>();
  const candidates: Candidate[] = [];
  const prepared = prepareTarget(target);
  const windowTitle = clean(state.window.title);
  const contextCache = new Map<number | null, string>();
  const add = (node: StateNode, text: string) => {
    if (seen.has(node.index) || !wantsNode(node, purpose)) return;
    seen.add(node.index);
    const base = {
      node,
      description: text.slice(text.indexOf(" ") + 1),
      context: buildContext(node, state, windowTitle, contextCache),
      position: position(node, state),
    };
    candidates.push({ ...base, lexical: lexicalScore(prepared, base, purpose) });
  };
  for (const line of view.lines) {
    add(line.node, line.text);
    // Links written inline in a text line are targets of their own.
    for (const link of line.inline ?? []) add(link, renderLine(link));
  }
  return candidates;
}

export function rankLexically(candidates: Candidate[]): Candidate[] {
  return [...candidates].sort((a, b) => b.lexical - a.lexical);
}

/** A clear lexical winner: a strong match well ahead of the runner-up. */
export function lexicalPick(ranked: Candidate[]): Candidate | undefined {
  const [best, second] = ranked;
  if (!best || best.lexical < 4) return undefined;
  if (second && second.lexical > 0 && best.lexical < second.lexical * 1.6) return undefined;
  return best;
}

/** Whether `node` satisfies a role string (alias, view label, UIA role, or localizedRole). */
export function nodeMatchesRole(node: StateNode, role: string): boolean {
  const raw = role.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!raw) return true;
  const roles = normalizeRole(raw);
  if (roles && roles.includes(node.role)) return true;
  if (node.role.toLowerCase() === raw || node.role.toLowerCase() === raw.replace(/\s+/g, "")) return true;
  if (roleLabel(node).toLowerCase() === raw) return true;
  if (node.localizedRole?.trim().toLowerCase() === raw) return true;
  return false;
}

function ancestorMatchesSegment(ancestor: StateNode, segment: string): boolean {
  const name = clean(ancestor.name).toLowerCase();
  if (name && name.includes(segment)) return true;
  const autoId = ancestor.automationId?.trim().toLowerCase();
  if (autoId && autoId === segment) return true;
  const labelWithName = `${roleLabel(ancestor)} ${name}`.trim().toLowerCase();
  if (labelWithName && labelWithName.includes(segment)) return true;
  return false;
}

function nodeMatchesWithin(node: StateNode, state: WindowState, within: string): boolean {
  const raw = within.trim().toLowerCase();
  if (!raw) return true;
  const ancestors = state.ancestors(node);
  if (!ancestors.length) return false;
  const segments = raw
    .split(/\s*[>›]\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (segments.length <= 1) {
    return ancestors.some((ancestor) => ancestorMatchesSegment(ancestor, raw));
  }
  // Ordered outer-to-inner match across the full ancestor chain (no 3-level cap).
  const outerToInner = [...ancestors].reverse();
  let cursor = 0;
  for (const ancestor of outerToInner) {
    if (ancestorMatchesSegment(ancestor, segments[cursor]!)) {
      cursor += 1;
      if (cursor === segments.length) return true;
    }
  }
  return false;
}

/** Filter candidates against all specified criteria of a `StructuredSelector`. */
export function matchSelector(state: WindowState, candidates: Candidate[], selector: StructuredSelector): Candidate[] {
  const role = selector.role?.trim();
  const name = selector.name?.trim().toLowerCase();
  const nameContains = selector.name_contains?.trim().toLowerCase();
  const automationId = selector.automation_id?.trim().toLowerCase();
  const within = selector.within?.trim();
  const value = selector.value?.trim().toLowerCase();
  const enabled = selector.enabled;

  return candidates.filter(({ node }) => {
    if (role && !nodeMatchesRole(node, role)) return false;
    if (name !== undefined && name !== "" && clean(node.name).toLowerCase() !== name) return false;
    if (nameContains !== undefined && nameContains !== "" && !clean(node.name).toLowerCase().includes(nameContains)) return false;
    if (automationId !== undefined && automationId !== "" && (node.automationId?.trim().toLowerCase() ?? "") !== automationId) return false;
    if (within && !nodeMatchesWithin(node, state, within)) return false;
    if (value !== undefined) {
      const nodeVal = (clean(node.value) || (node.range ? String(node.range.value) : "")).toLowerCase();
      if (nodeVal !== value) return false;
    }
    if (enabled !== undefined && node.enabled !== enabled) return false;
    return true;
  });
}

// Unicode-aware destructive verbs (English + common Danish/German/French/Spanish UI verbs).
const DESTRUCTIVE =
  /(?<![\p{L}\p{N}_])(delete|remove|erase|discard|clear|reset|uninstall|format|send|submit|post|publish|pay|purchase|buy|order|checkout|confirm|transfer|sign ?out|log ?out|close account|unsubscribe|slet|fjern|betal|køb|log ?ud|löschen|løschen|entfernen|bezahlen|supprimer|eliminar|borrar)(?![\p{L}\p{N}_])/iu;

/**
 * An element whose name carries a destructive verb the target does not mention. The
 * resolver never acts on such a pick by itself; the agent has to name it explicitly.
 */
export function destructiveMismatch(target: string, node: StateNode): string | undefined {
  const verb = clean(node.name).match(DESTRUCTIVE)?.[0];
  if (!verb) return undefined;
  const escaped = verb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped.replace(/\s+/g, " ?").replace(/^(sign|log)out$/i, "$1 ?out").replace(/^logud$/i, "log ?ud");
  return new RegExp(`(?<![\\p{L}\\p{N}_])${pattern}`, "iu").test(target) ? undefined : verb.toLowerCase();
}

export function describeCandidate(candidate: Candidate): string {
  const extra = [candidate.context && `in ${candidate.context}`, candidate.position].filter(Boolean).join(", ");
  return `${renderLine(candidate.node)}${extra ? `  [${extra}]` : ""}`;
}
