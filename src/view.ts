// Turns a window snapshot into the compact text an agent reads, and diffs two of them.
//
// One element per line, tab-indented by depth, in the grammar Codex Computer Use uses:
//   <index> <role> (<states>) <name>, Value: …, Description: …, Secondary Actions: …, ID: …
// Structural noise is removed first: unnamed wrapper panes are hoisted away, labels
// that repeat the control they name are dropped, and runs of plain text are merged.

import type { StateNode, WindowState } from "./state.ts";

/** One rendered line. `inline` holds links merged into a text line as [name](#index). */
export type ViewLine = { index: number; depth: number; text: string; node: StateNode; inline?: StateNode[] };

export type View = {
  header: string;
  lines: ViewLine[];
  /** Index -> line text (no indentation), for diffing. */
  byIndex: Map<number, string>;
  focusedLine: string | undefined;
};

export type BuildViewOptions = {
  /** Optional stable element index to scope the rendered view to that node's subtree. */
  rootIndex?: number | undefined;
};

const ROLE_LABELS: Record<string, string> = {
  Button: "button",
  Calendar: "calendar",
  CheckBox: "checkbox",
  ComboBox: "combo box",
  Edit: "text field",
  Hyperlink: "link",
  Image: "image",
  ListItem: "list item",
  List: "list",
  Menu: "menu",
  MenuBar: "menu bar",
  MenuItem: "menu item",
  ProgressBar: "progress bar",
  RadioButton: "radio button",
  ScrollBar: "scroll bar",
  Slider: "slider",
  Spinner: "spinner",
  StatusBar: "status bar",
  Tab: "tab list",
  TabItem: "tab",
  Text: "text",
  ToolBar: "toolbar",
  ToolTip: "tooltip",
  Tree: "tree",
  TreeItem: "tree item",
  Custom: "custom",
  Group: "group",
  DataGrid: "grid",
  DataItem: "row",
  Document: "document",
  SplitButton: "split button",
  Window: "window",
  Pane: "pane",
  Header: "header",
  HeaderItem: "column header",
  Table: "table",
  AppBar: "app bar",
  SemanticZoom: "zoom view",
};

/** Subtrees that only add noise; the same capability is reachable another way. */
const DROPPED_ROLES = new Set(["Separator", "Thumb", "ScrollBar", "TitleBar"]);
/** Window chrome that apps draw themselves (UWP and WinUI title bars). */
const DROPPED_IDS = new Set(["TitleBar", "SystemMenuBar", "TitleBarLeftButtons"]);
const CONTAINER_ROLES = new Set(["Pane", "Group", "Custom", "Unknown"]);
const LABELLED_CONTROLS = new Set(["Edit", "ComboBox", "Spinner", "Slider", "List", "Document", "Tree", "DataGrid", "Table"]);
const INTERACTIVE_ACTIONS = new Set(["invoke", "toggle", "select", "expand", "collapse", "setValue", "defaultAction"]);

const MAX_FIELD = 200;
const MAX_LINK_VALUE = 100;
const MAX_MERGED_TEXT = 600;

/**
 * Invisible zero-width characters, Unicode bidi overrides/isolates, and non-whitespace
 * C0/C1 control characters (preserving \t, \n, \v, \f, \r for whitespace collapsing or
 * multiline text preservation).
 */
