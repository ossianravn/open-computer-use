import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

/// Thread-safe display scale lookup via CoreGraphics (avoids touching AppKit NSScreen off main thread).
func displayScaleFactor(for frame: CGRect) -> Double {
  var count: UInt32 = 0
  guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else {
    return 1.0
  }
  var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
  guard CGGetActiveDisplayList(UInt32(displays.count), &displays, &count) == .success else {
    return 1.0
  }
  var chosen: CGDirectDisplayID?
  var bestArea = 0.0
  for i in 0..<min(Int(count), displays.count) {
    let display = displays[i]
    let bounds = CGDisplayBounds(display)
    let intersection = bounds.intersection(frame)
    if !intersection.isNull && !intersection.isEmpty {
      let area = Double(intersection.width * intersection.height)
      if area > bestArea {
        bestArea = area
        chosen = display
      }
    }
  }
  let target = chosen ?? CGMainDisplayID()
  guard let mode = CGDisplayCopyDisplayMode(target), mode.width > 0 else {
    return 1.0
  }
  let scale = Double(mode.pixelWidth) / Double(mode.width)
  return scale.isFinite ? max(1.0, scale) : 1.0
}

struct AppWindow {
  let id: Int
  let pid: pid_t
  let app: NSRunningApplication
  let rect: CGRect
  let title: String
  let onScreen: Bool

  var processStartTimeMs: Int64? {
    app.launchDate.map { Int64(($0.timeIntervalSince1970 * 1000.0).rounded()) }
  }

  func json(element: AXUIElement? = nil) -> Object {
    let attrs = element.map {
      attributes($0, ["AXPosition", "AXSize", "AXTitle", "AXMinimized", "AXFullScreen", "AXMain"])
    }
    let frame: CGRect
    if let attrs, attrs["AXPosition"] != nil || attrs["AXSize"] != nil {
      frame = rectFrom(pos: attrs["AXPosition"], size: attrs["AXSize"])
    } else {
      frame = rect
    }
    let axTitle = attrs.map { stringFrom($0["AXTitle"]) } ?? ""
    let resolvedTitle = axTitle.isEmpty ? title : axTitle
    let minimized = attrs.map { boolFrom($0["AXMinimized"]) } ?? !onScreen
    let maximized = attrs.map { boolFrom($0["AXFullScreen"]) } ?? false
    let isMain = attrs.map { boolFrom($0["AXMain"], default: false) } ?? true
    var result: Object = [
      "hwnd": id,
      "pid": Int(pid),
      "title": resolvedTitle,
      "className": "AXWindow",
      "processName": app.executableURL?.lastPathComponent ?? app.localizedName ?? "pid-\(pid)",
      "bundleId": app.bundleIdentifier ?? "",
      "exePath": app.executableURL?.path as Any? ?? NSNull(),
      "rect": rectJSON(frame),
      "minimized": minimized,
      "maximized": maximized,
      "foreground": app.isActive && isMain,
      "enabled": true,
      "owner": NSNull(),
      "appWindow": true,
      "dpi": 72.0 * displayScaleFactor(for: frame),
    ]
    if let startMs = processStartTimeMs {
      result["processStartTime"] = startMs
    }
    return result
  }
}

private struct CachedApplication {
  let launchTimeMs: Int64
  let element: AXUIElement
}

final class Windows {
  private let appCacheLock = NSLock()
  private var appCache: [pid_t: CachedApplication] = [:]

