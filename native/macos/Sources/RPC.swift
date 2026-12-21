import AppKit
import ApplicationServices
import Foundation

typealias Object = [String: Any]

struct RPCError: Error {
  let code: String
  let message: String
  let details: Object?

  init(_ code: String, _ message: String, details: Object? = nil) {
    self.code = code
    self.message = message
    self.details = details
  }

  func json() -> Object {
    var obj: Object = ["code": code, "message": message]
    if let details { obj["details"] = details }
    return obj
  }
}

func onMainSync<T>(_ work: () throws -> T) rethrows -> T {
  if Thread.isMainThread {
    return try work()
  }
  return try DispatchQueue.main.sync(execute: work)
}

func epochMs() -> Int64 {
  Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
}

func finiteDouble(_ value: Double) -> Double {
  value.isFinite ? value : 0.0
}

func sanitizeJSON(_ value: Any) -> Any {
  if value is NSNull { return NSNull() }
  if let string = value as? String { return string }
  // Check exact concrete Swift types before NSNumber because Foundation bridges
  // NSNumber <-> Bool/Double/Int in `as?` casts (e.g. NSNumber(1) as? Bool == true).
  let valueType = type(of: value)
  if valueType == Bool.self { return value }
  if valueType == Double.self, let double = value as? Double {
    return double.isFinite ? double : 0.0
  }
  if valueType == Float.self, let float = value as? Float {
    return float.isFinite ? Double(float) : 0.0
  }
  if valueType == CGFloat.self, let cgFloat = value as? CGFloat {
    return cgFloat.isFinite ? Double(cgFloat) : 0.0
  }
  if valueType == Int.self || valueType == Int64.self || valueType == Int32.self
    || valueType == UInt.self || valueType == UInt64.self || valueType == UInt32.self
  {
    return value
  }
  if let number = value as? NSNumber {
    if CFGetTypeID(number) == CFBooleanGetTypeID() {
      return number
    }
    let d = number.doubleValue
    return d.isFinite ? number : 0.0
  }
  if let dict = value as? [String: Any] {
    var out: Object = [:]
    out.reserveCapacity(dict.count)
    for (k, v) in dict {
      out[k] = sanitizeJSON(v)
    }
    return out
  }
  if let array = value as? [Any] {
    return array.map(sanitizeJSON)
  }
  return String(describing: value)
}