const INVISIBLE_AND_CONTROL_RE =
  /[\u0000-\u0008\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

function stripInvisible(text: string): string {
  return text.replace(INVISIBLE_AND_CONTROL_RE, "");
}

export function clean(text: string | undefined, max = MAX_FIELD): string {
  if (!text) return "";
  const flat = stripInvisible(text).replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return max <= 1 ? flat.slice(0, max) : `${flat.slice(0, max - 1)}…`;
}

/**
 * Wrap untrusted application, clipboard, or document text in explicit prompt-injection
 * boundaries, stripping invisible/bidi/control characters and escaping any embedded
 * `<untrusted_ui_content>` / `</untrusted_ui_content>` tags inside `text`.
 */
export function fenceUntrustedText(label: string, text: string): string {
  const safeLabel = (stripInvisible(label).replace(/\s+/g, " ").trim() || "app")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const safeText = stripInvisible(text).replace(
    /<\s*(\/?)\s*(untrusted_ui_content)\b([^>]*)>/gi,
    "&lt;$1$2$3&gt;",
  );
  if (!safeText) return `<untrusted_ui_content source="${safeLabel}"></untrusted_ui_content>`;
  return `<untrusted_ui_content source="${safeLabel}">\n${safeText}\n</untrusted_ui_content>`;
}

export function roleLabel(node: StateNode): string {
  // Localized names follow the OS language, so only use them where the control type
  // says nothing (Custom), or for web headings.
  const localized = clean(node.localizedRole, 32).toLowerCase();
  if (localized && localized.length <= 24) {
    if (node.role === "Custom") return localized;
    if (node.role === "Text" && localized.includes("heading")) return "heading";
  }
  return ROLE_LABELS[node.role] ?? node.role.toLowerCase();
}

function isInteractive(node: StateNode): boolean {
  return node.actions.some((action) => INTERACTIVE_ACTIONS.has(action)) || node.focusable;
}

function stateWords(node: StateNode): string[] {
  const words: string[] = [];
  if (node.focused) words.push("focused");
  if (node.selected) words.push("selected");
  if (!node.enabled) words.push("disabled");
  if (node.toggleState) words.push({ on: "checked", off: "unchecked", indeterminate: "mixed" }[node.toggleState]);
  if (node.expandState) words.push({ collapsed: "collapsed", expanded: "expanded", partial: "partially expanded" }[node.expandState]);
  if (node.actions.includes("setValue")) words.push(node.range ? "settable, float" : "settable, string");
  else if (node.readOnly && node.role === "Edit") words.push("read-only");
  if (node.offscreen) words.push("offscreen");
  return words;
}

export function secondaryActions(node: StateNode): string[] {
  const actions: string[] = [];
  if (node.expandState === "collapsed" || node.expandState === "partial") actions.push("Expand");
  if (node.expandState === "expanded") actions.push("Collapse");
  if (node.scroll?.vertical !== undefined) actions.push("Scroll Up", "Scroll Down");
  if (node.scroll?.horizontal !== undefined) actions.push("Scroll Left", "Scroll Right");
  return actions;
}

function meaningfulId(node: StateNode): string | undefined {
  const id = node.automationId ? stripInvisible(node.automationId).trim() : "";
  if (!id || id.length > 48 || id === clean(node.name)) return undefined;
  if (/^[\d\s:._-]*$/.test(id) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id)) return undefined;
  // Generated ids carry no meaning (Chromium views, React, numbered wrappers).
  if (/^(view_|mw)[\w-]*$|^:r[\w]*:$|^[a-z]+[_-]?\d+$/i.test(id) && !/[a-z]{3,}[_-][a-z]{3,}/i.test(id)) return undefined;
  return id;
}

export function renderLine(node: StateNode, nameOverride?: string): string {
  const name = nameOverride ?? clean(node.name);
  let head = `${node.index} ${roleLabel(node)}`;
  const states = stateWords(node);
  if (states.length) head += ` (${states.join(", ")})`;
  if (name) head += ` ${name}`;
  const extras: string[] = [];
  const value = clean(node.value, node.role === "Hyperlink" ? MAX_LINK_VALUE : MAX_FIELD);
  if (value && value !== name) extras.push(`Value: ${value}`);
  if (node.range && !value) extras.push(`Value: ${node.range.value} (${node.range.min}–${node.range.max})`);
  const help = clean(node.helpText);
  if (help && help !== name) extras.push(`Description: ${help}`);
  const shortcut = clean(node.accelerator);
  if (shortcut) extras.push(`Shortcut: ${shortcut}`);
  const secondary = secondaryActions(node);
  if (secondary.length) extras.push(`Secondary Actions: ${secondary.join(", ")}`);
  const id = meaningfulId(node);
  if (id) extras.push(`ID: ${id}`);
  return [head, ...extras].join(", ");
}

type Disposition = "keep" | "hoist" | "drop";

function dispose(node: StateNode, parent: StateNode | undefined, next: StateNode | undefined): Disposition {
  if (DROPPED_ROLES.has(node.role) || (node.automationId && DROPPED_IDS.has(node.automationId))) return "drop";
  const name = clean(node.name);
  // Invisible: no size, no name, nothing inside (hidden web elements, placeholders).
  if (node.rect.width <= 0 && node.rect.height <= 0 && !name && !node.value && node.children.length === 0 && !node.focused) return "drop";
  if (node.role === "Text" && !name && !node.value) return "drop";
  if (node.role === "Image" && !name && !isInteractive(node)) return "drop";
  if (node.role === "Text" && name && parent && clean(parent.name) === name) return "drop";
  // A form label followed by the control it names: the control line carries the name.
  if (node.role === "Text" && name && next && LABELLED_CONTROLS.has(next.role) && clean(next.name) === name) return "drop";
  // Unnamed wrappers (WinUI marks many of them focusable, even focused) carry nothing
  // an agent can use: hoist their children, drop them when empty.
  if (CONTAINER_ROLES.has(node.role) && !node.value && !node.scroll) {
    const actionable = node.actions.some((action) => INTERACTIVE_ACTIONS.has(action));
    if (!actionable && (!name || (parent && clean(parent.name) === name))) {
      if (node.children.length > 0) return "hoist";
      return node.focused ? "keep" : "drop";
    }
  }
  return "keep";
}

