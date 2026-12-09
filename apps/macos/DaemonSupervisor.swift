import CoreFoundation
import Darwin
import Foundation

struct DesktopContract: Codable, Equatable {
    let product: String
    let protocolVersion: Int
    struct DimensionBounds: Codable, Equatable {
        let min: Int
        let max: Int
    }
    let windowMinWidth: Int
    let windowMinHeight: Int
    let windowMinWidthBounds: DimensionBounds
    let windowMinHeightBounds: DimensionBounds
    let defaultPort: Int
    let statusPath: String
    let healthPath: String
    let shutdownTransport: String
    let shutdownPath: String
    let daemonEntryRelativePath: String
    let probeTimeoutMs: Int
    let pollIntervalMs: Int
    let startupBudgetMs: Int
    let stopGraceMs: Int
    let crashBackoffMs: [Int]
    let crashWindowMs: Int
    let maxCrashesInWindow: Int
    // Exit code for an idle-drained hot restart: respawn at once without counting a crash.
    let reloadExitCode: Int
    // The daemon only accepts hot restarts when this variable is set.
    let supervisedEnv: String
    let logRelativePath: String
    let logMaxBytes: Int
    let logRotatedFiles: Int
    let stderrTailMaxBytes: Int
    let stderrSummaryMaxLines: Int
    let menuReasonMaxChars: Int
    let menuActions: [String]

    var probeTimeoutSeconds: TimeInterval { Double(probeTimeoutMs) / 1000.0 }
    var pollIntervalSeconds: TimeInterval { Double(pollIntervalMs) / 1000.0 }
    var startupBudgetSeconds: TimeInterval { Double(startupBudgetMs) / 1000.0 }
    var stopGraceSeconds: TimeInterval { Double(stopGraceMs) / 1000.0 }
    var crashBackoffSeconds: [TimeInterval] { crashBackoffMs.map { Double($0) / 1000.0 } }
    var crashWindowSeconds: TimeInterval { Double(crashWindowMs) / 1000.0 }

    func backoffDelaySeconds(forCrashCount count: Int) -> TimeInterval {
        let series = crashBackoffSeconds
        guard !series.isEmpty else { return 1.0 }
        let idx = min(max(0, count - 1), series.count - 1)
        return series[idx]
    }

    static let shared: DesktopContract = load()

    static func load(
        from customURL: URL? = nil,
        bundle: Bundle = .main,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> DesktopContract {
        let fm = FileManager.default
        var candidates: [URL] = []

        if let customURL = customURL {
            candidates.append(customURL)
        }
        if let envPath = environment["AGENT_HUB_DESKTOP_CONTRACT"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envPath.isEmpty {
            candidates.append(URL(fileURLWithPath: (envPath as NSString).expandingTildeInPath))
        }
        if let bundledURL = bundle.url(forResource: "contract", withExtension: "json") {
            candidates.append(bundledURL)
        }
        if let repoDir = environment["AGENT_HUB_REPO_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !repoDir.isEmpty {
            let expanded = (repoDir as NSString).expandingTildeInPath
            candidates.append(URL(fileURLWithPath: (expanded as NSString).appendingPathComponent("apps/desktop/contract.json")))
        }
        let compileTimeContractURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("desktop/contract.json")
        candidates.append(compileTimeContractURL)

        for url in candidates where fm.fileExists(atPath: url.path) {
            if let data = try? Data(contentsOf: url),
               let decoded = try? JSONDecoder().decode(DesktopContract.self, from: data) {
                return decoded
            }
        }
        fatalError("Can't load the desktop contract contract.json (checked: \(candidates.map(\.path).joined(separator: ", ")))")
    }
}

enum SupervisorConfig {
    static var contract: DesktopContract { DesktopContract.shared }
    static var product: String { contract.product }
    static var protocolVersion: Int { contract.protocolVersion }
    static var defaultPort: Int { contract.defaultPort }
    static var statusPath: String { contract.statusPath }
    static var probeTimeoutSeconds: TimeInterval { contract.probeTimeoutSeconds }
    static var pollIntervalSeconds: TimeInterval { contract.pollIntervalSeconds }
    static var startupBudgetSeconds: TimeInterval { contract.startupBudgetSeconds }
    static var stopGraceSeconds: TimeInterval { contract.stopGraceSeconds }
    static var crashWindowSeconds: TimeInterval { contract.crashWindowSeconds }
    static var maxCrashCountInWindow: Int { contract.maxCrashesInWindow }
    static var stderrTailMaxBytes: Int { contract.stderrTailMaxBytes }
    static var stderrTailMaxLines: Int { contract.stderrSummaryMaxLines }
    static var menuReasonMaxChars: Int { contract.menuReasonMaxChars }
    static var logMaxBytes: Int { contract.logMaxBytes }
}

struct DaemonIdentity: Codable, Equatable {
    let product: String
    let protocolVersion: Int
    let instanceId: String
}

enum DaemonProbeResult: Equatable {
    case verified(DaemonIdentity)
    case conflict(String)
    case unreachable
}

enum DaemonOwnership: Equatable {
    case none
    case owned(pid: Int32, instanceId: String)
    case external(instanceId: String)

    var isExternal: Bool {
        if case .external = self { return true }
        return false
    }

    var isOwned: Bool {
        if case .owned = self { return true }
        return false
    }
}

struct DaemonCrashRecord: Equatable {
    let timestamp: Date
    let pid: Int32
    let exitDescription: String
    let stderrTailLines: [String]
    let menuSummaryReason: String

    var formattedTime: String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "HH:mm:ss"
        return formatter.string(from: timestamp)
    }

    var menuTitle: String {
        "Last crash \(formattedTime): \(menuSummaryReason)"
    }
}

enum DaemonSupervisorState: Equatable {
    case running
    case restarting(attempt: Int, maxAttempts: Int, delaySeconds: TimeInterval, lastCrash: DaemonCrashRecord)
    case failed(crashCount: Int, windowSeconds: TimeInterval, lastCrash: DaemonCrashRecord)
}

private final class ProcessStderrCollector {
    private let lock = NSLock()
    private var buffer = Data()
    private let maxBytes: Int
    private let writeLog: (Data) -> Void

    init(maxBytes: Int, writeLog: @escaping (Data) -> Void) {
        self.maxBytes = maxBytes
        self.writeLog = writeLog
    }

