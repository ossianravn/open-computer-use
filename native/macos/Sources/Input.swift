import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Darwin
import Foundation

let injectedEventTag: Int64 = 0x4F43_554D_4143

final class InputGuard {
  private let lock = NSLock()
  private var lastInput: TimeInterval?
  private var lastEscape: TimeInterval?
  private var tap: CFMachPort?
  private var source: CFRunLoopSource?
  var onStop: (() -> Void)?

  func start() {
    if ProcessInfo.processInfo.environment["OCU_GUARD"] == "0" { return }
    let types: [CGEventType] = [
      .keyDown, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel,
    ]
    let mask = types.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
    tap = CGEvent.tapCreate(
      tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
      eventsOfInterest: mask,
      callback: { _, type, event, context in
        let guardState = Unmanaged<InputGuard>.fromOpaque(context!).takeUnretainedValue()
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
          if let tap = guardState.tap { CGEvent.tapEnable(tap: tap, enable: true) }
          return Unmanaged.passUnretained(event)
        }
        if event.getIntegerValueField(.eventSourceUserData) == injectedEventTag {
          return Unmanaged.passUnretained(event)
        }
        guardState.record(
          escape: type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == 53)
        return Unmanaged.passUnretained(event)
      }, userInfo: Unmanaged.passUnretained(self).toOpaque())
    if let tap {
      source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
      CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
      CGEvent.tapEnable(tap: tap, enable: true)
    }
  }

  private func record(escape: Bool) {
    lock.lock()
    lastInput = ProcessInfo.processInfo.systemUptime
    if escape { lastEscape = lastInput }
    lock.unlock()
    if escape { onStop?() }
  }

  func isEnabled() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return tap.map { CGEvent.tapIsEnabled(tap: $0) } ?? false
  }

  func isStopped() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    let now = ProcessInfo.processInfo.systemUptime
    return lastEscape.map { now - $0 < 20 } ?? false
  }

  func status() -> Object {
    lock.lock()
    defer { lock.unlock() }
    let now = ProcessInfo.processInfo.systemUptime
    return [
      "enabled": tap.map { CGEvent.tapIsEnabled(tap: $0) } ?? false,
      "lastPhysicalInputMsAgo": lastInput.map { Int((now - $0) * 1000) } as Any? ?? NSNull(),
      "lastEscMsAgo": lastEscape.map { Int((now - $0) * 1000) } as Any? ?? NSNull(),
      "stopped": lastEscape.map { now - $0 < 20 } ?? false,
    ]
  }

  func check(
    physical: Bool = false, delivery: String? = nil, details extraDetails: Object? = nil
  ) throws {
    func makeDetails() -> Object? {
      var det = extraDetails ?? [:]
      if let delivery { det["delivery"] = delivery }
      return det.isEmpty ? nil : det
    }
    let state = status()
    guard state["enabled"] as? Bool == true else {
      throw RPCError(
        "input_guard_unavailable",
        "The macOS Esc/input guard is unavailable. Enable Accessibility and, if requested by macOS, Input Monitoring for the app running open-cu, then restart the MCP session. Actions are disabled until the guard is working.",
        details: makeDetails()
      )
    }
    if state["stopped"] as? Bool == true {
      throw RPCError(
        "stopped_by_user",
        "The user pressed Esc. Stop and ask how to continue; the stop lasts 20 seconds.",
        details: makeDetails()
      )
    }
    if physical, let elapsed = state["lastPhysicalInputMsAgo"] as? Int, elapsed < 700 {
      throw RPCError(
        "user_active", "The user is using the keyboard or mouse. Wait before retrying.",
        details: makeDetails()
      )
    }
  }

  func clear() {
    lock.lock()
    lastEscape = nil
    lock.unlock()
  }
}

/// Cross-process advisory file lock serializing physical mouse/keyboard input across
/// concurrent open-cu sessions. Always unlocked and closed via `release()` / `deinit`.
final class PhysicalInputLease {
  private var fd: Int32
  let queueWaitMs: Int

