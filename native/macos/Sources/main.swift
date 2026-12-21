import AppKit
import ApplicationServices
import Darwin
import Foundation

// Native macOS backend. One request and response per line; stdout is protocol only.
// The main thread pumps AppKit and the input guard. AX/RPC runs in request order on
// a worker so blocked accessibility providers cannot freeze the Esc listener.
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
_ = AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1.0)
let windows = Windows()
let guardState = InputGuard()
let overlay = Overlay()
guardState.onStop = { overlay.hideOnMain() }
guardState.start()
let accessibility = Accessibility(windows: windows, guardState: guardState)
let input = Input(windows: windows, guardState: guardState)

#if arch(arm64)
  let helperArch = "arm64"
#elseif arch(x86_64)
  let helperArch = "x86_64"
#else
  let helperArch = "unknown"
#endif

let helperCapabilities: [String] = [
  "delivery_status",
  "operation_registry",
  "scoped_snapshot",
  "screenshot_region",
  "screenshot_annotate",
  "physical_input_mutex",
  "process_start_time",
  "window_action",
  "clipboard",
]

func dispatch(_ method: String, _ p: Object) throws -> Any {
  switch method {
  case "ping":
    return [
      "version": "0.3.0",
      "protocolVersion": 2,
      "platform": "macos",
      "arch": helperArch,
      "pid": Int(getpid()),
      "guardEnabled": guardState.isEnabled(),
      "capabilities": helperCapabilities,
      "permissions": [
        "accessibility": AXIsProcessTrusted(),
        "screenRecording": CGPreflightScreenCaptureAccess(),
        "inputMonitoring": CGPreflightListenEventAccess(),
      ],
    ] as Object
  case "listWindows": return try windows.list(p)
  case "installedApps": return installedApplications()
  case "launchApp": return try launchApplication(p)
  case "snapshot": return try accessibility.snapshot(p)
  case "elementAction": return try accessibility.action(p)
  case "operationStatus": return try accessibility.operationStatus(p)
  case "listOperations": return try accessibility.listOperations(p)
  case "elementInfo": return try accessibility.info(p)
  case "elementAtPoint": return try accessibility.atPoint(p)
  case "focusedElement": return try accessibility.focused(p)
  case "activateWindow":
    try guardState.check(physical: true, delivery: "not_started")
    let (window, element) = try windows.activateWithElement(
      p.integer("hwnd", range: 1...Int(Int32.max)))
    return ["foreground": true, "window": window.json(element: element)]
  case "windowAction": return try windows.windowAction(p, guardState: guardState)
  case "clipboardGet": return try input.clipboardGet(p)
  case "clipboardSet": return try input.clipboardSet(p)
  case "click": return try input.click(p)
  case "moveMouse": return try input.move(p)
  case "drag": return try input.drag(p)
  case "scroll": return try input.scroll(p)
  case "typeText": return try input.typeText(p)
  case "pressKey": return try input.pressKey(p)
  case "screenshot": return try screenshot(p)
  case "guardStatus": return guardState.status()
  case "clearStop":
    guardState.clear()
    return ["ok": true]
  case "overlayShow":
    try guardState.check()
    let window = try windows.window(p.integer("hwnd", range: 1...Int(Int32.max)))
    return overlay.show(
      frame: window.rect, label: try p.string("label"),
      idleMs: try p.integer("idleMs", default: 15_000, range: 100...300_000))
  case "overlayHide": return overlay.hide()
  default: throw RPCError("unknown_method", "Unknown method \(method).")
  }
}

DispatchQueue.global(qos: .userInitiated).async {
  while let line = readLine() {
    if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
    var id: Any = NSNull()
    var response: Object
    do {
      guard let data = line.data(using: .utf8),
        let request = try JSONSerialization.jsonObject(with: data) as? Object,
        let method = request["method"] as? String
      else { throw RPCError("bad_request", "Expected an object with a method and params.") }
      id = request["id"] ?? NSNull()
      guard request["params"] == nil || request["params"] is NSNull || request["params"] is Object
      else { throw RPCError("bad_params", "params must be an object.") }
      response = ["id": id, "result": try dispatch(method, request["params"] as? Object ?? [:])]
    } catch let error as RPCError {
      response = ["id": id, "error": error.json()]
    } catch {
      response = [
        "id": id, "error": ["code": "macos_error", "message": error.localizedDescription],
      ]
    }
    do {
      let sanitized = sanitizeJSON(response)
      let data = try JSONSerialization.data(withJSONObject: sanitized, options: [.sortedKeys])
      FileHandle.standardOutput.write(data)
      FileHandle.standardOutput.write(Data([10]))
    } catch {
      FileHandle.standardError.write(Data("ocu-mac: response encoding failed: \(error)\n".utf8))
      let safeId: Any = (id is NSNumber || id is String) ? sanitizeJSON(id) : NSNull()
      let fallback: Object = [
        "id": safeId,
        "error": [
          "code": "encode_failed",
          "message": "Failed to encode response JSON: \(error.localizedDescription)",
        ],
      ]
      if let fallbackData = try? JSONSerialization.data(
        withJSONObject: fallback, options: [.sortedKeys])
      {
        FileHandle.standardOutput.write(fallbackData)
        FileHandle.standardOutput.write(Data([10]))
      } else {
        let raw =
          "{\"error\":{\"code\":\"encode_failed\",\"message\":\"Failed to encode response JSON.\"},\"id\":null}\n"
        FileHandle.standardOutput.write(Data(raw.utf8))
      }
    }
  }
  exit(0)
}
app.run()
