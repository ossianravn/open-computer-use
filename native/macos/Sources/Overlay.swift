import AppKit
import Foundation

final class Overlay {
  private var edgePanels: [NSPanel] = []
  private var bannerPanel: NSPanel?
  private var bannerLabel: NSTextField?
  private var timer: Timer?
  private let enabled = ProcessInfo.processInfo.environment["OCU_OVERLAY"] != "0"
  private let allowCapture = ProcessInfo.processInfo.environment["OCU_OVERLAY_CAPTURE"] == "1"

  // All AppKit work belongs to the main run loop; the NDJSON worker never owns UI.
  func show(frame: CGRect, label: String, idleMs: Int) -> Object {
    guard enabled else { return ["ok": true, "enabled": false] }
    onMainSync {
      self.timer?.invalidate()
      self.timer = nil
      let mainHeight = NSScreen.screens.first?.frame.height ?? 0
      let cocoaPoint = NSPoint(x: frame.midX, y: mainHeight - frame.midY)
      guard
        let screen = NSScreen.screens.first(where: { $0.frame.contains(cocoaPoint) })
          ?? NSScreen.screens.first
      else {
        self.hideOnMain()
        return
      }
      self.ensurePanelsOnMain()
      let r = screen.frame
      let thickness: CGFloat = 3
      let edges = [
        NSRect(x: r.minX, y: r.minY, width: r.width, height: thickness),
        NSRect(x: r.minX, y: r.maxY - thickness, width: r.width, height: thickness),
        NSRect(x: r.minX, y: r.minY, width: thickness, height: r.height),
        NSRect(x: r.maxX - thickness, y: r.minY, width: thickness, height: r.height),
      ]
      for (panel, edge) in zip(self.edgePanels, edges) {
        panel.setFrame(edge, display: true)
        panel.orderFrontRegardless()
      }
      if let banner = self.bannerPanel, let text = self.bannerLabel {
        text.stringValue = "open-cu is using \(String(label.prefix(80))) · Esc to stop"
        text.sizeToFit()
        let width = max(80, min(r.width - 40, text.frame.width + 28))
        banner.setFrame(
          NSRect(x: r.midX - width / 2, y: r.maxY - 56, width: width, height: 32),
          display: true
        )
        text.frame = NSRect(x: 14, y: 7, width: max(1, width - 28), height: 18)
        banner.orderFrontRegardless()
      }
      self.timer = Timer.scheduledTimer(
        withTimeInterval: Double(idleMs) / 1000.0, repeats: false
      ) { [weak self] _ in
        self?.hideOnMain()
      }
    }
    return ["ok": true, "enabled": true]
  }

  private func ensurePanelsOnMain() {
    if edgePanels.count == 4 && bannerPanel != nil && bannerLabel != nil { return }
    edgePanels.forEach { $0.orderOut(nil) }
    edgePanels.removeAll()
    bannerPanel?.orderOut(nil)
    for _ in 0..<4 {
      edgePanels.append(makePanel(color: .systemBlue))
    }
    let banner = makePanel(color: NSColor(white: 0.12, alpha: 0.95))
    let text = NSTextField(labelWithString: "")
    text.font = .systemFont(ofSize: 13, weight: .medium)
    text.textColor = .white
    text.lineBreakMode = .byTruncatingTail
    banner.contentView?.addSubview(text)
    bannerPanel = banner
    bannerLabel = text
  }

  private func makePanel(color: NSColor) -> NSPanel {
    let panel = NSPanel(
      contentRect: NSRect(x: 0, y: 0, width: 10, height: 10),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    panel.level = .statusBar
    panel.backgroundColor = color
    panel.isOpaque = false
    panel.ignoresMouseEvents = true
    panel.hidesOnDeactivate = false
    panel.hasShadow = false
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    panel.sharingType = allowCapture ? .readOnly : .none
    return panel
  }

  func hideOnMain() {
    timer?.invalidate()
    timer = nil
    edgePanels.forEach { $0.orderOut(nil) }
    bannerPanel?.orderOut(nil)
  }

  func hide() -> Object {
    onMainSync { self.hideOnMain() }
    return ["ok": true, "enabled": enabled]
  }
}
