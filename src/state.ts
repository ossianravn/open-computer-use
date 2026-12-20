import { ToolError } from "./errors.ts";
import type { RawNode, RawSnapshot, Rect, Screenshot, TruncationReason, WindowInfo } from "./protocol.ts";

/** A node of the latest snapshot, addressed by a stable, agent-facing index. */
export type StateNode = RawNode & {
  index: number;
  parentIndex: number | null;
  children: StateNode[];
};

export type ScreenshotMapping = {
  id: number;
  scale: number;
  width: number;
  height: number;
  /** The window frame when the screenshot was taken, in screen pixels. */
  frame: Rect;
  source?: "window" | "screen" | undefined;
  fallbackReason?: string | undefined;
  takenAt?: number | undefined;
  dpi?: number | undefined;
  snapshotId?: number | undefined;
  windowGeneration?: string | undefined;
};

export const DEFAULT_MAX_IDENTITY_HISTORY = 4096;

/**
 * Stable per-window generation token that changes if an HWND or PID is recycled by
 * another process.
 */
export function windowGenerationOf(window: WindowInfo): string {
  return `${window.hwnd}:${window.pid}:${window.processStartTime ?? window.processName.toLowerCase()}`;
}

/** Build a ScreenshotMapping carrying full capture provenance for a WindowState. */
export function createScreenshotMapping(id: number, shot: Screenshot, state: WindowState): ScreenshotMapping {
  return {
    id,
    scale: shot.scale,
    width: shot.width,
    height: shot.height,
    frame: shot.origin,
    source: shot.source,
    ...(shot.fallbackReason ? { fallbackReason: shot.fallbackReason } : {}),
    takenAt: shot.capturedAtMs ?? Date.now(),
    dpi: state.window.dpi,
    snapshotId: state.snapshotId,
    windowGeneration: state.windowGeneration,
  };
}

/**
 * Translate screenshot image coordinates into screen coordinates, validating bounds,
 * window identity/generation, DPI, and window dimensions.
 */
export function toScreen(
  shot: ScreenshotMapping | undefined,
  x: number,
  y: number,
  currentWindow: WindowInfo | undefined,
): { x: number; y: number } {
  if (!shot) {
    throw new ToolError(
      "no_screenshot",
      "Coordinates refer to a screenshot of this window. Call get_app_state with include_screenshot=true first, or use element_index.",
    );
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > shot.width || y > shot.height) {
    throw new ToolError("bad_coordinates", `(${x}, ${y}) is outside the ${shot.width}×${shot.height} screenshot.`);
  }
  if (!currentWindow) {
    throw new ToolError("window_gone", "The window has closed.");
  }
  if (shot.windowGeneration !== undefined) {
    const currentGeneration = windowGenerationOf(currentWindow);
    if (currentGeneration !== shot.windowGeneration) {
      throw new ToolError(
        "screenshot_stale",
        "The target window identity changed since the screenshot was taken. Take a new screenshot first.",
        { expectedGeneration: shot.windowGeneration, actualGeneration: currentGeneration },
      );
    }
  }
  if (shot.dpi !== undefined && currentWindow.dpi !== shot.dpi) {
    throw new ToolError(
      "screenshot_stale",
      `The window DPI changed from ${shot.dpi} to ${currentWindow.dpi} since the screenshot was taken. Take a new screenshot first.`,
      { expectedDpi: shot.dpi, actualDpi: currentWindow.dpi },
    );
  }
  if (Math.abs(currentWindow.rect.width - shot.frame.width) > 4 || Math.abs(currentWindow.rect.height - shot.frame.height) > 4) {
    throw new ToolError("screenshot_stale", "The window was resized since the screenshot. Take a new screenshot first.");
  }
  return { x: Math.round(currentWindow.rect.x + x * shot.scale), y: Math.round(currentWindow.rect.y + y * shot.scale) };
}

/**
 * Gives each element a number that stays the same for as long as the element exists.
 * Keys are UI Automation runtime ids where the provider has them, else the element's
 * path. Historical entries are bounded by LRU eviction (`maxHistory`), while keys alive
 * in the latest snapshot are never evicted.
 */
export class IdentityMap {
  private readonly indices = new Map<string, number>();
  private readonly lastSeen = new Map<string, number>();
  private next = 0;
  private epoch = 0;
  readonly maxHistory: number;

  constructor(maxHistory = DEFAULT_MAX_IDENTITY_HISTORY) {
    this.maxHistory = Math.max(1, maxHistory);
  }

  get size(): number {
    return this.indices.size;
  }

  has(key: string): boolean {
    return this.indices.has(key);
  }

  index(key: string): number {
    const existing = this.indices.get(key);
    this.epoch += 1;
    if (existing !== undefined) {
      // Refresh LRU order: delete + re-insert moves `key` to the MRU tail.
      this.indices.delete(key);
      this.indices.set(key, existing);
      this.lastSeen.set(key, this.epoch);
      return existing;
    }
    const index = this.next++;
    this.indices.set(key, index);
    this.lastSeen.set(key, this.epoch);
    return index;
  }

  /**
   * Evict oldest dead keys when historical entries exceed `maxHistory`.
   * Keys in `liveKeys` are never evicted so active element indices stay stable.
   */
  prune(liveKeys: ReadonlySet<string>): number {
    if (this.indices.size <= this.maxHistory) return 0;
    let evicted = 0;
    for (const key of this.indices.keys()) {
      if (this.indices.size <= this.maxHistory) break;
      if (liveKeys.has(key)) continue;
      this.indices.delete(key);
      this.lastSeen.delete(key);
      evicted += 1;
    }
    return evicted;
  }