extension Dictionary where Key == String, Value == Any {
  func number(_ key: String, default fallback: Double? = nil) throws -> Double {
    if let n = self[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
      n.doubleValue.isFinite
    {
      return n.doubleValue
    }
    if (self[key] == nil || self[key] is NSNull), let fallback { return fallback }
    throw RPCError("bad_params", "\(key) must be a finite number.")
  }

  func optionalNumber(_ key: String) throws -> Double? {
    if self[key] == nil || self[key] is NSNull { return nil }
    return try number(key)
  }

  func integer(
    _ key: String, default fallback: Int? = nil, range: ClosedRange<Int> = 0...Int(Int32.max)
  ) throws -> Int {
    let n = try number(key, default: fallback.map(Double.init))
    guard n.rounded() == n, n >= Double(range.lowerBound), n <= Double(range.upperBound) else {
      throw RPCError("bad_params", "\(key) must be an integer in \(range).")
    }
    return Int(n)
  }

  func optionalInteger(
    _ key: String, range: ClosedRange<Int> = 0...Int(Int32.max)
  ) throws -> Int? {
    if self[key] == nil || self[key] is NSNull { return nil }
    return try integer(key, range: range)
  }

  func string(_ key: String) throws -> String {
    guard let value = self[key] as? String else {
      throw RPCError("bad_params", "\(key) must be a string.")
    }
    return value
  }

  func point() throws -> CGPoint {
    CGPoint(x: try number("x"), y: try number("y"))
  }

  func rect() throws -> CGRect {
    CGRect(
      x: try number("x"), y: try number("y"),
      width: try number("width"), height: try number("height")
    )
  }
}

func rectJSON(_ r: CGRect) -> Object {
  guard !r.isNull && !r.isInfinite else {
    return ["x": 0.0, "y": 0.0, "width": 0.0, "height": 0.0]
  }
  return [
    "x": finiteDouble(Double(r.minX)),
    "y": finiteDouble(Double(r.minY)),
    "width": finiteDouble(Double(r.width)),
    "height": finiteDouble(Double(r.height)),
  ]
}

func requireAccessibility() throws {
  guard AXIsProcessTrusted() else {
    throw RPCError(
      "accessibility_permission",
      "macOS Accessibility access is required. Enable the app running open-cu (your agent or terminal) in System Settings > Privacy & Security > Accessibility, then restart the MCP session. Run open-cu doctor to check access. The helper never grants permissions itself."
    )
  }
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func attributes(_ element: AXUIElement, _ names: [String]) -> [String: CFTypeRef] {
  guard !names.isEmpty else { return [:] }
  var values: CFArray?
  let error = AXUIElementCopyMultipleAttributeValues(element, names as CFArray, [], &values)
  if error == .notImplemented {
    var fallback: [String: CFTypeRef] = [:]
    for name in names {
      if let value = attribute(element, name) { fallback[name] = value }
    }
    return fallback
  }
  guard error == .success, let items = values as? [AnyObject] else { return [:] }
  let count = min(names.count, items.count)
  var result: [String: CFTypeRef] = [:]
  result.reserveCapacity(count)
  for i in 0..<count {
    let value: CFTypeRef = items[i]
    if value is NSNull { continue }
    if CFGetTypeID(value) == AXValueGetTypeID(),
      AXValueGetType(value as! AXValue) == .axError
    {
      continue
    }
    result[names[i]] = value
  }
  return result
}

func stringFrom(_ value: CFTypeRef?) -> String {
  guard let value else { return "" }
  if let text = value as? String { return text }
  if let n = value as? NSNumber {
    if CFGetTypeID(n) == CFBooleanGetTypeID() {
      return n.boolValue ? "1" : "0"
    }
    return n.stringValue
  }
  if let url = value as? URL { return url.absoluteString }
  return ""
}

func boolFrom(_ value: CFTypeRef?, default fallback: Bool = false) -> Bool {
  (value as? NSNumber)?.boolValue ?? fallback
}

func elementFrom(_ value: CFTypeRef?) -> AXUIElement? {
  guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
  return (value as! AXUIElement)
}

func rectFrom(pos: CFTypeRef?, size: CFTypeRef?) -> CGRect {
  var point = CGPoint.zero
  var dimensions = CGSize.zero
  if let pos, CFGetTypeID(pos) == AXValueGetTypeID() {
    let axVal = pos as! AXValue
    if AXValueGetType(axVal) == .cgPoint {
      _ = AXValueGetValue(axVal, .cgPoint, &point)
    }
  }
  if let size, CFGetTypeID(size) == AXValueGetTypeID() {
    let axVal = size as! AXValue
    if AXValueGetType(axVal) == .cgSize {
      _ = AXValueGetValue(axVal, .cgSize, &dimensions)
    }
  }
  if !point.x.isFinite { point.x = 0 }
  if !point.y.isFinite { point.y = 0 }
  if !dimensions.width.isFinite || dimensions.width < 0 { dimensions.width = 0 }
  if !dimensions.height.isFinite || dimensions.height < 0 { dimensions.height = 0 }
  return CGRect(origin: point, size: dimensions)
}

func elementAttribute(_ element: AXUIElement, _ name: String) -> AXUIElement? {
  elementFrom(attribute(element, name))
}

func textAttribute(_ element: AXUIElement, _ name: String) -> String {
  stringFrom(attribute(element, name))
}

func boolAttribute(_ element: AXUIElement, _ name: String, default fallback: Bool = false) -> Bool {
  boolFrom(attribute(element, name), default: fallback)
}

func settable(_ element: AXUIElement, _ name: String) -> Bool {
  var result = DarwinBoolean(false)
  return AXUIElementIsAttributeSettable(element, name as CFString, &result) == .success
    && result.boolValue
}

func checkAX(_ error: AXError, _ operation: String) throws {
  guard error != .success else { return }
  switch error {
  case .invalidUIElement:
    throw RPCError(
      "element_unavailable", "The element is no longer available. Refresh the app state.")
  case .cannotComplete:
    throw RPCError(
      "timeout",
      "The app did not complete \(operation). Read its state before retrying; the action may have opened a modal dialog."
    )
  case .apiDisabled:
    try requireAccessibility()
    throw RPCError("accessibility_permission", "The app denied Accessibility access.")
  case .actionUnsupported, .attributeUnsupported, .notImplemented:
    throw RPCError("unsupported", "The app does not support \(operation) through Accessibility.")
  default:
    throw RPCError("accessibility_error", "Accessibility \(operation) failed (\(error.rawValue)).")
  }
}

func setAttribute(_ element: AXUIElement, _ name: String, _ value: CFTypeRef) throws {
  try checkAX(AXUIElementSetAttributeValue(element, name as CFString, value), "setting \(name)")
}

func elementRect(_ element: AXUIElement) -> CGRect {
  let attrs = attributes(element, ["AXPosition", "AXSize"])
  return rectFrom(pos: attrs["AXPosition"], size: attrs["AXSize"])
}