  private init(fd: Int32, queueWaitMs: Int) {
    self.fd = fd
    self.queueWaitMs = queueWaitMs
  }

  static func acquire(
    guardState: InputGuard, timeoutSec: TimeInterval = 30.0
  ) throws -> PhysicalInputLease {
    try guardState.check(delivery: "not_started")
    let path = (NSTemporaryDirectory() as NSString).appendingPathComponent(
      "open-cu-physical-input.lock")
    let fd: Int32 = path.withCString { cPath in
      Darwin.open(cPath, O_CREAT | O_RDWR, mode_t(0o600))
    }
    guard fd >= 0 else {
      throw RPCError(
        "macos_error",
        "Could not open physical input lock file (errno \(errno)).",
        details: ["delivery": "not_started"]
      )
    }
    let started = ProcessInfo.processInfo.systemUptime
    while true {
      if Darwin.flock(fd, LOCK_EX | LOCK_NB) == 0 {
        let waitMs = Int(((ProcessInfo.processInfo.systemUptime - started) * 1000.0).rounded())
        return PhysicalInputLease(fd: fd, queueWaitMs: waitMs)
      }
      let err = errno
      if err == EWOULDBLOCK || err == EAGAIN || err == EINTR {
        do {
          try guardState.check(delivery: "not_started")
        } catch {
          _ = Darwin.close(fd)
          throw error
        }
        if ProcessInfo.processInfo.systemUptime - started >= timeoutSec {
          _ = Darwin.close(fd)
          throw RPCError(
            "timeout",
            "Timed out waiting for another open-cu session to finish physical input.",
            details: ["delivery": "not_started"]
          )
        }
        Thread.sleep(forTimeInterval: 0.05)
        continue
      }
      _ = Darwin.close(fd)
      throw RPCError(
        "macos_error",
        "Could not acquire physical input lock (errno \(err)).",
        details: ["delivery": "not_started"]
      )
    }
  }

  func release() {
    if fd >= 0 {
      _ = Darwin.flock(fd, LOCK_UN)
      _ = Darwin.close(fd)
      fd = -1
    }
  }

  deinit {
    release()
  }
}

struct KeyChord {
  let code: CGKeyCode
  let flags: CGEventFlags

  static func modifier(_ value: String) throws -> CGEventFlags {
    switch value.lowercased() {
    case "cmd", "command", "meta", "super", "super_l", "super_r": return .maskCommand
    case "ctrl", "control", "control_l", "control_r": return .maskControl
    case "alt", "option", "alt_l", "alt_r": return .maskAlternate
    case "shift", "shift_l", "shift_r": return .maskShift
    default:
      throw RPCError("bad_key", "Unknown modifier \(value). Use cmd, ctrl, alt/option or shift.")
    }
  }

  private static let namedKeys: [String: CGKeyCode] = [
    "return": 36, "enter": 36, "kp_enter": 76,
    "tab": 48, "space": 49, "spacebar": 49,
    "backspace": 51, "back_space": 51,
    "escape": 53, "esc": 53,
    "delete": 117, "del": 117,
    "home": 115, "end": 119,
    "page_up": 116, "pageup": 116, "prior": 116,
    "page_down": 121, "pagedown": 121, "next": 121,
    "left": 123, "arrowleft": 123,
    "right": 124, "arrowright": 124,
    "down": 125, "arrowdown": 125,
    "up": 126, "arrowup": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "f13": 105, "f14": 107, "f15": 113, "f16": 106, "f17": 64, "f18": 79,
    "f19": 80, "f20": 90,
    "kp_0": 82, "kp_1": 83, "kp_2": 84, "kp_3": 85, "kp_4": 86,
    "kp_5": 87, "kp_6": 88, "kp_7": 89, "kp_8": 91, "kp_9": 92,
    "kp_decimal": 65, "kp_multiply": 67, "kp_add": 69, "kp_divide": 75, "kp_subtract": 78,
  ]

  private static let punctuationAliases: [String: String] = [
    "plus": "+", "minus": "-", "equal": "=", "comma": ",", "period": ".",
    "slash": "/", "backslash": "\\", "semicolon": ";", "apostrophe": "'",
    "grave": "`", "bracketleft": "[", "bracketright": "]",
  ]