function isPlainText(node: StateNode): boolean {
  return (
    node.role === "Text" &&
    node.children.length === 0 &&
    !isInteractive(node) &&
    !node.focused &&
    node.enabled &&
    !node.selected &&
    !clean(node.value) &&
    !clean(node.helpText) &&
    !!clean(node.name) &&
    !meaningfulId(node)
  );
}

/** A link whose subtree is just its own label: it can be written inline in a sentence. */
function isInlineLink(node: StateNode): boolean {
  return (
    node.role === "Hyperlink" && !!clean(node.name) && !node.focused &&
    node.children.every((child) => (child.role === "Text" || child.role === "Image") && child.children.length === 0)
  );
}

function joinText(left: string, right: string): string {
  if (!left) return right;
  return /^[.,;:!?)\]]/.test(right) ? `${left}${right}` : `${left} ${right}`;
}

/**
 * Merge a run of plain text and inline links (a paragraph split into pieces, as web
 * pages are) into one line: "For uses, see [Personal computer](#87)." Returns the
 * position after the run, or `start` when no merge applies.
 */
function mergeRun(children: StateNode[], start: number, parent: StateNode, depth: number, lines: ViewLine[]): number {
  let end = start;
  let texts = 0;
  while (end < children.length) {
    const child = children[end]!;
    if (isPlainText(child)) texts++;
    else if (!isInlineLink(child)) break;
    end++;
  }
  if (texts === 0 || end - start < 2) {
    const only = children[start]!;
    if (!isPlainText(only)) return start;
    end = start + 1;
  }
  let position = start;
  while (position < end) {
    let anchor: StateNode | undefined;
    let text = "";
    const inline: StateNode[] = [];
    while (position < end && text.length < MAX_MERGED_TEXT) {
      const piece = children[position]!;
      if (dispose(piece, parent, children[position + 1]) === "drop") {
        position++;
        continue;
      }
      anchor ??= piece;
      if (piece.role === "Hyperlink") {
        inline.push(piece);
        text = joinText(text, `[${clean(piece.name, 120)}](#${piece.index})`);
      } else {
        text = joinText(text, clean(piece.name, MAX_MERGED_TEXT));
      }
      position++;
    }
    if (!text || !anchor) continue;
    lines.push({ index: anchor.index, depth, text: `${anchor.index} text ${clean(text, MAX_MERGED_TEXT + 200)}`, node: anchor, ...(inline.length ? { inline } : {}) });
  }
  return end;
}

function walk(node: StateNode, depth: number, lines: ViewLine[]): void {
  const children = node.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    const disposition = dispose(child, node, children[i + 1]);
    if (disposition === "drop") continue;
    if (disposition === "hoist") {
      walk(child, depth, lines);
      continue;
    }
    const after = mergeRun(children, i, node, depth, lines);
    if (after > i) {
      i = after - 1;
      continue;
    }
    lines.push({ index: child.index, depth, text: renderLine(child), node: child });
    walk(child, depth + 1, lines);
  }
}

export function windowHeader(state: WindowState): string {
  const app = clean(state.window.processName.replace(/\.exe$/i, ""), 80) || "unknown app";
  return `Window: "${clean(state.window.title, 120)}", App: ${app} (pid ${state.window.pid}, window ${state.hwnd}).`;
}

export function buildView(state: WindowState, options?: BuildViewOptions): View {
  const lines: ViewLine[] = [];
  const rootIndex = options?.rootIndex;
  let subroot: StateNode | undefined;

  if (rootIndex !== undefined) {
    subroot = state.byIndex.get(rootIndex);
    if (subroot) {
      if (subroot === state.root) {
        walk(subroot, 0, lines);
      } else {
        lines.push({ index: subroot.index, depth: 0, text: renderLine(subroot), node: subroot });
        walk(subroot, 1, lines);
      }
    }
  } else if (state.root) {
    walk(state.root, 0, lines);
  }

  const byIndex = new Map(lines.map((line) => [line.index, line.text]));
  const focused = state.focused;
  const focusedInScope =
    focused !== undefined &&
    focused !== state.root &&
    (rootIndex === undefined || (subroot !== undefined && (focused === subroot || state.ancestors(focused).includes(subroot))));
  const focusedLine = focusedInScope ? (byIndex.get(focused.index) ?? renderLine(focused)) : undefined;
  return { header: windowHeader(state), lines, byIndex, focusedLine };
}

