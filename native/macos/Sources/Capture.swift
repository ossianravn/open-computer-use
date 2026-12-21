import AppKit
import CoreGraphics
import Darwin
import Foundation
import ScreenCaptureKit

private final class CaptureResult<T>: @unchecked Sendable {
  let ready = DispatchSemaphore(value: 0)
  private let lock = NSLock()
  private var result: Result<T, Error>?

  func complete(_ value: T?, _ error: Error?) {
    lock.lock()
    if let error {
      result = .failure(error)
    } else if let value {
      result = .success(value)
    } else {
      result = .failure(RPCError("capture_failed", "ScreenCaptureKit returned no image."))
    }
    lock.unlock()
    ready.signal()
  }

  func wait(deadline: DispatchTime) throws -> T {
    guard ready.wait(timeout: deadline) == .success else {
      throw RPCError("timeout", "ScreenCaptureKit did not respond within 8 seconds.")
    }
    lock.lock()
    defer { lock.unlock() }
    return try result!.get()
  }
}

private struct ScreenshotAnnotation {
  let index: Int
  let rect: CGRect
  let role: String?
}

// 5x7 crisp bitmap digit glyphs (rows top-to-bottom, 5 bits MSB=left).
private let digitGlyphs: [[UInt8]] = [
  [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],  // 0
  [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],  // 1
  [0x0E, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1F],  // 2
  [0x0E, 0x11, 0x01, 0x06, 0x01, 0x11, 0x0E],  // 3
  [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],  // 4
  [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],  // 5
  [0x0E, 0x10, 0x1E, 0x11, 0x11, 0x11, 0x0E],  // 6
  [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],  // 7
  [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],  // 8
  [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],  // 9
]

private func annotationColor(for role: String?) -> (CGFloat, CGFloat, CGFloat) {
  switch role ?? "" {
  case "Button", "Hyperlink", "SplitButton":
    return (217.0 / 255.0, 56.0 / 255.0, 58.0 / 255.0)
  case "Edit", "ComboBox", "Document":
    return (29.0 / 255.0, 111.0 / 255.0, 214.0 / 255.0)
  case "CheckBox", "RadioButton", "TabItem", "Slider", "Spinner":
    return (26.0 / 255.0, 143.0 / 255.0, 78.0 / 255.0)
  default:
    return (217.0 / 255.0, 119.0 / 255.0, 6.0 / 255.0)
  }
}

