import AppKit
import ApplicationServices
import Foundation

private let roles = [
  "AXWindow": "Window", "AXSheet": "Window", "AXDialog": "Window", "AXButton": "Button",
  "AXCheckBox": "CheckBox", "AXRadioButton": "RadioButton", "AXTextField": "Edit",
  "AXTextArea": "Edit",
  "AXStaticText": "Text", "AXComboBox": "ComboBox", "AXPopUpButton": "ComboBox",
  "AXMenuButton": "SplitButton",
  "AXSlider": "Slider", "AXIncrementor": "Spinner", "AXProgressIndicator": "ProgressBar",
  "AXTabGroup": "Tab", "AXList": "List", "AXOutline": "Tree", "AXRow": "DataItem",
  "AXTable": "Table",
  "AXColumn": "HeaderItem", "AXCell": "DataItem", "AXLink": "Hyperlink", "AXImage": "Image",
  "AXMenuBar": "MenuBar", "AXMenuBarItem": "MenuItem", "AXMenu": "Menu", "AXMenuItem": "MenuItem",
  "AXToolbar": "ToolBar",
  "AXScrollArea": "Pane", "AXScrollBar": "ScrollBar", "AXGroup": "Group", "AXSplitGroup": "Group",
  "AXWebArea": "Document", "AXHeading": "Text", "AXLayoutArea": "Pane", "AXSeparator": "Separator",
]

private let nodeAttributeNames: [String] = [
  "AXRole",
  "AXSubrole",
  "AXPosition",
  "AXSize",
  "AXExpanded",
  "AXTitle",
  "AXDescription",
  "AXValue",
  "AXTitleUIElement",
  "AXRoleDescription",
  "AXIdentifier",
  "AXEnabled",
  "AXHidden",
  "AXFocused",
  "AXHelp",
  "AXURL",
  "AXSelected",
  "AXMinValue",
  "AXMaxValue",
  "AXVerticalScrollBar",
  "AXHorizontalScrollBar",
]

private let maxRetainedOperations = 64
private let maxConcurrentOperations = 16
private let childrenChunkSize = 128

private struct OperationRecord {
  let opId: String
  let hwnd: Int
  let elementId: Int
  let action: String
  var state: String
  let startedAtMs: Int64
  var completedAtMs: Int64?
  var result: Object?
  var error: RPCError?

  func json() -> Object {
    var obj: Object = [
      "opId": opId,
      "hwnd": hwnd,
      "elementId": elementId,
      "action": action,
      "state": state,
      "startedAtMs": startedAtMs,
    ]
    if let completedAtMs { obj["completedAtMs"] = completedAtMs }
    if let result { obj["result"] = result }
    if let error { obj["error"] = error.json() }
    return obj
  }
}

private final class OperationRegistry: @unchecked Sendable {
  private let condition = NSCondition()
  private let maxRecords: Int
  private let maxActive: Int
  private var nextId = 1
  private var activeCount = 0
  private var order: [String] = []
  private var ops: [String: OperationRecord] = [:]

  init(maxRecords: Int = maxRetainedOperations, maxActive: Int = maxConcurrentOperations) {
    self.maxRecords = max(1, maxRecords)
    self.maxActive = max(1, maxActive)
  }

  func tryBegin(hwnd: Int, elementId: Int, action: String) throws -> String {
    condition.lock()
    defer { condition.unlock() }
    if activeCount >= maxActive {
      throw RPCError(
        "too_many_pending_operations",
        "Too many Accessibility operations are already in flight (\(activeCount)/\(maxActive)). Wait for pending operations to finish before starting more.",
        details: [
          "delivery": "not_started",
          "activeOperations": activeCount,
          "maxOperations": maxActive,
        ]
      )
    }
    let id = nextId
    nextId += 1
    let opId = "mac-op-\(id)"
    activeCount += 1
    let record = OperationRecord(
      opId: opId,
      hwnd: hwnd,
      elementId: elementId,
      action: action,
      state: "pending",
      startedAtMs: epochMs(),
      completedAtMs: nil,
      result: nil,
      error: nil
    )
    order.append(opId)
    ops[opId] = record
    evictLocked()
    return opId
  }

