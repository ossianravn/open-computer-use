// Select the active decision provider (Gemini Decisions API or TypeSafe Jev) from config.

import type { Config } from "./config.ts";
import type { DecisionClient } from "./decisions.ts";
import { GeminiDecisions } from "./gemini.ts";
import { Jev } from "./jev.ts";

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
