use std::fs;
use std::net::TcpListener;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use fusa_supervisor::admin_named_pipe_path;
use fusa_supervisor::{
    build_refreshed_path_env, child_path_prepend_dirs, refresh_current_process_path,
    DaemonHealthReport, DaemonOwnership, DaemonRuntime, DaemonSupervisor, DesktopContract,
    HostHttpClient, NativeDaemonRuntime, ProbeOutcome, SecretUiToken, SupervisorState, SystemClock,
    UreqHostHttpClient,
};

use crate::bootstrap::run_desktop_preflight_probe;
use crate::platform::resolve_native_runtime_config;

#[cfg(windows)]
fn is_windows_named_pipe_absent(pipe_path: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_FILE_NOT_FOUND, GENERIC_READ, GENERIC_WRITE,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{CreateFileW, OPEN_EXISTING};

    let wide: Vec<u16> = std::ffi::OsStr::new(pipe_path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let handle = CreateFileW(
            wide.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            0,
            std::ptr::null(),
            OPEN_EXISTING,
            0,
            std::ptr::null_mut(),
        );
        if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
            let _ = CloseHandle(handle);
            return false;
        }
        GetLastError() == ERROR_FILE_NOT_FOUND
    }
}

fn normalize_path_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let raw = resolved.to_string_lossy().replace('/', "\\");
    let trimmed = raw.trim().trim_matches('"');
    let without_verbatim = if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
        if rest.len() >= 4 && rest[..4].eq_ignore_ascii_case("unc\\") {
            trimmed
        } else {
            rest
        }
    } else {
        trimmed
    };
    let clean = without_verbatim.trim_end_matches('\\');
    if cfg!(windows) {
        clean.to_ascii_lowercase()
    } else {
        clean.to_string()
    }
}

fn verify_daemon_path_excludes_helpers(
    refreshed_path: &str,
    win_helpers_dir: &Path,
) -> Result<(), String> {
    let forbidden = normalize_path_key(win_helpers_dir);
    if std::env::split_paths(refreshed_path).any(|entry| normalize_path_key(&entry) == forbidden) {
        return Err(format!(
            "守护进程 PATH 不得暴露 win_helpers_dir（{}）：{refreshed_path}",
            win_helpers_dir.display()
        ));
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn verify_hub_json_contents(raw: &str) -> Result<(), String> {
    let parsed: serde_json::Value =
        serde_json::from_str(raw).map_err(|e| format!("解析 hub.json 失败：{e}"))?;
    if parsed.get("direct_pipe").and_then(|v| v.as_bool()) != Some(true) {
        return Err(format!("hub.json 缺少 direct_pipe=true：{raw}"));
    }
    for key in ["node", "main"] {
        let valid = parsed
            .get(key)
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.trim().is_empty());
        if !valid {
            return Err(format!("hub.json 缺少非空字段 {key}"));
        }
    }
    Ok(())
}

fn verify_installed_hub_shim(hub_home_dir: &Path, refreshed_path: &str) -> Result<(), String> {
    let hub_bin_dir = hub_home_dir.join("run").join("bin");
    let hub_bin = if cfg!(windows) {
        hub_bin_dir.join("hub.exe")
    } else {
        hub_bin_dir.join("hub")
    };
    if !hub_bin.is_file() {
        return Err(format!("守护进程未安装 hub 启动器：{}", hub_bin.display()));
    }
    #[cfg(windows)]
    {
        let hub_json_path = hub_bin_dir.join("hub.json");
        let raw = fs::read_to_string(&hub_json_path)
            .map_err(|e| format!("读取 {} 失败：{e}", hub_json_path.display()))?;
        verify_hub_json_contents(&raw)?;
    }

    let child_path = std::env::join_paths(
        std::iter::once(hub_bin_dir.clone()).chain(std::env::split_paths(refreshed_path)),
    )
    .map_err(|e| format!("拼装自检 PATH 失败：{e}"))?;

    #[cfg(windows)]
    {
        let where_out = Command::new("where.exe")
            .arg("hub")
            .env("PATH", &child_path)
            .output()
            .map_err(|e| format!("执行 where.exe hub 失败：{e}"))?;
        if !where_out.status.success() {
            return Err(format!(
                "where.exe hub 失败（{:?}）：{}",
                where_out.status.code(),
                String::from_utf8_lossy(&where_out.stderr).trim()
            ));
        }
        let stdout = String::from_utf8_lossy(&where_out.stdout);
        let first = stdout
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .ok_or_else(|| "where.exe hub 未返回任何路径".to_string())?;
        if normalize_path_key(Path::new(first)) != normalize_path_key(&hub_bin) {
            return Err(format!(
                "where.exe hub 命中了意外路径：{first}（期望 {}）",
                hub_bin.display()
            ));
        }
    }

    let help_out = Command::new(&hub_bin)
        .arg("--help")
        .env("PATH", &child_path)
        .output()
        .map_err(|e| format!("执行 {} --help 失败：{e}", hub_bin.display()))?;
    if !help_out.status.success() {
        return Err(format!(
            "hub --help 退出异常（{:?}）：{}",
            help_out.status.code(),
            String::from_utf8_lossy(&help_out.stderr).trim()
        ));
    }
    if String::from_utf8_lossy(&help_out.stdout).trim().is_empty() {
        return Err("hub --help 返回了空输出".to_string());
    }
    Ok(())
}

fn remove_dir_with_bounded_retry(dir: &Path) -> Result<(), String> {
    let delays_ms = [100u64, 250, 500, 1000];
    let mut last_err = None;
    for (attempt, delay) in std::iter::once(0u64).chain(delays_ms).enumerate() {
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        match fs::remove_dir_all(dir) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => {
                last_err = Some(format!("第 {} 次清理临时目录失败：{err}", attempt + 1));
            }
        }
    }
    Err(last_err.unwrap_or_else(|| "清理自检临时目录失败".to_string()))
}