  func complete(_ opId: String, result: Object) {
    condition.lock()
    if var record = ops[opId] {
      if record.state == "pending" {
        activeCount = max(0, activeCount - 1)
      }
      record.state = "completed"
      record.completedAtMs = epochMs()
      record.result = result
      ops[opId] = record
    }
    evictLocked()
    condition.broadcast()
    condition.unlock()
  }

  func fail(_ opId: String, error: RPCError) {
    condition.lock()
    if var record = ops[opId] {
      if record.state == "pending" {
        activeCount = max(0, activeCount - 1)
      }
      record.state = "failed"
      record.completedAtMs = epochMs()
      record.error = error
      ops[opId] = record
    }
    evictLocked()
    condition.broadcast()
    condition.unlock()
  }

  func get(_ opId: String, waitMs: Int?) -> OperationRecord? {
    condition.lock()
    defer { condition.unlock() }
    let deadline: Date? = waitMs.flatMap {
      $0 > 0 ? Date().addingTimeInterval(Double($0) / 1000.0) : nil
    }
    while true {
      guard let record = ops[opId] else { return nil }
      if record.state != "pending" { return record }
      guard let deadline else { return record }
      if Date() >= deadline { return record }
      _ = condition.wait(until: deadline)
    }
  }

  func list(activeOnly: Bool) -> [Object] {
    condition.lock()
    defer { condition.unlock() }
    return order.compactMap { id -> Object? in
      guard let op = ops[id] else { return nil }
      if activeOnly && op.state != "pending" { return nil }
      return op.json()
    }
  }

  private func evictLocked() {
    while ops.count > maxRecords {
      if let idx = order.firstIndex(where: { ops[$0]?.state != "pending" }) {
        let evicted = order.remove(at: idx)
        ops.removeValue(forKey: evicted)
      } else {
        break
      }
    }
  }
}

struct SnapshotCache {
  let snapshotID: Int
  let pid: pid_t
  let processStartTimeMs: Int64?
  let windowElement: AXUIElement
  let elements: [AXUIElement]
}

final class Accessibility {
  let windows: Windows
  let guardState: InputGuard
  private var nextSnapshot = 1
  private var cache: [Int: SnapshotCache] = [:]
  private let operations = OperationRegistry()
  private let actionQueue = DispatchQueue(
    label: "org.open-cu.ax-actions", qos: .userInitiated, attributes: .concurrent)

  init(windows: Windows, guardState: InputGuard) {
    self.windows = windows
    self.guardState = guardState
  }

  func actionNames(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    return AXUIElementCopyActionNames(element, &names) == .success ? names as? [String] ?? [] : []
  }

