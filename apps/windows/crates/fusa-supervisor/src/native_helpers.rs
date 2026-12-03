use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fusa_win_helper::pipe_http::{format_http_post, read_http_response};

use crate::log::RotatingLogWriter;
#[cfg(windows)]
use crate::manifest::admin_named_pipe_path;

pub(crate) fn write_runtime_log(log_writer: &Mutex<RotatingLogWriter>, message: &str) {
    if let Ok(mut w) = log_writer.lock() {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let _ = w.write_line(&format!("[supervisor ts={ts}] {message}"));
    }
}

pub(crate) fn parse_lock_file(raw: &str) -> Option<(u32, Option<String>)> {
    let mut lines = raw.lines();
    let pid = lines.next()?.trim().parse::<u32>().ok()?;
    if pid == 0 {
        return None;
    }
    let start_time = lines
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    Some((pid, start_time))
}

pub(crate) fn is_pid_probably_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        fusa_win_helper::win::inspect::inspect_process(pid).alive
    }
    #[cfg(unix)]
    {
        use std::process::{Command, Stdio};
        Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(all(not(windows), not(unix)))]
    {
        false
    }
}

pub(crate) fn matches_local_lock_file(hub_home_dir: &Path) -> bool {
    let lock_path = hub_home_dir.join("state").join("lock");
    let Ok(raw) = fs::read_to_string(lock_path) else {
        return false;
    };
    let Some((pid, expected_start_time)) = parse_lock_file(&raw) else {
        return false;
    };
    #[cfg(windows)]
    {
        let info = fusa_win_helper::win::inspect::inspect_process(pid);
        if !info.alive {
            return false;
        }
        match (expected_start_time, info.creation_time) {
            (Some(expected), Some(actual)) => actual == expected,
            _ => true,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = expected_start_time;
        is_pid_probably_alive(pid)
    }
}

pub(crate) fn send_admin_shutdown_request(
    hub_home_dir: &Path,
    shutdown_path: &str,
    token: &str,
) -> Result<(), String> {
    let wire = format_http_post(shutdown_path, token, b"{}")
        .map_err(|err| format!("stage=format_http_post err={err}"))?;

    #[cfg(windows)]
    {
        use std::io::Write as _;
        let pipe_path = admin_named_pipe_path(hub_home_dir);
        let mut stream = fusa_win_helper::win::pipe::connect_named_pipe(
            &pipe_path,
            Duration::from_millis(800),
            Duration::from_secs(5),
        )
        .map_err(|err| {
            format!(
                "stage=connect_named_pipe pipe={pipe_path} os_error={:?} err={err}",
                err.raw_os_error()
            )
        })?;
        stream.write_all(&wire).map_err(|err| {
            format!(
                "stage=write_pipe pipe={pipe_path} os_error={:?} err={err}",
                err.raw_os_error()
            )
        })?;
        stream.flush().map_err(|err| {
            format!(
                "stage=flush_pipe pipe={pipe_path} os_error={:?} err={err}",
                err.raw_os_error()
            )
        })?;
        let (status, _body) = read_http_response(stream).map_err(|err| {
            format!(
                "stage=read_response pipe={pipe_path} os_error={:?} err={err}",
                err.raw_os_error()
            )
        })?;
        if status != 200 {
            return Err(format!(
                "stage=http_status pipe={pipe_path} status={status}"
            ));
        }
        Ok(())
    }

    #[cfg(unix)]
    {
        use std::io::Write as _;
        use std::os::unix::net::UnixStream;
        let sock_path = hub_home_dir.join("run").join("admin.sock");
        let mut stream = UnixStream::connect(&sock_path).map_err(|err| {
            format!(
                "stage=connect_unix_socket socket={} os_error={:?} err={err}",
                sock_path.display(),
                err.raw_os_error()
            )
        })?;
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
        stream.write_all(&wire).map_err(|err| {
            format!(
                "stage=write_socket socket={} os_error={:?} err={err}",
                sock_path.display(),
                err.raw_os_error()
            )
        })?;
        stream.flush().map_err(|err| {
            format!(
                "stage=flush_socket socket={} os_error={:?} err={err}",
                sock_path.display(),
                err.raw_os_error()
            )
        })?;
        let (status, _body) = read_http_response(stream).map_err(|err| {
            format!(
                "stage=read_response socket={} os_error={:?} err={err}",
                sock_path.display(),
                err.raw_os_error()
            )
        })?;
        if status != 200 {
            return Err(format!(
                "stage=http_status socket={} status={status}",
                sock_path.display()
            ));
        }
        Ok(())
    }

    #[cfg(all(not(windows), not(unix)))]
    {
        let _ = (hub_home_dir, wire);
        Err("stage=unsupported_platform".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn parse_lock_file_extracts_pid_and_optional_creation_time() {
        assert_eq!(
            parse_lock_file("12345\n133900123456789012\n"),
            Some((12345, Some("133900123456789012".to_string())))
        );
        assert_eq!(parse_lock_file("42\n\n"), Some((42, None)));
        assert_eq!(parse_lock_file("42"), Some((42, None)));
        assert_eq!(parse_lock_file("0\n123\n"), None);
        assert_eq!(parse_lock_file("not-a-pid\n"), None);
    }

    #[test]
    fn send_admin_shutdown_reports_structured_error_without_leaking_token() {
        let dir = TempDir::new().unwrap();
        let canary = "canary_admin_shutdown_secret_never_leak_42";
        let err = send_admin_shutdown_request(dir.path(), "/admin/shutdown", canary)
            .expect_err("missing admin endpoint must report error");
        assert!(
            err.contains("stage=connect_"),
            "expected structured connect stage, got: {err}"
        );
        assert!(
            !err.contains(canary),
            "shutdown error must never leak bearer token: {err}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn send_admin_shutdown_reports_non_200_status_without_leaking_token() {
        use std::io::{Read as _, Write as _};
        use std::os::unix::net::UnixListener;
        use std::thread;

        let dir = TempDir::new().unwrap();
        let run_dir = dir.path().join("run");
        fs::create_dir_all(&run_dir).unwrap();
        let sock = run_dir.join("admin.sock");
        let listener = UnixListener::bind(&sock).unwrap();
        let srv = thread::spawn(move || {
            if let Ok((mut conn, _)) = listener.accept() {
                let mut buf = [0u8; 512];
                let _ = conn.read(&mut buf);
                let _ = conn.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
            }
        });

        let canary = "canary_401_secret_never_leak_99";
        let err = send_admin_shutdown_request(dir.path(), "/admin/shutdown", canary)
            .expect_err("401 must fail");
        srv.join().unwrap();
        assert!(err.contains("stage=http_status"), "got: {err}");
        assert!(err.contains("status=401"), "got: {err}");
        assert!(!err.contains(canary), "must not leak token: {err}");
    }

    #[cfg(windows)]
    #[test]
    fn matches_local_lock_file_rejects_mismatched_creation_time_for_live_pid() {
        let dir = TempDir::new().unwrap();
        let state_dir = dir.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let pid = std::process::id();
        let info = fusa_win_helper::win::inspect::inspect_process(pid);
        assert!(info.alive);
        let actual = info.creation_time.expect("current process creationTime");

        fs::write(state_dir.join("lock"), format!("{pid}\n{actual}\n")).unwrap();
        assert!(matches_local_lock_file(dir.path()));

        fs::write(
            state_dir.join("lock"),
            format!("{pid}\n99999999999999999\n"),
        )
        .unwrap();
        assert!(!matches_local_lock_file(dir.path()));
    }

    #[test]
    fn premature_exit_preserves_exit_code_and_stderr_tail() {
        use std::net::TcpListener;
        use std::process::Command;

        let Some(node_bin) = ["node", "node.exe"].into_iter().find_map(|name| {
            Command::new(name)
                .arg("--version")
                .output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|_| {
                    let path_var = std::env::var_os("PATH").unwrap_or_default();
                    std::env::split_paths(&path_var).find_map(|dir| {
                        let cand = dir.join(name);
                        cand.is_file().then_some(cand)
                    })
                })
        }) else {
            return;
        };

        let tmp = TempDir::new().unwrap();
        let bin_dir = tmp.path().join("bin");
        let daemon_dir = tmp.path().join("daemon");
        let src_daemon = daemon_dir.join("src/daemon");
        let hub_home = tmp.path().join("hub");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&src_daemon).unwrap();
        fs::create_dir_all(&hub_home).unwrap();
        fs::write(bin_dir.join("fusa-run.exe"), b"stub").unwrap();
        fs::write(bin_dir.join("hub.exe"), b"stub").unwrap();
        fs::write(
            daemon_dir.join("package.json"),
            r#"{"name":"fake-crash","type":"module"}"#,
        )
        .unwrap();
        fs::write(
            src_daemon.join("main.ts"),
            "process.stderr.write('BOOM_PREMATURE_EXIT_SENTINEL\\n'); process.exit(42);\n",
        )
        .unwrap();

        let port = {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        let app_data_dir = tmp.path().join("app");
        let cfg = crate::NativeRuntimeConfig {
            app_data_dir: app_data_dir.clone(),
            hub_home_dir: hub_home,
            node_exe_path: node_bin,
            daemon_root_dir: daemon_dir,
            win_helpers_dir: bin_dir,
            manifest_path: None,
            extra_envs: Vec::new(),
        };
        let sup = crate::DaemonSupervisor::new(
            crate::DesktopContract::embedded().unwrap(),
            port,
            &app_data_dir,
            crate::NativeDaemonRuntime::new(cfg),
            crate::UreqHostHttpClient,
            crate::SystemClock,
        )
        .unwrap();

        let err = sup
            .ensure_running()
            .expect_err("immediate crash must return PrematureExit");
        assert!(
            matches!(err, crate::SupervisorError::PrematureExit { .. }),
            "expected PrematureExit, got {err:?}"
        );
        let snap = sup.snapshot();
        let crash = snap.last_crash.expect("last_crash should be populated");
        assert_eq!(crash.exit_code, Some(42));
        assert!(
            crash
                .stderr_tail_lines
                .iter()
                .any(|l| l.contains("BOOM_PREMATURE_EXIT_SENTINEL")),
            "stderr_tail_lines lost: {:?}",
            crash.stderr_tail_lines
        );
        let _ = sup.shutdown();
    }
}
