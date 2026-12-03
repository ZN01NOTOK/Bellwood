use std::fs;
use std::io::{self, BufRead, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant};

use fusa_supervisor::{
    DaemonHealthReport, DaemonOwnership, DaemonRuntime, DaemonSupervisor, DesktopContract,
    NativeDaemonRuntime, NativeRuntimeConfig, SupervisorError, SupervisorState, SystemClock,
    UreqHostHttpClient,
};
use serde::Serialize;

struct RunnerArgs {
    app_data_dir: PathBuf,
    hub_home_dir: PathBuf,
    node_exe: PathBuf,
    daemon_root: PathBuf,
    win_helpers_dir: PathBuf,
    port: u16,
    manifest: Option<PathBuf>,
    extra_envs: Vec<(String, String)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadyEvent<'a> {
    event: &'static str,
    port: u16,
    pid: Option<u32>,
    instance_id: &'a str,
    ui_token: &'a str,
    log_path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StoppedEvent<'a> {
    event: &'static str,
    state: &'a str,
    shutdown_ms: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorEvent<'a> {
    event: &'static str,
    code: &'a str,
    message: String,
}

fn error_code(err: &SupervisorError) -> &'static str {
    match err {
        SupervisorError::InvalidContract(_) => "InvalidContract",
        SupervisorError::Json(_) => "Json",
        SupervisorError::Io { .. } => "Io",
        SupervisorError::RuntimeIntegrityFailed(_) => "RuntimeIntegrityFailed",
        SupervisorError::SpawnFailed { .. } => "SpawnFailed",
        SupervisorError::PortConflict { .. } => "PortConflict",
        SupervisorError::StartupTimedOut { .. } => "StartupTimedOut",
        SupervisorError::PrematureExit { .. } => "PrematureExit",
        SupervisorError::RedirectBlocked { .. } => "RedirectBlocked",
        SupervisorError::AuthExchangeFailed(_) => "AuthExchangeFailed",
        SupervisorError::HealthCheckFailed(_) => "HealthCheckFailed",
        SupervisorError::ExternalManagedCannotRestart => "ExternalManagedCannotRestart",
        SupervisorError::CancelledByNewerGeneration => "CancelledByNewerGeneration",
    }
}

fn emit_json_stdout(value: &impl Serialize) -> Result<(), String> {
    let line = serde_json::to_string(value).map_err(|e| e.to_string())?;
    let mut out = io::stdout().lock();
    writeln!(out, "{line}").map_err(|e| e.to_string())?;
    out.flush().map_err(|e| e.to_string())
}

fn emit_error_stderr(code: &str, message: impl Into<String>) {
    let payload = ErrorEvent {
        event: "error",
        code,
        message: message.into(),
    };
    if let Ok(line) = serde_json::to_string(&payload) {
        let _ = writeln!(io::stderr(), "{line}");
    } else {
        let _ = writeln!(io::stderr(), "{code}: {}", payload.message);
    }
}