    func append(_ data: Data) {
        guard !data.isEmpty else { return }
        writeLog(data)
        lock.lock()
        buffer.append(data.suffix(maxBytes))
        if buffer.count > maxBytes {
            buffer.removeFirst(buffer.count - maxBytes)
        }
        lock.unlock()
    }

    func tailLines(maxLines: Int) -> [String] {
        lock.lock()
        let snapshot = buffer
        lock.unlock()
        guard !snapshot.isEmpty else { return [] }
        let text = String(decoding: snapshot, as: UTF8.self)
        let lines = text
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if lines.count <= maxLines {
            return lines
        }
        return Array(lines.suffix(maxLines))
    }
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum DaemonRuntimeMode: String, Equatable {
    case source
    case bundled
}

struct DaemonRuntimeLocation: Equatable {
    let mode: DaemonRuntimeMode
    let daemonRoot: String
    let nodePath: String
}

struct DaemonRuntimeLocateError: Error, Equatable {
    let code: Int
    let message: String
}

enum DaemonRuntimeLocator {
    static let runtimeModeInfoKey = "AgentHubRuntimeMode"
    static let bundledRuntimeDirName = "runtime"
    static let bundledDaemonRelativePath = "daemon"
    static let bundledNodeRelativePath = "node/bin/node"

    struct Inputs {
        var environment: [String: String]
        var infoValue: (String) -> Any?
        var defaultsValue: (String) -> String?
        var resourcePath: String?
        var homeDir: String
        var fileExists: (String) -> Bool
        var isExecutable: (String) -> Bool
        var listDirectory: (String) -> [String]

        static var live: Inputs {
            let fm = FileManager.default
            return Inputs(
                environment: ProcessInfo.processInfo.environment,
                infoValue: { Bundle.main.object(forInfoDictionaryKey: $0) },
                defaultsValue: { UserDefaults.standard.string(forKey: $0) },
                resourcePath: Bundle.main.resourcePath,
                homeDir: NSHomeDirectory(),
                fileExists: { fm.fileExists(atPath: $0) },
                isExecutable: { fm.isExecutableFile(atPath: $0) },
                listDirectory: { (try? fm.contentsOfDirectory(atPath: $0)) ?? [] }
            )
        }
    }

    static func mode(_ inputs: Inputs) -> DaemonRuntimeMode {
        let raw = (inputs.infoValue(runtimeModeInfoKey) as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.flatMap(DaemonRuntimeMode.init(rawValue:)) ?? .source
    }

    static func bundledRuntimeDir(_ inputs: Inputs) -> String? {
        inputs.resourcePath.map { ($0 as NSString).appendingPathComponent(bundledRuntimeDirName) }
    }

    static func resolve(_ inputs: Inputs = .live) -> Result<DaemonRuntimeLocation, DaemonRuntimeLocateError> {
        let runtimeMode = mode(inputs)
        guard let daemonRoot = resolveDaemonRoot(inputs, mode: runtimeMode) else {
            return .failure(DaemonRuntimeLocateError(
                code: 1,
                message: runtimeMode == .bundled
                    ? "The Bellwood runtime in this package is incomplete. Download and reinstall Bellwood"
                    : "Can't find the Bellwood repo (check AGENT_HUB_REPO_DIR or rerun pnpm app:mac)"
            ))
        }
        guard let nodePath = resolveNodePath(inputs, mode: runtimeMode) else {
            return .failure(DaemonRuntimeLocateError(
                code: 2,
                message: runtimeMode == .bundled
                    ? "Node.js is missing from this package. Download and reinstall Bellwood"
                    : "Can't find Node.js (Node 24+ required, check AGENT_HUB_NODE)"
            ))
        }
        return .success(DaemonRuntimeLocation(mode: runtimeMode, daemonRoot: daemonRoot, nodePath: nodePath))
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        return (trimmed as NSString).expandingTildeInPath
    }

    private static func resolveDaemonRoot(_ inputs: Inputs, mode: DaemonRuntimeMode) -> String? {
        var candidates: [String] = []
        if let envDir = nonEmpty(inputs.environment["AGENT_HUB_REPO_DIR"]) {
            candidates.append(envDir)
        }
        switch mode {
        case .bundled:
            if let runtimeDir = bundledRuntimeDir(inputs) {
                candidates.append((runtimeDir as NSString).appendingPathComponent(bundledDaemonRelativePath))
            }
        case .source:
            if let defaultsDir = nonEmpty(inputs.defaultsValue("AgentHubRepoDir")) {
                candidates.append(defaultsDir)
            }
            if let plistDir = nonEmpty(inputs.infoValue("AgentHubRepoDir") as? String) {
                candidates.append(plistDir)
            }
        }
        return candidates.first { inputs.fileExists(($0 as NSString).appendingPathComponent("src/daemon/main.ts")) }
    }

    private static func resolveNodePath(_ inputs: Inputs, mode: DaemonRuntimeMode) -> String? {
        var candidates: [String] = []
        if let envNode = nonEmpty(inputs.environment["AGENT_HUB_NODE"]) {
            candidates.append(envNode)
        }
        switch mode {
        case .bundled:
            if let runtimeDir = bundledRuntimeDir(inputs) {
                candidates.append((runtimeDir as NSString).appendingPathComponent(bundledNodeRelativePath))
            }
        case .source:
            let home = inputs.homeDir as NSString
            if let plistNode = nonEmpty(inputs.infoValue("AgentHubNodePath") as? String) {
                candidates.append(plistNode)
            }
            candidates.append(home.appendingPathComponent(".local/share/mise/shims/node"))
            candidates.append(home.appendingPathComponent(".local/share/mise/installs/node/24/bin/node"))
            let miseNodeRoot = home.appendingPathComponent(".local/share/mise/installs/node")
            for v in inputs.listDirectory(miseNodeRoot).sorted().reversed() where v.hasPrefix("24") {
                candidates.append((miseNodeRoot as NSString).appendingPathComponent("\(v)/bin/node"))
            }
            candidates.append("/opt/homebrew/bin/node")
            candidates.append("/usr/local/bin/node")
        }
        return candidates.first(where: inputs.isExecutable)
    }
}

final class DaemonSupervisor {
    private static let maxTrackedIntentionalPids = 64

    let contract: DesktopContract
    let homeDir: String
    let port: Int

    var onStateChange: ((DaemonSupervisorState, DaemonCrashRecord?) -> Void)?
    var onOwnershipChange: ((DaemonOwnership) -> Void)?
    var onConflictChange: ((String?) -> Void)?

