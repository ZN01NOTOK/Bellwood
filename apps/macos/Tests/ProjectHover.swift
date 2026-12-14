import AppKit
import WebKit

@main
@MainActor
final class HoverProbe: NSObject, WKNavigationDelegate {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let frame = NSRect(x: 0, y: 0, width: 960, height: 560)
        let window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: frame, configuration: configuration)
        let probe = HoverProbe()
        webView.navigationDelegate = probe
        window.contentView = webView
        window.acceptsMouseMovedEvents = true
        window.orderFrontRegardless()
        let page = URL(fileURLWithPath: CommandLine.arguments[1])
        _ = webView.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        // WKWebView holds its navigation delegate weakly.
        withExtendedLifetime((window, probe)) { app.run() }
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        print("hover loaded", view.window?.isVisible == true, view.window?.acceptsMouseMovedEvents == true)
        fflush(stdout)
        Task { @MainActor in
            do {
                for fraction in [false, true] {
                    for mode in ["still", "original", "tile", "layer"] {
                        for edge in [false, true] where !edge || mode != "still" {
                            print(fraction ? "110%" : "100%", mode, edge ? "edge" : "center",
                                  try await trial(view, fraction, mode, edge))
                            fflush(stdout)
                        }
                    }
                }
                print("hover complete")
                exit(0)
            } catch {
                print("hover probe error", (error as NSError).code)
                exit(1)
            }
        }
    }

    func trial(_ view: WKWebView, _ fraction: Bool, _ mode: String, _ edge: Bool) async throws -> String {
        func js(_ body: String, _ args: [String: Any] = [:]) async throws -> Any? {
            try await view.callAsyncJavaScript(body, arguments: args, in: nil, contentWorld: .page)
        }
        func move(_ x: Double, _ y: Double) {
            let point = NSPoint(x: x, y: view.isFlipped ? y : view.bounds.height - y)
            let location = view.convert(point, to: nil)
            guard let event = NSEvent.mouseEvent(with: .mouseMoved, location: location, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: view.window!.windowNumber,
                context: nil, eventNumber: 0, clickCount: 0, pressure: 0) else { return }
            // WebKit registers a tracking area observer to receive mouse moves.
            let selector = #selector(NSResponder.mouseMoved(with:))
            for area in view.trackingAreas where area.options.contains(.mouseMoved) {
                guard let owner = area.owner as? NSObject, owner.responds(to: selector) else { continue }
                _ = owner.perform(selector, with: event)
                return
            }
            view.mouseMoved(with: event)
        }
        let config = WKSnapshotConfiguration()
        config.rect = CGRect(x: 0, y: 0, width: 320, height: 300)
        func capture() async throws -> Bool {
            let image = try? await view.takeSnapshot(configuration: config)
            let png = image?.tiffRepresentation.flatMap { NSBitmapImageRep(data: $0) }?
                .representation(using: .png, properties: [:])
            return try await js("return capture(png)", ["png": png?.base64EncodedString() ?? ""]) as? Bool ?? false
        }

        move(600, 400)
        let args: [String: Any] = ["fraction": fraction, "mode": mode, "edge": edge]
        let base = try await js("return prepare(fraction, mode, edge)", args) as! [Double]
        move(base[0], base[1])
        let target = try await js("return settle()") as! [Double]
        _ = try await capture()
        _ = try await js("begin()")
        if mode != "still" { move(target[0], target[1]) }
        for _ in 0..<90 {
            if try await capture() { break }
        }
        return try await js("return finish()") as! String
    }
}