  // US physical keycode fallback when active Carbon TIS layout data is unavailable.
  private static let usFallbackKeys: [String: (CGKeyCode, CGEventFlags)] = [
    "a": (0, []), "s": (1, []), "d": (2, []), "f": (3, []), "h": (4, []), "g": (5, []),
    "z": (6, []), "x": (7, []), "c": (8, []), "v": (9, []), "b": (11, []),
    "q": (12, []), "w": (13, []), "e": (14, []), "r": (15, []), "y": (16, []), "t": (17, []),
    "1": (18, []), "2": (19, []), "3": (20, []), "4": (21, []), "6": (22, []), "5": (23, []),
    "=": (24, []), "+": (24, .maskShift), "9": (25, []), "7": (26, []), "-": (27, []),
    "8": (28, []), "0": (29, []), "]": (30, []), "o": (31, []), "u": (32, []), "[": (33, []),
    "i": (34, []), "p": (35, []), "l": (37, []), "j": (38, []), "'": (39, []), "k": (40, []),
    ";": (41, []), "\\": (42, []), ",": (43, []), "/": (44, []), "n": (45, []), "m": (46, []),
    ".": (47, []), "`": (50, []),
  ]

  // Main alphanumeric/punctuation virtual keycodes across ANSI, ISO, and JIS macOS keyboards.
  private static let printableKeyCodes: [CGKeyCode] = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
    20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35,
    37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 50, 93, 94,
  ]

  /// Copy the active (and ASCII-capable fallback) keyboard layout uchr data on the main thread
  /// because Carbon TIS functions must be called on the main thread.
  private static func keyboardLayoutCandidates() -> ([Data], UInt32) {
    onMainSync {
      func layoutData(from unmanagedSource: Unmanaged<TISInputSource>?) -> Data? {
        guard let source = unmanagedSource?.takeRetainedValue() else { return nil }
        guard let rawPtr = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)
        else { return nil }
        let cfData = Unmanaged<CFData>.fromOpaque(rawPtr).takeUnretainedValue()
        let length = CFDataGetLength(cfData)
        guard length >= MemoryLayout<UCKeyboardLayout>.size,
          let bytes = CFDataGetBytePtr(cfData)
        else { return nil }
        return Data(bytes: bytes, count: length)
      }
      var layouts: [Data] = []
      if let active = layoutData(from: TISCopyCurrentKeyboardLayoutInputSource()) {
        layouts.append(active)
      }
      if let ascii = layoutData(from: TISCopyCurrentASCIICapableKeyboardLayoutInputSource()),
        layouts.first != ascii
      {
        layouts.append(ascii)
      }
      return (layouts, UInt32(LMGetKbdType()))
    }
  }

  /// Resolve a single printable character semantically against the active keyboard layout.
  private static func resolveSemanticKey(_ target: String) -> (CGKeyCode, CGEventFlags)? {
    let (layouts, keyboardType) = keyboardLayoutCandidates()
    guard !layouts.isEmpty else { return nil }
    let isAsciiLetter = target.count == 1 && target.unicodeScalars.allSatisfy {
      ($0.value >= 65 && $0.value <= 90) || ($0.value >= 97 && $0.value <= 122)
    }
    let normalized = isAsciiLetter ? target.lowercased() : target
    // For ASCII letters, never add implicit Shift (callers specify "shift+a" explicitly).
    let modifierCandidates: [(UInt32, CGEventFlags)] =
      isAsciiLetter
      ? [(0, [])]
      : [
        (0, []),
        (UInt32(shiftKey) >> 8, .maskShift),
        (UInt32(optionKey) >> 8, .maskAlternate),
        ((UInt32(optionKey) | UInt32(shiftKey)) >> 8, [.maskAlternate, .maskShift]),
      ]

    for layoutData in layouts {
      let found: (CGKeyCode, CGEventFlags)? = layoutData.withUnsafeBytes { rawBuf in
        guard let base = rawBuf.baseAddress, rawBuf.count >= MemoryLayout<UCKeyboardLayout>.size
        else { return nil }
        let layoutPtr = base.assumingMemoryBound(to: UCKeyboardLayout.self)
        var chars = [UniChar](repeating: 0, count: 8)
        for (carbonMods, cgFlags) in modifierCandidates {
          for keyCode in printableKeyCodes {
            var deadKeyState: UInt32 = 0
            var actualLength: UniCharCount = 0
            let status = UCKeyTranslate(
              layoutPtr,
              UInt16(keyCode),
              UInt16(kUCKeyActionDown),
              carbonMods,
              keyboardType,
              OptionBits(kUCKeyTranslateNoDeadKeysMask),
              &deadKeyState,
              UniCharCount(chars.count),
              &actualLength,
              &chars
            )
            guard status == noErr, actualLength > 0 else { continue }
            let produced = String(utf16CodeUnits: chars, count: Int(actualLength))
            if isAsciiLetter {
              if produced.lowercased() == normalized {
                return (keyCode, cgFlags)
              }
            } else if produced == normalized {
              return (keyCode, cgFlags)
            }
          }
        }
        return nil
      }
      if let found { return found }
    }
    return nil
  }

  static func parse(_ value: String) throws -> KeyChord {
    let trimmed = value.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else {
      throw RPCError("bad_key", "Pass a key, for example Return or cmd+s.")
    }
    let parts: [String]
    if trimmed == "+" {
      parts = ["+"]
    } else if trimmed.hasSuffix("+") {
      let withoutLast = String(trimmed.dropLast()).trimmingCharacters(in: .whitespaces)
      guard withoutLast.hasSuffix("+") else {
        throw RPCError("bad_key", "Invalid key chord '\(value)'.")
      }
      let prefix = String(withoutLast.dropLast()).trimmingCharacters(in: .whitespaces)
      guard !prefix.isEmpty else {
        throw RPCError("bad_key", "Invalid key chord '\(value)'.")
      }
      var split = prefix.split(separator: "+", omittingEmptySubsequences: false).map {
        $0.trimmingCharacters(in: .whitespaces)
      }
      split.append("+")
      parts = split
    } else {
      parts = trimmed.split(separator: "+", omittingEmptySubsequences: false).map {
        $0.trimmingCharacters(in: .whitespaces)
      }
    }
    guard !parts.contains(where: { $0.isEmpty }), let rawKey = parts.last else {
      throw RPCError("bad_key", "Pass a key, for example Return or cmd+s.")
    }
    var flags: CGEventFlags = []
    for part in parts.dropLast() { flags.formUnion(try modifier(part)) }

    let lower = rawKey.lowercased()
    if let code = namedKeys[lower] {
      return KeyChord(code: code, flags: flags)
    }

    let charKey = punctuationAliases[lower] ?? rawKey
    if charKey.count == 1 {
      if let (code, extraFlags) = resolveSemanticKey(charKey) {
        flags.formUnion(extraFlags)
        return KeyChord(code: code, flags: flags)
      }
      if let (code, extraFlags) = usFallbackKeys[charKey.lowercased()] {
        flags.formUnion(extraFlags)
        return KeyChord(code: code, flags: flags)
      }
    }

    throw RPCError(
      "bad_key",
      "Unknown key \(rawKey). Use type_text for text and supported key names for shortcuts.")
  }
}