    private let httpSession: URLSession
    private var signalTokens: [ObjectIdentifier: audit_token_t] = [:]
    private var spawnedProcess: Process?
    private var ownedInstanceId: String?
    private var ownership: DaemonOwnership = .none
    private var conflictReason: String?
    private var intentionalStopPids: Set<Int32> = []
    private var isShuttingDown = false
    private var recentCrashTimestamps: [Date] = []
    private var recentReloadTimestamps: [Date] = []
    private var lastCrashRecord: DaemonCrashRecord?
    private var state: DaemonSupervisorState = .running
    private var pendingRestartWorkItem: DispatchWorkItem?
    private var restartGeneration = UUID()
    // Blocks backoff and startup paths from spawning until the old process exits, so they never race for the port.
    private var isRestarting = false
    private var stoppingProcess: Process?
    private var stopCompletions: [() -> Void] = []
    private let logLock = NSLock()
    private let lock = NSLock()

    init(
        contract: DesktopContract = DesktopContract.shared,
        homeDir: String? = nil,
        port: Int? = nil
    ) {
        self.contract = contract
        let env = ProcessInfo.processInfo.environment

        if let explicitHome = homeDir?.trimmingCharacters(in: .whitespacesAndNewlines), !explicitHome.isEmpty {
            self.homeDir = (explicitHome as NSString).expandingTildeInPath
        } else if let customHome = env["AGENT_HUB_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines), !customHome.isEmpty {
            self.homeDir = (customHome as NSString).expandingTildeInPath
        } else {
            self.homeDir = (NSHomeDirectory() as NSString).appendingPathComponent(".agent-hub")
        }

        if let explicitPort = port, explicitPort > 0 {
            self.port = explicitPort
        } else if let envPortStr = env["AGENT_HUB_PORT"], let envPort = Int(envPortStr), envPort > 0 {
            self.port = envPort
        } else {
            let defaultsPort = UserDefaults.standard.integer(forKey: "AgentHubPort")
            self.port = defaultsPort > 0 ? defaultsPort : contract.defaultPort
        }

        let sessionConfig = URLSessionConfiguration.ephemeral
        sessionConfig.requestCachePolicy = .reloadIgnoringLocalCacheData
        sessionConfig.urlCache = nil
        sessionConfig.httpCookieStorage = nil
        sessionConfig.httpShouldSetCookies = false
        sessionConfig.timeoutIntervalForRequest = max(contract.probeTimeoutSeconds, 2.0)
        sessionConfig.timeoutIntervalForResource = 5.0
        self.httpSession = URLSession(configuration: sessionConfig, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }

    deinit {
        httpSession.invalidateAndCancel()
    }

    var baseURL: URL { URL(string: "http://127.0.0.1:\(port)")! }

    var probeURL: URL {
        let path = contract.statusPath.hasPrefix("/") ? contract.statusPath : "/\(contract.statusPath)"
        return URL(string: "http://127.0.0.1:\(port)\(path)")!
    }

    var authURL: URL { URL(string: "http://127.0.0.1:\(port)/auth")! }

    var cookieName: String { "agent_hub_ui_\(port)" }

    var uiTokenPath: String { (homeDir as NSString).appendingPathComponent("state/ui-token") }

    var logFilePath: String { (homeDir as NSString).appendingPathComponent(contract.logRelativePath) }

    var currentPid: Int32? {
        lock.lock()
        defer { lock.unlock() }
        guard let proc = spawnedProcess ?? stoppingProcess, proc.isRunning else { return nil }
        return proc.processIdentifier
    }

    var currentOwnership: DaemonOwnership {
        lock.lock()
        defer { lock.unlock() }
        return ownership
    }

    var isExternallyManaged: Bool {
        currentOwnership.isExternal
    }

    var currentConflictReason: String? {
        lock.lock()
        defer { lock.unlock() }
        return conflictReason
    }

    var currentState: DaemonSupervisorState {
        lock.lock()
        defer { lock.unlock() }
        return state
    }

    var currentLastCrash: DaemonCrashRecord? {
        lock.lock()
        defer { lock.unlock() }
        return lastCrashRecord
    }

    var recentCrashCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return recentCrashTimestamps.count
    }

    func readUiToken() -> String? {
        guard let data = FileManager.default.contents(atPath: uiTokenPath),
              let raw = String(data: data, encoding: .utf8) else {
            return nil
        }
        let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return token.isEmpty ? nil : token
    }

    func probeIdentity(completion: @escaping (DaemonProbeResult) -> Void) {
        var request = URLRequest(url: probeURL)
        request.httpMethod = "GET"
        request.timeoutInterval = contract.probeTimeoutSeconds
        request.cachePolicy = .reloadIgnoringLocalCacheData

        let task = httpSession.dataTask(with: request) { [contract, port] data, response, error in
            if error != nil || response == nil {
                completion(.unreachable)
                return
            }
            completion(Self.parseProbeResponse(data: data, response: response, contract: contract, port: port))
        }
        task.resume()
    }

    func probe(completion: @escaping (Bool) -> Void) {
        probeIdentity { result in
            if case .verified = result {
                completion(true)
            } else {
                completion(false)
            }
        }
    }

    func exchangeUiTokenForCookies(completion: @escaping (Result<[HTTPCookie], Error>) -> Void) {
        probeIdentity { [weak self] probeResult in
            guard let self = self else { return }
            switch probeResult {
            case .conflict(let reason):
                self.recordConflict(reason)
                let err = Self.makeError(code: 5, message: reason)
                DispatchQueue.main.async { completion(.failure(err)) }

            case .unreachable:
                let err = Self.makeError(code: 6, message: "The daemon isn't ready (no response on port \(self.port))")
                DispatchQueue.main.async { completion(.failure(err)) }

            case .verified:
                self.clearConflict()
                guard let token = self.readUiToken() else {
                    DispatchQueue.main.async { completion(.success([])) }
                    return
                }
                let targetAuthURL = self.authURL
                var req = URLRequest(url: targetAuthURL)
                req.httpMethod = "POST"
                req.timeoutInterval = max(self.contract.probeTimeoutSeconds, 2.0)
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
                req.setValue(self.baseURL.absoluteString, forHTTPHeaderField: "Origin")
                req.httpBody = try? JSONSerialization.data(withJSONObject: ["token": token], options: [])

                let task = self.httpSession.dataTask(with: req) { _, response, error in
                    if let error = error {
                        DispatchQueue.main.async { completion(.failure(error)) }
                        return
                    }
                    guard let http = response as? HTTPURLResponse else {
                        DispatchQueue.main.async { completion(.success([])) }
                        return
                    }
                    guard (200..<300).contains(http.statusCode),
                          let setCookie = http.value(forHTTPHeaderField: "Set-Cookie"),
                          !setCookie.isEmpty else {
                        DispatchQueue.main.async { completion(.success([])) }
                        return
                    }
                    let cookies = HTTPCookie.cookies(
                        withResponseHeaderFields: ["Set-Cookie": setCookie],
                        for: targetAuthURL
                    )
                    DispatchQueue.main.async { completion(.success(cookies)) }
                }
                task.resume()
            }
        }
    }

