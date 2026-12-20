import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "./fs-util.ts";

/**
 * How apps get approved. Only apps the user lists in blockedApps are refused, in every mode.
 * - all (default): every app is approved, so the agent is never stopped by a prompt.
 * - prompt: ask the user the first time an app is used (MCP elicitation); else the allowlist.
 * - allowlist: only apps in approvedApps.
 */
export type ApprovalMode = "prompt" | "allowlist" | "all";
export const APPROVAL_MODES: readonly ApprovalMode[] = ["prompt", "allowlist", "all"];

/** Accepts the older name "off" for "all". */
export function parseApprovalMode(value: string | undefined): ApprovalMode | undefined {
  const mode = value?.trim().toLowerCase();
  if (mode === "off") return "all";
  return APPROVAL_MODES.find((known) => known === mode);
}

export type ScreenshotMode = "auto" | "always" | "never";
export type DecisionProvider = "jev" | "gemini";
export type GeminiVisualMode = "off" | "auto" | "always";
export type ImageResolution = "low" | "medium" | "high" | "ultra_high";

export const GEMINI_VISUAL_MODES: readonly GeminiVisualMode[] = ["off", "auto", "always"];
export const IMAGE_RESOLUTIONS: readonly ImageResolution[] = ["low", "medium", "high", "ultra_high"];

export type DecisionSettings = {
  /** Use this provider to resolve `target` descriptions and check `expect` outcomes. */
  enabled: boolean;
  model?: string;
  /** A .env file holding the provider's API key (and optional model). */
  envFile?: string;
  /** Minimum Choice confidence, in both option orders, to act without asking. */
  minConfidence: number;
  /** Minimum probability that the described element exists at all. */
  minPresence: number;
  /** Most candidates sent in one Choice (up to 254; the APIs allow 255 options including "none"). */
  maxCandidates: number;
  timeoutMs: number;
  /** Minimum Noul probability to confirm a vague target intends a destructive action. */
  destructiveThreshold?: number;
  /** Minimum Noul probability for `expect` to report "met". */
  expectMetThreshold?: number;
  /** Maximum Noul probability for `expect` to report "not met". */
  expectNotMetThreshold?: number;
  /** Shared deadline across target resolution, destructive confirmation, and expect checks in one tool call. */
  transactionBudgetMs?: number;
};

export type JevSettings = DecisionSettings;
export type GeminiSettings = DecisionSettings & {
  /**
   * Optional multimodal image input for Gemini Decision 2:
   * - off (default): text-only accessibility payloads; screenshots are never sent to Gemini.
   * - auto: attach a window screenshot on empty-diff / unclear `expect` checks and ambiguous target picks.
   * - always: attach a window screenshot to `expect` checks and ambiguous picks.
   */
  visual?: GeminiVisualMode;
  /** Media resolution for Gemini Decision 2 image blocks (default "medium"). */
  imageResolution?: ImageResolution;
};

export type Config = {
  approval: ApprovalMode;
  /** Executable names (e.g. "notepad.exe") the user approved permanently. */
  approvedApps: string[];
  /** Executable names to refuse. Empty by default: nothing is blocked unless the user lists it. */
  blockedApps: string[];
  screenshots: ScreenshotMode;
  /** Longest edge of returned screenshots in pixels. */
  screenshotMaxEdge: number;
  /** Most accessibility lines rendered in one state. */
  maxStateLines: number;
  /** Maximum characters rendered in one state view (guards token growth on dense trees). */
  maxStateChars: number;
  /** Wait after an action before reading the new state. */
  settleMs: number;
  /** Show a blue screen-edge glow and label while the agent uses the computer. */
  overlay: boolean;
  /** Hide the overlay after this long without agent activity. */
  overlayIdleMs: number;
  jev: JevSettings;
  gemini: GeminiSettings;
};

export const DEFAULT_CONFIG: Config = {
  approval: "all",
  approvedApps: [],
  blockedApps: [],
  screenshots: "auto",
  screenshotMaxEdge: 1366,
  maxStateLines: 600,
  maxStateChars: 32_000,
  settleMs: 200,
  overlay: true,
  overlayIdleMs: 15_000,
  jev: {
    enabled: false,
    minConfidence: 0.5,
    minPresence: 0.5,
    maxCandidates: 120,
    timeoutMs: 4000,
    destructiveThreshold: 0.8,
    expectMetThreshold: 0.75,
    expectNotMetThreshold: 0.25,
    transactionBudgetMs: 8000,
  },
  gemini: {
    enabled: false,
    minConfidence: 0.5,
    minPresence: 0.5,
    maxCandidates: 200,
    timeoutMs: 5000,
    destructiveThreshold: 0.8,
    expectMetThreshold: 0.75,
    expectNotMetThreshold: 0.25,
    transactionBudgetMs: 8000,
    visual: "off",
    imageResolution: "medium",
  },
};

/** Where the server records the last connected MCP client (name, version, capabilities; no content). */
export const LAST_CLIENT_FILE = join(tmpdir(), "open-cu", "last-client.json");

export function configPath(): string {
  return process.env.OCU_CONFIG ?? join(homedir(), ".open-cu", "config.json");
}

/** Where open-cu keeps its own files (the config file's folder). */
export function configDir(): string {
  return dirname(configPath());
}