final class Input {
  let windows: Windows
  let guardState: InputGuard
  let source = CGEventSource(stateID: .privateState)

  init(windows: Windows, guardState: InputGuard) {
    self.windows = windows
    self.guardState = guardState
  }

  func prepare(_ p: Object) throws -> (AppWindow, AXUIElement)? {
    try requireAccessibility()
    try guardState.check(physical: true, delivery: "not_started")
    if p["hwnd"] != nil && !(p["hwnd"] is NSNull) {
      return try windows.activateWithElement(p.integer("hwnd", range: 1...Int(Int32.max)))
    }
    return nil
  }

  func check(
    _ target: (AppWindow, AXUIElement)?, point: CGPoint? = nil,
    delivery: String? = nil, details: Object? = nil
  ) throws {
    try guardState.check(physical: true, delivery: delivery, details: details)
    if let (window, element) = target {
      try windows.assertForeground(
        window, element: element, delivery: delivery, details: details)
      if let point {
        try windows.assertPoint(
          point, window: window, element: element, delivery: delivery, details: details)
      }
    }
  }

  func post(_ event: CGEvent?, delivery: String? = nil, details: Object? = nil) throws {
    guard let event else {
      var det = details ?? [:]
      if let delivery { det["delivery"] = delivery }
      throw RPCError(
        "input_failed", "macOS could not create an input event.",
        details: det.isEmpty ? nil : det)
    }
    event.setIntegerValueField(.eventSourceUserData, value: injectedEventTag)
    event.post(tap: .cghidEventTap)
  }

