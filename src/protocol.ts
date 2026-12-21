// Wire types shared with the platform helper (native/windows, native/macos). A helper for
// another platform implements the same NDJSON methods, so everything above this layer stays
// platform-neutral. All additions beyond protocol v1 are optional for backward compatibility.

export type Rect = { x: number; y: number; width: number; height: number };

export type DeliveryState = "not_started" | "partial" | "completed" | "pending" | "unknown";
export type TruncationReason = "max_nodes" | "max_depth" | "timeout";
export type TextVerificationState = "verified" | "unverified" | "unavailable";
export type WindowActionKind = "activate" | "minimize" | "maximize" | "restore" | "close" | "move" | "resize";

export type WindowInfo = {
  hwnd: number;
  title: string;
  className: string;
  pid: number;
  /** Process creation timestamp in ms (exact JS integer) to detect PID/HWND reuse. */
  processStartTime?: number;
  processName: string;
  exePath: string | null;
  /** macOS bundle identity, used alongside the executable for hard blocks. */
  bundleId?: string;
  rect: Rect;
  minimized: boolean;
  maximized: boolean;
  foreground: boolean;
  enabled: boolean;
  owner: number | null;
  /** Shown in the taskbar / Alt+Tab (dialogs and popups are not). */
  appWindow: boolean;
  dpi: number;
};

/** Element actions a helper may report for a node. */
export type ElementAction =
  | "invoke"
  | "toggle"
  | "select"
  | "expand"
  | "collapse"
  | "setValue"
  | "scroll"
  | "scrollIntoView"
  | "defaultAction"
  | "readText";

export type RawNode = {
  id: number;
  parent: number;
  depth: number;
  runtimeId?: string;
  role: string;
  localizedRole?: string;
  name?: string;
  value?: string;
  automationId?: string;
  className?: string;
  rect: Rect;
  enabled: boolean;
  offscreen: boolean;
  focused: boolean;
  focusable: boolean;
  actions: ElementAction[];
  toggleState?: "on" | "off" | "indeterminate";
  expandState?: "collapsed" | "expanded" | "partial";
  selected?: boolean;
  readOnly?: boolean;
  range?: { value: number; min: number; max: number };
  scroll?: { vertical?: number; horizontal?: number };
  defaultAction?: string;
  helpText?: string;
  accelerator?: string;
  accessKey?: string;
  nativeHwnd?: number;
};

export type RawSnapshot = {
  snapshotId: number;
  window: WindowInfo;
  nodes: RawNode[];
  truncated: boolean;
  truncationReason?: TruncationReason;
  visitedNodes?: number;
  scope?: "window" | "subtree";
  rootElementId?: number;
  elapsedMs: number;
  providerMs?: number;
  walkMs?: number;
};

export type ScreenshotAnnotation = {
  index: number;
  rect: Rect;
  role?: string;
};

export type Screenshot = {
  data: string;
  mimeType: string;
  width: number;
  height: number;
  /** Native screen units per image pixel (macOS points, Windows pixels). */
  scale: number;
  origin: Rect;
  source: "window" | "screen";
  fallbackReason?: "print_window_failed" | "blank_frame";
  capturedAtMs?: number;
  captureMs?: number;
  encodeMs?: number;
  bytes?: number;
  annotatedCount?: number;
};

export type ElementActionResult = {
  ok: true;
  pending?: boolean;
  opId?: string;
  delivery?: DeliveryState;
  value?: string | null;
  text?: string;
  elapsedMs?: number;
};

export type OperationStatus = {
  opId: string;
  hwnd: number;
  elementId: number;
  action: string;
  state: "pending" | "completed" | "failed";
  startedAtMs: number;
  completedAtMs?: number;
  result?: ElementActionResult;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};

export type DetachedElement = { node: RawNode; topWindow: number | null; elementId?: number };

export type GuardStatus = {
  enabled: boolean;
  keyboardEnabled?: boolean;
  mouseEnabled?: boolean;
  lastPhysicalInputMsAgo: number | null;
  lastEscMsAgo: number | null;
  stopped: boolean;
};

export type PingResult = {
  version: string;
  protocolVersion?: number;
  platform: string;
  arch?: string;
  sourceHash?: string;
  pid?: number;
  guardEnabled?: boolean;
  capabilities?: string[];
  permissions?: { accessibility: boolean; screenRecording: boolean; inputMonitoring: boolean };
};