  func inventory() -> [AppWindow] {
    guard
      let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID)
        as? [Object]
    else { return [] }
    return list.compactMap { info in
      guard let pid = info[kCGWindowOwnerPID as String] as? Int32, pid != getpid(),
        let app = NSRunningApplication(processIdentifier: pid), app.activationPolicy != .prohibited,
        let id = info[kCGWindowNumber as String] as? Int,
        let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
        let bounds = info[kCGWindowBounds as String] as? [String: Any],
        let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary), rect.width > 1,
        rect.height > 1
      else { return nil }
      return AppWindow(
        id: id, pid: pid, app: app, rect: rect,
        title: info[kCGWindowName as String] as? String ?? "",
        onScreen: info[kCGWindowIsOnscreen as String] as? Bool ?? false)
    }
  }

  func window(_ id: Int) throws -> AppWindow {
    guard let window = inventory().first(where: { $0.id == id }) else {
      throw RPCError(
        "window_gone", "Window \(id) has closed or is not available. Call list_apps again.")
    }
    return window
  }

  /// Reuse per-process AXUIElement handles keyed by (pid, launchTimeMs) so
  /// AXManualAccessibility is only negotiated once per app process.
  func application(_ pid: pid_t, launchTimeMs: Int64? = nil) -> AXUIElement {
    let resolvedLaunch =
      launchTimeMs
      ?? NSRunningApplication(processIdentifier: pid)?.launchDate.map {
        Int64(($0.timeIntervalSince1970 * 1000.0).rounded())
      }
    if let resolvedLaunch {
      appCacheLock.lock()
      let cached = appCache[pid]
      appCacheLock.unlock()
      if let cached, cached.launchTimeMs == resolvedLaunch {
        return cached.element
      }
    }
    let app = AXUIElementCreateApplication(pid)
    _ = AXUIElementSetMessagingTimeout(app, 1.0)
    // Chromium and Electron expose web content only after a native AX client asks.
    _ = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    if let resolvedLaunch {
      appCacheLock.lock()
      if appCache.count > 64 {
        appCache = appCache.filter { Darwin.kill($0.key, 0) == 0 || errno == EPERM }
      }
      appCache[pid] = CachedApplication(launchTimeMs: resolvedLaunch, element: app)
      appCacheLock.unlock()
    }
    return app
  }

  func elements(_ app: AXUIElement) -> [AXUIElement] {
    attribute(app, "AXWindows") as? [AXUIElement] ?? []
  }

  // AX exposes no public CGWindowID attribute. Match inside the owning process by
  // frame, then title; refuse ambiguous matches instead of choosing another window.
  func match(_ window: AppWindow, in candidates: [AXUIElement]) -> AXUIElement? {
    let matching = candidates.filter {
      let r = elementRect($0)
      return abs(r.minX - window.rect.minX) < 3 && abs(r.minY - window.rect.minY) < 3
        && abs(r.width - window.rect.width) < 3 && abs(r.height - window.rect.height) < 3
    }
    if matching.count == 1 { return matching[0] }
    let titled = matching.filter {
      !window.title.isEmpty && textAttribute($0, "AXTitle") == window.title
    }
    return titled.count == 1 ? titled[0] : nil
  }

  func element(_ window: AppWindow, app: AXUIElement? = nil) throws -> AXUIElement {
    try requireAccessibility()
    let axApp = app ?? application(window.pid, launchTimeMs: window.processStartTimeMs)
    guard let element = match(window, in: elements(axApp)) else {
      throw RPCError(
        "window_unavailable",
        "Cannot uniquely match window \(window.id) to its Accessibility window. Restore the window and read list_apps again."
      )
    }
    return element
  }

  func list(_ params: Object) throws -> [Object] {
    try requireAccessibility()
    var apps: [pid_t: [AXUIElement]] = [:]
    return inventory().compactMap { window in
      if apps[window.pid] == nil {
        apps[window.pid] = elements(
          application(window.pid, launchTimeMs: window.processStartTimeMs))
      }
      let element = match(window, in: apps[window.pid] ?? [])
      if params["includeAll"] as? Bool != true && !window.onScreen && element == nil { return nil }
      return window.json(element: element)
    }
  }

  private func activateElement(_ window: AppWindow, element: AXUIElement) throws {
    if boolAttribute(element, "AXMinimized") {
      try setAttribute(element, "AXMinimized", kCFBooleanFalse)
    }
    guard window.app.activate(options: []) else {
      throw RPCError(
        "input_blocked", "macOS refused to activate the target app.",
        details: ["delivery": "not_started"])
    }
    try checkAX(AXUIElementPerformAction(element, "AXRaise" as CFString), "raising the window")
    if settable(element, "AXMain") { try setAttribute(element, "AXMain", kCFBooleanTrue) }
    for _ in 0..<30 {
      if window.app.isActive && boolAttribute(element, "AXMain") { return }
      Thread.sleep(forTimeInterval: 0.01)
    }
    throw RPCError(
      "input_blocked", "The target window did not become foreground. No input was sent.",
      details: ["delivery": "not_started"])
  }

  func activateWithElement(_ id: Int) throws -> (AppWindow, AXUIElement) {
    let window = try window(id)
    let element = try element(window)
    try activateElement(window, element: element)
    return (window, element)
  }

  func activate(_ id: Int) throws -> AppWindow {
    try activateWithElement(id).0
  }

  func windowAction(_ p: Object, guardState: InputGuard) throws -> Object {
    try requireAccessibility()
    try guardState.check(delivery: "not_started")
    let id = try p.integer("hwnd", range: 1...Int(Int32.max))
    let action = try p.string("action")
    let win = try window(id)
    let el = try element(win)
    switch action {
    case "activate":
      try activateElement(win, element: el)
      let refreshed = (try? window(id)) ?? win
      return ["ok": true, "window": refreshed.json(element: el)]
    case "minimize":
      guard settable(el, "AXMinimized") else {
        throw RPCError(
          "unsupported", "Window \(id) does not support minimizing through Accessibility.")
      }
      try setAttribute(el, "AXMinimized", kCFBooleanTrue)
      Thread.sleep(forTimeInterval: 0.05)
      let refreshed = (try? window(id)) ?? win
      return ["ok": true, "window": refreshed.json(element: el)]
    case "maximize":
      if boolAttribute(el, "AXMinimized"), settable(el, "AXMinimized") {
        try setAttribute(el, "AXMinimized", kCFBooleanFalse)
      }
      if settable(el, "AXFullScreen") {
        try setAttribute(el, "AXFullScreen", kCFBooleanTrue)
      } else if let zoomBtn = elementAttribute(el, "AXZoomButton") {
        try checkAX(
          AXUIElementPerformAction(zoomBtn, "AXPress" as CFString), "maximizing the window")
      } else {
        throw RPCError(
          "unsupported", "Window \(id) does not support maximizing through Accessibility.")
      }
      Thread.sleep(forTimeInterval: 0.05)
      let refreshed = (try? window(id)) ?? win
      return ["ok": true, "window": refreshed.json(element: el)]
    case "restore":
      if boolAttribute(el, "AXMinimized"), settable(el, "AXMinimized") {
        try setAttribute(el, "AXMinimized", kCFBooleanFalse)
      }
      if boolAttribute(el, "AXFullScreen"), settable(el, "AXFullScreen") {
        try setAttribute(el, "AXFullScreen", kCFBooleanFalse)
      }
      _ = win.app.activate(options: [])
      _ = AXUIElementPerformAction(el, "AXRaise" as CFString)
      Thread.sleep(forTimeInterval: 0.05)
      let refreshed = (try? window(id)) ?? win
      return ["ok": true, "window": refreshed.json(element: el)]
    case "close":
      guard let closeBtn = elementAttribute(el, "AXCloseButton") else {
        throw RPCError(
          "unsupported", "Window \(id) does not expose an Accessibility close button.")
      }
      try checkAX(AXUIElementPerformAction(closeBtn, "AXPress" as CFString), "closing the window")
      var closed = false
      for _ in 0..<5 {
        Thread.sleep(forTimeInterval: 0.02)
        if !inventory().contains(where: { $0.id == id }) {
          closed = true
          break
        }
      }
      if closed {
        return ["ok": true, "closed": true]
      }
      let refreshed = (try? window(id)) ?? win
      return ["ok": true, "closed": false, "window": refreshed.json(element: el)]
    case "move":
      guard let x = try p.optionalNumber("x"), let y = try p.optionalNumber("y") else {
        throw RPCError("bad_params", "windowAction 'move' requires both x and y.")
      }
      guard settable(el, "AXPosition") else {
        throw RPCError("unsupported", "Window \(id) does not allow setting its position.")
      }
      var pt = CGPoint(x: x, y: y)
      guard let axVal = AXValueCreate(.cgPoint, &pt) else {
        throw RPCError("accessibility_error", "Could not create AXPosition value.")
      }
      try setAttribute(el, "AXPosition", axVal)
      Thread.sleep(forTimeInterval: 0.03)
      let refreshed = (try? window(id)) ?? win
      return ["ok": true, "window": refreshed.json(element: el)]
    case "resize":
      guard let width = try p.optionalNumber("width"), let height = try p.optionalNumber("height")
      else {
        throw RPCError("bad_params", "windowAction 'resize' requires both width and height.")
      }
      guard width > 0 && height > 0 else {
        throw RPCError("bad_params", "windowAction 'resize' width and height must be positive.")
      }
      if let x = try p.optionalNumber("x"), let y = try p.optionalNumber("y"),
        settable(el, "AXPosition")
      {
        var pt = CGPoint(x: x, y: y)
        if let posVal = AXValueCreate(.cgPoint, &pt) {
          try setAttribute(el, "AXPosition", posVal)
        }
      }
      guard settable(el, "AXSize") else {
        throw RPCError("unsupported", "Window \(id) does not allow setting its size.")
      }
      var sz = CGSize(width: width, height: height)
      guard let axVal = AXValueCreate(.cgSize, &sz) else {
        throw RPCError("accessibility_error", "Could not create AXSize value.")
      }
      try setAttribute(el, "AXSize", axVal)
      Thread.sleep(forTimeInterval: 0.03)
      let refreshed = (try? window(id)) ?? win
      return ["ok": true, "window": refreshed.json(element: el)]
    default:
      throw RPCError("bad_params", "Unknown windowAction '\(action)'.")
    }
  }

  func assertPoint(
    _ point: CGPoint, window: AppWindow, element cachedElement: AXUIElement? = nil,
    delivery: String? = nil, details extraDetails: Object? = nil
  ) throws {
    func makeDetails() -> Object? {
      var det = extraDetails ?? [:]
      if let delivery { det["delivery"] = delivery }
      return det.isEmpty ? nil : det
    }
    guard window.rect.contains(point) else {
      throw RPCError(
        "bad_coordinates", "The point is outside the target window.", details: makeDetails())
    }
    var hit: AXUIElement?
    try checkAX(
      AXUIElementCopyElementAtPosition(
        AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit), "hit testing")
    var pid: pid_t = 0
    guard let hit, AXUIElementGetPid(hit, &pid) == .success, pid == window.pid else {
      throw RPCError(
        "point_occluded", "Another app covers this point. No physical input was sent.",
        details: makeDetails())
    }
    let target = try cachedElement ?? element(window)
    let hitWindow = elementAttribute(hit, "AXWindow") ?? hit
    guard CFEqual(target, hitWindow) else {
      throw RPCError(
        "point_occluded",
        "Another window covers this point. Read the current app state before retrying.",
        details: makeDetails())
    }
  }

  func assertForeground(
    _ window: AppWindow, element cachedElement: AXUIElement? = nil,
    delivery: String? = nil, details extraDetails: Object? = nil
  ) throws {
    let target = try cachedElement ?? element(window)
    guard window.app.isActive, boolAttribute(target, "AXMain") else {
      var det = extraDetails ?? [:]
      if let delivery { det["delivery"] = delivery }
      throw RPCError(
        "input_blocked", "The foreground window changed. Input stopped.",
        details: det.isEmpty ? nil : det)
    }
  }
}