  func modifiers(_ flags: CGEventFlags, down: Bool) throws {
    let keys: [(CGEventFlags, CGKeyCode)] = [
      (.maskCommand, 55), (.maskControl, 59), (.maskAlternate, 58), (.maskShift, 56),
    ]
    var active: CGEventFlags = down ? [] : flags
    for (flag, code) in down ? keys : keys.reversed() {
      guard flags.contains(flag) else { continue }
      if down { active.formUnion(flag) } else { active.subtract(flag) }
      let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
      event?.type = .flagsChanged
      event?.flags = active
      try post(event)
    }
  }

  func cleanup(_ action: () throws -> Void) {
    do { try action() } catch {
      FileHandle.standardError.write(
        Data("ocu-mac: could not release synthetic input: \(error)\n".utf8))
    }
  }

  func mouse(
    _ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton, flags: CGEventFlags = [],
    count: Int = 1, delivery: String? = nil, details: Object? = nil
  ) throws {
    let event = CGEvent(
      mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button)
    event?.flags = flags
    event?.setIntegerValueField(.mouseEventClickState, value: Int64(count))
    try post(event, delivery: delivery, details: details)
  }

  func button(_ name: String) throws -> (CGMouseButton, CGEventType, CGEventType, CGEventType) {
    switch name {
    case "left": return (.left, .leftMouseDown, .leftMouseUp, .leftMouseDragged)
    case "right": return (.right, .rightMouseDown, .rightMouseUp, .rightMouseDragged)
    case "middle": return (.center, .otherMouseDown, .otherMouseUp, .otherMouseDragged)
    default: throw RPCError("bad_params", "button must be left, right or middle.")
    }
  }

  func click(_ p: Object) throws -> Object {
    let point = try p.point()
    let (button, down, up, _) = try button(p["button"] as? String ?? "left")
    let count = try p.integer("count", default: 1, range: 1...3)
    var flags: CGEventFlags = []
    for value in p["modifiers"] as? [String] ?? [] { flags.formUnion(try KeyChord.modifier(value)) }
    let allowOther = p["allowOtherWindow"] as? Bool == true
    let started = ProcessInfo.processInfo.systemUptime
    let lease = try PhysicalInputLease.acquire(guardState: guardState)
    defer { lease.release() }
    let target = try prepare(p)
    try check(
      target, point: allowOther ? nil : point, delivery: "not_started",
      details: ["completedClicks": 0, "totalClicks": count])
    try modifiers(flags, down: true)
    defer { cleanup { try modifiers(flags, down: false) } }
    let oldPoint = CGEvent(source: nil)?.location
    try mouse(.mouseMoved, point, button, delivery: "not_started")
    var completedClicks = 0
    for i in 1...count {
      let delivery = completedClicks == 0 ? "not_started" : "partial"
      let progress: Object = ["completedClicks": completedClicks, "totalClicks": count]
      try check(target, point: allowOther ? nil : point, delivery: delivery, details: progress)
      try mouse(
        down, point, button, flags: flags, count: i, delivery: delivery, details: progress)
      // Always release a button already pressed, even if Esc arrives meanwhile.
      try mouse(up, point, button, flags: flags, count: i, delivery: "partial", details: progress)
      completedClicks += 1
      Thread.sleep(forTimeInterval: 0.04)
    }
    // Restoring cursor after clicks have already fired must be best-effort; never throw
    // input_blocked if the click legitimately opened a modal or changed focus.
    if p["restoreCursor"] as? Bool == true, let oldPoint {
      if !guardState.isStopped(), (try? check(target)) != nil {
        try? mouse(.mouseMoved, oldPoint, .left)
      }
    }
    return [
      "ok": true,
      "foreground": target?.0.app.isActive ?? true,
      "delivery": "completed",
      "elapsedMs": Int(((ProcessInfo.processInfo.systemUptime - started) * 1000.0).rounded()),
      "queueWaitMs": lease.queueWaitMs,
    ]
  }