function readFileConfig(path: string): Partial<Config> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Partial<Config>;
  } catch (error) {
    throw new Error(`Cannot parse ${path}: ${(error as Error).message}`);
  }
}

function envFlag(name: string): boolean | undefined {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === undefined || value === "") return undefined;
  return ["1", "true", "yes", "on"].includes(value);
}

/** Defaults, then the config file, then environment overrides. */
export function loadConfig(overrides: { jev?: boolean; gemini?: boolean } = {}): Config {
  const file = readFileConfig(configPath());
  const config: Config = {
    ...DEFAULT_CONFIG,
    ...file,
    jev: { ...DEFAULT_CONFIG.jev, ...file.jev },
    gemini: { ...DEFAULT_CONFIG.gemini, ...file.gemini },
  };
  config.approval = parseApprovalMode(file.approval) ?? DEFAULT_CONFIG.approval;
  const approval = parseApprovalMode(process.env.OCU_APPROVAL);
  if (approval) config.approval = approval;
  const screenshots = process.env.OCU_SCREENSHOTS as ScreenshotMode | undefined;
  if (screenshots && ["auto", "always", "never"].includes(screenshots)) config.screenshots = screenshots;
  const overlay = envFlag("OCU_OVERLAY");
  if (overlay !== undefined) config.overlay = overlay;
  const maxStateChars = Number(process.env.OCU_MAX_STATE_CHARS);
  if (Number.isFinite(maxStateChars) && maxStateChars >= 1000) config.maxStateChars = Math.floor(maxStateChars);

  const provider = process.env.OCU_DECISIONS?.trim().toLowerCase();
  if (provider === "gemini") {
    config.gemini.enabled = true;
    config.jev.enabled = false;
  } else if (provider === "jev") {
    config.jev.enabled = true;
    config.gemini.enabled = false;
  } else if (provider === "off" || provider === "none") {
    config.jev.enabled = false;
    config.gemini.enabled = false;
  }

  const jevEnv = envFlag("OCU_JEV");
  const geminiEnv = envFlag("OCU_GEMINI");
  if (jevEnv !== undefined) {
    config.jev.enabled = jevEnv;
    if (jevEnv && geminiEnv === undefined && overrides.gemini === undefined) config.gemini.enabled = false;
  }
  if (geminiEnv !== undefined) {
    config.gemini.enabled = geminiEnv;
    if (geminiEnv && jevEnv === undefined && overrides.jev === undefined) config.jev.enabled = false;
  }
  if (overrides.jev !== undefined) {
    config.jev.enabled = overrides.jev;
    if (overrides.jev && overrides.gemini === undefined) config.gemini.enabled = false;
  }
  if (overrides.gemini !== undefined) {
    config.gemini.enabled = overrides.gemini;
    if (overrides.gemini && overrides.jev === undefined) config.jev.enabled = false;
  }

  if (process.env.OCU_JEV_MODEL) config.jev.model = process.env.OCU_JEV_MODEL;
  if (process.env.OCU_GEMINI_MODEL) config.gemini.model = process.env.OCU_GEMINI_MODEL;

  const visual = process.env.OCU_GEMINI_VISUAL?.trim().toLowerCase() as GeminiVisualMode | undefined;
  if (visual && GEMINI_VISUAL_MODES.includes(visual)) config.gemini.visual = visual;
  const resolution = process.env.OCU_GEMINI_IMAGE_RESOLUTION?.trim().toLowerCase() as ImageResolution | undefined;
  if (resolution && IMAGE_RESOLUTIONS.includes(resolution)) config.gemini.imageResolution = resolution;

  return config;
}

/** Change some settings in the config file, leaving the others as they are. */
function updateConfigFile(change: (file: Partial<Config>) => Partial<Config>): void {
  const path = configPath();
  const file = change(readFileConfig(path));
  writeFileAtomic(path, `${JSON.stringify(file, null, 2)}\n`);
}

export function updateApprovedApps(change: (apps: string[]) => string[]): string[] {
  let apps: string[] = [];
  updateConfigFile((file) => {
    apps = change([...(file.approvedApps ?? [])]);
    return { ...file, approvedApps: apps };
  });
  return apps;
}

export function setApprovalMode(mode: ApprovalMode): void {
  updateConfigFile((file) => ({ ...file, approval: mode }));
}

export function updateJevSettings(change: Partial<JevSettings>): void {
  updateConfigFile((file) => {
    const next: Partial<Config> = { ...file, jev: { ...file.jev, ...change } as JevSettings };
    // Enabling Jev turns Gemini off so only one targeting provider is active at a time.
    if (change.enabled === true && file.gemini?.enabled) {
      next.gemini = { ...file.gemini, enabled: false } as GeminiSettings;
    }
    return next;
  });
}

export function updateGeminiSettings(change: Partial<GeminiSettings>): void {
  updateConfigFile((file) => {
    const next: Partial<Config> = { ...file, gemini: { ...file.gemini, ...change } as GeminiSettings };
    // Enabling Gemini turns Jev off so only one targeting provider is active at a time.
    if (change.enabled === true && file.jev?.enabled) {
      next.jev = { ...file.jev, enabled: false } as JevSettings;
    }
    return next;
  });
}