    func ensureRunning(completion: @escaping (Result<Void, Error>) -> Void) {
        probeIdentity { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .verified(let identity):
                let nextOwnership: DaemonOwnership
                self.lock.lock()
                if self.isShuttingDown || self.isRestarting {
                    self.lock.unlock()
                    DispatchQueue.main.async { completion(.failure(Self.makeError(code: 7, message: "The daemon is stopping."))) }
                    return
                }
                if let proc = self.spawnedProcess, proc.isRunning,
                   self.ownedInstanceId == nil || self.ownedInstanceId == identity.instanceId {
                    self.ownedInstanceId = identity.instanceId
                    nextOwnership = .owned(pid: proc.processIdentifier, instanceId: identity.instanceId)
                } else {
                    nextOwnership = .external(instanceId: identity.instanceId)
                }
                self.ownership = nextOwnership
                self.conflictReason = nil
                self.lock.unlock()

                self.notifyConflictChange(nil)
                self.notifyOwnershipChange(nextOwnership)
                self.updateState(.running)
                DispatchQueue.main.async {
                    completion(.success(()))
                }

            case .conflict(let reason):
                self.recordConflict(reason)
                let err = Self.makeError(code: 5, message: reason)
                DispatchQueue.main.async {
                    completion(.failure(err))
                }

            case .unreachable:
                self.startDaemon(completion: completion)
            }
        }
    }

    func restartDaemon(completion: @escaping (Result<Void, Error>) -> Void) {
        lock.lock()
        if isRestarting || isShuttingDown || stoppingProcess != nil {
            lock.unlock()
            DispatchQueue.main.async { completion(.failure(Self.makeError(code: 7, message: "The daemon is stopping. Try again shortly."))) }
            return
        }
        restartGeneration = UUID()
        pendingRestartWorkItem?.cancel()
        pendingRestartWorkItem = nil
        recentCrashTimestamps.removeAll()
        recentReloadTimestamps.removeAll()
        let proc = spawnedProcess
        let expectedInstanceId = ownedInstanceId
        guard let ownedProc = proc else {
            lock.unlock()
            ensureRunning(completion: completion)
            return
        }
        isRestarting = true
        stoppingProcess = ownedProc
        spawnedProcess = nil
        ownedInstanceId = nil
        ownership = .none
        markIntentionalStopLocked(ownedProc)
        lock.unlock()

        notifyOwnershipChange(.none)

        stopOwnedProcess(
            ownedProc,
            expectedInstanceId: expectedInstanceId,
            graceSeconds: contract.stopGraceSeconds
        ) { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            self.isRestarting = false
            self.stoppingProcess = nil
            let quitting = self.isShuttingDown
            let waiters = self.stopCompletions
            self.stopCompletions.removeAll()
            self.lock.unlock()
            waiters.forEach { $0() }
            if quitting {
                completion(.failure(Self.makeError(code: 7, message: "The app is quitting.")))
            } else {
                self.ensureRunning(completion: completion)
            }
        }
    }

    func stopOwned(completion: @escaping () -> Void) {
        lock.lock()
        isShuttingDown = true
        if stoppingProcess != nil {
            stopCompletions.append(completion)
            lock.unlock()
            return
        }
        restartGeneration = UUID()
        pendingRestartWorkItem?.cancel()
        pendingRestartWorkItem = nil
        let proc = spawnedProcess
        let expectedInstanceId = ownedInstanceId
        stoppingProcess = proc
        spawnedProcess = nil
        ownedInstanceId = nil
        ownership = .none
        if let proc = proc {
            markIntentionalStopLocked(proc)
        }
        lock.unlock()

        notifyOwnershipChange(.none)

        guard let ownedProc = proc else {
            DispatchQueue.main.async { completion() }
            return
        }
        stopOwnedProcess(
            ownedProc,
            expectedInstanceId: expectedInstanceId,
            graceSeconds: contract.stopGraceSeconds
        ) { [self] in
            lock.lock()
            stoppingProcess = nil
            let waiters = stopCompletions
            stopCompletions.removeAll()
            lock.unlock()
            completion()
            waiters.forEach { $0() }
        }
    }

    func stopIfOwned() {
        lock.lock()
        isShuttingDown = true
        restartGeneration = UUID()
        pendingRestartWorkItem?.cancel()
        pendingRestartWorkItem = nil
        let proc = spawnedProcess
        spawnedProcess = nil
        ownedInstanceId = nil
        ownership = .none
        if let proc = proc {
            markIntentionalStopLocked(proc)
        }
        lock.unlock()

        if let proc = proc, proc.isRunning {
            signalOwned(proc, SIGTERM)
        }
    }

    // The kernel checks the audit token's PID generation atomically with delivery; never fall back to kill(pid), Foundation may reap the child in between.
    private func signalOwned(_ process: Process, _ signal: Int32) {
        lock.lock()
        defer { lock.unlock() }
        guard process.isRunning, var token = signalTokens[ObjectIdentifier(process)] else { return }
        _ = proc_signal_with_audittoken(&token, signal)
    }

    private static func signalToken(for process: Process) -> audit_token_t? {
        var name: mach_port_name_t = 0
        guard task_name_for_pid(mach_task_self_, process.processIdentifier, &name) == KERN_SUCCESS else { return nil }
        defer { mach_port_deallocate(mach_task_self_, name) }
        var token = audit_token_t()
        var count = mach_msg_type_number_t(MemoryLayout<audit_token_t>.size / MemoryLayout<integer_t>.size)
        let result = withUnsafeMutablePointer(to: &token) { ptr in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(name, task_flavor_t(TASK_AUDIT_TOKEN), $0, &count)
            }
        }
        guard result == KERN_SUCCESS, process.isRunning else { return nil }
        return token
    }