  func node(
    _ element: AXUIElement, id: Int, parent: Int = -1, depth: Int = 0, maxValueLength: Int = 20_000,
    windowRect: CGRect? = nil
  ) -> Object {
    let attrs = attributes(element, nodeAttributeNames)
    let axRole = stringFrom(attrs["AXRole"])
    let subrole = stringFrom(attrs["AXSubrole"])
    let secure = subrole == "AXSecureTextField"
    let role = roles[axRole] ?? "Custom"
    let rect = rectFrom(pos: attrs["AXPosition"], size: attrs["AXSize"])
    let names = actionNames(element)
    // AppKit pop-up buttons claim AXValue is settable but may ignore writes.
    // Expose their menu selection path instead, so set_value can verify the choice.
    let valueSettable = axRole != "AXPopUpButton" && settable(element, "AXValue")
    let expanded = attrs["AXExpanded"] as? NSNumber
    var actions: [String] = []
    if names.contains("AXPress") {
      actions.append(role == "CheckBox" ? "toggle" : role == "RadioButton" ? "select" : "invoke")
      if axRole == "AXMenuItem" { actions.append("select") }
      if axRole == "AXPopUpButton" { actions.append("expand") }
    }
    if settable(element, "AXSelected") { actions.append("select") }
    if valueSettable { actions.append("setValue") }
    if settable(element, "AXExpanded") {
      actions.append(expanded?.boolValue == true ? "collapse" : "expand")
    }
    if names.contains("AXScrollToVisible") { actions.append("scrollIntoView") }
    if names.contains(where: { $0.hasPrefix("AXScroll") && $0.hasSuffix("ByPage") })
      || elementFrom(attrs["AXVerticalScrollBar"]).map({ settable($0, "AXValue") }) == true
      || elementFrom(attrs["AXHorizontalScrollBar"]).map({ settable($0, "AXValue") }) == true
    {
      actions.append("scroll")
    }
    if !secure && ["Edit", "Text", "Document"].contains(role) { actions.append("readText") }
    let title = stringFrom(attrs["AXTitle"])
    let description = stringFrom(attrs["AXDescription"])
    let value = secure ? "" : stringFrom(attrs["AXValue"])
    let label: String
    if title.isEmpty && description.isEmpty, let titleEl = elementFrom(attrs["AXTitleUIElement"]) {
      label = textAttribute(titleEl, "AXValue")
    } else {
      label = ""
    }
    let name =
      !title.isEmpty
      ? title
      : !description.isEmpty ? description : !label.isEmpty ? label : role == "Text" ? value : ""
    var pid: pid_t = 0
    _ = AXUIElementGetPid(element, &pid)
    var result: Object = [
      "id": id,
      "parent": parent,
      "depth": depth,
      "runtimeId": "ax:\(pid):\(CFHash(element))",
      "role": role,
      "localizedRole": axRole == "AXHeading" ? "heading" : stringFrom(attrs["AXRoleDescription"]),
      "name": String(name.prefix(maxValueLength)),
      "value": String(value.prefix(maxValueLength)),
      "automationId": stringFrom(attrs["AXIdentifier"]),
      "className": axRole,
      "rect": rectJSON(rect),
      "enabled": boolFrom(attrs["AXEnabled"], default: true),
      "offscreen": boolFrom(attrs["AXHidden"])
        || (windowRect.map { rect.width > 0 && rect.height > 0 && !$0.intersects(rect) } ?? false),
      "focused": boolFrom(attrs["AXFocused"]),
      "focusable": settable(element, "AXFocused"),
      "actions": Array(Set(actions)).sorted(),
      "readOnly": !valueSettable,
      "helpText": secure
        ? "Secure text field; macOS hides its contents."
        : stringFrom(attrs["AXHelp"]),
    ]
    if role == "Hyperlink" { result["value"] = stringFrom(attrs["AXURL"]) }
    if role == "CheckBox" {
      result["toggleState"] = value == "1" ? "on" : value == "0" ? "off" : "indeterminate"
    }
    if let expanded { result["expandState"] = expanded.boolValue ? "expanded" : "collapsed" }
    if axRole == "AXPopUpButton" {
      let hasMenu = (attribute(element, "AXChildren") as? [AXUIElement] ?? []).contains {
        textAttribute($0, "AXRole") == "AXMenu"
      }
      result["expandState"] = hasMenu ? "expanded" : "collapsed"
    }
    if let selected = attrs["AXSelected"] as? NSNumber {
      result["selected"] = selected.boolValue
    }
    if role == "RadioButton" { result["selected"] = value == "1" }
    if ["Slider", "Spinner", "ProgressBar", "ScrollBar"].contains(role),
      let current = Double(value), current.isFinite
    {
      let minVal = Double(stringFrom(attrs["AXMinValue"])) ?? 0.0
      let maxVal = Double(stringFrom(attrs["AXMaxValue"])) ?? 1.0
      if minVal.isFinite && maxVal.isFinite {
        result["range"] = ["value": current, "min": minVal, "max": maxVal]
      }
    }
    return result
  }

