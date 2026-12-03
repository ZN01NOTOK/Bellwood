use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use fusa_supervisor::{
    build_refreshed_path_env, child_path_prepend_dirs, DaemonOwnership, DaemonSupervisor,
    DesktopContract, NativeRuntimeConfig, StartupPhase, SupervisorSnapshot, SupervisorState,
};
use serde::{Deserialize, Serialize};

const DEFAULT_GIT_WINDOWS_INSTALL_CMD: &str = "winget install --id Git.Git -e --source winget";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorGuideEntry {
    pub id: String,
    pub label: String,
    pub command: String,
    pub install_command: String,
    pub login_command: String,
    pub installed: bool,
    #[serde(default)]
    pub binary_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPreflightSummary {
    pub git_installed: bool,
    #[serde(default)]
    pub git_path: Option<String>,
    pub git_install_command: String,
    pub vendors: Vec<VendorGuideEntry>,
}

impl Default for DesktopPreflightSummary {
    fn default() -> Self {
        Self {
            git_installed: true,
            git_path: None,
            git_install_command: DEFAULT_GIT_WINDOWS_INSTALL_CMD.to_string(),
            vendors: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapViewModel {
    pub tone: String,
    pub title: String,
    pub detail: String,
    pub error: Option<String>,
    pub can_retry: bool,
    pub can_open_logs: bool,
}

impl Default for BootstrapViewModel {
    fn default() -> Self {
        Self {
            tone: "working".to_string(),
            title: "Starting Bellwood…".to_string(),
            detail: String::new(),
            error: None,
            can_retry: false,
            can_open_logs: true,
        }
    }
}

pub fn derive_view_from_supervisor(snap: &SupervisorSnapshot) -> BootstrapViewModel {
    match &snap.state {
        SupervisorState::Idle => BootstrapViewModel::default(),
        SupervisorState::Starting { phase, .. } => {
            let (title, detail) = match phase {
                StartupPhase::CheckingPortAndEnvironment | StartupPhase::LaunchingDaemon => (
                    "Starting Bellwood…".to_string(),
                    format!("127.0.0.1:{}", snap.port),
                ),
                StartupPhase::WaitingForReady {
                    elapsed_ms,
                    budget_ms,
                } => (
                    "Starting Bellwood…".to_string(),
                    if *elapsed_ms >= 1_000 {
                        format!("{}s / {}s", elapsed_ms / 1000, budget_ms / 1000)
                    } else {
                        format!("127.0.0.1:{}", snap.port)
                    },
                ),
                StartupPhase::ExchangingSession => (
                    "Signing in…".to_string(),
                    format!("127.0.0.1:{}", snap.port),
                ),
            };
            BootstrapViewModel {
                tone: "working".to_string(),
                title,
                detail,
                error: None,
                can_retry: false,
                can_open_logs: true,
            }
        }
        SupervisorState::Running { ownership, .. } => BootstrapViewModel {
            tone: "ready".to_string(),
            title: "Running".to_string(),
            detail: if *ownership == DaemonOwnership::ExternalManaged {
                format!("127.0.0.1:{} (external)", snap.port)
            } else {
                format!("127.0.0.1:{}", snap.port)
            },
            error: None,
            can_retry: false,
            can_open_logs: true,
        },
        SupervisorState::BackingOff {
            attempt,
            max_attempts,
            delay_ms,
            last_crash,
            ..
        } => BootstrapViewModel {
            tone: "working".to_string(),
            title: format!("Restarting ({attempt}/{max_attempts})…"),
            detail: format!("Retrying in {}s", (*delay_ms).div_ceil(1000).max(1)),
            error: Some(last_crash.menu_reason.clone()),
            can_retry: true,
            can_open_logs: true,
        },
        SupervisorState::Stopping { .. } => BootstrapViewModel {
            tone: "working".to_string(),
            title: "Stopping…".to_string(),
            detail: String::new(),
            error: None,
            can_retry: false,
            can_open_logs: true,
        },
        SupervisorState::Stopped => BootstrapViewModel {
            tone: "muted".to_string(),
            title: "Stopped".to_string(),
            detail: String::new(),
            error: None,
            can_retry: true,
            can_open_logs: true,
        },
        SupervisorState::Faulted { fault, .. } => BootstrapViewModel {
            tone: "error".to_string(),
            title: "Unable to start".to_string(),
            detail: String::new(),
            error: Some(fault.user_message()),
            can_retry: true,
            can_open_logs: true,
        },
    }
}

pub fn run_desktop_preflight_probe(
    runtime_cfg: &NativeRuntimeConfig,
) -> Result<DesktopPreflightSummary, String> {
    let script = runtime_cfg
        .daemon_root_dir
        .join("src/daemon/desktop-preflight.ts");
    if !script.is_file() {
        return Err(format!("Missing preflight script: {}", script.display()));
    }
    let prepend = child_path_prepend_dirs(&runtime_cfg.node_exe_path);
    let refreshed_path = build_refreshed_path_env(&prepend);

    let mut cmd = Command::new(&runtime_cfg.node_exe_path);
    cmd.current_dir(&runtime_cfg.daemon_root_dir)
        .arg(&script)
        .env("PATH", &refreshed_path)
        .env("AGENT_HUB_HOME", &runtime_cfg.hub_home_dir)
        .env("AGENT_HUB_WIN_HELPERS", &runtime_cfg.win_helpers_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let out = cmd
        .output()
        .map_err(|e| format!("Failed to run desktop-preflight.ts: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "desktop-preflight.ts exited with {:?}: {}",
            out.status.code(),
            stderr.trim()
        ));
    }
    serde_json::from_slice::<DesktopPreflightSummary>(&out.stdout)
        .map_err(|e| format!("Failed to parse desktop-preflight.ts JSON: {e}"))
}

type ViewCallback = Arc<dyn Fn(BootstrapViewModel) + Send + Sync>;
type NavigateCallback = Arc<dyn Fn() + Send + Sync>;

pub struct DesktopController {
    pub app_data_dir: PathBuf,
    pub contract: DesktopContract,
    pub supervisor: Arc<DaemonSupervisor>,
    view: Mutex<BootstrapViewModel>,
    workflow_running: AtomicBool,
    navigated_to_daemon: AtomicBool,
    on_view_changed: Mutex<Option<ViewCallback>>,
    on_ready_to_navigate: Mutex<Option<NavigateCallback>>,
}

impl DesktopController {
    pub fn new(runtime_config: NativeRuntimeConfig) -> Result<Arc<Self>, String> {
        let app_data_dir = runtime_config.app_data_dir.clone();
        let contract = DesktopContract::embedded().map_err(|e| e.to_string())?;
        let supervisor =
            DaemonSupervisor::with_native_defaults(runtime_config).map_err(|e| e.to_string())?;

        let ctrl = Arc::new(Self {
            app_data_dir,
            contract,
            supervisor,
            view: Mutex::new(BootstrapViewModel::default()),
            workflow_running: AtomicBool::new(false),
            navigated_to_daemon: AtomicBool::new(false),
            on_view_changed: Mutex::new(None),
            on_ready_to_navigate: Mutex::new(None),
        });

        let weak_ctrl = Arc::downgrade(&ctrl);
        ctrl.supervisor.set_observer(Arc::new(move |snap| {
            if let Some(c) = weak_ctrl.upgrade() {
                c.on_supervisor_snapshot(snap);
            }
        }));

        Ok(ctrl)
    }

    pub fn set_callbacks(&self, on_view: ViewCallback, on_navigate: NavigateCallback) {
        *self.on_view_changed.lock().unwrap() = Some(on_view);
        *self.on_ready_to_navigate.lock().unwrap() = Some(on_navigate);
    }

    pub fn current_view(&self) -> BootstrapViewModel {
        self.view.lock().unwrap().clone()
    }

    fn set_view(&self, next: BootstrapViewModel) {
        *self.view.lock().unwrap() = next.clone();
        if let Some(cb) = self.on_view_changed.lock().unwrap().clone() {
            cb(next);
        }
    }

    fn on_supervisor_snapshot(&self, snap: SupervisorSnapshot) {
        let next = derive_view_from_supervisor(&snap);
        let auto_nav = matches!(snap.state, SupervisorState::Running { .. })
            && !self.navigated_to_daemon.load(Ordering::SeqCst);
        self.set_view(next);
        if auto_nav {
            self.trigger_navigate_to_workspace();
        }
    }

    pub fn trigger_navigate_to_workspace(&self) {
        self.navigated_to_daemon.store(true, Ordering::SeqCst);
        if let Some(cb) = self.on_ready_to_navigate.lock().unwrap().clone() {
            cb();
        }
    }

    pub fn reset_navigation_flag(&self) {
        self.navigated_to_daemon.store(false, Ordering::SeqCst);
    }

    pub fn has_navigated_to_daemon(&self) -> bool {
        self.navigated_to_daemon.load(Ordering::SeqCst)
    }

    pub fn report_navigation_error(&self, detail: String) {
        self.reset_navigation_flag();
        self.supervisor
            .log_event(&format!("Desktop navigation failed: {detail}"));
        self.set_view(BootstrapViewModel {
            tone: "error".to_string(),
            title: "Unable to open workbench".to_string(),
            detail: String::new(),
            error: Some(detail),
            can_retry: true,
            can_open_logs: true,
        });
    }

    pub fn report_cookie_sync_error(&self, detail: String) {
        self.supervisor
            .log_event(&format!("Desktop session cookie sync failed: {detail}"));
    }

    pub fn spawn_bootstrap_workflow(self: &Arc<Self>) {
        if self
            .workflow_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let this = Arc::clone(self);
        thread::spawn(move || {
            struct Guard<'a>(&'a AtomicBool);
            impl Drop for Guard<'_> {
                fn drop(&mut self) {
                    self.0.store(false, Ordering::SeqCst);
                }
            }
            let _guard = Guard(&this.workflow_running);
            this.run_bootstrap_blocking();
        });
    }

    fn run_bootstrap_blocking(self: &Arc<Self>) {
        fusa_supervisor::refresh_current_process_path(&[]);
        let _ = self.supervisor.ensure_running();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn desktop_preflight_omits_win_helpers_dir_from_path_and_sets_env() {
        let Some(node_bin) = std::env::var_os("PATH").and_then(|path_var| {
            let names: &[&str] = if cfg!(windows) {
                &["node.exe", "node"]
            } else {
                &["node"]
            };
            std::env::split_paths(&path_var).find_map(|dir| {
                names
                    .iter()
                    .map(|name| dir.join(name))
                    .find(|candidate| candidate.is_file())
            })
        }) else {
            return;
        };

        let tmp = TempDir::new().unwrap();
        let bin_dir = tmp.path().join("win-helpers-bin");
        let daemon_dir = tmp.path().join("daemon");
        let src_daemon = daemon_dir.join("src/daemon");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&src_daemon).unwrap();

        let fake_preflight = r#"
const pathVal = process.env.PATH ?? process.env.Path ?? "";
const helpers = process.env.AGENT_HUB_WIN_HELPERS ?? "";
const summary = {
  gitInstalled: true,
  gitPath: `${helpers}|${pathVal}`,
  gitInstallCommand: "git --version",
  vendors: [],
};
process.stdout.write(`${JSON.stringify(summary)}\n`);
"#;
        fs::write(src_daemon.join("desktop-preflight.ts"), fake_preflight).unwrap();
        fs::write(
            daemon_dir.join("package.json"),
            r#"{"name":"fake-preflight","type":"module"}"#,
        )
        .unwrap();

        let cfg = NativeRuntimeConfig {
            app_data_dir: tmp.path().join("app"),
            hub_home_dir: tmp.path().join("hub"),
            node_exe_path: node_bin,
            daemon_root_dir: daemon_dir,
            win_helpers_dir: bin_dir.clone(),
            manifest_path: None,
            extra_envs: Vec::new(),
        };

        let report = run_desktop_preflight_probe(&cfg).unwrap();
        let raw = report.git_path.unwrap();
        let (helpers_env, child_path) = raw.split_once('|').unwrap();
        assert_eq!(helpers_env, bin_dir.to_string_lossy().as_ref());
        let norm = |p: &std::path::Path| {
            let s = p.to_string_lossy().replace('/', "\\");
            let trimmed = s.trim_end_matches('\\');
            if cfg!(windows) {
                trimmed.to_ascii_lowercase()
            } else {
                trimmed.to_string()
            }
        };
        assert!(
            !std::env::split_paths(child_path).any(|p| norm(&p) == norm(&bin_dir)),
            "preflight PATH must not expose win_helpers_dir ({}), got PATH={child_path}",
            bin_dir.display()
        );
    }

    #[test]
    fn report_navigation_error_resets_flag_and_exposes_retry_button() {
        let tmp = TempDir::new().unwrap();
        let cfg = NativeRuntimeConfig {
            app_data_dir: tmp.path().join("app"),
            hub_home_dir: tmp.path().join("hub"),
            node_exe_path: tmp.path().join("node.exe"),
            daemon_root_dir: tmp.path().join("daemon"),
            win_helpers_dir: tmp.path().join("bin"),
            manifest_path: None,
            extra_envs: Vec::new(),
        };
        let ctrl = DesktopController::new(cfg).unwrap();
        let emitted = Arc::new(Mutex::new(Vec::<BootstrapViewModel>::new()));
        let emitted_clone = Arc::clone(&emitted);
        ctrl.set_callbacks(
            Arc::new(move |view| emitted_clone.lock().unwrap().push(view)),
            Arc::new(|| {}),
        );

        ctrl.trigger_navigate_to_workspace();
        assert!(ctrl.has_navigated_to_daemon());

        ctrl.report_navigation_error("WebView2 set_cookie failed".to_string());
        assert!(!ctrl.has_navigated_to_daemon());
        let view = ctrl.current_view();
        assert_eq!(view.tone, "error");
        assert!(view.can_retry);
        assert_eq!(view.error.as_deref(), Some("WebView2 set_cookie failed"));
        assert_eq!(emitted.lock().unwrap().last(), Some(&view));
        let log = fs::read_to_string(ctrl.supervisor.host_log_path()).unwrap_or_default();
        assert!(log.contains("WebView2 set_cookie failed"));
    }
}
