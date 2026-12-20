// Select the active decision provider (Gemini Decisions API or TypeSafe Jev) from config,
// and optionally compose primary -> secondary failover when both providers are enabled and ready.

import type { Config, DecisionProvider, DecisionSettings } from "./config.ts";
import {
  type DecisionCallOptions,
  type DecisionClient,
  type DecisionCredentials,
  type DecisionStatus,
  type DecisionUsage,
  ProviderCallError,
  type ProviderHealthSnapshot,
  type Resolution,
  type Verification,
} from "./decisions.ts";
import { type GeminiClientOptions, GeminiDecisions } from "./gemini.ts";
import { Jev, type JevClientOptions } from "./jev.ts";
import type { WindowState } from "./state.ts";
import type { Candidate, Purpose } from "./targets.ts";
import type { ViewDiff } from "./view.ts";

/**
 * Wraps a primary and secondary `DecisionClient` so outages, rate-limits, or auth failures on
 * the primary transparently fail over to the secondary before falling back to lexical matching.
 */
export class FallbackDecisionClient implements DecisionClient {
  readonly primary: DecisionClient;
  readonly secondary: DecisionClient;

  constructor(primary: DecisionClient, secondary: DecisionClient) {
    this.primary = primary;
    this.secondary = secondary;
  }

  get provider(): DecisionProvider {
    return this.primary.provider;
  }

  get label(): string {
    return this.primary.label;
  }

  get settings(): DecisionSettings {
    return this.primary.settings;
  }

  credentials(): DecisionCredentials {
    return this.primary.isReady() ? this.primary.credentials() : this.secondary.credentials();
  }

  status(): DecisionStatus {
    return this.primary.isReady() ? this.primary.status() : this.secondary.status();
  }

  health(): ProviderHealthSnapshot {
    const primaryHealth = this.primary.health();
    if (primaryHealth.state !== "open") return primaryHealth;
    return this.secondary.health();
  }

  supportsVisual(): boolean {
    return this.primary.supportsVisual() || this.secondary.supportsVisual();
  }

  isReady(): boolean {
    return this.primary.isReady() || this.secondary.isReady();
  }

  private optionsFor(client: DecisionClient, options?: DecisionCallOptions): DecisionCallOptions | undefined {
    if (!options) return undefined;
    if (!options.image || client.supportsVisual()) return options;
    const { image: _, ...withoutImage } = options;
    return withoutImage;
  }

  private shouldFailover(error: unknown, options?: DecisionCallOptions): boolean {
    if (options?.signal?.aborted) return false;
    if (options?.deadlineMs !== undefined && Date.now() >= options.deadlineMs) return false;
    if (error instanceof ProviderCallError) {
      if (error.kind === "cancelled" || error.kind === "budget_exceeded" || error.kind === "content_blocked") {
        return false;
      }
    }
    return this.secondary.isReady();
  }

  private async runWithFailover<T>(
    fn: (client: DecisionClient, opts?: DecisionCallOptions) => Promise<T>,
    options?: DecisionCallOptions,
  ): Promise<T> {
    if (this.primary.isReady()) {
      try {
        return await fn(this.primary, this.optionsFor(this.primary, options));
      } catch (error) {
        if (!this.shouldFailover(error, options)) throw error;
        return fn(this.secondary, this.optionsFor(this.secondary, options));
      }
    }
    return fn(this.secondary, this.optionsFor(this.secondary, options));
  }

  verify(options?: DecisionCallOptions): Promise<{ model: string; ms: number; usage?: DecisionUsage }> {
    return this.runWithFailover((client, opts) => client.verify(opts), options);
  }

  pickCandidate(
    state: WindowState,
    target: string,
    purpose: Purpose,
    candidates: Candidate[],
    options?: DecisionCallOptions,
  ): Promise<Omit<Resolution, "ms">> {
    return this.runWithFailover((client, opts) => client.pickCandidate(state, target, purpose, candidates, opts), options);
  }

  confirmDestructive(
    target: string,
    candidate: Candidate,
    verb: string,
    options?: DecisionCallOptions,
  ): Promise<number> {
    return this.runWithFailover((client, opts) => client.confirmDestructive(target, candidate, verb, opts), options);
  }

  verifyOutcome(
    state: WindowState,
    action: string,
    expected: string,
    diff: ViewDiff,
    focused: string | undefined,
    windows: string[],
    options?: DecisionCallOptions,
  ): Promise<Verification> {
    return this.runWithFailover(
      (client, opts) => client.verifyOutcome(state, action, expected, diff, focused, windows, opts),
      options,
    );
  }
}

/**
 * Create the enabled decision client for this session, or undefined when both are off.
 * If both are enabled in a hand-edited config file, prefer whichever has credentials ready
 * (Gemini first if both are ready).
 */
export function createDecisionClient(config: Config): DecisionClient | undefined {
  if (config.gemini.enabled && config.jev.enabled) {
    const gemini = new GeminiDecisions(config.gemini);
    if (gemini.isReady()) return gemini;
    const jev = new Jev(config.jev);
    if (jev.isReady()) return jev;
    return gemini;
  }
  if (config.gemini.enabled) return new GeminiDecisions(config.gemini);
  if (config.jev.enabled) return new Jev(config.jev);
  return undefined;
}

/**
 * Create a decision client with automatic failover when both Gemini and Jev are explicitly
 * enabled and have ready credentials (Gemini primary -> Jev secondary).
 */
export function createFallbackDecisionClient(
  config: Config,
  options: { gemini?: GeminiClientOptions; jev?: JevClientOptions } = {},
): DecisionClient | undefined {
  if (config.gemini.enabled && config.jev.enabled) {
    const gemini = new GeminiDecisions(config.gemini, options.gemini);
    const jev = new Jev(config.jev, options.jev);
    if (gemini.isReady() && jev.isReady()) return new FallbackDecisionClient(gemini, jev);
    if (gemini.isReady()) return gemini;
    if (jev.isReady()) return jev;
    return gemini;
  }
  if (config.gemini.enabled) return new GeminiDecisions(config.gemini, options.gemini);
  if (config.jev.enabled) return new Jev(config.jev, options.jev);
  return undefined;
}
