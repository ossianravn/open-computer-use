// Provider-neutral decision targeting & outcome verification.
//
// Supports fast zero-output judgment models (TypeSafe Jev and Google's Gemini Decisions API)
// to resolve natural-language `target` descriptions and verify `expect` outcomes, falling
// back cleanly to local lexical scoring when no provider is enabled or reachable.

import { readFileSync } from "node:fs";
import type { DecisionProvider, DecisionSettings } from "./config.ts";
import { errorMessage } from "./errors.ts";
import type { WindowState } from "./state.ts";
import {
  type Candidate,
  type Purpose,
  candidatesFor,
  destructiveMismatch,
  lexicalPick,
  rankLexically,
} from "./targets.ts";
import { clean, type View, type ViewDiff } from "./view.ts";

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
};

export type Verification = { probability: number; ms: number; provider: DecisionProvider; label: string };

export interface DecisionClient {
  readonly provider: DecisionProvider;
  readonly label: string;
  readonly settings: DecisionSettings;
  credentials(): DecisionCredentials;
  status(): DecisionStatus;
  isReady(): boolean;
  verify(): Promise<{ model: string; ms: number }>;
  pickCandidate(state: WindowState, target: string, purpose: Purpose, candidates: Candidate[]): Promise<Omit<Resolution, "ms">>;
  confirmDestructive(target: string, candidate: Candidate, verb: string): Promise<number>;
  verifyOutcome(
    state: WindowState,
    action: string,
    expected: string,
    diff: ViewDiff,
    focused: string | undefined,
    windows: string[],
  ): Promise<Verification>;
}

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

/** How sure the decision model must be that a vague target means an irreversible action. */
const DESTRUCTIVE_CONFIRMATION = 0.8;

const ROLE_SUFFIX_MAP: Record<string, string[]> = {
  button: ["Button", "SplitButton"],
  field: ["Edit", "ComboBox", "Document"],
  "text field": ["Edit", "Document"],
  box: ["Edit", "ComboBox", "CheckBox", "List"],
  checkbox: ["CheckBox"],
  "check box": ["CheckBox"],
  link: ["Hyperlink"],
  tab: ["TabItem"],
  menu: ["Menu", "MenuBar", "MenuItem"],
  "menu item": ["MenuItem"],
  item: ["ListItem", "TreeItem", "MenuItem", "DataItem"],
  option: ["ListItem", "RadioButton"],
  dropdown: ["ComboBox"],
  list: ["List", "ListItem"],
  toggle: ["CheckBox", "Button"],
  icon: ["Image", "Button"],
};

const ROLE_SUFFIX = /\s+(text field|check box|menu item|button|field|box|checkbox|link|tab|menu|item|option|dropdown|list|toggle|icon)$/;

/**
 * The target as an element name: lower-case, without a trailing role word ("Save button" -> "save").
 * Also returns the matching UIA roles when a trailing role word was stripped so exact matching can
 * disambiguate e.g. `button Save` from `text Save`.
 */
function parseExactTarget(target: string): { name: string; roles?: string[] } {
  const cleaned = target.trim().toLowerCase().replace(/^the\s+/, "").replace(/^["']|["']$/g, "");
  const suffix = cleaned.match(ROLE_SUFFIX);
  if (suffix) {
    const word = suffix[1]!;
    return {
      name: cleaned.slice(0, suffix.index).trim().replace(/^["']|["']$/g, ""),
      roles: ROLE_SUFFIX_MAP[word],
    };
  }
  return { name: cleaned };
}

/** Shortlist for a decision model: every lexical hit first, then the rest in tree order. */
export function shortlist(candidates: Candidate[], max: number): Candidate[] {
  const limit = Math.min(Math.max(1, max), MAX_API_CANDIDATES);
  if (candidates.length <= limit) return candidates;
  const hits = rankLexically(candidates.filter((candidate) => candidate.lexical > 0)).slice(0, limit);
  const chosen = new Set(hits.map((candidate) => candidate.node.index));
  const rest = candidates.filter((candidate) => !chosen.has(candidate.node.index)).slice(0, limit - hits.length);
  const keep = new Set([...chosen, ...rest.map((candidate) => candidate.node.index)]);
  return candidates.filter((candidate) => keep.has(candidate.node.index));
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
 * Resolve a description to one element of the window's latest state. Uses the active decision
 * provider (Jev or Gemini Decisions API) when enabled and ready, otherwise lexical scoring.
 */
export async function resolveTarget(
  state: WindowState,
  view: View,
  target: string,
  purpose: Purpose,
  client: DecisionClient | undefined,
): Promise<Resolution> {
  const started = performance.now();
  const all = candidatesFor(state, view, target, purpose);
  const elapsed = () => Math.round(performance.now() - started);
  if (!all.length) {
    return { decision: "absent", method: "lexical", ranked: [], ms: elapsed(), reason: "The window has no suitable elements." };
  }

  // Fast path: exactly one element is named what the agent wrote. No model needed.
  const { name: wanted, roles: wantedRoles } = parseExactTarget(target);
  if (wanted) {
    let exact = all.filter((candidate) => clean(candidate.node.name).toLowerCase() === wanted);
    if (exact.length > 1 && wantedRoles) {
      const byRole = exact.filter((candidate) => wantedRoles.includes(candidate.node.role));
      if (byRole.length === 1) exact = byRole;
    }
    if (exact.length === 1 && !destructiveMismatch(target, exact[0]!.node)) {
      return { decision: "pick", method: "exact", candidate: exact[0]!, ranked: [{ candidate: exact[0]! }], ms: elapsed() };
    }
  }

  let resolution: Omit<Resolution, "ms"> | undefined;
  let fallbackReason: string | undefined;
  const ready = client?.isReady() ? client : undefined;
  if (ready) {
    try {
      resolution = await ready.pickCandidate(state, target, purpose, shortlist(all, ready.settings.maxCandidates));
    } catch (error) {
      fallbackReason = `${ready.label} was unavailable (${errorMessage(error).split("\n")[0]}); used lexical matching.`;
    }
  }
  if (!resolution) {
    const ranked = rankLexically(all);
    const best = lexicalPick(ranked);
    const hits = ranked.filter((candidate) => candidate.lexical > 0);
    resolution = {
      decision: best ? "pick" : hits.length ? "ambiguous" : "absent",
      method: "lexical",
      ranked: (hits.length ? hits : ranked).map((candidate) => ({ candidate })),
      ...(best ? {} : { reason: hits.length ? "No single element clearly matches." : "No element matches those words." }),
      ...(best ? { candidate: best } : {}),
    };
  }

  if (resolution.decision === "pick" && resolution.candidate) {
    const verb = destructiveMismatch(target, resolution.candidate.node);
    if (verb) {
      // The pick would do something irreversible the target's words don't name
      // ("wipe everything" -> "Delete all data"). The decision model decides whether
      // the description really means it; without one, the agent has to name it.
      let intended: number | undefined;
      if (ready) {
        try {
          intended = await ready.confirmDestructive(target, resolution.candidate, verb);
        } catch {
          // Fall through to the strict rule.
        }
      }
      if (intended !== undefined && intended >= DESTRUCTIVE_CONFIRMATION) {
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
): Promise<Verification> {
  return client.verifyOutcome(state, action, expected, diff, focused, windows);
}