export type HelperMethods = {
  ping: { params: Record<string, never>; result: PingResult };
  /** macOS-only app discovery and launch; Windows uses its Start menu adapter. */
  installedApps: { params: Record<string, never>; result: { name: string; id: string; processName?: string; bundleId?: string }[] };
  launchApp: { params: { id: string }; result: { ok: true; pid: number } };
  listWindows: { params: { includeAll?: boolean }; result: WindowInfo[] };
  snapshot: {
    params: {
      hwnd: number;
      maxNodes?: number;
      maxDepth?: number;
      includeOffscreen?: boolean;
      raw?: boolean;
      maxValueLength?: number;
      rootElementId?: number;
      snapshotId?: number;
      timeoutMs?: number;
    };
    result: RawSnapshot;
  };
  elementAction: {
    params: {
      hwnd: number;
      elementId: number;
      snapshotId?: number;
      action: ElementAction | "focus" | "showContextMenu" | "addToSelection" | "removeFromSelection";
      value?: string;
      direction?: "up" | "down" | "left" | "right";
      amount?: number;
      page?: boolean;
      maxLength?: number;
      waitMs?: number;
    };
    result: ElementActionResult;
  };
  operationStatus: { params: { opId: string; waitMs?: number }; result: OperationStatus };
  listOperations: { params: { activeOnly?: boolean }; result: OperationStatus[] };
  elementInfo: {
    params: { hwnd: number; elementId: number; snapshotId?: number };
    result: { node: RawNode; clickablePoint: { x: number; y: number } | null };
  };
  elementAtPoint: { params: { x: number; y: number }; result: DetachedElement };
  focusedElement: { params: { hwnd?: number }; result: DetachedElement };
  activateWindow: { params: { hwnd: number }; result: { foreground: boolean; window: WindowInfo } };
  windowAction: {
    params: {
      hwnd: number;
      action: WindowActionKind;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    };
    result: { ok: true; window?: WindowInfo; closed?: boolean };
  };
  clipboardGet: { params: { maxLength?: number }; result: { text: string; truncated?: boolean; length: number } };
  clipboardSet: { params: { text: string }; result: { ok: true; length: number } };
  click: {
    params: {
      x: number;
      y: number;
      hwnd?: number;
      button?: "left" | "right" | "middle";
      count?: number;
      modifiers?: string[];
      restoreCursor?: boolean;
      allowOtherWindow?: boolean;
    };
    result: { ok: true; foreground: boolean; delivery?: DeliveryState; elapsedMs?: number; queueWaitMs?: number };
  };
  moveMouse: {
    params: { x: number; y: number; hwnd?: number };
    result: { ok: true; delivery?: DeliveryState; elapsedMs?: number; queueWaitMs?: number };
  };
  drag: {
    params: { from: { x: number; y: number }; to: { x: number; y: number }; hwnd?: number; button?: string; steps?: number };
    result: { ok: true; foreground: boolean; delivery?: DeliveryState; elapsedMs?: number; queueWaitMs?: number };
  };
  scroll: {
    params: { x: number; y: number; dx?: number; dy?: number; hwnd?: number };
    result: { ok: true; delivery?: DeliveryState; elapsedMs?: number; queueWaitMs?: number };
  };
  typeText: {
    params: { text: string; hwnd?: number; maxDurationMs?: number };
    /** `unconfirmed`: characters the focused element's text did not show in time. */
    result: {
      ok: true;
      foreground: boolean;
      characters: number;
      completedChars?: number;
      totalChars?: number;
      unicodePackets: number;
      unconfirmed: number;
      verification?: TextVerificationState;
      delivery?: DeliveryState;
      elapsedMs?: number;
      queueWaitMs?: number;
    };
  };
  pressKey: {
    params: { key: string; hwnd?: number; repeat?: number };
    result: { ok: true; foreground: boolean; delivery?: DeliveryState; elapsedMs?: number; queueWaitMs?: number };
  };
  screenshot: {
    params: {
      hwnd?: number;
      maxEdge?: number;
      format?: "jpeg" | "png";
      quality?: number;
      region?: Rect;
      annotations?: ScreenshotAnnotation[];
    };
    result: Screenshot;
  };
  guardStatus: { params: Record<string, never>; result: GuardStatus };
  /** Show (or keep showing) the "agent is using your computer" overlay on the window's monitor. */
  overlayShow: { params: { hwnd: number; label: string; idleMs?: number }; result: { ok: true; enabled: boolean } };
  overlayHide: { params: Record<string, never>; result: { ok: true; enabled: boolean } };
  clearStop: { params: Record<string, never>; result: { ok: true } };
};

export type HelperMethod = keyof HelperMethods;