  func snapshot(_ p: Object) throws -> Object {
    let start = ProcessInfo.processInfo.systemUptime
    let id = try p.integer("hwnd", range: 1...Int(Int32.max))
    let maxNodes = try p.integer("maxNodes", default: 5000, range: 1...50_000)
    let maxDepth = try p.integer("maxDepth", default: 60, range: 0...200)
    let maxValue = try p.integer("maxValueLength", default: 20_000, range: 0...1_000_000)
    let includeOffscreen = p["includeOffscreen"] as? Bool == true
    let timeoutMs = try p.integer("timeoutMs", default: 20_000, range: 200...60_000)
    let rootElementId = try p.optionalInteger("rootElementId")
    let expectedSnapshotId = try p.optionalInteger("snapshotId", range: 1...Int(Int32.max))
    let deadline = start + Double(timeoutMs) / 1000.0

    try requireAccessibility()
    let inv = windows.inventory()
    guard let window = inv.first(where: { $0.id == id }) else {
      throw RPCError(
        "window_gone", "Window \(id) has closed or is not available. Call list_apps again.")
    }
    let app = windows.application(window.pid, launchTimeMs: window.processStartTimeMs)

    let root: AXUIElement
    let windowElement: AXUIElement
    let scope: String
    if let rootElId = rootElementId {
      guard let cached = cache[window.id],
        cached.pid == window.pid,
        cached.processStartTimeMs == window.processStartTimeMs
      else {
        throw RPCError("stale_snapshot", "Read the app state before requesting a scoped snapshot.")
      }
      if let expectedSnapshotId, expectedSnapshotId != cached.snapshotID {
        throw RPCError("stale_snapshot", "The snapshot was replaced. Read the app state again.")
      }
      guard rootElId < cached.elements.count else {
        throw RPCError("element_unavailable", "The root element is not in the latest snapshot.")
      }
      let target = cached.elements[rootElId]
      var roleCheck: CFTypeRef?
      try checkAX(
        AXUIElementCopyAttributeValue(target, "AXRole" as CFString, &roleCheck),
        "reading the root element")
      root = target
      windowElement = cached.windowElement
      scope = "subtree"
    } else {
      let winEl = try windows.element(window, app: app)
      root = winEl
      windowElement = winEl
      scope = "window"
    }
    let providerMs = Int(((ProcessInfo.processInfo.systemUptime - start) * 1000.0).rounded())

    let walkStart = ProcessInfo.processInfo.systemUptime
    var nodes: [Object] = []
    var elements: [AXUIElement] = []
    var seen = Set<AXUIElement>()
    var runtimeBuckets: [String: [AXUIElement]] = [:]
    var truncated = false
    var truncationReason: String? = nil
    var visitedNodes = 0

    func uniqueRuntimeId(for element: AXUIElement, base: String) -> String {
      var bucket = runtimeBuckets[base] ?? []
      for (idx, existing) in bucket.enumerated() {
        if CFEqual(existing, element) {
          return idx == 0 ? base : "\(base)#c\(idx)"
        }
      }
      let idx = bucket.count
      bucket.append(element)
      runtimeBuckets[base] = bucket
      return idx == 0 ? base : "\(base)#c\(idx)"
    }

    func limitReached() -> Bool {
      if nodes.count >= maxNodes {
        truncated = true
        truncationReason = "max_nodes"
        return true
      }
      if ProcessInfo.processInfo.systemUptime >= deadline {
        truncated = true
        truncationReason = "timeout"
        return true
      }
      return false
    }

    func visit(_ element: AXUIElement, parent: Int, depth: Int, menu: Bool = false) {
      guard seen.insert(element).inserted else { return }
      if limitReached() { return }
      visitedNodes += 1
      let index = elements.count
      var entry = node(
        element, id: index, parent: parent, depth: depth, maxValueLength: maxValue,
        windowRect: menu ? nil : window.rect)
      if parent != -1 && !includeOffscreen && entry["offscreen"] as? Bool == true {
        return
      }
      if let base = entry["runtimeId"] as? String {
        entry["runtimeId"] = uniqueRuntimeId(for: element, base: base)
      }
      elements.append(element)
      nodes.append(entry)

      let parentIsMenuBar = menu && (entry["className"] as? String) == "AXMenuBar"
      var childCount: CFIndex = 0
      let countErr = AXUIElementGetAttributeValueCount(
        element, "AXChildren" as CFString, &childCount)

      if depth >= maxDepth {
        if countErr == .success {
          if childCount > 0 {
            truncated = true
            if truncationReason == nil { truncationReason = "max_depth" }
          }
        } else {
          let children = attribute(element, "AXChildren") as? [AXUIElement] ?? []
          if !children.isEmpty {
            truncated = true
            if truncationReason == nil { truncationReason = "max_depth" }
          }
        }
        return
      }

      if countErr == .success {
        let total = Int(childCount)
        guard total > 0 else { return }
        var offset = 0
        while offset < total {
          if limitReached() { break }
          let want = min(childrenChunkSize, total - offset)
          var slice: CFArray?
          let copyErr = AXUIElementCopyAttributeValues(
            element, "AXChildren" as CFString, CFIndex(offset), CFIndex(want), &slice)
          if copyErr == .success, let chunk = slice as? [AXUIElement] {
            if chunk.isEmpty { break }
            for (localIdx, child) in chunk.enumerated() {
              let ordinal = offset + localIdx
              // The first item is the system Apple menu, outside this app's scope.
              if parentIsMenuBar && ordinal == 0 { continue }
              visit(child, parent: index, depth: depth + 1, menu: menu)
              if truncationReason == "max_nodes" || truncationReason == "timeout" { return }
            }
            offset += chunk.count
          } else if offset == 0 {
            let children = attribute(element, "AXChildren") as? [AXUIElement] ?? []
            for (ordinal, child) in children.enumerated() {
              if parentIsMenuBar && ordinal == 0 { continue }
              visit(child, parent: index, depth: depth + 1, menu: menu)
              if truncationReason == "max_nodes" || truncationReason == "timeout" { return }
            }
            break
          } else {
            break
          }
        }
      } else {
        let children = attribute(element, "AXChildren") as? [AXUIElement] ?? []
        for (ordinal, child) in children.enumerated() {
          if parentIsMenuBar && ordinal == 0 { continue }
          visit(child, parent: index, depth: depth + 1, menu: menu)
          if truncationReason == "max_nodes" || truncationReason == "timeout" { break }
        }
      }
    }

    visit(root, parent: -1, depth: 0)
    // Menus live under the application on macOS; include them in window-scoped trees
    // so File/Edit and open menu items remain reachable through the MCP API.
    if scope == "window", let menu = elementAttribute(app, "AXMenuBar") {
      visit(menu, parent: 0, depth: 1, menu: true)
    }
    let walkMs = Int(((ProcessInfo.processInfo.systemUptime - walkStart) * 1000.0).rounded())

    let snapshotID = nextSnapshot
    nextSnapshot += 1
    let live = Set(inv.map(\.id))
    cache = cache.filter { live.contains($0.key) }
    cache[id] = SnapshotCache(
      snapshotID: snapshotID,
      pid: window.pid,
      processStartTimeMs: window.processStartTimeMs,
      windowElement: windowElement,
      elements: elements
    )

    var result: Object = [
      "snapshotId": snapshotID,
      "window": window.json(element: windowElement),
      "nodes": nodes,
      "truncated": truncated,
      "visitedNodes": visitedNodes,
      "scope": scope,
      "elapsedMs": Int(((ProcessInfo.processInfo.systemUptime - start) * 1000.0).rounded()),
      "providerMs": providerMs,
      "walkMs": walkMs,
    ]
    if let truncationReason { result["truncationReason"] = truncationReason }
    if let rootElementId { result["rootElementId"] = rootElementId }
    return result
  }