export type RenderOptions = {
  maxLines: number;
  maxChars?: number | undefined;
  query?: string | undefined;
};

const SINGLE_MEANINGFUL = /^(\d|\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul})$/u;

/** Words of a query, lower-cased; keeps digits and CJK characters, and falls back if all tokens are 1 char. */
export function queryTerms(query: string): string[] {
  const tokens = clean(query, 500)
    .toLowerCase()
    .split(/[^\p{L}\p{N}@._-]+/u)
    .filter((term) => term.length > 0);
  const meaningful = tokens.filter((term) => term.length >= 2 || SINGLE_MEANINGFUL.test(term));
  return meaningful.length ? meaningful : tokens;
}

function ancestorPositionsOf(lines: readonly ViewLine[], position: number): number[] {
  const ancestors: number[] = [];
  let depth = lines[position]!.depth;
  for (let back = position - 1; back >= 0 && depth > 0; back--) {
    if (lines[back]!.depth < depth) {
      ancestors.push(back);
      depth = lines[back]!.depth;
    }
  }
  return ancestors;
}

function collectQueryPositions(
  lines: readonly ViewLine[],
  matcher: (haystack: string) => boolean,
): Set<number> {
  const keep = new Set<number>();
  lines.forEach((line, position) => {
    const haystack = line.text.toLowerCase();
    if (!matcher(haystack)) return;
    keep.add(position);
    for (const ancestor of ancestorPositionsOf(lines, position)) keep.add(ancestor);
  });
  return keep;
}

function snapshotTruncationNote(state: WindowState): string | undefined {
  if (!state.truncated) return undefined;
  const reason = state.truncationReason ? ` (${state.truncationReason})` : "";
  const visited = state.visitedNodes !== undefined ? ` after visiting ${state.visitedNodes} nodes` : "";
  return `(Snapshot truncated${reason}${visited}: the app's accessibility tree was larger than the snapshot limit; some elements are missing.)`;
}