fn parse_args() -> Result<RunnerArgs, String> {
    let mut app_data_dir: Option<PathBuf> = None;
    let mut hub_home_dir: Option<PathBuf> = None;
    let mut node_exe: Option<PathBuf> = None;
    let mut daemon_root: Option<PathBuf> = None;
    let mut win_helpers_dir: Option<PathBuf> = None;
    let mut port: u16 = 0;
    let mut manifest: Option<PathBuf> = None;
    let mut extra_envs: Vec<(String, String)> = Vec::new();

    let mut iter = std::env::args().skip(1);
    while let Some(flag) = iter.next() {
        let next_val =
            |it: &mut std::iter::Skip<std::env::Args>, name: &str| -> Result<String, String> {
                it.next().ok_or_else(|| format!("missing value for {name}"))
            };
        match flag.as_str() {
            "--app-data-dir" => {
                app_data_dir = Some(PathBuf::from(next_val(&mut iter, "--app-data-dir")?))
            }
            "--hub-home-dir" => {
                hub_home_dir = Some(PathBuf::from(next_val(&mut iter, "--hub-home-dir")?))
            }
            "--node-exe" => node_exe = Some(PathBuf::from(next_val(&mut iter, "--node-exe")?)),
            "--daemon-root" => {
                daemon_root = Some(PathBuf::from(next_val(&mut iter, "--daemon-root")?))
            }
            "--win-helpers-dir" => {
                win_helpers_dir = Some(PathBuf::from(next_val(&mut iter, "--win-helpers-dir")?))
            }
            "--port" => {
                let raw = next_val(&mut iter, "--port")?;
                port = raw
                    .parse::<u16>()
                    .map_err(|e| format!("invalid --port value {raw:?}: {e}"))?;
            }
            "--manifest" => manifest = Some(PathBuf::from(next_val(&mut iter, "--manifest")?)),
            "--env" => {
                let raw = next_val(&mut iter, "--env")?;
                let Some((k, v)) = raw.split_once('=') else {
                    return Err(format!("--env must be KEY=VALUE, got {raw:?}"));
                };
                if k.trim().is_empty() {
                    return Err(format!("--env key must not be empty in {raw:?}"));
                }
                extra_envs.push((k.to_string(), v.to_string()));
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }

    Ok(RunnerArgs {
        app_data_dir: app_data_dir.ok_or("missing required --app-data-dir")?,
        hub_home_dir: hub_home_dir.ok_or("missing required --hub-home-dir")?,
        node_exe: node_exe.ok_or("missing required --node-exe")?,
        daemon_root: daemon_root.ok_or("missing required --daemon-root")?,
        win_helpers_dir: win_helpers_dir.ok_or("missing required --win-helpers-dir")?,
        port,
        manifest,
        extra_envs,
    })
}

fn allocate_port(requested: u16) -> Result<u16, String> {
    if requested != 0 {
        return Ok(requested);
    }
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("failed to allocate ephemeral port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("failed to read ephemeral port: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

fn verify_health_endpoints(
    port: u16,
    cookie: &fusa_supervisor::SessionCookie,
    contract: &DesktopContract,
    expected_instance_id: &str,
) -> Result<(), String> {
    let client = UreqHostHttpClient;
    let (unauth_status, _) = client
        .request_health(port, None, contract, Duration::from_secs(3))
        .map_err(|e| format!("unauthenticated GET /api/health failed: {e}"))?;
    if unauth_status != 401 {
        return Err(format!(
            "unauthenticated GET /api/health expected 401, got {unauth_status}"
        ));
    }

    let (ok_status, report) = client
        .request_health(port, Some(cookie), contract, Duration::from_secs(3))
        .map_err(|e| format!("authenticated GET /api/health failed: {e}"))?;
    if ok_status != 200 {
        return Err(format!(
            "authenticated GET /api/health expected 200, got {ok_status}"
        ));
    }
    let expected = DaemonHealthReport {
        ok: true,
        product: contract.product.clone(),
        protocol_version: contract.protocol_version,
        instance_id: expected_instance_id.to_string(),
    };
    if report.as_ref() != Some(&expected) {
        return Err(format!(
            "GET /api/health payload mismatch: actual={report:?} expected={expected:?}"
        ));
    }
    Ok(())
}

fn read_ui_token_plain(hub_home_dir: &Path) -> Result<String, String> {
    let path = hub_home_dir.join("state").join("ui-token");
    let raw =
        fs::read_to_string(&path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    let token = raw.trim().to_string();
    if token.is_empty() {
        return Err(format!("{} is empty", path.display()));
    }
    Ok(token)
}

fn wait_for_shutdown_command() {
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
                    if val.get("cmd").and_then(|v| v.as_str()) == Some("shutdown") {
                        break;
                    }
                }
            }
            Err(_) => break,
        }
    }
}

fn run(args: RunnerArgs) -> Result<(), (&'static str, String)> {
    fs::create_dir_all(&args.app_data_dir)
        .map_err(|e| ("Io", format!("failed to create app_data_dir: {e}")))?;
    fs::create_dir_all(&args.hub_home_dir)
        .map_err(|e| ("Io", format!("failed to create hub_home_dir: {e}")))?;

    let port = allocate_port(args.port).map_err(|e| ("PortAllocationFailed", e))?;
    let contract = DesktopContract::embedded().map_err(|e| (error_code(&e), e.to_string()))?;

    let runtime = NativeDaemonRuntime::new(NativeRuntimeConfig {
        app_data_dir: args.app_data_dir.clone(),
        hub_home_dir: args.hub_home_dir.clone(),
        node_exe_path: args.node_exe,
        daemon_root_dir: args.daemon_root,
        win_helpers_dir: args.win_helpers_dir,
        manifest_path: args.manifest,
        extra_envs: args.extra_envs,
    });

    runtime
        .verify_runtime_integrity()
        .map_err(|e| (error_code(&e), e.to_string()))?;

    let supervisor = DaemonSupervisor::new(
        contract.clone(),
        port,
        &args.app_data_dir,
        runtime,
        UreqHostHttpClient,
        SystemClock,
    )
    .map_err(|e| (error_code(&e), e.to_string()))?;

    let snap = match supervisor.ensure_running() {
        Ok(s) => s,
        Err(err) => {
            let log_tail = fs::read_to_string(supervisor.host_log_path()).unwrap_or_default();
            return Err((
                error_code(&err),
                format!("{err}\n--- desktop-daemon.log ---\n{log_tail}"),
            ));
        }
    };

    let (instance_id, daemon_pid) = match &snap.state {
        SupervisorState::Running {
            ownership: DaemonOwnership::Owned,
            identity,
            pid,
            ..
        } => (identity.instance_id.clone(), *pid),
        other => {
            let _ = supervisor.shutdown();
            return Err((
                "UnexpectedState",
                format!("expected Owned Running daemon, got {other:?}"),
            ));
        }
    };

    let Some(session_cookie) = supervisor.session_cookie() else {
        let _ = supervisor.shutdown();
        return Err((
            "AuthExchangeFailed",
            "daemon reached Running without a session cookie".to_string(),
        ));
    };

    if let Err(msg) = verify_health_endpoints(port, &session_cookie, &contract, &instance_id) {
        let _ = supervisor.shutdown();
        return Err(("HealthCheckFailed", msg));
    }

    let ui_token = match read_ui_token_plain(&args.hub_home_dir) {
        Ok(tok) => tok,
        Err(msg) => {
            let _ = supervisor.shutdown();
            return Err(("Io", msg));
        }
    };

    if let Err(msg) = emit_json_stdout(&ReadyEvent {
        event: "ready",
        port,
        pid: daemon_pid,
        instance_id: &instance_id,
        ui_token: &ui_token,
        log_path: supervisor.host_log_path().to_string_lossy().into_owned(),
    }) {
        let _ = supervisor.shutdown();
        return Err(("Io", msg));
    }

    wait_for_shutdown_command();

    let stop_started = Instant::now();
    let stop_snap = supervisor.shutdown();
    let shutdown_ms = stop_started.elapsed().as_millis() as u64;
    let state_label = match &stop_snap.state {
        SupervisorState::Stopped => "Stopped".to_string(),
        other => format!("{other:?}"),
    };

    emit_json_stdout(&StoppedEvent {
        event: "stopped",
        state: &state_label,
        shutdown_ms,
    })
    .map_err(|e| ("Io", e))?;

    if stop_snap.state != SupervisorState::Stopped {
        return Err((
            "ShutdownFailed",
            format!("expected Stopped state after shutdown, got {state_label}"),
        ));
    }
    Ok(())
}

fn main() -> ExitCode {
    let args = match parse_args() {
        Ok(a) => a,
        Err(msg) => {
            emit_error_stderr("InvalidArgs", msg);
            return ExitCode::from(2);
        }
    };

    match run(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err((code, msg)) => {
            emit_error_stderr(code, msg);
            ExitCode::from(1)
        }
    }
}