  func move(_ p: Object) throws -> Object {
    let point = try p.point()
    let started = ProcessInfo.processInfo.systemUptime
    let lease = try PhysicalInputLease.acquire(guardState: guardState)
    defer { lease.release() }
    let target = try prepare(p)
    try check(target, point: point, delivery: "not_started")
    try mouse(.mouseMoved, point, .left, delivery: "not_started")
    return [
      "ok": true,
      "delivery": "completed",
      "elapsedMs": Int(((ProcessInfo.processInfo.systemUptime - started) * 1000.0).rounded()),
      "queueWaitMs": lease.queueWaitMs,
    ]
  }

  func drag(_ p: Object) throws -> Object {
    guard let fromObject = p["from"] as? Object, let toObject = p["to"] as? Object else {
      throw RPCError("bad_params", "drag needs from and to points.")
    }
    let from = try fromObject.point()
    let to = try toObject.point()
    let steps = try p.integer("steps", default: 24, range: 1...200)
    let (button, down, up, dragged) = try button(p["button"] as? String ?? "left")
    let started = ProcessInfo.processInfo.systemUptime
    let lease = try PhysicalInputLease.acquire(guardState: guardState)
    defer { lease.release() }
    let target = try prepare(p)
    try check(
      target, point: from, delivery: "not_started",
      details: ["completedSteps": 0, "totalSteps": steps])
    try check(
      target, point: to, delivery: "not_started",
      details: ["completedSteps": 0, "totalSteps": steps])
    try mouse(.mouseMoved, from, button, delivery: "not_started")
    try mouse(down, from, button, delivery: "not_started")
    var current = from
    defer { cleanup { try mouse(up, current, button) } }
    var completedSteps = 0
    for i in 1...steps {
      let progress: Object = ["completedSteps": completedSteps, "totalSteps": steps]
      try check(target, delivery: "partial", details: progress)
      current = CGPoint(
        x: from.x + (to.x - from.x) * Double(i) / Double(steps),
        y: from.y + (to.y - from.y) * Double(i) / Double(steps))
      if let (window, element) = target {
        try windows.assertPoint(
          current, window: window, element: element, delivery: "partial", details: progress)
      }
      try mouse(dragged, current, button, delivery: "partial", details: progress)
      completedSteps += 1
      Thread.sleep(forTimeInterval: 0.01)
    }
    return [
      "ok": true,
      "foreground": target?.0.app.isActive ?? true,
      "delivery": "completed",
      "elapsedMs": Int(((ProcessInfo.processInfo.systemUptime - started) * 1000.0).rounded()),
      "queueWaitMs": lease.queueWaitMs,
    ]
  }

  func scroll(_ p: Object) throws -> Object {
    let point = try p.point()
    let dx = try p.integer("dx", default: 0, range: -1000...1000)
    let dy = try p.integer("dy", default: 0, range: -1000...1000)
    let started = ProcessInfo.processInfo.systemUptime
    let lease = try PhysicalInputLease.acquire(guardState: guardState)
    defer { lease.release() }
    let target = try prepare(p)
    try check(target, point: point, delivery: "not_started")
    try mouse(.mouseMoved, point, .left, delivery: "not_started")
    let event = CGEvent(
      scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: -Int32(dy),
      wheel2: -Int32(dx), wheel3: 0)
    event?.location = point
    try post(event, delivery: "not_started")
    return [
      "ok": true,
      "delivery": "completed",
      "elapsedMs": Int(((ProcessInfo.processInfo.systemUptime - started) * 1000.0).rounded()),
      "queueWaitMs": lease.queueWaitMs,
    ]
  }