    private func markIntentionalStopLocked(_ process: Process) {
        guard process.isRunning else { return }
        if intentionalStopPids.count >= Self.maxTrackedIntentionalPids {
            intentionalStopPids.removeAll()
        }
        intentionalStopPids.insert(process.processIdentifier)
    }

    private func stopOwnedProcess(
        _ process: Process,
        expectedInstanceId: String?,
        graceSeconds: TimeInterval,
        completion: @escaping () -> Void
    ) {
        if process.isRunning {
            signalOwned(process, SIGTERM)
        }
        let deadline = Date().addingTimeInterval(graceSeconds)
        waitForOwnedShutdown(
            process: process,
            expectedInstanceId: expectedInstanceId,
            deadline: deadline,
            completion: completion
        )
    }

    private func waitForOwnedShutdown(
        process: Process,
        expectedInstanceId: String?,
        deadline: Date,
        completion: @escaping () -> Void
    ) {
        if process.isRunning {
            if Date() >= deadline {
                if process.isRunning {
                    signalOwned(process, SIGKILL)
                }
                waitForReapAfterSigkill(
                    process: process,
                    completion: completion
                )
                return
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + contract.pollIntervalSeconds) { [weak self] in
                self?.waitForOwnedShutdown(
                    process: process,
                    expectedInstanceId: expectedInstanceId,
                    deadline: deadline,
                    completion: completion
                )
            }
            return
        }

        guard let expectedId = expectedInstanceId else {
            DispatchQueue.main.async { completion() }
            return
        }
        probeIdentity { [weak self] probeResult in
            guard let self = self else {
                DispatchQueue.main.async { completion() }
                return
            }
            if case .verified(let identity) = probeResult,
               identity.instanceId == expectedId,
               Date() < deadline {
                DispatchQueue.global().asyncAfter(deadline: .now() + self.contract.pollIntervalSeconds) { [weak self] in
                    self?.waitForOwnedShutdown(
                        process: process,
                        expectedInstanceId: expectedInstanceId,
                        deadline: deadline,
                        completion: completion
                    )
                }
                return
            }
            DispatchQueue.main.async { completion() }
        }
    }

    private func waitForReapAfterSigkill(
        process: Process,
        completion: @escaping () -> Void
    ) {
        if !process.isRunning {
            DispatchQueue.main.async { completion() }
            return
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { [weak self] in
            self?.waitForReapAfterSigkill(process: process, completion: completion)
        }
    }

    private static func parseProbeResponse(
        data: Data?,
        response: URLResponse?,
        contract: DesktopContract,
        port: Int
    ) -> DaemonProbeResult {
        guard let http = response as? HTTPURLResponse else {
            return .unreachable
        }
        guard http.statusCode == 200 else {
            return .conflict(
                "Port \(port) is used by another HTTP service (status \(http.statusCode), not Bellwood). Close that program or set a different AGENT_HUB_PORT."
            )
        }
        guard let data = data,
              !data.isEmpty,
              let raw = try? JSONSerialization.jsonObject(with: data, options: []),
              let dict = raw as? [String: Any] else {
            return .conflict(
                "Port \(port) is used by another service (no valid Bellwood identity JSON). Close that program or set a different AGENT_HUB_PORT."
            )
        }
        guard let product = dict["product"] as? String, product == contract.product else {
            return .conflict(
                "Port \(port) is used by another service or an older Bellwood daemon. Close it and try again, or set a different AGENT_HUB_PORT."
            )
        }
        guard let versionNumber = dict["protocolVersion"] as? NSNumber,
              CFGetTypeID(versionNumber) != CFBooleanGetTypeID(),
              versionNumber.doubleValue == Double(versionNumber.intValue) else {
            return .conflict(
                "The Bellwood daemon on port \(port) has no valid protocol version. Stop the old process or update the app."
            )
        }
        let version = versionNumber.intValue
        guard version == contract.protocolVersion else {
            return .conflict(
                "The Bellwood daemon on port \(port) speaks an incompatible protocol (daemon \(version), app needs \(contract.protocolVersion)). Stop the old process or update the app."
            )
        }
        guard let rawInstanceId = dict["instanceId"] as? String else {
            return .conflict("The service on port \(port) has no Bellwood instanceId. Connection refused.")
        }
        let instanceId = rawInstanceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !instanceId.isEmpty, instanceId.utf8.count <= 128,
              instanceId.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95 }) else {
            return .conflict("The service on port \(port) returned an invalid instanceId. Connection refused.")
        }
        return .verified(DaemonIdentity(product: product, protocolVersion: version, instanceId: instanceId))
    }

    func resolveRuntime() -> Result<DaemonRuntimeLocation, Error> {
        DaemonRuntimeLocator.resolve().mapError { Self.makeError(code: $0.code, message: $0.message) }
    }

    private func openAppendLogHandle() -> FileHandle? {
        Self.openOwnerOnlyLog(atPath: logFilePath, maxBytes: contract.logMaxBytes, rotatedFiles: contract.logRotatedFiles)
    }

    /// The log captures daemon stdout and stderr, so the directory, the log, and every rotation stay owner-only, including ones older builds left 0755/0644.
    static func openOwnerOnlyLog(atPath path: String, maxBytes: Int, rotatedFiles: Int) -> FileHandle? {
        let fm = FileManager.default
        let logDir = (path as NSString).deletingLastPathComponent
        try? fm.createDirectory(atPath: logDir, withIntermediateDirectories: true)
        restrictToOwner(logDir, mode: 0o700)
        let backups = stride(from: 1, through: rotatedFiles, by: 1).map { "\(path).\($0)" }
        for file in [path] + backups { restrictToOwner(file, mode: 0o600) }
        if rotatedFiles > 0,
           let size = (try? fm.attributesOfItem(atPath: path))?[.size] as? Int,
           size >= maxBytes {
            for idx in stride(from: rotatedFiles, through: 1, by: -1) {
                let dst = "\(path).\(idx)"
                let src = idx == 1 ? path : "\(path).\(idx - 1)"
                try? fm.removeItem(atPath: dst)
                if fm.fileExists(atPath: src) {
                    try? fm.moveItem(atPath: src, toPath: dst)
                }
            }
        }
        let fd = Darwin.open(path, O_WRONLY | O_CREAT | O_APPEND, 0o600)
        guard fd >= 0 else { return nil }
        return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }

    private static func restrictToOwner(_ path: String, mode: mode_t) {
        var info = stat()
        // lstat so a symlink is left alone: chmod would follow it and change the target instead.
        guard lstat(path, &info) == 0, (info.st_mode & S_IFMT) != S_IFLNK, (info.st_mode & 0o777) != mode else { return }
        chmod(path, mode)
    }

    private func appendToLogFile(_ text: String) {
        appendToLogFile(Data(text.utf8))
    }

    private func appendToLogFile(_ data: Data) {
        logLock.lock()
        defer { logLock.unlock() }
        var offset = 0
        while offset < data.count {
            guard let handle = openAppendLogHandle() else { return }
            let size = Int((try? handle.seekToEnd()) ?? 0)
            let count = min(data.count - offset, max(1, contract.logMaxBytes - size))
            try? handle.write(contentsOf: data.subdata(in: offset..<(offset + count)))
            try? handle.close()
            offset += count
        }
    }

    private func startDaemon(completion: @escaping (Result<Void, Error>) -> Void) {
        // Check and spawn under one lock so concurrent restart paths start a single daemon.
        lock.lock()
        if isShuttingDown || isRestarting {
            lock.unlock()
            DispatchQueue.main.async { completion(.failure(Self.makeError(code: 7, message: "The daemon is stopping."))) }
            return
        }
        let deadline = Date().addingTimeInterval(contract.startupBudgetSeconds)
        if let existing = spawnedProcess, existing.isRunning {
            lock.unlock()
            pollUntilReady(process: existing, deadline: deadline, completion: completion)
            return
        }
        let spawned = spawnProcessLocked()
        lock.unlock()

        switch spawned {
        case .success(let process):
            pollUntilReady(process: process, deadline: deadline, completion: completion)
        case .failure(let error):
            DispatchQueue.main.async { completion(.failure(error)) }
        }
    }

    // Caller holds lock: registering under the same lock as run() keeps terminationHandler from missing the exit.
    private func spawnProcessLocked() -> Result<Process, Error> {
        let runtime: DaemonRuntimeLocation
        switch resolveRuntime() {
        case .success(let located): runtime = located
        case .failure(let error): return .failure(error)
        }
        let repoDir = runtime.daemonRoot
        let nodePath = runtime.nodePath

        let stderrPipe = Pipe()
        let readHandle = stderrPipe.fileHandleForReading
        let collector = ProcessStderrCollector(
            maxBytes: contract.stderrTailMaxBytes,
            writeLog: { [weak self] data in self?.appendToLogFile(data) }
        )
        let pipeLock = NSLock()
        var pipeClosed = false

        readHandle.readabilityHandler = { handle in
            pipeLock.lock()
            defer { pipeLock.unlock() }
            guard !pipeClosed else { return }
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            collector.append(data)
        }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        let customEntry = ProcessInfo.processInfo.environment["AGENT_HUB_DAEMON_ENTRY"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        process.arguments = [customEntry?.isEmpty == false ? customEntry! : "src/daemon/main.ts"]
        process.currentDirectoryURL = URL(fileURLWithPath: repoDir)

        var env = ProcessInfo.processInfo.environment
        env["AGENT_HUB_HOME"] = homeDir
        env["AGENT_HUB_PORT"] = String(port)
        env[contract.supervisedEnv] = "fusa-macos"
        let nodeBinDir = (nodePath as NSString).deletingLastPathComponent
        let home = NSHomeDirectory()
        let extraPaths = [
            nodeBinDir,
            "\(home)/.local/share/mise/shims",
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "\(home)/.local/bin",
            "\(home)/.npm-global/bin",
            "/usr/bin",
            "/bin",
        ]
        let existingPath = env["PATH"] ?? "/usr/bin:/bin"
        env["PATH"] = (extraPaths + [existingPath]).joined(separator: ":")
        process.environment = env

        let stdoutPipe = Pipe()
        let stdoutRead = stdoutPipe.fileHandleForReading
        stdoutRead.readabilityHandler = { [weak self] handle in
            pipeLock.lock()
            defer { pipeLock.unlock() }
            guard !pipeClosed else { return }
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil }
            else { self?.appendToLogFile(data) }
        }
        process.standardOutput = stdoutPipe
        process.standardError = stderrPipe

        process.terminationHandler = { [weak self] terminatedProcess in
            readHandle.readabilityHandler = nil
            pipeLock.lock()
            if !pipeClosed {
                pipeClosed = true
                let fd = readHandle.fileDescriptor
                let flags = fcntl(fd, F_GETFL)
                if flags >= 0 {
                    _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
                }
                var buf = [UInt8](repeating: 0, count: 4096)
                for _ in 0..<16 {
                    let n = Darwin.read(fd, &buf, buf.count)
                    if n > 0 {
                        collector.append(Data(buf[0..<n]))
                    } else {
                        break
                    }
                }
                try? readHandle.close()
            }
            stdoutRead.readabilityHandler = nil
            let outFD = stdoutRead.fileDescriptor
            let outFlags = fcntl(outFD, F_GETFL)
            if outFlags >= 0 { _ = fcntl(outFD, F_SETFL, outFlags | O_NONBLOCK) }
            var outBuffer = [UInt8](repeating: 0, count: 4096)
            for _ in 0..<16 {
                let n = Darwin.read(outFD, &outBuffer, outBuffer.count)
                if n <= 0 { break }
                self?.appendToLogFile(Data(outBuffer[0..<n]))
            }
            try? stdoutRead.close()
            pipeLock.unlock()
            self?.handleProcessTerminated(terminatedProcess, stderrCollector: collector)
        }

        do {
            try process.run()
            if let token = Self.signalToken(for: process) {
                signalTokens[ObjectIdentifier(process)] = token
            }
            spawnedProcess = process
            ownedInstanceId = nil
            return .success(process)
        } catch {
            readHandle.readabilityHandler = nil
            pipeLock.lock()
            pipeClosed = true
            try? readHandle.close()
            stdoutRead.readabilityHandler = nil
            try? stdoutRead.close()
            pipeLock.unlock()
            return .failure(error)
        }
    }