  func resolve(_ p: Object) throws -> (AppWindow, AXUIElement, Int) {
    try requireAccessibility()
    let window = try windows.window(p.integer("hwnd", range: 1...Int(Int32.max)))
    guard let cached = cache[window.id],
      cached.pid == window.pid,
      cached.processStartTimeMs == window.processStartTimeMs
    else {
      throw RPCError("stale_snapshot", "Read the app state before acting on an element.")
    }
    if let expected = try p.optionalInteger("snapshotId", range: 1...Int(Int32.max)),
      expected != cached.snapshotID
    {
      throw RPCError("stale_snapshot", "The snapshot was replaced. Read the app state again.")
    }
    let id = try p.integer("elementId")
    guard id < cached.elements.count else {
      throw RPCError("element_unavailable", "The element is not in the latest snapshot.")
    }
    let element = cached.elements[id]
    var role: CFTypeRef?
    try checkAX(
      AXUIElementCopyAttributeValue(element, "AXRole" as CFString, &role), "reading the element")
    return (window, element, id)
  }

  func info(_ p: Object) throws -> Object {
    let (window, element, elementId) = try resolve(p)
    let rect = elementRect(element)
    return [
      "node": node(element, id: elementId, windowRect: window.rect),
      "clickablePoint": rect.width > 0 && rect.height > 0
        ? ["x": finiteDouble(Double(rect.midX)), "y": finiteDouble(Double(rect.midY))] as Any
        : NSNull(),
    ]
  }

