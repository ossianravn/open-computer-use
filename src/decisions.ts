// Provider-neutral decision targeting, structured selector resolution, provider resilience,
// transaction budgets, resolution caching, and outcome verification.
//
// Supports fast zero-output judgment models (Google's Gemini Decisions API and TypeSafe Jev)
// to resolve natural-language `target` descriptions and verify `expect` outcomes, falling
// back cleanly to local lexical scoring when no provider is enabled or reachable.

import { readFileSync } from "node:fs";
import type { DecisionProvider, DecisionSettings, ImageResolution } from "./config.ts";
import { errorMessage } from "./errors.ts";
import type { StateNode, WindowState } from "./state.ts";
import {
  type Candidate,
  type Purpose,
  ROLE_ALIASES,
  type StructuredSelector,
  candidatesFor,
  destructiveMismatch,
  isInteractiveNode,
  lexicalPick,
  matchSelector,
  normalizeRole,
  rankLexically,
} from "./targets.ts";
import { clean, type View, type ViewDiff } from "./view.ts";

export type { StructuredSelector } from "./targets.ts";

export function readEnvFile(path: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match) values[match[1]!] = match[2]!.trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  return values;
}

export type DecisionCredentials = { apiKey?: string; model?: string; source?: string };

export type DecisionStatus = {
  provider: DecisionProvider;
  label: string;
  enabled: boolean;
  ready: boolean;
  model?: string;
  reason?: string;
};

export type DecisionImage = {
  data: string;
  mimeType: string;
  resolution?: ImageResolution;
};

export type DecisionUsage = {
  totalInputTokens?: number;
  inputTokensByModality?: { modality: string; tokens: number }[];
  totalOutputTokens?: number;
  totalTokens?: number;
};

export type DecisionCallOptions = {
  deadlineMs?: number;
  signal?: AbortSignal;
  image?: DecisionImage;
  onCall?: () => void;
};

export type DecisionBudget = {
  readonly deadlineMs: number;
  readonly signal?: AbortSignal | undefined;
  remainingMs(): number;
  isExpired(): boolean;
};

/** Create a shared transaction deadline across target resolution, confirmation, and expect checks. */
export function createDecisionBudget(ms: number, signal?: AbortSignal): DecisionBudget {
  const deadlineMs = Date.now() + Math.max(0, ms);
  return {
    deadlineMs,
    ...(signal ? { signal } : {}),
    remainingMs: () => Math.max(0, deadlineMs - Date.now()),
    isExpired: () => Boolean(signal?.aborted) || Date.now() >= deadlineMs,
  };
}

export type ProviderErrorKind =
  | "auth"
  | "rate_limit"
  | "server"
  | "timeout"
  | "network"
  | "content_blocked"
  | "bad_request"
  | "cancelled"
  | "budget_exceeded"
  | "unknown";

export class ProviderCallError extends Error {
  readonly kind: ProviderErrorKind;
  readonly status?: number;
  readonly code?: string;
  readonly retryAfterMs?: number;

