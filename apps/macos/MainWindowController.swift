import AppKit
import UserNotifications
import WebKit

final class MainWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler {
    let window: NSWindow
    let webView: WKWebView
    private let supervisor: DaemonSupervisor
    private let onStatusUpdate: (Int, Int, Int) -> Void
    private let openExternalURL: (URL) -> Void
    private let navigationPolicy: ShellNavigationPolicy
    private var requestedMinimum: NSSize
    private var didAttemptTokenAuth = false
    private(set) var isShowingErrorPage = false
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]
    static let webTopBarHeight: CGFloat = 44

    init(
        supervisor: DaemonSupervisor,
        onStatusUpdate: @escaping (Int, Int, Int) -> Void,
        openExternalURL: @escaping (URL) -> Void = { NSWorkspace.shared.open($0) }
    ) {
        self.requestedMinimum = NSSize(width: supervisor.contract.windowMinWidth, height: supervisor.contract.windowMinHeight)
        self.supervisor = supervisor
        self.onStatusUpdate = onStatusUpdate
        self.openExternalURL = openExternalURL
        self.navigationPolicy = ShellNavigationPolicy(daemonPort: supervisor.port)

        let contentController = WKUserContentController()
        let scriptSource = """
        (function() {
          document.documentElement.dataset.desktopShell = "macos";
          document.documentElement.dataset.macosApp = "true";

          new MutationObserver(function() {
            window.webkit.messageHandlers.windowTheme.postMessage(document.documentElement.dataset.uiTheme);
          }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-ui-theme"] });

          var origFocus = window.focus ? window.focus.bind(window) : function() {};
          window.focus = function() {
            origFocus();
            if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.activateWindow) {
              window.webkit.messageHandlers.activateWindow.postMessage({});
            }
          };

          var reportedUnauth = false;
          function checkUnauthenticated() {
            if (reportedUnauth) return;
            if (document.querySelector('[data-testid="unauthenticated"]')) {
              reportedUnauth = true;
              if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.authNeeded) {
                window.webkit.messageHandlers.authNeeded.postMessage({});
              }
            }
          }
          var observer = new MutationObserver(checkUnauthenticated);
          observer.observe(document.documentElement, { childList: true, subtree: true });
          window.addEventListener("DOMContentLoaded", checkUnauthenticated);

          var callbacks = {};
          var seq = 0;
          window.__agentHubNotificationClicked = function(id) {
            var fn = callbacks[id];
            if (typeof fn === "function") fn();
          };
          function NativeNotification(title, options) {
            var opts = options || {};
            var id = String(++seq);
            var self = this;
            this.title = String(title || "");
            this.body = String(opts.body || "");
            this.tag = String(opts.tag || id);
            this.onclick = null;
            this.close = function() { delete callbacks[id]; };
            callbacks[id] = function() {
              if (typeof self.onclick === "function") self.onclick();
            };
            if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.sendNotification) {
              window.webkit.messageHandlers.sendNotification.postMessage({
                id: id,
                title: this.title,
                body: this.body,
                tag: this.tag
              });
            }
          }
          NativeNotification.permission = "granted";
          NativeNotification.requestPermission = function(cb) {
            if (typeof cb === "function") cb("granted");
            return Promise.resolve("granted");
          };
          window.Notification = NativeNotification;
        })();
        """
        let userScript = WKUserScript(source: scriptSource, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        contentController.addUserScript(userScript)

        let config = WKWebViewConfiguration()
        config.userContentController = contentController
        config.websiteDataStore = .default()

        self.webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1200, height: 800), configuration: config)

        let styleMask: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
        self.window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
            styleMask: styleMask,
            backing: .buffered,
            defer: false
        )

        super.init()

        contentController.add(self, name: "hubStatus")
        contentController.add(self, name: "windowMinSize")
        contentController.add(self, name: "windowDrag")
        contentController.add(self, name: "authNeeded")
        contentController.add(self, name: "sendNotification")
        contentController.add(self, name: "activateWindow")
        contentController.add(self, name: "windowTheme")

        window.title = "Bellwood"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isMovableByWindowBackground = false
        window.backgroundColor = .windowBackgroundColor
        window.delegate = self
        window.contentView = webView
        if !window.setFrameUsingName("AgentHubMainWindow") {
            window.center()
        }
        applyWindowMinimum(animate: false)
        window.setFrameAutosaveName("AgentHubMainWindow")

        webView.navigationDelegate = self
        webView.uiDelegate = self
        centerTrafficLights()
    }

    func showWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        centerTrafficLights()
    }

    /// The y origin, in the title bar view's own coordinates, that centers a button of this height on the page's top bar.
    static func trafficLightOriginY(barHeight: CGFloat, barIsFlipped: Bool, buttonHeight: CGFloat) -> CGFloat {
        let fromTop = (webTopBarHeight - buttonHeight) / 2
        return barIsFlipped ? fromTop : barHeight - fromTop - buttonHeight
    }

    // AppKit puts the traffic lights back at their default height whenever it lays out the title bar, so this runs again
    // after every resize and full-screen change.
    func centerTrafficLights() {
        for type in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
            guard let button = window.standardWindowButton(type), let bar = button.superview else { continue }
            let y = Self.trafficLightOriginY(barHeight: bar.bounds.height, barIsFlipped: bar.isFlipped, buttonHeight: button.frame.height)
            if button.frame.origin.y != y {
                button.setFrameOrigin(NSPoint(x: button.frame.origin.x, y: y))
            }
        }
    }

    static func resolveWindowMinSize(_ body: Any, contract: DesktopContract) -> NSSize? {
        guard let values = body as? [String: Any] else { return nil }
        func dimension(_ key: String, _ bounds: DesktopContract.DimensionBounds) -> CGFloat? {
            guard let number = values[key] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                  number.doubleValue.isFinite, number.doubleValue > 0 else { return nil }
            return min(CGFloat(bounds.max), max(CGFloat(bounds.min), CGFloat(number.doubleValue.rounded())))
        }
        guard let width = dimension("width", contract.windowMinWidthBounds),
              let height = dimension("height", contract.windowMinHeightBounds) else { return nil }
        return NSSize(width: width, height: height)
    }

    static func expandedWindowFrame(_ frame: NSRect, minimum: NSSize, visible: NSRect?) -> NSRect {
        guard frame.width < minimum.width || frame.height < minimum.height else { return frame }
        var expanded = NSRect(x: frame.minX, y: frame.maxY - max(frame.height, minimum.height),
                              width: max(frame.width, minimum.width), height: max(frame.height, minimum.height))
        if let visible {
            expanded.origin.x = max(visible.minX, min(expanded.minX, visible.maxX - expanded.width))
            expanded.origin.y = max(visible.minY, min(expanded.minY, visible.maxY - expanded.height))
        }
        return expanded
    }

    private func applyWindowMinimum(animate: Bool) {
        let visible = (window.screen ?? NSScreen.main)?.visibleFrame
        let minimum = NSSize(width: min(requestedMinimum.width, visible?.width ?? requestedMinimum.width),
                             height: min(requestedMinimum.height, visible?.height ?? requestedMinimum.height))
        let frame = Self.expandedWindowFrame(window.frame, minimum: minimum, visible: visible)
        if frame != window.frame { window.setFrame(frame, display: true, animate: animate) }
        window.minSize = minimum
    }

    func windowDidChangeScreen(_ notification: Notification) {
        applyWindowMinimum(animate: false)
    }

    func windowDidResize(_ notification: Notification) {
        centerTrafficLights()
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        centerTrafficLights()
    }

    func reload() {
        didAttemptTokenAuth = false
        loadHub()
    }

    func loadHub() {
        isShowingErrorPage = false
        supervisor.probeIdentity { [weak self] probeResult in
            guard let self = self else { return }
            switch probeResult {
            case .conflict(let reason):
                DispatchQueue.main.async {
                    self.showStartupError(reason)
                }
            case .unreachable:
                DispatchQueue.main.async {
                    self.showStartupError("The daemon isn't ready (no response on port \(self.supervisor.port))")
                }
            case .verified:
                DispatchQueue.main.async { [self] in
                    let cookieName = self.supervisor.cookieName
                    self.webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] cookies in
                        guard let self = self else { return }
                        let hasSessionCookie = cookies.contains { cookie in
                            cookie.name == cookieName && (cookie.domain == "127.0.0.1" || cookie.domain == "localhost")
                        }
                        DispatchQueue.main.async {
                            if hasSessionCookie {
                                self.webView.load(URLRequest(url: self.supervisor.baseURL))
                            } else {
                                self.authenticateWithUiToken()
                            }
                        }
                    }
                }
            }
        }
    }

    private func authenticateWithUiToken() {
        guard !didAttemptTokenAuth else {
            webView.load(URLRequest(url: supervisor.baseURL))
            return
        }
        didAttemptTokenAuth = true
        supervisor.exchangeUiTokenForCookies { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .failure(let error):
                self.showStartupError(error.localizedDescription)
            case .success(let cookies):
                guard !cookies.isEmpty else {
                    self.webView.load(URLRequest(url: self.supervisor.baseURL))
                    return
                }
                let cookieStore = self.webView.configuration.websiteDataStore.httpCookieStore
                let group = DispatchGroup()
                for cookie in cookies {
                    group.enter()
                    cookieStore.setCookie(cookie) {
                        group.leave()
                    }
                }
                group.notify(queue: .main) { [weak self] in
                    guard let self = self else { return }
                    self.webView.load(URLRequest(url: self.supervisor.baseURL))
                }
            }
        }
    }

    func showStartupError(_ message: String) {
        isShowingErrorPage = true
        let escaped = message
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        let html = """
        <!doctype html>
        <html lang="zh-CN">
        <head>
        <meta charset="utf-8">
        <style>
          body { margin: 0; height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; font: 15px/1.6 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif; color-scheme: light dark; color: CanvasText; background: Canvas; padding: 24px; box-sizing: border-box; text-align: center; }
          p { margin: 0; max-width: 520px; }
          .muted { font-size: 13.5px; color: #71717a; word-break: break-all; }
        </style>
        </head>
        <body>
          <p>\(escaped)</p>
          <p class="muted">Log file: \(supervisor.logFilePath)</p>
        </body>
        </html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    func handleNotificationClicked(id: String) {
        showWindow()
        let safeId = id.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        webView.evaluateJavaScript("window.__agentHubNotificationClicked && window.__agentHubNotificationClicked(\"\(safeId)\");", completionHandler: nil)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        switch message.name {
        case "hubStatus":
            guard let body = message.body as? [String: Any] else { return }
            let runningWorkers = body["runningWorkers"] as? Int ?? 0
            let askingCount = body["askingCount"] as? Int ?? 0
            let waitingCount = body["waitingCount"] as? Int ?? 0
            onStatusUpdate(runningWorkers, askingCount, waitingCount)

        case "windowTheme":
            guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url,
                  url.scheme == "http", navigationPolicy.decide(url, target: .mainFrame) == .allow,
                  let theme = message.body as? String, ["light", "dark"].contains(theme) else { return }
            let color = NSColor(srgbRed: 33 / 255, green: 33 / 255, blue: 33 / 255, alpha: 1)
            window.backgroundColor = theme == "dark" ? color : .white
            webView.underPageBackgroundColor = window.backgroundColor

        case "windowMinSize":
            guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url,
                  url.scheme == "http", navigationPolicy.decide(url, target: .mainFrame) == .allow,
                  let size = Self.resolveWindowMinSize(message.body, contract: supervisor.contract) else { return }
            requestedMinimum = size
            applyWindowMinimum(animate: window.isVisible)

        case "windowDrag":
            let body = message.body as? [String: Any]
            let doubleClick = body?["doubleClick"] as? Bool ?? false
            if doubleClick {
                window.performZoom(nil)
            } else if let event = NSApp.currentEvent {
                window.performDrag(with: event)
            }

        case "authNeeded":
            if !didAttemptTokenAuth {
                authenticateWithUiToken()
            }

        case "activateWindow":
            showWindow()

        case "sendNotification":
            guard let body = message.body as? [String: Any] else { return }
            let id = body["id"] as? String ?? UUID().uuidString
            let title = body["title"] as? String ?? "Bellwood"
            let text = body["body"] as? String ?? ""
            let tag = body["tag"] as? String ?? id
            postNativeNotification(id: id, title: title, body: text, tag: tag)

        default:
            break
        }
    }

    private func postNativeNotification(id: String, title: String, body: String, tag: String) {
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            guard granted else { return }
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            content.sound = .default
            content.userInfo = ["notificationId": id]
            let request = UNNotificationRequest(identifier: tag, content: content, trigger: nil)
            center.add(request, withCompletionHandler: nil)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.evaluateJavaScript("Boolean(document.querySelector('[data-testid=\"unauthenticated\"]'))") { [weak self] result, _ in
            guard let self = self else { return }
            if let unauth = result as? Bool, unauth, !self.didAttemptTokenAuth {
                self.authenticateWithUiToken()
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        preferences: WKWebpagePreferences,
        decisionHandler: @escaping (WKNavigationActionPolicy, WKWebpagePreferences) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download, preferences)
            return
        }
        let target: ShellNavigationTarget
        if let frame = navigationAction.targetFrame {
            target = frame.isMainFrame ? .mainFrame : .subframe(linkActivated: navigationAction.navigationType == .linkActivated)
        } else {
            target = .newWindow
        }
        decisionHandler(route(navigationAction.request.url, as: target), preferences)
    }

    private func route(_ url: URL?, as target: ShellNavigationTarget) -> WKNavigationActionPolicy {
        switch navigationPolicy.decide(url, target: target) {
        case .allow:
            return .allow
        case .openExternally:
            if let url = url { openExternalURL(url) }
            return .cancel
        case .cancel:
            return .cancel
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download)
            return
        }
        if let http = navigationResponse.response as? HTTPURLResponse,
           let disposition = http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased(),
           disposition.contains("attachment") {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        _ = route(navigationAction.request.url, as: .newWindow)
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let fm = FileManager.default
        let downloadsDir = fm.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: (NSHomeDirectory() as NSString).appendingPathComponent("Downloads"))
        let destination = uniqueDownloadURL(in: downloadsDir, filename: suggestedFilename)
        downloadDestinations[ObjectIdentifier(download)] = destination
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let dest = downloadDestinations.removeValue(forKey: ObjectIdentifier(download)) {
            NSWorkspace.shared.activateFileViewerSelecting([dest])
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
    }

    private func uniqueDownloadURL(in directory: URL, filename: String) -> URL {
        let fm = FileManager.default
        let safeName = filename.isEmpty ? "download" : filename
        let initial = directory.appendingPathComponent(safeName)
        if !fm.fileExists(atPath: initial.path) {
            return initial
        }
        let ext = (safeName as NSString).pathExtension
        let base = (safeName as NSString).deletingPathExtension
        var index = 1
        while true {
            let candidateName = ext.isEmpty ? "\(base) (\(index))" : "\(base) (\(index)).\(ext)"
            let candidate = directory.appendingPathComponent(candidateName)
            if !fm.fileExists(atPath: candidate.path) {
                return candidate
            }
            index += 1
        }
    }
}