  func detached(_ element: AXUIElement) -> Object {
    var pid: pid_t = 0
    _ = AXUIElementGetPid(element, &pid)
    let parent = elementAttribute(element, "AXWindow") ?? element
    let window = windows.inventory().first {
      $0.pid == pid && windows.match($0, in: [parent]) != nil
    }
    var result: Object = [
      "node": node(element, id: -1), "topWindow": window?.id as Any? ?? NSNull(),
    ]
    if let window, let id = cache[window.id]?.elements.firstIndex(where: { CFEqual($0, element) }) {
      result["elementId"] = id
    }
    return result
  }

  func atPoint(_ p: Object) throws -> Object {
    try requireAccessibility()
    let point = try p.point()
    var element: AXUIElement?
    try checkAX(
      AXUIElementCopyElementAtPosition(
        AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &element), "hit testing")
    guard let element else {
      throw RPCError("element_unavailable", "No accessible element at this point.")
    }
    return detached(element)
  }

  func focused(_ p: Object) throws -> Object {
    try requireAccessibility()
    let app: AXUIElement
    if p["hwnd"] != nil && !(p["hwnd"] is NSNull) {
      let win = try windows.window(p.integer("hwnd", range: 1...Int(Int32.max)))
      app = windows.application(win.pid, launchTimeMs: win.processStartTimeMs)
    } else if let focused = elementAttribute(AXUIElementCreateSystemWide(), "AXFocusedApplication")
    {
      app = focused
    } else {
      throw RPCError("element_unavailable", "No focused application.")
    }
    guard let element = elementAttribute(app, "AXFocusedUIElement") else {
      throw RPCError("element_unavailable", "No focused element.")
    }
    return detached(element)
  }

  func operationStatus(_ p: Object) throws -> Object {
    let opId = try p.string("opId")
    let waitMs = try p.optionalInteger("waitMs", range: 0...30_000)
    guard let record = operations.get(opId, waitMs: waitMs) else {
      throw RPCError("unknown_operation", "No operation with id '\(opId)'.")
    }
    return record.json()
  }

  func listOperations(_ p: Object) throws -> [Object] {
    let activeOnly = p["activeOnly"] as? Bool == true
    return operations.list(activeOnly: activeOnly)
  }