  constructor(
    kind: ProviderErrorKind,
    message: string,
    options: { status?: number; code?: string; retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ProviderCallError";
    this.kind = kind;
    this.status = options.status;
    this.code = options.code;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export type ProviderHealthState = "closed" | "open" | "half_open";

export type ProviderHealthSnapshot = {
  state: ProviderHealthState;
  consecutiveFailures: number;
  openedUntilMs?: number;
  cooldownRemainingMs: number;
  lastErrorKind?: ProviderErrorKind;
  lastError?: string;
  lastSuccessAt?: number;
};

const AUTH_COOLDOWN_MS = 5 * 60_000;
const RATE_LIMIT_DEFAULT_MS = 15_000;
const RATE_LIMIT_MAX_MS = 60_000;
const OUTAGE_COOLDOWN_MS = 30_000;

/**
 * Per-provider circuit breaker:
 * - 401/403 auth error -> open immediately for 5 min (skip subsequent network calls in 0 ms).
 * - 429 rate-limit -> open for min(retryAfterMs ?? 15_000, 60_000).
 * - 2 consecutive 5xx/timeout/network failures -> open for 30 s, then allow 1 half-open probe.
 * - Content safety 400 (`content_blocked`) -> NEVER trips the circuit breaker.
 */
export class ProviderHealth {
  private readonly now: () => number;
  private consecutiveFailures = 0;
  private openedUntilMs: number | undefined;
  private halfOpenInFlight = false;
  private lastErrorKind: ProviderErrorKind | undefined;
  private lastError: string | undefined;
  private lastSuccessAt: number | undefined;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  /** Check whether a call is permitted; throws immediately (0 ms) when the circuit is open. */
  beforeCall(label: string): void {
    if (this.openedUntilMs === undefined) return;
    const current = this.now();
    if (current < this.openedUntilMs) {
      const secs = Math.max(1, Math.ceil((this.openedUntilMs - current) / 1000));
      const why = this.lastErrorKind ? ` after ${this.lastErrorKind}` : "";
      throw new ProviderCallError(
        this.lastErrorKind ?? "server",
        `${label} circuit breaker is open${why} (retrying in ${secs}s).`,
        { retryAfterMs: this.openedUntilMs - current },
      );
    }
    if (this.halfOpenInFlight) {
      throw new ProviderCallError(
        this.lastErrorKind ?? "server",
        `${label} circuit breaker is probing recovery; skipping concurrent call.`,
      );
    }
    this.halfOpenInFlight = true;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openedUntilMs = undefined;
    this.halfOpenInFlight = false;
    this.lastErrorKind = undefined;
    this.lastError = undefined;
    this.lastSuccessAt = this.now();
  }

  recordFailure(error: unknown): void {
    const err =
      error instanceof ProviderCallError
        ? error
        : new ProviderCallError("unknown", errorMessage(error), { cause: error });
    const wasHalfOpen = this.halfOpenInFlight;
    this.halfOpenInFlight = false;

    // Content safety blocks are per-payload policy refusals, never provider outages.
    if (err.kind === "content_blocked") {
      if (wasHalfOpen) {
        this.consecutiveFailures = 0;
        this.openedUntilMs = undefined;
      }
      return;
    }

    // Caller cancellation, local budget exhaustion, or bad request syntax are not outages.
    if (err.kind === "cancelled" || err.kind === "budget_exceeded" || err.kind === "bad_request") {
      return;
    }

    const current = this.now();
    this.lastErrorKind = err.kind;
    this.lastError = err.message;
    this.consecutiveFailures += 1;

    if (err.kind === "auth") {
      this.openedUntilMs = current + AUTH_COOLDOWN_MS;
      return;
    }
    if (err.kind === "rate_limit") {
      const cooldown = Math.min(Math.max(0, err.retryAfterMs ?? RATE_LIMIT_DEFAULT_MS), RATE_LIMIT_MAX_MS);
      this.openedUntilMs = current + cooldown;
      return;
    }
    if (err.kind === "server" || err.kind === "timeout" || err.kind === "network") {
      if (wasHalfOpen || this.consecutiveFailures >= 2) {
        this.openedUntilMs = current + OUTAGE_COOLDOWN_MS;
      }
    }
  }

  snapshot(): ProviderHealthSnapshot {
    const current = this.now();
    let state: ProviderHealthState = "closed";
    let cooldownRemainingMs = 0;
    if (this.openedUntilMs !== undefined) {
      if (current < this.openedUntilMs) {
        state = "open";
        cooldownRemainingMs = this.openedUntilMs - current;
      } else {
        state = "half_open";
      }
    }
    return {
      state,
      consecutiveFailures: this.consecutiveFailures,
      ...(this.openedUntilMs !== undefined ? { openedUntilMs: this.openedUntilMs } : {}),
      cooldownRemainingMs,
      ...(this.lastErrorKind ? { lastErrorKind: this.lastErrorKind } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.lastSuccessAt !== undefined ? { lastSuccessAt: this.lastSuccessAt } : {}),
    };
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.openedUntilMs = undefined;
    this.halfOpenInFlight = false;
    this.lastErrorKind = undefined;
    this.lastError = undefined;
  }
}

export type Ranked = { candidate: Candidate; probability?: number };

export type Resolution = {
  decision: "pick" | "ambiguous" | "absent";
  candidate?: Candidate;
  method: "exact" | DecisionProvider | "lexical";
  ranked: Ranked[];
  /** Probability that the described element exists (decision model only). */
  presence?: number;
  /** Weaker of the two Choice confidences (decision model only). */
  confidence?: number;
  agree?: boolean;
  ms: number;
  reason?: string;
  /** Candidate shortlist coverage (when the window had more candidates than one call examines). */
  coverage?: { examined: number; total: number };
  /** True when the pick was served from the validated ResolutionCache in 0 ms. */
  cached?: boolean;
  /** True when multimodal screenshot input was used for disambiguation. */
  visual?: boolean;
  usage?: DecisionUsage;
};

export type Verification = {
  probability: number;
  ms: number;
  provider: DecisionProvider;
  label: string;
  visual?: boolean;
  usage?: DecisionUsage;
};

export interface DecisionClient {
  readonly provider: DecisionProvider;
  readonly label: string;
  readonly settings: DecisionSettings;
  credentials(): DecisionCredentials;
  status(): DecisionStatus;
  health(): ProviderHealthSnapshot;
  supportsVisual(): boolean;
  isReady(): boolean;
  verify(options?: DecisionCallOptions): Promise<{ model: string; ms: number; usage?: DecisionUsage }>;
  pickCandidate(
    state: WindowState,
    target: string,
    purpose: Purpose,
    candidates: Candidate[],
    options?: DecisionCallOptions,
  ): Promise<Omit<Resolution, "ms">>;
  confirmDestructive(target: string, candidate: Candidate, verb: string, options?: DecisionCallOptions): Promise<number>;
  verifyOutcome(
    state: WindowState,
    action: string,
    expected: string,
    diff: ViewDiff,
    focused: string | undefined,
    windows: string[],
    options?: DecisionCallOptions,
  ): Promise<Verification>;
}

export type ResolveOptions = {
  budget?: DecisionBudget;
  signal?: AbortSignal;
  image?: DecisionImage;
  cache?: ResolutionCache;
  onProviderCall?: () => void;
};

export type VerifyOptions = {
  budget?: DecisionBudget;
  signal?: AbortSignal;
  image?: DecisionImage;
  onProviderCall?: () => void;
};

export const PURPOSE_TEXT: Record<Purpose, string> = {
  click: "click",
  set_value: "set the value of",
  scroll: "scroll",
  type: "type into",
  secondary: "act on",
  find: "find",
};

/** Both TypeSafe Jev and Gemini Decisions API allow at most 255 Choice options (254 + "none"). */
export const MAX_API_CANDIDATES = 254;

/** Default minimum Noul probability that a vague target intends a destructive action. */
const DESTRUCTIVE_CONFIRMATION = 0.8;

/** Threshold separating strong name/value lexical hits from bare role-word ties (1.5). */
const STRONG_LEXICAL_THRESHOLD = 3;

const SORTED_ROLE_ALIASES = Object.keys(ROLE_ALIASES).sort((a, b) => b.length - a.length);
const ESCAPED_ALIASES = SORTED_ROLE_ALIASES.map((alias) => alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
const TRAILING_ROLE_RE = new RegExp(`\\s+(${ESCAPED_ALIASES})$`);
const LEADING_ROLE_RE = new RegExp(`^(${ESCAPED_ALIASES})\\s+`);

/** Ambiguous role words that commonly double as UI verb/noun prefixes ("Edit menu", "Check all"). */
const AMBIGUOUS_PREFIX_ROLES = new Set([
  "edit",
  "check",
  "toggle",
  "text",
  "label",
  "menu",
  "list",
  "tab",
  "link",
  "item",
  "option",
  "image",
  "icon",
  "row",
  "cell",
  "heading",
  "header",
  "group",
  "document",
  "dialog",
  "window",
  "box",
  "field",
  "input",
]);

function stripQuotes(text: string): string {
  return text.trim().replace(/^["']|["']$/g, "").trim();
}

/**
 * Parse a target into an element name + optional canonical UIA roles when a trailing
 * ("Save button") or leading ("button Save") role qualifier is present.
 */
export function parseExactTarget(target: string): { name: string; roles?: readonly string[] } {
  const cleaned = stripQuotes(target.trim().toLowerCase().replace(/^the\s+/, ""));
  if (!cleaned) return { name: "" };

  // Bare role word or multi-word role alias ("button", "text field") carries no element name.
  if (ROLE_ALIASES[cleaned]) return { name: cleaned };

  const trailing = cleaned.match(TRAILING_ROLE_RE);
  const leading = cleaned.match(LEADING_ROLE_RE);

  const trailingMatch =
    trailing && trailing.index !== undefined
      ? { word: trailing[1]!, name: stripQuotes(cleaned.slice(0, trailing.index)), roles: ROLE_ALIASES[trailing[1]!]! }
      : undefined;
  const leadingMatch = leading
    ? { word: leading[1]!, name: stripQuotes(cleaned.slice(leading[0].length)), roles: ROLE_ALIASES[leading[1]!]! }
    : undefined;

  if (trailingMatch?.name && leadingMatch?.name) {
    // Disambiguate pairs where both ends look like roles: e.g. "button Edit" (leading wins)
    // vs "Edit button" or "Edit menu" (trailing wins).
    if (!AMBIGUOUS_PREFIX_ROLES.has(leadingMatch.word) && AMBIGUOUS_PREFIX_ROLES.has(trailingMatch.word)) {
      return { name: leadingMatch.name, roles: leadingMatch.roles };
    }
    return { name: trailingMatch.name, roles: trailingMatch.roles };
  }
  if (trailingMatch?.name) return { name: trailingMatch.name, roles: trailingMatch.roles };
  if (leadingMatch?.name) return { name: leadingMatch.name, roles: leadingMatch.roles };
  return { name: cleaned };
}

/**
 * Stratify candidates into shortlist priority tiers:
 * (1) strong lexical hits -> (2) enabled on-screen interactive controls ->
 * (3) remaining interactive controls -> (4) static Text / offscreen controls,
 * preserving original tree order in the final output.
 */
export function shortlist(candidates: Candidate[], max: number, purpose: Purpose = "click"): Candidate[] {
  const limit = Math.min(Math.max(1, max), MAX_API_CANDIDATES);
  if (candidates.length <= limit) return candidates;

  const chosen = new Set<number>();
  const addUpTo = (list: Candidate[], cap: number) => {
    for (const candidate of list) {
      if (chosen.size >= cap) break;
      chosen.add(candidate.node.index);
    }
  };

  // Tier 1: strong lexical hits (interactive first so dense matching Text paragraphs can't starve controls).
  const strong = candidates.filter((c) => c.lexical >= STRONG_LEXICAL_THRESHOLD);
  const strongInteractive = rankLexically(strong.filter((c) => isInteractiveNode(c.node)));
  const strongPassive = rankLexically(strong.filter((c) => !isInteractiveNode(c.node)));

  addUpTo(strongInteractive, limit);

  // Reserve room for enabled on-screen interactive controls on mutating/localized UIs so
  // hundreds of matching static Text nodes never crowd out interactive controls.
  const enabledOnscreenInteractive = rankLexically(
    candidates.filter(
      (c) => !chosen.has(c.node.index) && isInteractiveNode(c.node) && c.node.enabled && !c.node.offscreen,
    ),
  );
  const passiveCap =
    purpose === "find" || enabledOnscreenInteractive.length === 0
      ? limit
      : Math.max(chosen.size, limit - Math.min(enabledOnscreenInteractive.length, Math.floor(limit / 2)));
  addUpTo(strongPassive, passiveCap);

  // Tier 2: enabled on-screen interactive controls.
  addUpTo(enabledOnscreenInteractive, limit);

  // Tier 3: remaining interactive controls (disabled or offscreen).
  if (chosen.size < limit) {
    const otherInteractive = rankLexically(
      candidates.filter((c) => !chosen.has(c.node.index) && isInteractiveNode(c.node)),
    );
    addUpTo(otherInteractive, limit);
  }

  // Tier 4: remaining static Text / non-interactive / offscreen controls.
  if (chosen.size < limit) {
    const rest = rankLexically(candidates.filter((c) => !chosen.has(c.node.index)));
    addUpTo(rest, limit);
  }

  // Preserve original tree order.
  return candidates.filter((candidate) => chosen.has(candidate.node.index));
}

export const DEFAULT_RESOLUTION_CACHE_MAX = 256;

type CachedResolutionEntry = {
  index: number;
  role: string;
  name: string;
  parentIndex: number | null;
  siblingSameCount: number;
  windowSameCount: number;
  provider: DecisionProvider;
  confidence?: number;
  presence?: number;
};

function windowCacheKey(state: WindowState): string {
  const gen = (state as { windowGeneration?: string }).windowGeneration;
  if (gen) return gen;
  return `${state.hwnd}:${state.window.pid}:${state.window.processStartTime ?? state.window.processName.toLowerCase()}`;
}

function normalizeCacheTarget(target: string): string {
  return target.trim().toLowerCase().replace(/\s+/g, " ");
}

function countSameRoleName(nodes: Iterable<StateNode>, role: string, cleanedName: string): number {
  let count = 0;
  for (const node of nodes) {
    if (node.role === role && clean(node.name) === cleanedName) count += 1;
  }
  return count;
}

function siblingsOf(state: WindowState, node: StateNode): StateNode[] {
  if (node.parentIndex !== null) {
    const parent = state.byIndex.get(node.parentIndex);
    if (parent) return parent.children;
  }
  const out: StateNode[] = [];
  for (const candidate of state.byIndex.values()) {
    if (candidate.parentIndex === node.parentIndex) out.push(candidate);
  }
  return out;
}

function isNodeInView(view: View, index: number): boolean {
  if (view.byIndex.has(index)) return true;
  for (const line of view.lines) {
    if (line.inline?.some((link) => link.index === index)) return true;
  }
  return false;
}

/**
 * Bounded LRU cache (cap 256) of validated semantic target picks keyed by
 * `(windowGeneration/hwnd, purpose, normalizedTarget)`. Revalidates identity, role,
 * cleaned name, enabled state (for mutating purposes), parent container, and absence
 * of newly added duplicate siblings/controls before serving a 0 ms hit.
 */
export class ResolutionCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CachedResolutionEntry>();

  constructor(maxEntries = DEFAULT_RESOLUTION_CACHE_MAX) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  invalidateWindow(hwndOrGeneration: number | string): void {
    const prefix = typeof hwndOrGeneration === "number" ? `${hwndOrGeneration}:` : `${hwndOrGeneration}\0`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  private key(state: WindowState, purpose: Purpose, target: string): string {
    return `${windowCacheKey(state)}\0${purpose}\0${normalizeCacheTarget(target)}`;
  }

  lookup(
    state: WindowState,
    view: View,
    purpose: Purpose,
    target: string,
    candidates: Candidate[],
  ): { candidate: Candidate; provider: DecisionProvider; confidence?: number; presence?: number } | undefined {
    const key = this.key(state, purpose, target);
    const entry = this.entries.get(key);
    if (!entry) return undefined;

    const node = state.byIndex.get(entry.index);
    if (!node || !isNodeInView(view, node.index)) {
      this.entries.delete(key);
      return undefined;
    }
    if (node.role !== entry.role || clean(node.name) !== entry.name || node.parentIndex !== entry.parentIndex) {
      this.entries.delete(key);
      return undefined;
    }
    if (purpose !== "find" && !node.enabled) {
      this.entries.delete(key);
      return undefined;
    }
    // Reject cached pick if a new sibling or same-role/same-name duplicate appeared.
    const currentSiblings = countSameRoleName(siblingsOf(state, node), entry.role, entry.name);
    const currentWindow = countSameRoleName(state.byIndex.values(), entry.role, entry.name);
    if (currentSiblings > entry.siblingSameCount || currentWindow > entry.windowSameCount) {
      this.entries.delete(key);
      return undefined;
    }

    const candidate = candidates.find((c) => c.node.index === node.index);
    if (!candidate) {
      this.entries.delete(key);
      return undefined;
    }

    // Refresh LRU recency.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return {
      candidate,
      provider: entry.provider,
      ...(entry.confidence !== undefined ? { confidence: entry.confidence } : {}),
      ...(entry.presence !== undefined ? { presence: entry.presence } : {}),
    };
  }

  record(
    state: WindowState,
    purpose: Purpose,
    target: string,
    candidate: Candidate,
    provider: DecisionProvider,
    meta: { confidence?: number; presence?: number } = {},
  ): void {
    const key = this.key(state, purpose, target);
    const node = candidate.node;
    const cleanedName = clean(node.name);
    const entry: CachedResolutionEntry = {
      index: node.index,
      role: node.role,
      name: cleanedName,
      parentIndex: node.parentIndex,
      siblingSameCount: countSameRoleName(siblingsOf(state, node), node.role, cleanedName),
      windowSameCount: countSameRoleName(state.byIndex.values(), node.role, cleanedName),
      provider,
      ...(meta.confidence !== undefined ? { confidence: meta.confidence } : {}),
      ...(meta.presence !== undefined ? { presence: meta.presence } : {}),
    };
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

export type DualChoiceResult = {
  forwardChoice: string;
  reverseChoice: string;
  forwardConfidence: number;
  reverseConfidence: number;
  forwardProbabilities: Record<string, number>;
  reverseProbabilities: Record<string, number>;
  presence: number;
};

/**
 * Shared decision rule over forward/reverse Choice distributions plus a Noul presence check.
 * Both option orders must agree and meet confidence/presence thresholds before acting.
 */
export function evaluateDualChoice(
  provider: DecisionProvider,
  label: string,
  settings: DecisionSettings,
  candidates: Candidate[],
  idOf: (candidate: Candidate) => string,
  result: DualChoiceResult,
): Omit<Resolution, "ms"> {
  const probability = (candidate: Candidate) => {
    const key = idOf(candidate);
    return ((result.forwardProbabilities[key] ?? 0) + (result.reverseProbabilities[key] ?? 0)) / 2;
  };
  const ranked = candidates
    .map((candidate) => ({ candidate, probability: probability(candidate) }))
    .sort((a, b) => b.probability - a.probability);
  const agree = result.forwardChoice === result.reverseChoice;
  const confidence = Math.min(result.forwardConfidence, result.reverseConfidence);
  const presence = result.presence;
  const base = { method: provider, ranked, presence, confidence, agree };
  if ((result.forwardChoice === "none" && result.reverseChoice === "none") || presence < settings.minPresence / 2) {
    return {
      ...base,
      decision: "absent",
      reason: `${label} found no element matching the description (presence ${presence.toFixed(2)}).`,
    };
  }
  const picked = candidates.find((candidate) => idOf(candidate) === result.forwardChoice);
  if (!agree || !picked) {
    return { ...base, decision: "ambiguous", reason: `${label}'s picks changed with the option order.` };
  }
  if (confidence < settings.minConfidence || presence < settings.minPresence) {
    return {
      ...base,
      decision: "ambiguous",
      reason: `${label} was not confident enough (confidence ${confidence.toFixed(2)}, presence ${presence.toFixed(2)}).`,
    };
  }
  return { ...base, decision: "pick", candidate: picked };
}

/**
 * Deterministically resolve a `StructuredSelector` against the latest window state (zero model calls).
 * Matches `within` across the full `state.ancestors(node)` chain, prefers enabled interactive controls
 * on mutating purposes, rejects disabled targets on mutating purposes, and enforces the destructive-verb
 * guard whenever `selector.name` / `selector.name_contains` does not name the destructive verb.
 */
export function resolveSelector(
  state: WindowState,
  view: View,
  selector: StructuredSelector,
  purpose: Purpose,
): Resolution {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);

  const hasCriteria =
    Boolean(selector.role?.trim()) ||
    Boolean(selector.name?.trim()) ||
    Boolean(selector.name_contains?.trim()) ||
    Boolean(selector.automation_id?.trim()) ||
    Boolean(selector.within?.trim()) ||
    selector.value !== undefined ||
    selector.enabled !== undefined;

  if (!hasCriteria) {
    return {
      decision: "absent",
      method: "exact",
      ranked: [],
      ms: elapsed(),
      reason: "Selector must specify at least one field (role, name, name_contains, automation_id, within, value, or enabled).",
    };
  }

  const all = candidatesFor(state, view, "", purpose);
  const coverage = { examined: all.length, total: all.length };
  if (!all.length) {
    return { decision: "absent", method: "exact", ranked: [], ms: elapsed(), coverage, reason: "The window has no suitable elements." };
  }

  let matches = matchSelector(state, all, selector);
  if (!matches.length) {
    return { decision: "absent", method: "exact", ranked: [], ms: elapsed(), coverage, reason: "No element matches the selector." };
  }

  const mutating = purpose !== "find";
  if (mutating) {
    // When no explicit role was requested, prefer interactive controls over passive static Text.
    if (!selector.role?.trim()) {
      const interactive = matches.filter((c) => isInteractiveNode(c.node));
      if (interactive.length > 0) matches = interactive;
    }
    // Prefer enabled controls when multiple matches exist and enabled wasn't explicitly pinned.
    if (selector.enabled === undefined) {
      const enabledMatches = matches.filter((c) => c.node.enabled);
      if (enabledMatches.length > 0) matches = enabledMatches;
    }
    // Never silently act on a disabled control.
    if (matches.every((c) => !c.node.enabled)) {
      return {
        decision: "ambiguous",
        method: "exact",
        ranked: matches.map((candidate) => ({ candidate })),
        ms: elapsed(),
        coverage,
        reason: "The matching element is disabled and cannot be interacted with.",
      };
    }
  }

  if (matches.length > 1) {
    return {
      decision: "ambiguous",
      method: "exact",
      ranked: matches.map((candidate) => ({ candidate })),
      ms: elapsed(),
      coverage,
      reason: `Selector matched ${matches.length} elements; add role, name, automation_id, or within to disambiguate.`,
    };
  }

  const picked = matches[0]!;
  if (mutating) {
    const namedBySelector = [selector.name, selector.name_contains].filter(Boolean).join(" ");
    const verb = destructiveMismatch(namedBySelector, picked.node);
    if (verb) {
      return {
        decision: "ambiguous",
        method: "exact",
        ranked: [{ candidate: picked }],
        ms: elapsed(),
        coverage,
        reason: `The matching element would "${verb}", which selector.name did not explicitly name. Include "${verb}" in selector.name or pass element_index.`,
      };
    }
  }

  return {
    decision: "pick",
    method: "exact",
    candidate: picked,
    ranked: [{ candidate: picked }],
    ms: elapsed(),
    coverage,
  };
}

function buildCallOptions(
  budget: DecisionBudget | undefined,
  signal: AbortSignal | undefined,
  image: DecisionImage | undefined,
  onCall: (() => void) | undefined,
): DecisionCallOptions | undefined {
  const effectiveSignal = signal ?? budget?.signal;
  if (!budget && !effectiveSignal && !image && !onCall) return undefined;
  return {
    ...(budget ? { deadlineMs: budget.deadlineMs } : {}),
    ...(effectiveSignal ? { signal: effectiveSignal } : {}),
    ...(image ? { image } : {}),
    ...(onCall ? { onCall } : {}),
  };
}

function mergeRanked(first: Ranked[], second: Ranked[]): Ranked[] {
  const byIndex = new Map<number, Ranked>();
  for (const item of [...first, ...second]) {
    const prev = byIndex.get(item.candidate.node.index);
    if (!prev || (item.probability ?? -1) > (prev.probability ?? -1)) {
      byIndex.set(item.candidate.node.index, item);
    }
  }
  return [...byIndex.values()].sort((a, b) => (b.probability ?? 0) - (a.probability ?? 0));
}

function resolveExactPath(
  all: Candidate[],
  target: string,
  purpose: Purpose,
): { pick?: Candidate; disabled?: Candidate[] } {
  const mutating = purpose !== "find";
  const fullCleaned = stripQuotes(target.trim().toLowerCase().replace(/^the\s+/, ""));
  const parsed = parseExactTarget(target);

  const finalize = (matches: Candidate[], hadExplicitRole: boolean): { pick?: Candidate; disabled?: Candidate[] } => {
    if (!matches.length) return {};
    let pool = matches;
    if (mutating) {
      if (!hadExplicitRole) {
        const interactive = pool.filter((c) => isInteractiveNode(c.node));
        if (interactive.length > 0) pool = interactive;
      }
      const enabled = pool.filter((c) => c.node.enabled);
      if (enabled.length > 0) {
        pool = enabled;
      } else {
        // Every exact match is disabled — do NOT act on it!
        return { disabled: pool };
      }
    }
    if (pool.length === 1 && (purpose === "find" || !destructiveMismatch(target, pool[0]!.node))) {
      return { pick: pool[0]! };
    }
    return {};
  };

  // 1. Try unstripped full name first (handles labels like "Edit profile" or "Edit" cleanly).
  if (fullCleaned) {
    const fullMatches = all.filter((candidate) => clean(candidate.node.name).toLowerCase() === fullCleaned);
    if (fullMatches.length > 0) {
      const outcome = finalize(fullMatches, false);
      if (outcome.pick || outcome.disabled) return outcome;
    }
  }

  // 2. Try parsed name with mandatory role filtering whenever a leading or trailing role qualifier was given.
  if (parsed.name && (parsed.roles || parsed.name !== fullCleaned)) {
    let matches = all.filter((candidate) => clean(candidate.node.name).toLowerCase() === parsed.name);
    if (parsed.roles) {
      matches = matches.filter((candidate) => parsed.roles!.includes(candidate.node.role));
    }
    if (matches.length > 0) {
      const outcome = finalize(matches, Boolean(parsed.roles));
      if (outcome.pick || outcome.disabled) return outcome;
    }
  }

  return {};
}

/**
 * Resolve a description to one element of the window's latest state. Uses the active decision
 * provider (Gemini Decisions API or Jev) when enabled and ready, otherwise lexical scoring.
 */
export async function resolveTarget(
  state: WindowState,
  view: View,
  target: string,
  purpose: Purpose,
  client: DecisionClient | undefined,
  options: ResolveOptions = {},
): Promise<Resolution> {
  const started = performance.now();
  const all = candidatesFor(state, view, target, purpose);
  const elapsed = () => Math.round(performance.now() - started);
  if (!all.length) {
    return {
      decision: "absent",
      method: "lexical",
      ranked: [],
      ms: elapsed(),
      coverage: { examined: 0, total: 0 },
      reason: "The window has no suitable elements.",
    };
  }

  // Fast path 1: exact name (with optional leading/trailing role qualifier). No model needed.
  const exactOutcome = resolveExactPath(all, target, purpose);
  if (exactOutcome.disabled) {
    const label = clean(exactOutcome.disabled[0]!.node.name) || target;
    return {
      decision: "ambiguous",
      method: "exact",
      ranked: exactOutcome.disabled.map((candidate) => ({ candidate })),
      ms: elapsed(),
      coverage: { examined: all.length, total: all.length },
      reason: `Exact match "${label}" is disabled and cannot be interacted with.`,
    };
  }
  if (exactOutcome.pick) {
    return {
      decision: "pick",
      method: "exact",
      candidate: exactOutcome.pick,
      ranked: [{ candidate: exactOutcome.pick }],
      ms: elapsed(),
      coverage: { examined: all.length, total: all.length },
    };
  }

  // Fast path 2: validated ResolutionCache hit (0 ms, no model call).
  if (options.cache && !options.image) {
    const hit = options.cache.lookup(state, view, purpose, target, all);
    if (hit && (purpose === "find" || !destructiveMismatch(target, hit.candidate.node))) {
      return {
        decision: "pick",
        method: hit.provider,
        candidate: hit.candidate,
        ranked: [{ candidate: hit.candidate, ...(hit.confidence !== undefined ? { probability: hit.confidence } : {}) }],
        ...(hit.confidence !== undefined ? { confidence: hit.confidence } : {}),
        ...(hit.presence !== undefined ? { presence: hit.presence } : {}),
        agree: true,
        cached: true,
        coverage: { examined: all.length, total: all.length },
        ms: elapsed(),
      };
    }
  }

  const ready = client?.isReady() ? client : undefined;
  const signal = options.signal ?? options.budget?.signal;
  const budget =
    options.budget ??
    (ready
      ? createDecisionBudget(Math.max(ready.settings.timeoutMs, ready.settings.transactionBudgetMs ?? 0), signal)
      : undefined);

  let resolution: Omit<Resolution, "ms"> | undefined;
  let fallbackReason: string | undefined;
  let examinedCount = all.length;

  if (ready) {
    const limit = Math.min(Math.max(1, ready.settings.maxCandidates), MAX_API_CANDIDATES);
    const firstSlice = shortlist(all, limit, purpose);
    const examined = new Set(firstSlice.map((candidate) => candidate.node.index));
    const callOptions = buildCallOptions(budget, signal, options.image, options.onProviderCall);

    try {
      resolution = await ready.pickCandidate(state, target, purpose, firstSlice, callOptions);

      // If the shortlist truncated the window and the first slice returned absent, run ONE
      // expansion slice over the next unexamined interactive controls if budget allows.
      if (resolution.decision === "absent" && all.length > examined.size && (!budget || budget.remainingMs() >= 1000) && !signal?.aborted) {
        const remainingInteractive = all.filter(
          (candidate) => !examined.has(candidate.node.index) && isInteractiveNode(candidate.node),
        );
        if (remainingInteractive.length > 0) {
          const secondSlice = shortlist(remainingInteractive, limit, purpose);
          for (const candidate of secondSlice) examined.add(candidate.node.index);
          try {
            const expanded = await ready.pickCandidate(
              state,
              target,
              purpose,
              secondSlice,
              buildCallOptions(budget, signal, options.image, options.onProviderCall),
            );
            if (expanded.decision === "pick") {
              resolution = expanded;
            } else if (expanded.decision === "ambiguous") {
              resolution = { ...expanded, ranked: mergeRanked(resolution.ranked, expanded.ranked) };
            } else {
              resolution = { ...resolution, ranked: mergeRanked(resolution.ranked, expanded.ranked) };
            }
          } catch {
            // Keep the first slice's result if the optional expansion call fails.
          }
        }
      }
      examinedCount = examined.size;
      resolution.coverage = { examined: examinedCount, total: all.length };
    } catch (error) {
      if (signal?.aborted || (error instanceof ProviderCallError && error.kind === "cancelled")) {
        throw error;
      }
      fallbackReason = `${ready.label} was unavailable (${errorMessage(error).split("\n")[0]}); used lexical matching.`;
    }
  }

  if (!resolution) {
    const ranked = rankLexically(all);
    const best = lexicalPick(ranked);
    const hits = ranked.filter((candidate) => candidate.lexical > 0);
    examinedCount = all.length;
    resolution = {
      decision: best ? "pick" : hits.length ? "ambiguous" : "absent",
      method: "lexical",
      ranked: (hits.length ? hits : ranked).map((candidate) => ({ candidate })),
      coverage: { examined: all.length, total: all.length },
      ...(best ? {} : { reason: hits.length ? "No single element clearly matches." : "No element matches those words." }),
      ...(best ? { candidate: best } : {}),
    };
  }

  if (resolution.decision === "pick" && resolution.candidate && purpose !== "find") {
    const verb = destructiveMismatch(target, resolution.candidate.node);
    if (verb) {
      const destructiveThreshold = ready?.settings.destructiveThreshold ?? DESTRUCTIVE_CONFIRMATION;
      let intended: number | undefined;
      if (ready && (!budget || !budget.isExpired()) && !signal?.aborted) {
        try {
          intended = await ready.confirmDestructive(
            target,
            resolution.candidate,
            verb,
            buildCallOptions(budget, signal, undefined, options.onProviderCall),
          );
        } catch {
          // Fall through to the strict rule.
        }
      }
      if (intended !== undefined && intended >= destructiveThreshold) {
        resolution.reason = [
          resolution.reason,
          `${ready!.label} confirmed the target means "${verb}" (p=${intended.toFixed(2)}).`,
        ]
          .filter(Boolean)
          .join(" ");
      } else {
        const { candidate: _, ...rest } = resolution;
        resolution = {
          ...rest,
          decision: "ambiguous",
          reason:
            `The best match would "${verb}", which the target did not clearly ask for` +
            `${intended !== undefined ? ` (${ready!.label} p=${intended.toFixed(2)})` : ""}. Name it explicitly or pass its element_index.`,
        };
      }
    }
  }

  // Record validated non-destructive provider picks in the resolution cache.
  if (
    options.cache &&
    resolution.decision === "pick" &&
    resolution.candidate &&
    (resolution.method === "gemini" || resolution.method === "jev") &&
    !destructiveMismatch(target, resolution.candidate.node)
  ) {
    options.cache.record(state, purpose, target, resolution.candidate, resolution.method, {
      ...(resolution.confidence !== undefined ? { confidence: resolution.confidence } : {}),
      ...(resolution.presence !== undefined ? { presence: resolution.presence } : {}),
    });
  }

  if (examinedCount < all.length && resolution.decision !== "pick") {
    const truncationNote = `Examined ${examinedCount} of ${all.length} candidate elements; more elements exist in the window.`;
    resolution.reason = [resolution.reason, truncationNote].filter(Boolean).join(" ");
  }

  if (fallbackReason) resolution.reason = [fallbackReason, resolution.reason].filter(Boolean).join(" ");
  return { ...resolution, ms: elapsed() };
}

/** Ask the active decision provider whether the observed changes show the expected outcome. */
export async function verifyOutcome(
  client: DecisionClient,
  state: WindowState,
  action: string,
  expected: string,
  diff: ViewDiff,
  focused: string | undefined,
  windows: string[],
  options?: VerifyOptions,
): Promise<Verification> {
  const callOptions = options
    ? buildCallOptions(options.budget, options.signal, options.image, options.onProviderCall)
    : undefined;
  return client.verifyOutcome(state, action, expected, diff, focused, windows, callOptions);
}

/** Re-export normalizeRole for convenience across Wave 2B consumers. */
export { normalizeRole };