  func pressKey(_ p: Object) throws -> Object {
    let chord = try KeyChord.parse(p.string("key"))
    let count = try p.integer("repeat", default: 1, range: 1...100)
    let started = ProcessInfo.processInfo.systemUptime
    let lease = try PhysicalInputLease.acquire(guardState: guardState)
    defer { lease.release() }
    let target = try prepare(p)
    var completedRepeats = 0
    for _ in 0..<count {
      let delivery = completedRepeats == 0 ? "not_started" : "partial"
      let progress: Object = ["completedRepeats": completedRepeats, "totalRepeats": count]
      try check(target, delivery: delivery, details: progress)
      try modifiers(chord.flags, down: true)
      defer { cleanup { try modifiers(chord.flags, down: false) } }
      let down = CGEvent(keyboardEventSource: source, virtualKey: chord.code, keyDown: true)
      let up = CGEvent(keyboardEventSource: source, virtualKey: chord.code, keyDown: false)
      down?.flags = chord.flags
      up?.flags = chord.flags
      try post(down, delivery: delivery, details: progress)
      try post(up, delivery: "partial", details: progress)
      completedRepeats += 1
      Thread.sleep(forTimeInterval: 0.02)
    }
    return [
      "ok": true,
      "foreground": target?.0.app.isActive ?? true,
      "delivery": "completed",
      "elapsedMs": Int(((ProcessInfo.processInfo.systemUptime - started) * 1000.0).rounded()),
      "queueWaitMs": lease.queueWaitMs,
    ]
  }

  private func focusedTextValue(app: AXUIElement?) -> String? {
    let targetApp = app ?? elementAttribute(AXUIElementCreateSystemWide(), "AXFocusedApplication")
    guard let targetApp, let focused = elementAttribute(targetApp, "AXFocusedUIElement") else {
      return nil
    }
    let attrs = attributes(focused, ["AXSubrole", "AXValue"])
    if stringFrom(attrs["AXSubrole"]) == "AXSecureTextField" { return nil }
    guard let val = attrs["AXValue"] else { return nil }
    if let text = val as? String { return text }
    if let number = val as? NSNumber { return number.stringValue }
    return nil
  }