export function renderView(view: View, state: WindowState, options: RenderOptions): string {
  let lines = view.lines;
  let note = "";
  if (options.query?.trim()) {
    const queryText = clean(options.query, 200);
    const terms = queryTerms(queryText);
    const totalBeforeQuery = lines.length;
    let keep: Set<number>;
    let fellBackToOr = false;

    if (terms.length === 0) {
      const needle = queryText.toLowerCase();
      keep = collectQueryPositions(lines, (haystack) => haystack.includes(needle));
    } else if (terms.length === 1) {
      const only = terms[0]!;
      keep = collectQueryPositions(lines, (haystack) => haystack.includes(only));
    } else {
      keep = collectQueryPositions(lines, (haystack) => terms.every((term) => haystack.includes(term)));
      if (keep.size === 0) {
        const orKeep = collectQueryPositions(lines, (haystack) => terms.some((term) => haystack.includes(term)));
        if (orKeep.size > 0) {
          keep = orKeep;
          fellBackToOr = true;
        }
      }
    }

    lines = lines.filter((_, position) => keep.has(position));
    note = fellBackToOr
      ? `Showing ${lines.length} of ${totalBeforeQuery} lines matching any term of "${queryText}" (no line matched all terms).`
      : `Showing ${lines.length} of ${totalBeforeQuery} lines that match "${queryText}".`;
  }

  const formatted = lines.map((line) => `${"\t".repeat(line.depth)}${line.text}`);
  const snapshotNote = snapshotTruncationNote(state);
  const emptyNote = !view.lines.length
    ? "(No accessibility elements. The app may draw its own UI; use a screenshot and coordinates.)"
    : undefined;
  const focusedFooter = view.focusedLine ? `The focused element is: ${view.focusedLine}` : undefined;

  const prefixParts = [view.header, ...(note ? [note] : [])];
  const suffixParts = [
    ...(snapshotNote ? [snapshotNote] : []),
    ...(emptyNote ? [emptyNote] : []),
    ...(focusedFooter ? [focusedFooter] : []),
  ];

  const maxLines = Math.max(0, options.maxLines);
  const maxChars = options.maxChars !== undefined ? Math.max(0, options.maxChars) : undefined;

  const fullLength = [...prefixParts, ...formatted, ...suffixParts].join("\n").length;
  const exceedsLines = lines.length > maxLines;
  const exceedsChars = maxChars !== undefined && fullLength > maxChars;

  let renderedLines = formatted;
  let omitted = 0;
  let truncationLine: string | undefined;

  if (exceedsLines || exceedsChars) {
    // Build marker first to reserve exact characters when enforcing maxChars.
    const makeMarker = (count: number) => {
      const reason =
        exceedsLines && exceedsChars
          ? ` (line and maxChars=${maxChars} budget reached)`
          : exceedsChars
            ? ` (maxChars=${maxChars} budget reached)`
            : "";
      return `… ${count} more lines not shown${reason}. Narrow the view with get_app_state(query=…) or use find_element.`;
    };

    const worstCaseMarker = makeMarker(lines.length);
    const fixedParts = [...prefixParts, worstCaseMarker, ...suffixParts];
    const fixedChars = fixedParts.join("\n").length;
    // Reserve 1 extra newline between body and surrounding sections when at least 1 body line is included.
    const bodyCharBudget = maxChars !== undefined ? Math.max(0, maxChars - fixedChars - 1) : undefined;

    // Prioritize: (1) focused line + its ancestors, (2) interactive lines, (3) remaining lines.
    const tier1: number[] = [];
    const tier1Set = new Set<number>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.node.focused || line.inline?.some((n) => n.focused)) {
        if (!tier1Set.has(i)) {
          tier1Set.add(i);
          tier1.push(i);
        }
        for (const anc of ancestorPositionsOf(lines, i)) {
          if (!tier1Set.has(anc)) {
            tier1Set.add(anc);
            tier1.push(anc);
          }
        }
      }
    }

    const tier2: number[] = [];
    const tier3: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (tier1Set.has(i)) continue;
      const line = lines[i]!;
      if (isInteractive(line.node) || (line.inline?.length ?? 0) > 0) tier2.push(i);
      else tier3.push(i);
    }

    const selected = new Set<number>();
    let usedBodyChars = 0;
    for (const pos of [...tier1, ...tier2, ...tier3]) {
      if (selected.size >= maxLines) break;
      const lineChars = formatted[pos]!.length + (selected.size > 0 ? 1 : 0);
      if (bodyCharBudget !== undefined && usedBodyChars + lineChars > bodyCharBudget) continue;
      selected.add(pos);
      usedBodyChars += lineChars;
    }

    omitted = lines.length - selected.size;
    if (omitted > 0) {
      const ordered = [...selected].sort((a, b) => a - b);
      renderedLines = ordered.map((pos) => formatted[pos]!);
      truncationLine = makeMarker(omitted);
    }
  }

  const out = [...prefixParts, ...renderedLines];
  if (truncationLine) out.push(truncationLine);
  out.push(...suffixParts);
  return out.join("\n");
}

export type ViewDiff = { added: string[]; removed: string[]; changed: string[] };

/** A line without its focus state marker; focus moves are reported once, separately. */
function unfocused(text: string, focusedIndex: number | undefined, index: number): string {
  if (focusedIndex !== index) return text;
  const open = text.indexOf(" (focused");
  if (open < 0) return text;
  if (text.startsWith(" (focused)", open)) return text.slice(0, open) + text.slice(open + " (focused)".length);
  if (text.startsWith(" (focused, ", open)) return text.slice(0, open + 2) + text.slice(open + " (focused, ".length);
  return text;
}

function focusedIndexOf(view: View): number | undefined {
  return view.lines.find((line) => line.node.focused)?.index;
}

export function diffViews(before: View, after: View): ViewDiff {
  const added: string[] = [];
  const changed: string[] = [];
  const beforeFocused = focusedIndexOf(before);
  const afterFocused = focusedIndexOf(after);
  for (const [index, text] of after.byIndex) {
    const previous = before.byIndex.get(index);
    if (previous === undefined) added.push(text);
    else if (previous !== text && unfocused(previous, beforeFocused, index) !== unfocused(text, afterFocused, index)) {
      changed.push(text);
    }
  }
  const removed: string[] = [];
  for (const [index, text] of before.byIndex) {
    if (!after.byIndex.has(index)) removed.push(text);
  }
  return { added, removed, changed };
}

export function diffSize(diff: ViewDiff): number {
  return diff.added.length + diff.removed.length + diff.changed.length;
}

export function renderDiff(diff: ViewDiff): string {
  if (diffSize(diff) === 0) return "No changes in the accessibility tree.";
  return [
    "Changes (+ added, - removed, ~ changed):",
    ...diff.added.map((line) => `+ ${line}`),
    ...diff.removed.map((line) => `- ${line}`),
    ...diff.changed.map((line) => `~ ${line}`),
  ].join("\n");
}
