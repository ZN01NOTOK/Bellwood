import AppKit
import WebKit

@main
@MainActor
final class HoverProbe: NSObject, WKNavigationDelegate {
    private let simulate = NSSelectorFromString("_simulateMouseMove:")
    private var eventNumber = 0

    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let frame = NSRect(x: 0, y: 0, width: 960, height: 560)
        let mask: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
        let window = NSWindow(contentRect: frame, styleMask: mask, backing: .buffered, defer: false)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: frame, configuration: configuration)
        let probe = HoverProbe()
        webView.navigationDelegate = probe
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.contentView = webView
        window.acceptsMouseMovedEvents = true
        window.makeKeyAndOrderFront(nil)
        let page = URL(fileURLWithPath: CommandLine.arguments[1])
        _ = webView.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        // WKWebView holds its navigation delegate weakly.
        withExtendedLifetime((window, probe)) { app.run() }
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        print("hover loaded key", view.window?.isKeyWindow == true, "simulate", view.responds(to: simulate))
        fflush(stdout)
        Task { @MainActor in
            do {
                for input in [false, true] {
                    if input && !view.responds(to: simulate) {
                        print("synthetic unavailable")
                        break
                    }
                    for fraction in [false, true] {
                        let cases = input ? ["original", "tile"] : ["still", "forced", "layer"]
                        for mode in cases {
                            for edge in [false, true] where input || !edge {
                                let result = try await trial(view, input, fraction, mode, edge)
                                print(input ? "synthetic" : "paint", fraction ? "110%" : "100%", mode,
                                      edge ? "edge" : "center", result)
                                fflush(stdout)
                            }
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

    func trial(_ view: WKWebView, _ input: Bool, _ fraction: Bool, _ mode: String, _ edge: Bool) async throws -> String {
        func js(_ body: String, _ args: [String: Any] = [:]) async throws -> Any? {
            try await view.callAsyncJavaScript(body, arguments: args, in: nil, contentWorld: .page)
        }
        func move(_ x: Double, _ y: Double) {
            eventNumber += 1
            let point = NSPoint(x: x, y: view.isFlipped ? y : view.bounds.height - y)
            let location = view.convert(point, to: nil)
            guard let event = NSEvent.mouseEvent(with: .mouseMoved, location: location, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: view.window!.windowNumber,
                context: nil, eventNumber: eventNumber, clickCount: 0, pressure: 0) else { return }
            _ = view.perform(simulate, with: event)
        }
        let config = WKSnapshotConfiguration()
        config.rect = CGRect(x: 0, y: 0, width: 320, height: 300)
        func capture() async throws -> Bool {
            let image = try? await view.takeSnapshot(configuration: config)
            let png = image?.tiffRepresentation.flatMap { NSBitmapImageRep(data: $0) }?
                .representation(using: .png, properties: [:])
            return try await js("return capture(png)", ["png": png?.base64EncodedString() ?? ""]) as? Bool ?? false
        }

        if input { move(600, 400) }
        let args: [String: Any] = ["fraction": fraction, "mode": mode, "edge": edge]
        let base = try await js("return prepare(fraction, mode, edge)", args) as! [Double]
        if input { move(base[0], base[1]) }
        let target = try await js("return settle()") as! [Double]
        _ = try await capture()
        _ = try await js("begin()")
        if input { move(target[0], target[1]) }
        for _ in 0..<90 {
            if try await capture() { break }
        }
        return try await js("return finish()") as! String
    }
}