    private func pollUntilReady(
        process: Process,
        deadline: Date,
        completion: @escaping (Result<Void, Error>) -> Void
    ) {
        probeIdentity { [weak self] probeResult in
            guard let self = self else { return }
            self.lock.lock()
            let cancelled = self.isShuttingDown || self.isRestarting
            self.lock.unlock()
            if cancelled {
                DispatchQueue.main.async { completion(.failure(Self.makeError(code: 7, message: "The daemon is stopping."))) }
                return
            }
            switch probeResult {
            case .verified(let identity):
                let nextOwnership: DaemonOwnership
                self.lock.lock()
                if process.isRunning && self.spawnedProcess === process {
                    self.ownedInstanceId = identity.instanceId
                    nextOwnership = .owned(pid: process.processIdentifier, instanceId: identity.instanceId)
                } else {
                    nextOwnership = .external(instanceId: identity.instanceId)
                }
                self.ownership = nextOwnership
                self.conflictReason = nil
                self.lock.unlock()

                self.notifyConflictChange(nil)
                self.notifyOwnershipChange(nextOwnership)
                self.updateState(.running)
                DispatchQueue.main.async {
                    completion(.success(()))
                }

            case .conflict(let reason):
                self.lock.lock()
                if self.spawnedProcess === process {
                    self.spawnedProcess = nil
                    self.ownedInstanceId = nil
                    self.markIntentionalStopLocked(process)
                }
                self.ownership = .none
                self.conflictReason = reason
                self.lock.unlock()

                if process.isRunning {
                    self.signalOwned(process, SIGTERM)
                }
                self.notifyOwnershipChange(.none)
                self.notifyConflictChange(reason)
                let err = Self.makeError(code: 5, message: reason)
                DispatchQueue.main.async { completion(.failure(err)) }

            case .unreachable:
                if !process.isRunning {
                    let err = Self.makeError(
                        code: 3,
                        message: "The daemon exited during startup (\(Self.describeExit(of: process))). See the log: \(self.logFilePath)"
                    )
                    DispatchQueue.main.async { completion(.failure(err)) }
                    return
                }
                if Date() >= deadline {
                    self.lock.lock()
                    if self.spawnedProcess === process {
                        self.spawnedProcess = nil
                        self.ownedInstanceId = nil
                        self.ownership = .none
                        self.markIntentionalStopLocked(process)
                    }
                    self.lock.unlock()
                    if process.isRunning {
                        self.signalOwned(process, SIGTERM)
                    }
                    let budgetInt = Int(self.contract.startupBudgetSeconds.rounded())
                    let err = Self.makeError(
                        code: 4,
                        message: "Timed out after \(budgetInt)s waiting for the daemon. See the log: \(self.logFilePath)"
                    )
                    DispatchQueue.main.async { completion(.failure(err)) }
                    return
                }
                DispatchQueue.global().asyncAfter(deadline: .now() + self.contract.pollIntervalSeconds) { [weak self] in
                    self?.pollUntilReady(process: process, deadline: deadline, completion: completion)
                }
            }
        }
    }

    private func handleProcessTerminated(_ process: Process, stderrCollector: ProcessStderrCollector) {
        let pid = process.processIdentifier
        let now = Date()

        lock.lock()
        signalTokens.removeValue(forKey: ObjectIdentifier(process))
        if spawnedProcess === process {
            spawnedProcess = nil
            ownedInstanceId = nil
            if case .owned(let ownedPid, _) = ownership, ownedPid == pid {
                ownership = .none
            }
        }
        let wasIntentional = intentionalStopPids.remove(pid) != nil || isShuttingDown
        if wasIntentional {
            lock.unlock()
            return
        }

        // Repeated reload requests go through backoff so exit code 75 cannot bypass the breaker.
        recentReloadTimestamps = recentReloadTimestamps.filter {
            now.timeIntervalSince($0) <= contract.crashWindowSeconds
        }
        let reloadRequested = process.terminationReason == .exit && Int(process.terminationStatus) == contract.reloadExitCode
        let reloadAllowed = recentReloadTimestamps.count < contract.maxCrashesInWindow
        if reloadRequested && reloadAllowed {
            recentReloadTimestamps.append(now)
            pendingRestartWorkItem?.cancel()
            pendingRestartWorkItem = nil
            let generation = UUID()
            restartGeneration = generation
            let currentOwn = ownership
            lock.unlock()
            let isoTime = ISO8601DateFormatter().string(from: now)
            appendToLogFile("\(isoTime) [agent-hub] Daemon (pid \(pid)) requested a hot restart after draining; respawning now.\n")
            notifyOwnershipChange(currentOwn)
            DispatchQueue.global().async { [weak self] in
                guard let self = self else { return }
                self.lock.lock()
                if self.isShuttingDown || self.isRestarting || self.restartGeneration != generation {
                    self.lock.unlock()
                    return
                }
                self.lock.unlock()
                self.ensureRunning { _ in }
            }
            return
        }

        let exitDescription = Self.describeExit(of: process)
        let tailLines = stderrCollector.tailLines(maxLines: contract.stderrSummaryMaxLines)
        let summaryReason = Self.buildMenuSummaryReason(
            exitDescription: exitDescription,
            stderrTailLines: tailLines,
            maxChars: contract.menuReasonMaxChars
        )
        let crashRecord = DaemonCrashRecord(
            timestamp: now,
            pid: pid,
            exitDescription: exitDescription,
            stderrTailLines: tailLines,
            menuSummaryReason: summaryReason
        )
        lastCrashRecord = crashRecord

        recentCrashTimestamps = recentCrashTimestamps.filter {
            now.timeIntervalSince($0) <= contract.crashWindowSeconds
        }
        recentCrashTimestamps.append(now)
        let crashCount = recentCrashTimestamps.count
        let shouldStopRetrying = crashCount >= contract.maxCrashesInWindow
        let delaySeconds = contract.backoffDelaySeconds(forCrashCount: crashCount)

        let nextState: DaemonSupervisorState
        if shouldStopRetrying {
            pendingRestartWorkItem?.cancel()
            pendingRestartWorkItem = nil
            nextState = .failed(
                crashCount: crashCount,
                windowSeconds: contract.crashWindowSeconds,
                lastCrash: crashRecord
            )
        } else {
            nextState = .restarting(
                attempt: crashCount,
                maxAttempts: contract.maxCrashesInWindow,
                delaySeconds: delaySeconds,
                lastCrash: crashRecord
            )
        }
        state = nextState
        let currentOwn = ownership
        let generation = UUID()
        restartGeneration = generation
        lock.unlock()

        writeCrashLog(
            now: now,
            pid: pid,
            exitDescription: exitDescription,
            stderrTailLines: tailLines,
            crashCount: crashCount,
            delaySeconds: delaySeconds,
            shouldStopRetrying: shouldStopRetrying
        )

        notifyOwnershipChange(currentOwn)
        notifyStateChange(nextState, lastCrash: crashRecord)

        guard !shouldStopRetrying else { return }

        let workItem = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            if self.isShuttingDown || self.isRestarting || self.restartGeneration != generation {
                self.lock.unlock()
                return
            }
            self.pendingRestartWorkItem = nil
            self.lock.unlock()

            self.ensureRunning { _ in }
        }