private func renderAnnotations(
  onto image: CGImage, origin: CGRect, annotations: [ScreenshotAnnotation]
) -> (CGImage, Int) {
  let w = image.width
  let h = image.height
  guard !annotations.isEmpty, w > 0, h > 0, origin.width > 0, origin.height > 0 else {
    return (image, 0)
  }

  let scaleX = Double(w) / Double(origin.width)
  let scaleY = Double(h) / Double(origin.height)

  struct PreparedBox {
    let index: Int
    let x0: Int
    let y0: Int
    let x1: Int
    let y1: Int
    let color: (CGFloat, CGFloat, CGFloat)
  }

  var boxes: [PreparedBox] = []
  boxes.reserveCapacity(annotations.count)
  for ann in annotations {
    guard ann.rect.width > 0, ann.rect.height > 0 else { continue }
    let clipped = origin.intersection(ann.rect)
    guard !clipped.isNull, clipped.width > 0, clipped.height > 0 else { continue }
    let x0 = max(0, min(w - 1, Int(floor(Double(clipped.minX - origin.minX) * scaleX))))
    let y0 = max(0, min(h - 1, Int(floor(Double(clipped.minY - origin.minY) * scaleY))))
    let x1 = max(x0 + 1, min(w, Int(ceil(Double(clipped.maxX - origin.minX) * scaleX))))
    let y1 = max(y0 + 1, min(h, Int(ceil(Double(clipped.maxY - origin.minY) * scaleY))))
    boxes.append(
      PreparedBox(index: ann.index, x0: x0, y0: y0, x1: x1, y1: y1, color: annotationColor(for: ann.role))
    )
  }
  guard !boxes.isEmpty else { return (image, 0) }

  let colorSpace = CGColorSpaceCreateDeviceRGB()
  let bitmapInfo =
    CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
  guard
    let ctx = CGContext(
      data: nil,
      width: w,
      height: h,
      bitsPerComponent: 8,
      bytesPerRow: w * 4,
      space: colorSpace,
      bitmapInfo: bitmapInfo
    )
  else {
    return (image, 0)
  }

  // Draw the captured image right-side up, then flip CTM to top-left origin for overlays.
  ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
  ctx.translateBy(x: 0, y: CGFloat(h))
  ctx.scaleBy(x: 1, y: -1)
  ctx.setShouldAntialias(false)

  // Pass 1: crisp 2 px bounding boxes.
  for box in boxes {
    let boxW = box.x1 - box.x0
    let boxH = box.y1 - box.y0
    let t = min(2, min(boxW, boxH))
    ctx.setFillColor(red: box.color.0, green: box.color.1, blue: box.color.2, alpha: 1.0)
    ctx.fill(CGRect(x: box.x0, y: box.y0, width: boxW, height: t))
    ctx.fill(CGRect(x: box.x0, y: box.y1 - t, width: boxW, height: t))
    ctx.fill(CGRect(x: box.x0, y: box.y0, width: t, height: boxH))
    ctx.fill(CGRect(x: box.x1 - t, y: box.y0, width: t, height: boxH))
  }

  // Pass 2: high-contrast numbered pill badges with simple overlap avoidance.
  var placedBadges: [CGRect] = []
  placedBadges.reserveCapacity(boxes.count)
  let digitW = 10
  let digitH = 14
  let digitGap = 2
  let padX = 4
  let padY = 4
  let border = 1

  func clampBadge(x: Int, y: Int, bw: Int, bh: Int) -> CGRect {
    let cx = max(0, min(max(0, w - bw), x))
    let cy = max(0, min(max(0, h - bh), y))
    return CGRect(x: cx, y: cy, width: min(bw, w), height: min(bh, h))
  }

  for box in boxes {
    let digits = Array(String(box.index))
    let textW = digits.count * digitW + max(0, digits.count - 1) * digitGap
    let badgeW = textW + padX * 2 + border * 2
    let badgeH = digitH + padY * 2 + border * 2

    let candidates: [(Int, Int)] = [
      (box.x0, box.y0),
      (box.x0, box.y0 - badgeH),
      (box.x1 - badgeW, box.y0),
      (box.x0, box.y1 - badgeH),
      (box.x0 + badgeW + 2, box.y0),
      (box.x0, box.y0 + badgeH + 2),
    ]
    var chosen = clampBadge(x: box.x0, y: box.y0, bw: badgeW, bh: badgeH)
    for (cx, cy) in candidates {
      let candidate = clampBadge(x: cx, y: cy, bw: badgeW, bh: badgeH)
      if !placedBadges.contains(where: { $0.intersects(candidate) }) {
        chosen = candidate
        break
      }
    }
    placedBadges.append(chosen)

    // 1 px white outer border + solid role-colored interior.
    ctx.setFillColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
    ctx.fill(chosen)
    if chosen.width > 2 && chosen.height > 2 {
      ctx.setFillColor(red: box.color.0, green: box.color.1, blue: box.color.2, alpha: 1.0)
      ctx.fill(chosen.insetBy(dx: CGFloat(border), dy: CGFloat(border)))
    }

    // Crisp white 5x7 digits rendered at 2x scale.
    ctx.setFillColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
    let startX = Int(chosen.minX) + border + padX
    let startY = Int(chosen.minY) + border + padY
    for (dIdx, ch) in digits.enumerated() {
      guard let ascii = ch.asciiValue, ascii >= 48, ascii <= 57 else { continue }
      let glyph = digitGlyphs[Int(ascii - 48)]
      let dx = startX + dIdx * (digitW + digitGap)
      for row in 0..<7 {
        let bits = glyph[row]
        for col in 0..<5 {
          if (bits & (1 << (4 - col))) != 0 {
            let px = dx + col * 2
            let py = startY + row * 2
            if px + 2 <= w && py + 2 <= h {
              ctx.fill(CGRect(x: px, y: py, width: 2, height: 2))
            }
          }
        }
      }
    }
  }

  guard let composed = ctx.makeImage() else {
    return (image, 0)
  }
  return (composed, boxes.count)
}