  func action(_ p: Object) throws -> Object {
    let started = ProcessInfo.processInfo.systemUptime
    let (window, element, elementId) = try resolve(p)
    let actionName = try p.string("action")
    if actionName != "readText" {
      try guardState.check(delivery: "not_started")
    }
    let waitMs = try p.integer("waitMs", default: 700, range: 0...30_000)

    // Pre-validate action parameters synchronously before allocating an opId.
    let readMaxLength: Int
    let setValueText: String?
    let scrollDirection: String?
    let scrollAmount: Int
    let scrollByPage: Bool
    switch actionName {
    case "readText":
      readMaxLength = try p.integer("maxLength", default: 20_000, range: 0...1_000_000)
      setValueText = nil
      scrollDirection = nil
      scrollAmount = 1
      scrollByPage = true
    case "setValue":
      readMaxLength = 20_000
      setValueText = try p.string("value")
      scrollDirection = nil
      scrollAmount = 1
      scrollByPage = true
    case "scroll":
      readMaxLength = 20_000
      setValueText = nil
      let dir = try p.string("direction")
      guard ["up", "down", "left", "right"].contains(dir) else {
        throw RPCError("bad_params", "Invalid scroll direction.")
      }
      scrollDirection = dir
      scrollAmount = try p.integer("amount", default: 1, range: 1...100)
      scrollByPage = p["page"] as? Bool != false
    case "focus", "select", "addToSelection", "removeFromSelection",
      "expand", "collapse", "invoke", "toggle", "defaultAction",
      "scrollIntoView", "showContextMenu":
      readMaxLength = 20_000
      setValueText = nil
      scrollDirection = nil
      scrollAmount = 1
      scrollByPage = true
    default:
      throw RPCError("unsupported", "Unsupported Accessibility action \(actionName).")
    }

    let opId = try operations.tryBegin(hwnd: window.id, elementId: elementId, action: actionName)
    let registry = operations
    let guardRef = guardState

    actionQueue.async {
      do {
        var outcome = try self.performAction(
          element: element,
          action: actionName,
          readMaxLength: readMaxLength,
          setValueText: setValueText,
          scrollDirection: scrollDirection,
          scrollAmount: scrollAmount,
          scrollByPage: scrollByPage,
          guardState: guardRef
        )
        let elapsedMs = Int(((ProcessInfo.processInfo.systemUptime - started) * 1000.0).rounded())
        outcome["opId"] = opId
        outcome["delivery"] = "completed"
        outcome["elapsedMs"] = elapsedMs
        registry.complete(opId, result: outcome)
      } catch let err as RPCError {
        registry.fail(opId, error: err)
      } catch {
        registry.fail(opId, error: RPCError("accessibility_error", error.localizedDescription))
      }
    }

    let record = operations.get(opId, waitMs: waitMs)
    let elapsedMs = Int(((ProcessInfo.processInfo.systemUptime - started) * 1000.0).rounded())
    if let record {
      if record.state == "completed" {
        return record.result ?? [
          "ok": true, "opId": opId, "delivery": "completed", "elapsedMs": elapsedMs,
        ]
      }
      if record.state == "failed" {
        throw record.error ?? RPCError("accessibility_error", "Element action failed.")
      }
    }
    return [
      "ok": true,
      "pending": true,
      "opId": opId,
      "delivery": "pending",
      "elapsedMs": elapsedMs,
    ]
  }