        lock.lock()
        guard restartGeneration == generation, !isShuttingDown, !isRestarting else {
            lock.unlock()
            return
        }
        pendingRestartWorkItem?.cancel()
        pendingRestartWorkItem = workItem
        lock.unlock()

        DispatchQueue.global().asyncAfter(deadline: .now() + delaySeconds, execute: workItem)
    }

    private func writeCrashLog(
        now: Date,
        pid: Int32,
        exitDescription: String,
        stderrTailLines: [String],
        crashCount: Int,
        delaySeconds: TimeInterval,
        shouldStopRetrying: Bool
    ) {
        let isoFormatter = ISO8601DateFormatter()
        isoFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let isoTime = isoFormatter.string(from: now)
        let windowInt = Int(contract.crashWindowSeconds)
        let maxCount = contract.maxCrashesInWindow

        var lines: [String] = []
        lines.append("\(isoTime) [agent-hub] Daemon (PID \(pid)) exited unexpectedly: \(exitDescription)")
        if stderrTailLines.isEmpty {
            lines.append("\(isoTime) [agent-hub] Last stderr output: (none)")
        } else {
            lines.append("\(isoTime) [agent-hub] Last \(stderrTailLines.count) stderr lines:")
            for line in stderrTailLines {
                lines.append("  \(line)")
            }
        }
        if shouldStopRetrying {
            lines.append("\(isoTime) [agent-hub] \(crashCount) crashes within \(windowInt)s; automatic restarts stopped. Check the log, then click Restart Daemon in the menu bar.")
        } else {
            let delayText = String(format: "%.1f", delaySeconds)
            lines.append("\(isoTime) [agent-hub] Restarting in \(delayText)s (crash \(crashCount)/\(maxCount) within \(windowInt)s)…")
        }
        appendToLogFile(lines.joined(separator: "\n") + "\n")
    }

    private func recordConflict(_ reason: String) {
        let nextOwn: DaemonOwnership
        lock.lock()
        conflictReason = reason
        if spawnedProcess == nil {
            ownership = .none
        }
        nextOwn = ownership
        lock.unlock()
        notifyOwnershipChange(nextOwn)
        notifyConflictChange(reason)
    }

    private func clearConflict() {
        lock.lock()
        let hadConflict = conflictReason != nil
        conflictReason = nil
        lock.unlock()
        if hadConflict {
            notifyConflictChange(nil)
        }
    }

    private func updateState(_ newState: DaemonSupervisorState) {
        lock.lock()
        state = newState
        let crash = lastCrashRecord
        lock.unlock()
        notifyStateChange(newState, lastCrash: crash)
    }

    private func notifyStateChange(_ newState: DaemonSupervisorState, lastCrash: DaemonCrashRecord?) {
        let callback = onStateChange
        if Thread.isMainThread {
            callback?(newState, lastCrash)
        } else {
            DispatchQueue.main.async {
                callback?(newState, lastCrash)
            }
        }
    }

    private func notifyOwnershipChange(_ newOwnership: DaemonOwnership) {
        let callback = onOwnershipChange
        if Thread.isMainThread {
            callback?(newOwnership)
        } else {
            DispatchQueue.main.async {
                callback?(newOwnership)
            }
        }
    }

    private func notifyConflictChange(_ reason: String?) {
        let callback = onConflictChange
        if Thread.isMainThread {
            callback?(reason)
        } else {
            DispatchQueue.main.async {
                callback?(reason)
            }
        }
    }

    private static func makeError(code: Int, message: String) -> NSError {
        NSError(
            domain: "AgentHub.DaemonSupervisor",
            code: code,
            userInfo: [NSLocalizedDescriptionKey: message]
        )
    }

    static func describeExit(of process: Process) -> String {
        let status = process.terminationStatus
        switch process.terminationReason {
        case .uncaughtSignal:
            if let name = signalName(for: status) {
                return "signal \(status) (\(name))"
            }
            return "signal \(status)"
        case .exit:
            return "exit code \(status)"
        @unknown default:
            return "exit code \(status)"
        }
    }

    private static func signalName(for sig: Int32) -> String? {
        switch sig {
        case SIGHUP: return "SIGHUP"
        case SIGINT: return "SIGINT"
        case SIGQUIT: return "SIGQUIT"
        case SIGILL: return "SIGILL"
        case SIGABRT: return "SIGABRT"
        case SIGFPE: return "SIGFPE"
        case SIGKILL: return "SIGKILL"
        case SIGBUS: return "SIGBUS"
        case SIGSEGV: return "SIGSEGV"
        case SIGPIPE: return "SIGPIPE"
        case SIGALRM: return "SIGALRM"
        case SIGTERM: return "SIGTERM"
        default: return nil
        }
    }

    private static func buildMenuSummaryReason(
        exitDescription: String,
        stderrTailLines: [String],
        maxChars: Int
    ) -> String {
        guard !stderrTailLines.isEmpty else {
            return exitDescription
        }
        let chosenLine = stderrTailLines.last { line in
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            return !trimmed.hasPrefix("at ") && trimmed != "}" && trimmed != "{"
        } ?? stderrTailLines.last!

        var cleaned = chosenLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("[agent-hub] ") {
            cleaned = String(cleaned.dropFirst("[agent-hub] ".count))
        }
        if cleaned.isEmpty {
            return exitDescription
        }
        if cleaned.count > maxChars {
            let idx = cleaned.index(cleaned.startIndex, offsetBy: maxChars)
            cleaned = String(cleaned[..<idx]) + "…"
        }
        return "\(exitDescription) (\(cleaned))"
    }
}