func screenshot(_ p: Object) throws -> Object {
  guard CGPreflightScreenCaptureAccess() else {
    throw RPCError(
      "screen_recording_permission",
      "macOS Screen Recording access is required for screenshots. Enable the app running open-cu in System Settings > Privacy & Security > Screen & System Audio Recording, then restart the MCP session. Accessibility reads can still work without screenshots."
    )
  }
  let edge = try p.integer("maxEdge", default: 1600, range: 64...8192)
  let format = p["format"] as? String ?? "jpeg"
  guard ["jpeg", "png"].contains(format) else {
    throw RPCError("bad_params", "format must be jpeg or png.")
  }
  let quality = try p.integer("quality", default: 80, range: 1...100)

  let region: CGRect?
  if let rawRegion = p["region"], !(rawRegion is NSNull) {
    guard let regionObj = rawRegion as? Object else {
      throw RPCError("bad_params", "region must be an object with x, y, width, height.")
    }
    let parsed = try regionObj.rect()
    guard parsed.width > 0 && parsed.height > 0 else {
      throw RPCError("bad_params", "region width and height must be positive.")
    }
    region = parsed
  } else {
    region = nil
  }

  var annotations: [ScreenshotAnnotation] = []
  if let rawAnnotations = p["annotations"], !(rawAnnotations is NSNull) {
    guard let items = rawAnnotations as? [Any] else {
      throw RPCError("bad_params", "annotations must be an array.")
    }
    annotations.reserveCapacity(items.count)
    for item in items {
      guard let obj = item as? Object else {
        throw RPCError("bad_params", "Each annotation must be an object.")
      }
      let idx = try obj.integer("index", range: 0...Int(Int32.max))
      guard let rectObj = obj["rect"] as? Object else {
        throw RPCError("bad_params", "Each annotation must have a rect object.")
      }
      let r = try rectObj.rect()
      let role = obj["role"] as? String
      annotations.append(ScreenshotAnnotation(index: idx, rect: r, role: role))
    }
  }

  let captureStarted = ProcessInfo.processInfo.systemUptime
  let deadline = DispatchTime.now() + .seconds(8)

  let contentResult = CaptureResult<SCShareableContent>()
  SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: false) {
    contentResult.complete($0, $1)
  }
  let content = try contentResult.wait(deadline: deadline)

  let filter: SCContentFilter
  let frame: CGRect
  let source: String
  if p["hwnd"] != nil && !(p["hwnd"] is NSNull) {
    let id = try p.integer("hwnd", range: 1...Int(Int32.max))
    guard let window = content.windows.first(where: { $0.windowID == id }) else {
      throw RPCError(
        "window_gone", "Window \(id) is not available for capture. Restore it and retry.")
    }
    filter = SCContentFilter(desktopIndependentWindow: window)
    frame = window.frame
    source = "window"
  } else {
    guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else {
      throw RPCError("capture_failed", "No main display is available.")
    }
    let allowOverlayCapture = ProcessInfo.processInfo.environment["OCU_OVERLAY_CAPTURE"] == "1"
    filter = SCContentFilter(
      display: display,
      excludingApplications: allowOverlayCapture
        ? [] : content.applications.filter { $0.processID == getpid() },
      exceptingWindows: [])
    frame = CGDisplayBounds(display.displayID)
    source = "screen"
  }
  guard frame.width > 0, frame.height > 0 else {
    throw RPCError("capture_failed", "The capture area is empty.")
  }

  // Validate region intersection before calling ScreenCaptureKit capture.
  let clippedRegion: CGRect?
  if let region {
    let clipped = frame.intersection(region)
    guard !clipped.isNull, clipped.width > 0, clipped.height > 0 else {
      throw RPCError("bad_params", "Requested region does not intersect the captured area.")
    }
    clippedRegion = clipped
  } else {
    clippedRegion = nil
  }

  let factor = min(2.0, Double(edge) / max(Double(frame.width), Double(frame.height)))
  let config = SCStreamConfiguration()
  config.width = max(1, Int((Double(frame.width) * factor).rounded()))
  config.height = max(1, Int((Double(frame.height) * factor).rounded()))
  config.showsCursor = false
  config.scalesToFit = true
  config.ignoreShadowsSingleWindow = true
  config.shouldBeOpaque = true

  let imageResult = CaptureResult<CGImage>()
  SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) {
    imageResult.complete($0, $1)
  }
  var image = try imageResult.wait(deadline: deadline)
  var origin = frame

  if let clipped = clippedRegion {
    let scaleX = Double(image.width) / Double(frame.width)
    let scaleY = Double(image.height) / Double(frame.height)
    let dx = max(0, min(image.width - 1, Int(floor(Double(clipped.minX - frame.minX) * scaleX))))
    let dy = max(0, min(image.height - 1, Int(floor(Double(clipped.minY - frame.minY) * scaleY))))
    let cropW = max(1, min(image.width - dx, Int((Double(clipped.width) * scaleX).rounded())))
    let cropH = max(1, min(image.height - dy, Int((Double(clipped.height) * scaleY).rounded())))
    guard let cropped = image.cropping(to: CGRect(x: dx, y: dy, width: cropW, height: cropH)) else {
      throw RPCError("capture_failed", "Could not crop screenshot to requested region.")
    }
    image = cropped
    origin = clipped
  }

  let captureMs = Int(((ProcessInfo.processInfo.systemUptime - captureStarted) * 1000.0).rounded())
  let capturedAtMs = epochMs()
  let encodeStarted = ProcessInfo.processInfo.systemUptime

  var annotatedCount = 0
  if !annotations.isEmpty {
    let (annotatedImage, count) = renderAnnotations(
      onto: image, origin: origin, annotations: annotations)
    image = annotatedImage
    annotatedCount = count
  }

  let bitmap = NSBitmapImageRep(cgImage: image)
  guard
    let data = bitmap.representation(
      using: format == "png" ? .png : .jpeg,
      properties: [.compressionFactor: Double(quality) / 100.0])
  else {
    throw RPCError("capture_failed", "Could not encode the screenshot.")
  }
  let encodeMs = Int(((ProcessInfo.processInfo.systemUptime - encodeStarted) * 1000.0).rounded())

  var result: Object = [
    "data": data.base64EncodedString(),
    "mimeType": format == "png" ? "image/png" : "image/jpeg",
    "width": image.width,
    "height": image.height,
    "scale": finiteDouble(Double(origin.width) / Double(max(1, image.width))),
    "origin": rectJSON(origin),
    "source": source,
    "capturedAtMs": capturedAtMs,
    "captureMs": captureMs,
    "encodeMs": encodeMs,
    "bytes": data.count,
  ]
  if annotatedCount > 0 {
    result["annotatedCount"] = annotatedCount
  }
  return result
}
