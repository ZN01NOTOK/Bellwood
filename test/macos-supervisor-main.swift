import AppKit
import Darwin
import Foundation

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

func waitUntil(timeout: TimeInterval, condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.05))
        if condition() { return true }
    }
    return condition()
}

setenv("AGENT_HUB_PORT", CommandLine.arguments[2], 1)
let extSupervisor = DaemonSupervisor()
var extReady = false
extSupervisor.ensureRunning { result in
    if case .success = result { extReady = true }
}
guard waitUntil(timeout: 5.0, condition: { extReady }), extSupervisor.currentPid == nil else {
    fputs("FAIL: external daemon reuse check failed\n", stderr)
    exit(1)
}
extSupervisor.stopIfOwned()

setenv("AGENT_HUB_PORT", CommandLine.arguments[3], 1)
let supervisor = DaemonSupervisor()
let statusBar = StatusBarController(
    onOpenMainWindow: {},
    onRestartDaemon: {},
    onQuitApp: {}
)
var crashedPids: [Int32] = []
var restartingSummaryAfterKill9: String?
var crashTitleAfterKill9: String?
var menuBarState: DaemonSupervisorState = .running
supervisor.onStateChange = { state, lastCrash in
    statusBar.updateDaemonState(state, lastCrash: lastCrash)
    menuBarState = state
    if case .restarting(1, _, _, _) = state, restartingSummaryAfterKill9 == nil {
        restartingSummaryAfterKill9 = statusBar.currentSummaryTitle
        crashTitleAfterKill9 = statusBar.currentLastCrashTitle
    }
    switch state {
    case .restarting(_, _, _, let crash), .failed(_, _, let crash):
        if !crashedPids.contains(crash.pid) {
            crashedPids.append(crash.pid)
        }
    case .running:
        break
    }
}

var startedOk = false
supervisor.ensureRunning { result in
    if case .success = result { startedOk = true }
}
guard waitUntil(timeout: 15.0, condition: { startedOk }), let pid1 = supervisor.currentPid else {
    fputs("FAIL: initial start failed\n", stderr)
    supervisor.stopIfOwned()
    exit(1)
}
assert(statusBar.currentSummaryTitle == "Daemon running")
assert(!statusBar.isLastCrashVisible)

kill(pid1, SIGKILL)
guard waitUntil(timeout: 15.0, condition: {
    restartingSummaryAfterKill9 != nil && menuBarState == .running && supervisor.currentPid != nil && supervisor.currentPid != pid1
}), let pid2 = supervisor.currentPid else {
    fputs("FAIL: did not auto-restart after SIGKILL\n", stderr)
    supervisor.stopIfOwned()
    exit(1)
}
let runningSummaryAfterAutoRestart = statusBar.currentSummaryTitle
let crashVisibleAfterAutoRestart = statusBar.isLastCrashVisible

var restartedOk = false
supervisor.restartDaemon { result in
    if case .success = result { restartedOk = true }
}
guard waitUntil(timeout: 15.0, condition: { restartedOk }), let pid3 = supervisor.currentPid, pid3 != pid2 else {
    fputs("FAIL: manual restartDaemon failed\n", stderr)
    supervisor.stopIfOwned()
    exit(1)
}
let crashCountAfterManualRestart = supervisor.recentCrashCount
let crashTitleAfterManualRestart = statusBar.currentLastCrashTitle

setenv("AGENT_HUB_DAEMON_ENTRY", CommandLine.arguments[1], 1)
kill(pid3, SIGKILL)

guard waitUntil(timeout: 30.0, condition: {
    if case .failed(let count, _, _) = menuBarState {
        return count == SupervisorConfig.maxCrashCountInWindow
    }
    return false
}) else {
    fputs("FAIL: did not enter failed state after consecutive crashes, state=\(supervisor.currentState) menuBar=\(menuBarState)\n", stderr)
    supervisor.stopIfOwned()
    exit(1)
}
let retryDelay = DesktopContract.shared.backoffDelaySeconds(forCrashCount: SupervisorConfig.maxCrashCountInWindow)
if waitUntil(timeout: retryDelay + SupervisorConfig.pollIntervalSeconds, condition: { supervisor.currentPid != nil }) {
    fputs("FAIL: spawned another daemon after the crash limit\n", stderr)
    supervisor.stopIfOwned()
    exit(1)
}
let pidAfterFailed = supervisor.currentPid
let failedSummaryTitle = statusBar.currentSummaryTitle
let failedButtonTitle = statusBar.currentButtonTitle
let failedLastCrashTitle = statusBar.currentLastCrashTitle

supervisor.stopIfOwned()

let output: [String: Any] = [
    "pid1": pid1,
    "pid2": pid2,
    "pid3": pid3,
    "crashedPids": crashedPids,
    "restartingSummaryAfterKill9": restartingSummaryAfterKill9 as Any,
    "crashTitleAfterKill9": crashTitleAfterKill9 as Any,
    "runningSummaryAfterAutoRestart": runningSummaryAfterAutoRestart,
    "crashVisibleAfterAutoRestart": crashVisibleAfterAutoRestart,
    "crashCountAfterManualRestart": crashCountAfterManualRestart,
    "crashTitleAfterManualRestart": crashTitleAfterManualRestart,
    "pidAfterFailed": pidAfterFailed as Any,
    "failedSummaryTitle": failedSummaryTitle,
    "failedButtonTitle": failedButtonTitle,
    "failedLastCrashTitle": failedLastCrashTitle,
]
let jsonData = try! JSONSerialization.data(withJSONObject: output, options: [])
print(String(data: jsonData, encoding: .utf8)!)