  toJSON(): { next: number; keys: [string, number][] } {
    return { next: this.next, keys: [...this.indices] };
  }

  static from(
    data: { next: number; keys: [string, number][] } | undefined,
    maxHistory = DEFAULT_MAX_IDENTITY_HISTORY,
  ): IdentityMap {
    const map = new IdentityMap(maxHistory);
    if (data) {
      for (const [key, index] of data.keys) {
        map.epoch += 1;
        map.indices.set(key, index);
        map.lastSeen.set(key, map.epoch);
      }
      map.next = data.next;
      map.prune(new Set());
    }
    return map;
  }
}

export type SnapshotUpdateInfo = {
  helperGenerationChanged: boolean;
  windowGenerationChanged: boolean;
};

/** Everything known about one top-level window: its latest snapshot and screenshot. */
export class WindowState {
  readonly hwnd: number;
  window: WindowInfo;
  readonly identities: IdentityMap;
  windowGeneration: string;
  helperGeneration = 0;
  helperGenerationChanged = false;
  snapshotId = 0;
  takenAt = 0;
  truncated = false;
  truncationReason: TruncationReason | undefined;
  visitedNodes: number | undefined;
  scope: "window" | "subtree" | undefined;
  rootElementId: number | undefined;
  root: StateNode | undefined;
  readonly byIndex = new Map<number, StateNode>();
  /** Helper element id (position in the helper's latest snapshot) per stable index. */
  readonly helperIds = new Map<number, number>();
  screenshot: ScreenshotMapping | undefined;

  constructor(window: WindowInfo, identities = new IdentityMap(), helperGeneration = 0) {
    this.hwnd = window.hwnd;
    this.window = window;
    this.identities = identities;
    this.windowGeneration = windowGenerationOf(window);
    this.helperGeneration = helperGeneration;
  }

  get nodes(): StateNode[] {
    return [...this.byIndex.values()];
  }

  get focused(): StateNode | undefined {
    for (const node of this.byIndex.values()) if (node.focused) return node;
    return undefined;
  }

  update(snapshot: RawSnapshot, helperGeneration?: number): SnapshotUpdateInfo {
    const nextWindowGen = windowGenerationOf(snapshot.window);
    const windowGenerationChanged = this.snapshotId > 0 && nextWindowGen !== this.windowGeneration;
    const helperGenerationChanged =
      helperGeneration !== undefined && this.snapshotId > 0 && helperGeneration !== this.helperGeneration;

    this.window = snapshot.window;
    this.windowGeneration = nextWindowGen;
    if (helperGeneration !== undefined) this.helperGeneration = helperGeneration;
    this.helperGenerationChanged = helperGenerationChanged;
    this.snapshotId = snapshot.snapshotId;
    this.takenAt = Date.now();
    this.truncated = snapshot.truncated;
    this.truncationReason = snapshot.truncationReason;
    this.visitedNodes = snapshot.visitedNodes;
    this.scope = snapshot.scope;
    this.rootElementId = snapshot.rootElementId;
    this.byIndex.clear();
    this.helperIds.clear();
    this.root = undefined;

    const byHelperId = new Map<number, StateNode>();
    const keys = new Map<number, string>();
    const siblingCounts = new Map<string, number>();
    const seenRuntimeKeys = new Map<string, number>();
    const liveKeys = new Set<string>();

    for (const raw of snapshot.nodes) {
      const parent = byHelperId.get(raw.parent);
      let key: string;
      if (raw.runtimeId) {
        const baseKey = `rt:${raw.runtimeId}`;
        const dupCount = seenRuntimeKeys.get(baseKey) ?? 0;
        seenRuntimeKeys.set(baseKey, dupCount + 1);
        key = dupCount === 0 ? baseKey : `${baseKey}#dup${dupCount}`;
      } else {
        const base = `${keys.get(raw.parent) ?? "root"}>${raw.role}:${raw.automationId || raw.name || ""}`;
        const ordinal = siblingCounts.get(base) ?? 0;
        siblingCounts.set(base, ordinal + 1);
        key = `${base}#${ordinal}`;
      }
      if (liveKeys.has(key)) {
        let suffix = 1;
        while (liveKeys.has(`${key}#dup${suffix}`)) suffix += 1;
        key = `${key}#dup${suffix}`;
      }
      keys.set(raw.id, key);
      liveKeys.add(key);

      const node: StateNode = {
        ...raw,
        index: this.identities.index(key),
        parentIndex: parent?.index ?? null,
        children: [],
      };
      byHelperId.set(raw.id, node);
      this.byIndex.set(node.index, node);
      this.helperIds.set(node.index, raw.id);
      if (parent) parent.children.push(node);
      else if (!this.root) this.root = node;
    }

    this.identities.prune(liveKeys);
    return { helperGenerationChanged, windowGenerationChanged };
  }

  /** Record a fresh screenshot capture with full window/snapshot provenance. */
  setScreenshot(id: number, shot: Screenshot): ScreenshotMapping {
    this.screenshot = createScreenshotMapping(id, shot, this);
    return this.screenshot;
  }

  /** Map screenshot coordinates to screen space, validating generation, DPI, and frame size. */
  toScreen(x: number, y: number, currentWindow: WindowInfo | undefined = this.window): { x: number; y: number } {
    return toScreen(this.screenshot, x, y, currentWindow);
  }

  ancestors(node: StateNode): StateNode[] {
    const chain: StateNode[] = [];
    let current = node.parentIndex === null ? undefined : this.byIndex.get(node.parentIndex);
    while (current) {
      chain.push(current);
      current = current.parentIndex === null ? undefined : this.byIndex.get(current.parentIndex);
    }
    return chain;
  }
}