  private func performAction(
    element: AXUIElement,
    action: String,
    readMaxLength: Int,
    setValueText: String?,
    scrollDirection: String?,
    scrollAmount: Int,
    scrollByPage: Bool,
    guardState: InputGuard
  ) throws -> Object {
    if action == "readText" {
      return ["ok": true, "text": String(textAttribute(element, "AXValue").prefix(readMaxLength))]
    }
    if action == "setValue" {
      let value = setValueText ?? ""
      guard settable(element, "AXValue") else {
        throw RPCError("not_settable", "This element has no settable Accessibility value.")
      }
      if ["AXSlider", "AXIncrementor", "AXScrollBar"].contains(textAttribute(element, "AXRole")) {
        guard let number = Double(value), number.isFinite else {
          throw RPCError("bad_params", "This control needs a numeric value.")
        }
        try setAttribute(element, "AXValue", NSNumber(value: number))
      } else {
        try setAttribute(element, "AXValue", value as CFString)
      }
      return ["ok": true, "value": textAttribute(element, "AXValue")]
    }
    if action == "focus" {
      try setAttribute(element, "AXFocused", kCFBooleanTrue)
      return ["ok": true]
    }
    if ["select", "addToSelection", "removeFromSelection"].contains(action),
      textAttribute(element, "AXRole") != "AXMenuItem", settable(element, "AXSelected")
    {
      try setAttribute(
        element, "AXSelected", action == "removeFromSelection" ? kCFBooleanFalse : kCFBooleanTrue)
      return ["ok": true]
    }
    if (action == "expand" || action == "collapse") && settable(element, "AXExpanded") {
      try setAttribute(element, "AXExpanded", action == "expand" ? kCFBooleanTrue : kCFBooleanFalse)
      return ["ok": true]
    }
    if action == "scroll" {
      return try scrollElement(
        element,
        direction: scrollDirection ?? "down",
        amount: scrollAmount,
        byPage: scrollByPage,
        guardState: guardState
      )
    }
    let native: String
    switch action {
    case "invoke", "toggle", "select", "defaultAction": native = "AXPress"
    case "expand" where textAttribute(element, "AXRole") == "AXPopUpButton": native = "AXPress"
    case "collapse" where textAttribute(element, "AXRole") == "AXPopUpButton":
      let menu = (attribute(element, "AXChildren") as? [AXUIElement] ?? []).first {
        textAttribute($0, "AXRole") == "AXMenu"
      }
      if let menu {
        try checkAX(AXUIElementPerformAction(menu, "AXCancel" as CFString), "closing the menu")
      }
      return ["ok": true]
    case "scrollIntoView": native = "AXScrollToVisible"
    case "showContextMenu": native = "AXShowMenu"
    default: throw RPCError("unsupported", "Unsupported Accessibility action \(action).")
    }
    try checkAX(AXUIElementPerformAction(element, native as CFString), native)
    return ["ok": true]
  }

  private func scrollElement(
    _ element: AXUIElement,
    direction: String,
    amount: Int,
    byPage: Bool,
    guardState: InputGuard
  ) throws -> Object {
    let action = "AXScroll\(direction.capitalized)ByPage"
    let names = actionNames(element)
    var remaining = amount
    var completedSteps = 0
    if byPage && names.contains(action) {
      for _ in 0..<amount {
        try guardState.check(
          delivery: completedSteps == 0 ? "not_started" : "partial",
          details: ["completedSteps": completedSteps, "totalSteps": amount]
        )
        let error = AXUIElementPerformAction(element, action as CFString)
        // AppKit advertises page actions even on providers that implement
        // only the scrollbar's AXValue. Stay within Accessibility here.
        if error == .actionUnsupported || error == .attributeUnsupported || error == .notImplemented
        {
          break
        }
        try checkAX(error, action)
        completedSteps += 1
        remaining -= 1
      }
    }
    if remaining > 0 {
      let attr =
        ["up", "down"].contains(direction) ? "AXVerticalScrollBar" : "AXHorizontalScrollBar"
      guard let bar = elementAttribute(element, attr), settable(bar, "AXValue") else {
        throw RPCError(
          "unsupported",
          "The control has no Accessibility scrollbar for \(direction). Use screenshot coordinates to scroll with the mouse wheel."
        )
      }
      let barAttrs = attributes(bar, ["AXValue", "AXMinValue", "AXMaxValue"])
      let current = Double(stringFrom(barAttrs["AXValue"])) ?? 0.0
      let minValue = Double(stringFrom(barAttrs["AXMinValue"])) ?? 0.0
      let maxValue = Double(stringFrom(barAttrs["AXMaxValue"])) ?? 1.0
      let sign = ["up", "left"].contains(direction) ? -1.0 : 1.0
      let step = (byPage ? 0.2 : 0.05) * (maxValue - minValue)
      let target = min(maxValue, max(minValue, current + sign * Double(remaining) * step))
      if target.isFinite {
        try setAttribute(bar, "AXValue", NSNumber(value: target))
      }
    }
    return ["ok": true]
  }
}