pub fn run_headless_self_test() -> Result<String, String> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let pid = std::process::id();
    let temp_root = std::env::temp_dir().join(format!("fusa-st-{pid}-{ts}"));
    let app_data_dir = temp_root.join("app");
    let hub_home_dir = temp_root.join("hub");
    fs::create_dir_all(&app_data_dir).map_err(|e| format!("创建临时 app 目录失败：{e}"))?;
    fs::create_dir_all(&hub_home_dir).map_err(|e| format!("创建临时 hub 目录失败：{e}"))?;

    let result = run_self_test_inner(&app_data_dir, &hub_home_dir);
    let cleanup_res = remove_dir_with_bounded_retry(&temp_root);
    match (result, cleanup_res) {
        (Ok(summary), Ok(())) => Ok(summary),
        (Err(err), _) => Err(err),
        (Ok(_), Err(clean_err)) => Err(format!(
            "守护进程关机后临时目录仍存在文件句柄锁残留：{clean_err}"
        )),
    }
}

fn run_self_test_inner(app_data_dir: &Path, hub_home_dir: &Path) -> Result<String, String> {
    refresh_current_process_path(&[]);

    let runtime_cfg = resolve_native_runtime_config(
        app_data_dir.to_path_buf(),
        hub_home_dir.to_path_buf(),
        None,
        Vec::new(),
    )?;

    let contract = DesktopContract::embedded().map_err(|e| e.to_string())?;
    let runtime = NativeDaemonRuntime::new(runtime_cfg.clone());
    runtime
        .verify_runtime_integrity()
        .map_err(|e| format!("运行时完整性校验失败：{e}"))?;

    #[cfg(windows)]
    {
        let fusa_run = runtime_cfg.fusa_run_path();
        let probe_state = hub_home_dir.join("state");
        fs::create_dir_all(&probe_state).map_err(|e| e.to_string())?;
        let out = Command::new(&fusa_run)
            .args(["probe", "--state-dir"])
            .arg(&probe_state)
            .output()
            .map_err(|e| format!("执行 fusa-run.exe probe 失败：{e}"))?;
        if !out.status.success() {
            return Err(format!(
                "fusa-run.exe probe 失败（{:?}）：{}",
                out.status.code(),
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        let node_dir = runtime_cfg
            .node_exe_path
            .parent()
            .ok_or_else(|| "无法读取随包 node 目录".to_string())?;
        for rel in ["npm.cmd", "npx.cmd", r"node_modules\npm\bin\npm-cli.js"] {
            let p = node_dir.join(rel);
            if !p.is_file() {
                return Err(format!(
                    "随包 Node 24 运行时缺少免管理员安装所需的 npm 组件：{}",
                    p.display()
                ));
            }
        }
    }

    let preflight = run_desktop_preflight_probe(&runtime_cfg)?;
    if preflight.vendors.is_empty() {
        return Err("desktop-preflight.ts 返回了空的厂商清单".to_string());
    }

    {
        let mxc_check_out = Command::new(&runtime_cfg.node_exe_path)
            .current_dir(&runtime_cfg.daemon_root_dir)
            .args([
                "--input-type=module",
                "-e",
                r#"import("./src/daemon/platform/win32/mxc-readonly.ts").then((m) => {
                  const st = m.probeWin32MxcSupport({ platform: "win32", forceRefresh: true });
                  if (st.reason === "sdk_load_failed") {
                    console.error(st.detail ?? "sdk_load_failed");
                    process.exit(1);
                  }
                });"#,
            ])
            .output()
            .map_err(|e| format!("执行随包 @microsoft/mxc-sdk 加载自检失败：{e}"))?;
        if !mxc_check_out.status.success() {
            return Err(format!(
                "随包运行时加载 @microsoft/mxc-sdk/v1 失败：{}",
                String::from_utf8_lossy(&mxc_check_out.stderr).trim()
            ));
        }
    }

    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("分配空闲端口失败：{e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取空闲端口失败：{e}"))?
        .port();
    drop(listener);

    let supervisor = DaemonSupervisor::new(
        contract.clone(),
        port,
        app_data_dir,
        runtime,
        UreqHostHttpClient,
        SystemClock,
    )
    .map_err(|e| format!("初始化 DaemonSupervisor 失败：{e}"))?;

    let snap = match supervisor.ensure_running() {
        Ok(s) => s,
        Err(err) => {
            let log_tail = fs::read_to_string(supervisor.host_log_path()).unwrap_or_default();
            return Err(format!(
                "拉起原生守护进程失败：{err}\n--- desktop-daemon.log ---\n{log_tail}"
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
            return Err(format!("守护进程未进入 Owned Running 状态：{other:?}"));
        }
    };

    let Some(session_cookie) = supervisor.session_cookie() else {
        let _ = supervisor.shutdown();
        return Err("守护进程就绪但未成功兑换 SessionCookie".to_string());
    };

    let verify_result = (|| -> Result<(), String> {
        let client = UreqHostHttpClient;
        let (unauth_status, _) = client
            .request_health(port, None, &contract, Duration::from_secs(3))
            .map_err(|e| format!("请求未鉴权 GET /api/health 失败：{e}"))?;
        if unauth_status != 401 {
            return Err(format!(
                "未携带 Cookie 的 GET /api/health 应返回 401，实际返回 {unauth_status}"
            ));
        }

        let wrong_token =
            SecretUiToken::new("wrong_self_test_token_0000000000").map_err(|e| e.to_string())?;
        if client
            .exchange_session_cookie(port, &wrong_token, Duration::from_secs(3))
            .is_ok()
        {
            return Err("错误 ui-token 请求 POST /auth 竟被接受".to_string());
        }

        let (ok_status, health_report) = client
            .request_health(
                port,
                Some(&session_cookie),
                &contract,
                Duration::from_secs(3),
            )
            .map_err(|e| format!("请求已鉴权 GET /api/health 失败：{e}"))?;
        if ok_status != 200 {
            return Err(format!(
                "携带合法 Cookie 的 GET /api/health 应返回 200，实际返回 {ok_status}"
            ));
        }
        let expected = DaemonHealthReport {
            ok: true,
            product: contract.product.clone(),
            protocol_version: contract.protocol_version,
            instance_id: instance_id.clone(),
        };
        if health_report.as_ref() != Some(&expected) {
            return Err(format!(
                "GET /api/health 响应内容不匹配：实际 {health_report:?}，期望 {expected:?}"
            ));
        }
        let daemon_path =
            build_refreshed_path_env(&child_path_prepend_dirs(&runtime_cfg.node_exe_path));
        verify_daemon_path_excludes_helpers(&daemon_path, &runtime_cfg.win_helpers_dir)?;
        verify_installed_hub_shim(hub_home_dir, &daemon_path)?;
        Ok(())
    })();

    let shutdown_started = Instant::now();
    let stop_snap = supervisor.shutdown();
    let shutdown_ms = shutdown_started.elapsed().as_millis();

    verify_result?;

    if stop_snap.state != SupervisorState::Stopped {
        return Err(format!(
            "关机后状态应为 Stopped，实际为 {:?}",
            stop_snap.state
        ));
    }
    if shutdown_ms >= 15_000 {
        return Err(format!(
            "守护进程优雅关机耗时过长（{shutdown_ms} ms），疑似未响应 admin 管道关机"
        ));
    }

    if let Some(pid) = daemon_pid {
        let wait_dead = Instant::now() + Duration::from_secs(3);
        while Instant::now() < wait_dead && NativeDaemonRuntime::is_pid_probably_alive(pid) {
            std::thread::sleep(Duration::from_millis(50));
        }
        if NativeDaemonRuntime::is_pid_probably_alive(pid) {
            return Err(format!("关机后守护进程 PID {pid} 仍然存活"));
        }
    }

    if matches!(
        UreqHostHttpClient.probe_status(port, &contract),
        ProbeOutcome::Verified(_)
    ) {
        return Err(format!("关机后端口 127.0.0.1:{port} 仍在响应"));
    }

    #[cfg(windows)]
    {
        let admin_pipe = admin_named_pipe_path(hub_home_dir);
        let pipe_deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < pipe_deadline && !is_windows_named_pipe_absent(&admin_pipe) {
            std::thread::sleep(Duration::from_millis(50));
        }
        if !is_windows_named_pipe_absent(&admin_pipe) {
            return Err(format!("关机后管理命名管道仍未释放：{admin_pipe}"));
        }
    }

    Ok(format!(
        "[fusa-self-test] PASS port={port} pid={daemon_pid:?} instance={instance_id} shutdownMs={shutdown_ms} vendors={}",
        preflight.vendors.len()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_daemon_path_rejects_win_helpers_dir_and_accepts_clean_path() {
        let helpers = Path::new(if cfg!(windows) {
            r"C:\Bellwood\bin"
        } else {
            "/opt/bellwood/bin"
        });
        let clean = std::env::join_paths([Path::new(if cfg!(windows) {
            r"C:\Bellwood\node"
        } else {
            "/opt/bellwood/node"
        })])
        .unwrap()
        .to_string_lossy()
        .into_owned();
        assert!(verify_daemon_path_excludes_helpers(&clean, helpers).is_ok());

        let polluted = std::env::join_paths([helpers, Path::new("/usr/bin")])
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(verify_daemon_path_excludes_helpers(&polluted, helpers).is_err());
    }

    #[test]
    fn verify_hub_json_contents_requires_direct_pipe_and_paths() {
        assert!(verify_hub_json_contents(
            r#"{"node":"C:\\node.exe","main":"C:\\main.ts","direct_pipe":true}"#
        )
        .is_ok());
        assert!(verify_hub_json_contents(
            r#"{"node":"C:\\node.exe","main":"C:\\main.ts","direct_pipe":false}"#
        )
        .is_err());
        assert!(
            verify_hub_json_contents(r#"{"node":"","main":"C:\\main.ts","direct_pipe":true}"#)
                .is_err()
        );
    }

    #[test]
    fn normalize_path_key_strips_verbatim_prefix_and_canonicalizes_existing_paths() {
        assert_eq!(
            normalize_path_key(Path::new(r"\\?\C:\Users\runneradmin\hub.exe")),
            normalize_path_key(Path::new(r"C:\Users\runneradmin\hub.exe"))
        );
        assert!(
            normalize_path_key(Path::new(r"\\?\UNC\server\share\hub.exe")).starts_with(r"\\?\")
        );
        let tmp = tempfile::tempdir().unwrap();
        let nested = tmp.path().join("hub.exe");
        fs::write(&nested, b"stub").unwrap();
        let dot_path = tmp.path().join(".").join("hub.exe");
        assert_eq!(normalize_path_key(&nested), normalize_path_key(&dot_path));
    }
}