  func typeText(_ p: Object) throws -> Object {
    let text = try p.string("text")
    guard text.utf16.count <= 100_000 else {
      throw RPCError("bad_params", "Type at most 100000 UTF-16 units per call.")
    }
    let maxDurationMs = try p.optionalInteger("maxDurationMs", range: 1...300_000)
    let started = ProcessInfo.processInfo.systemUptime
    let deadline = maxDurationMs.map { started + Double($0) / 1000.0 }
    let lease = try PhysicalInputLease.acquire(guardState: guardState)
    defer { lease.release() }
    let target = try prepare(p)
    let axApp = target.map { windows.application($0.0.pid, launchTimeMs: $0.0.processStartTimeMs) }
    let beforeValue = focusedTextValue(app: axApp)

    let totalChars = text.count
    var completedChars = 0
    var unicodePackets = 0
    var hasControlKey = false

    for character in text {
      let delivery = completedChars == 0 ? "not_started" : "partial"
      let progress: Object = ["completedChars": completedChars, "totalChars": totalChars]
      if let deadline, ProcessInfo.processInfo.systemUptime >= deadline {
        throw RPCError(
          "timeout",
          "Typing exceeded maxDurationMs before finishing.",
          details: [
            "delivery": delivery,
            "completedChars": completedChars,
            "totalChars": totalChars,
          ]
        )
      }
      try check(target, delivery: delivery, details: progress)

      if character == "\r\n" || character == "\n" || character == "\r" {
        hasControlKey = true
        let down = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(36), keyDown: true)
        let up = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(36), keyDown: false)
        down?.flags = []
        up?.flags = []
        try post(down, delivery: delivery, details: progress)
        try post(up, delivery: "partial", details: progress)
        completedChars += 1
        Thread.sleep(forTimeInterval: 0.01)
      } else if character == "\t" {
        hasControlKey = true
        let down = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(48), keyDown: true)
        let up = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(48), keyDown: false)
        down?.flags = []
        up?.flags = []
        try post(down, delivery: delivery, details: progress)
        try post(up, delivery: "partial", details: progress)
        completedChars += 1
        Thread.sleep(forTimeInterval: 0.01)
      } else {
        let units = Array(String(character).utf16)
        var offset = 0
        while offset < units.count {
          let end = min(units.count, offset + 20)
          let slice = Array(units[offset..<end])
          let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
          let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
          down?.flags = []
          up?.flags = []
          slice.withUnsafeBufferPointer { buffer in
            down?.keyboardSetUnicodeString(
              stringLength: buffer.count, unicodeString: buffer.baseAddress)
            up?.keyboardSetUnicodeString(
              stringLength: buffer.count, unicodeString: buffer.baseAddress)
          }
          let stepDelivery = (completedChars == 0 && offset == 0) ? "not_started" : "partial"
          try post(down, delivery: stepDelivery, details: progress)
          try post(up, delivery: "partial", details: progress)
          unicodePackets += slice.count
          offset = end
        }
        completedChars += 1
        Thread.sleep(forTimeInterval: 0.003)
      }
    }

    Thread.sleep(forTimeInterval: 0.05)
    let verification: String
    let unconfirmed: Int
    if totalChars == 0 {
      verification = "verified"
      unconfirmed = 0
    } else if let afterValue = focusedTextValue(app: axApp) {
      let normalizedTyped = text.replacingOccurrences(of: "\r\n", with: "\n")
        .replacingOccurrences(of: "\r", with: "\n")
      let normalizedAfter = afterValue.replacingOccurrences(of: "\r\n", with: "\n")
        .replacingOccurrences(of: "\r", with: "\n")
      if normalizedAfter.contains(normalizedTyped) {
        verification = "verified"
        unconfirmed = 0
      } else if let before = beforeValue, afterValue != before,
        afterValue.utf16.count == before.utf16.count + normalizedTyped.utf16.count
          || hasControlKey
      {
        verification = "verified"
        unconfirmed = 0
      } else {
        verification = "unverified"
        unconfirmed = totalChars
      }
    } else {
      verification = "unavailable"
      unconfirmed = 0
    }

    return [
      "ok": true,
      "foreground": target?.0.app.isActive ?? true,
      "characters": totalChars,
      "completedChars": completedChars,
      "totalChars": totalChars,
      "unicodePackets": unicodePackets,
      "unconfirmed": unconfirmed,
      "verification": verification,
      "delivery": "completed",
      "elapsedMs": Int(((ProcessInfo.processInfo.systemUptime - started) * 1000.0).rounded()),
      "queueWaitMs": lease.queueWaitMs,
    ]
  }

  func clipboardGet(_ p: Object) throws -> Object {
    let maxLength = try p.optionalInteger("maxLength", range: 0...10_000_000)
    let full: String = onMainSync {
      NSPasteboard.general.string(forType: .string) ?? ""
    }
    let totalLen = full.count
    if let limit = maxLength, totalLen > limit {
      return [
        "text": String(full.prefix(limit)),
        "truncated": true,
        "length": totalLen,
      ]
    }
    return [
      "text": full,
      "truncated": false,
      "length": totalLen,
    ]
  }

  func clipboardSet(_ p: Object) throws -> Object {
    try guardState.check(delivery: "not_started")
    let text = try p.string("text")
    let ok: Bool = onMainSync {
      let pb = NSPasteboard.general
      pb.clearContents()
      return pb.setString(text, forType: .string)
    }
    guard ok else {
      throw RPCError("clipboard_failed", "macOS could not write text to the clipboard.")
    }
    return ["ok": true, "length": text.count]
  }
}
