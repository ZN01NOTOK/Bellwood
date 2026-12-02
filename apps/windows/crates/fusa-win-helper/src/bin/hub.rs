use fusa_win_helper::pipe_http::{
    is_help_invocation, valid_token_chars, HubCliPipeRequest, HubCliPipeResponse,
};
use serde::Deserialize;
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Deserialize)]
struct HubShimConfig {
    node: String,
    main: String,
    #[serde(default)]
    #[cfg_attr(not(windows), allow(dead_code))]
    direct_pipe: bool,
}

#[derive(Debug)]
enum ConfigLoadError {
    CurrentExe {
        detail: String,
    },
    NoParentDir {
        exe: PathBuf,
    },
    ReadIo {
        path: PathBuf,
        source: io::Error,
    },
    ParseJson {
        path: PathBuf,
        source: serde_json::Error,
    },
}

fn io_kind_label(kind: io::ErrorKind) -> String {
    match kind {
        io::ErrorKind::NotFound => "NotFound".to_string(),
        io::ErrorKind::PermissionDenied => "PermissionDenied".to_string(),
        other => format!("{other:?}"),
    }
}

fn format_os_error(err: &io::Error) -> String {
    match err.raw_os_error() {
        Some(code) => code.to_string(),
        None => "none".to_string(),
    }
}

fn format_io_error_fields(err: &io::Error) -> String {
    format!(
        "error={} os_error={} detail={err}",
        io_kind_label(err.kind()),
        format_os_error(err)
    )
}

impl ConfigLoadError {
    fn headline(&self) -> &'static str {
        match self {
            Self::ReadIo { source, .. } if source.kind() == io::ErrorKind::NotFound => {
                "hub：无法直连 HUB_SOCK 管道，且同目录未找到 hub.json 配置文件（NotFound）"
            }
            Self::ReadIo { source, .. } if source.kind() == io::ErrorKind::PermissionDenied => {
                "hub：无法直连 HUB_SOCK 管道，且读取同目录 hub.json 被拒绝（PermissionDenied）"
            }
            Self::ParseJson { .. } => {
                "hub：无法直连 HUB_SOCK 管道，且同目录 hub.json 解析失败（ParseError）"
            }
            _ => "hub：无法直连 HUB_SOCK 管道，且同目录 hub.json 不可用",
        }
    }

    fn detail_line(&self) -> String {
        match self {
            Self::CurrentExe { detail } => format!("stage=current_exe {detail}"),
            Self::NoParentDir { exe } => {
                format!("error=NoParentDir path={}", exe.display())
            }
            Self::ReadIo { path, source } => {
                format!("{} path={}", format_io_error_fields(source), path.display())
            }
            Self::ParseJson { path, source } => {
                format!("error=ParseError path={} detail={source}", path.display())
            }
        }
    }
}

fn read_config_from_exe(exe: &Path) -> Result<HubShimConfig, ConfigLoadError> {
    let Some(dir) = exe.parent() else {
        return Err(ConfigLoadError::NoParentDir {
            exe: exe.to_path_buf(),
        });
    };
    let json_path: PathBuf = dir.join("hub.json");
    let content = fs::read_to_string(&json_path).map_err(|source| ConfigLoadError::ReadIo {
        path: json_path.clone(),
        source,
    })?;
    serde_json::from_str::<HubShimConfig>(&content).map_err(|source| ConfigLoadError::ParseJson {
        path: json_path,
        source,
    })
}

fn read_adjacent_config(exe: Result<&Path, &io::Error>) -> Result<HubShimConfig, ConfigLoadError> {
    match exe {
        Ok(path) => read_config_from_exe(path),
        Err(err) => Err(ConfigLoadError::CurrentExe {
            detail: format_io_error_fields(err),
        }),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnvPresence {
    Present,
    Missing,
}

impl EnvPresence {
    fn from_var(val: Option<&OsStr>) -> Self {
        if val.is_some() {
            Self::Present
        } else {
            Self::Missing
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Present => "present",
            Self::Missing => "missing",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct HubEnvSummary {
    hub_sock: EnvPresence,
    hub_token: EnvPresence,
}

impl HubEnvSummary {
    fn from_process_env() -> Self {
        Self {
            hub_sock: EnvPresence::from_var(env::var_os("HUB_SOCK").as_deref()),
            hub_token: EnvPresence::from_var(env::var_os("HUB_TOKEN").as_deref()),
        }
    }

    fn detail_line(self) -> String {
        format!(
            "HUB_SOCK={} HUB_TOKEN={}",
            self.hub_sock.as_str(),
            self.hub_token.as_str()
        )
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum ValidatedWinHubEndpoint {
    LoopbackTcp(u16),
    LocalNamedPipe(String),
    UnsupportedLocalPath,
    ForbiddenRemoteOrUrl,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl ValidatedWinHubEndpoint {
    fn display_endpoint(&self) -> String {
        match self {
            Self::LoopbackTcp(port) => format!("tcp://127.0.0.1:{port}"),
            Self::LocalNamedPipe(pipe_path) => pipe_path.clone(),
            Self::UnsupportedLocalPath => "unsupported_local_path".to_string(),
            Self::ForbiddenRemoteOrUrl => "forbidden_remote_or_url".to_string(),
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug)]
enum DirectPipeFailure {
    SkippedHelp,
    DisabledByConfig,
    NonUtf8Args,
    #[cfg(not(windows))]
    UnsupportedPlatform,
    MissingHubSock,
    NonUnicodeHubSock,
    EmptyHubSock,
    UnsupportedHubSockEndpoint,
    MissingHubToken,
    NonUnicodeHubToken,
    EmptyHubToken,
    InvalidHubTokenChars,
    ReadStdin {
        source: io::Error,
    },
    ConnectTcp {
        endpoint: String,
        source: io::Error,
    },
    ConnectNamedPipe {
        endpoint: String,
        source: io::Error,
    },
    PipeHttpIo {
        endpoint: String,
        source: io::Error,
    },
    HttpNotFound404 {
        endpoint: String,
    },
    UnexpectedHttpResponse {
        endpoint: String,
        status: u16,
        detail: String,
    },
}

impl DirectPipeFailure {
    fn detail_line(&self) -> String {
        match self {
            Self::SkippedHelp => "stage=skipped reason=help_invocation".to_string(),
            Self::DisabledByConfig => "stage=skipped reason=disabled_by_config".to_string(),
            Self::NonUtf8Args => "stage=args reason=non_utf8_args".to_string(),
            #[cfg(not(windows))]
            Self::UnsupportedPlatform => "stage=platform reason=unsupported_platform".to_string(),
            Self::MissingHubSock => "stage=env_check reason=hub_sock_missing".to_string(),
            Self::NonUnicodeHubSock => "stage=env_check reason=hub_sock_non_utf8".to_string(),
            Self::EmptyHubSock => "stage=env_check reason=hub_sock_empty".to_string(),
            Self::UnsupportedHubSockEndpoint => {
                "stage=endpoint_check reason=unsupported_local_path".to_string()
            }
            Self::MissingHubToken => "stage=env_check reason=hub_token_missing".to_string(),
            Self::NonUnicodeHubToken => "stage=env_check reason=hub_token_non_utf8".to_string(),
            Self::EmptyHubToken => "stage=env_check reason=hub_token_empty".to_string(),
            Self::InvalidHubTokenChars => {
                "stage=env_check reason=hub_token_invalid_chars".to_string()
            }
            Self::ReadStdin { source } => {
                format!("stage=read_stdin {}", format_io_error_fields(source))
            }
            Self::ConnectTcp { endpoint, source } => format!(
                "stage=connect_tcp endpoint={endpoint} {}",
                format_io_error_fields(source)
            ),
            Self::ConnectNamedPipe { endpoint, source } => format!(
                "stage=connect_named_pipe endpoint={endpoint} {}",
                format_io_error_fields(source)
            ),
            Self::PipeHttpIo { endpoint, source } => format!(
                "stage=pipe_http_io endpoint={endpoint} {}",
                format_io_error_fields(source)
            ),
            Self::HttpNotFound404 { endpoint } => {
                format!("stage=http_response endpoint={endpoint} status=404")
            }
            Self::UnexpectedHttpResponse {
                endpoint,
                status,
                detail,
            } => format!("stage=http_response endpoint={endpoint} status={status} detail={detail}"),
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug)]
enum DirectPipeOutcome {
    Exit(i32),
    Fallback(DirectPipeFailure),
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_loopback_tcp_endpoint(raw: &str) -> Option<u16> {
    let port_str = raw.trim().strip_prefix("tcp://127.0.0.1:")?;
    if port_str.starts_with('0') || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port = port_str.parse::<u16>().ok()?;
    (port > 0).then_some(port)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn classify_win_hub_endpoint(raw: &str) -> ValidatedWinHubEndpoint {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return ValidatedWinHubEndpoint::UnsupportedLocalPath;
    }
    if let Some(port) = parse_loopback_tcp_endpoint(trimmed) {
        return ValidatedWinHubEndpoint::LoopbackTcp(port);
    }
    if let Some(pipe_name) = trimmed.strip_prefix(r"\\.\pipe\") {
        if !pipe_name.is_empty() && !pipe_name.contains('\\') && !pipe_name.contains('/') {
            return ValidatedWinHubEndpoint::LocalNamedPipe(trimmed.to_string());
        }
        return ValidatedWinHubEndpoint::ForbiddenRemoteOrUrl;
    }
    let bytes = trimmed.as_bytes();
    let is_drive_path = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    if !is_drive_path {
        if let Some(colon) = trimmed.find(':') {
            let scheme = &trimmed[..colon];
            if !scheme.is_empty()
                && scheme
                    .bytes()
                    .next()
                    .is_some_and(|b| b.is_ascii_alphabetic())
                && scheme
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
            {
                return ValidatedWinHubEndpoint::ForbiddenRemoteOrUrl;
            }
        }
    }
    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        return ValidatedWinHubEndpoint::ForbiddenRemoteOrUrl;
    }
    ValidatedWinHubEndpoint::UnsupportedLocalPath
}

#[cfg_attr(not(windows), allow(dead_code))]
fn try_direct_pipe_with<Out: Write, ErrOut: Write>(
    args: &[String],
    cwd: &str,
    get_env: impl Fn(&str) -> Result<String, env::VarError>,
    read_stdin: impl FnOnce() -> io::Result<Vec<u8>>,
    send_request: impl FnOnce(
        &ValidatedWinHubEndpoint,
        &str,
        &HubCliPipeRequest<'_>,
    ) -> Result<(u16, Vec<u8>), DirectPipeFailure>,
    io_out: (&mut Out, &mut ErrOut),
) -> DirectPipeOutcome {
    let (stdout, stderr) = io_out;
    if is_help_invocation(args) {
        return DirectPipeOutcome::Fallback(DirectPipeFailure::SkippedHelp);
    }
    let sock = match get_env("HUB_SOCK") {
        Ok(val) if val.trim().is_empty() => {
            return DirectPipeOutcome::Fallback(DirectPipeFailure::EmptyHubSock);
        }
        Ok(val) => val,
        Err(env::VarError::NotPresent) => {
            return DirectPipeOutcome::Fallback(DirectPipeFailure::MissingHubSock);
        }
        Err(env::VarError::NotUnicode(_)) => {
            return DirectPipeOutcome::Fallback(DirectPipeFailure::NonUnicodeHubSock);
        }
    };
    let endpoint = match classify_win_hub_endpoint(&sock) {
        ValidatedWinHubEndpoint::ForbiddenRemoteOrUrl => {
            let msg = "hub：HUB_SOCK 不是合法的本机守护进程地址（仅允许 \\\\.\\pipe\\<名称> 或 tcp://127.0.0.1:<端口>）\n";
            let _ = stderr.write_all(msg.as_bytes());
            let _ = stderr.flush();
            return DirectPipeOutcome::Exit(2);
        }
        ValidatedWinHubEndpoint::UnsupportedLocalPath => {
            return DirectPipeOutcome::Fallback(DirectPipeFailure::UnsupportedHubSockEndpoint);
        }
        valid => valid,
    };
    let token = match get_env("HUB_TOKEN") {
        Ok(val) if val.is_empty() => {
            return DirectPipeOutcome::Fallback(DirectPipeFailure::EmptyHubToken);
        }
        Ok(val) if !valid_token_chars(&val) => {
            return DirectPipeOutcome::Fallback(DirectPipeFailure::InvalidHubTokenChars);
        }
        Ok(val) => val,
        Err(env::VarError::NotPresent) => {
            return DirectPipeOutcome::Fallback(DirectPipeFailure::MissingHubToken);
        }
        Err(env::VarError::NotUnicode(_)) => {
            return DirectPipeOutcome::Fallback(DirectPipeFailure::NonUnicodeHubToken);
        }
    };

    let wants_stdin = args.iter().any(|a| a == "--stdin");
    let mut stdin_utf8: Option<String> = None;
    let mut stdin_invalid_utf8 = false;
    if wants_stdin {
        let buf = match read_stdin() {
            Ok(b) => b,
            Err(source) => {
                return DirectPipeOutcome::Fallback(DirectPipeFailure::ReadStdin { source });
            }
        };
        match String::from_utf8(buf) {
            Ok(s) => stdin_utf8 = Some(s),
            Err(_) => stdin_invalid_utf8 = true,
        }
    }

    let msystem = get_env("MSYSTEM").ok();
    let exepath = get_env("EXEPATH").ok();
    let req = HubCliPipeRequest {
        argv: args,
        cwd,
        msystem: msystem.as_deref(),
        exepath: exepath.as_deref(),
        stdin_utf8: stdin_utf8.as_deref(),
        stdin_invalid_utf8,
    };

    let endpoint_label = endpoint.display_endpoint();
    let (status, body) = match send_request(&endpoint, &token, &req) {
        Ok(pair) => pair,
        Err(DirectPipeFailure::PipeHttpIo { source, .. })
            if source.kind() == io::ErrorKind::TimedOut =>
        {
            let msg = "请求已经发给 agent-hub，但没等到回应（超时）。请求可能已经执行，请先用 `hub status` 确认，别直接重试\n";
            let _ = stderr.write_all(msg.as_bytes());
            let _ = stderr.flush();
            return DirectPipeOutcome::Exit(1);
        }
        Err(failure) => return DirectPipeOutcome::Fallback(failure),
    };
    if status == 404 {
        return DirectPipeOutcome::Fallback(DirectPipeFailure::HttpNotFound404 {
            endpoint: endpoint_label,
        });
    }
    match serde_json::from_slice::<HubCliPipeResponse>(&body) {
        Ok(parsed) => {
            if !parsed.stdout.is_empty() {
                let _ = stdout.write_all(parsed.stdout.as_bytes());
                let _ = stdout.flush();
            }
            if !parsed.stderr.is_empty() {
                let _ = stderr.write_all(parsed.stderr.as_bytes());
                let _ = stderr.flush();
            }
            DirectPipeOutcome::Exit(parsed.exit_code)
        }
        Err(parse_err) => {
            #[derive(Deserialize)]
            struct HubErrBody {
                ok: Option<bool>,
                message: Option<String>,
            }
            if let Ok(err_body) = serde_json::from_slice::<HubErrBody>(&body) {
                if err_body.ok == Some(false) {
                    if let Some(msg) = err_body.message {
                        let line = if msg.ends_with('\n') {
                            msg
                        } else {
                            format!("{msg}\n")
                        };
                        let _ = stderr.write_all(line.as_bytes());
                        let _ = stderr.flush();
                        return DirectPipeOutcome::Exit(1);
                    }
                }
            }
            DirectPipeOutcome::Fallback(DirectPipeFailure::UnexpectedHttpResponse {
                endpoint: endpoint_label,
                status,
                detail: parse_err.to_string(),
            })
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn read_env_var(key: &str) -> Result<String, env::VarError> {
    env::var(key)
}

#[cfg(windows)]
fn try_direct_pipe(args: &[String]) -> DirectPipeOutcome {
    use fusa_win_helper::pipe_http::{send_hub_cli_over_stream, HUB_MAX_STDIN_BYTES};
    use fusa_win_helper::win::pipe::connect_named_pipe;
    use std::io::Read;
    use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpStream};
    use std::time::Duration;

    const HUB_CLI_TIMEOUT: Duration = Duration::from_secs(30);

    let cwd = env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut stdout = io::stdout();
    let mut stderr = io::stderr();

    try_direct_pipe_with(
        args,
        &cwd,
        read_env_var,
        || {
            let mut buf = Vec::new();
            // Read up to HUB_MAX_STDIN_BYTES + 1 byte so the daemon enforces the exact HUB_MAX_BODY_BYTES limit.
            let mut handle = io::stdin().take((HUB_MAX_STDIN_BYTES + 1) as u64);
            handle.read_to_end(&mut buf)?;
            Ok(buf)
        },
        |endpoint, token, req| {
            let endpoint_label = endpoint.display_endpoint();
            match endpoint {
                ValidatedWinHubEndpoint::LoopbackTcp(port) => {
                    let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, *port));
                    let stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))
                        .map_err(|source| DirectPipeFailure::ConnectTcp {
                            endpoint: endpoint_label.clone(),
                            source,
                        })?;
                    let _ = stream.set_read_timeout(Some(HUB_CLI_TIMEOUT));
                    let _ = stream.set_write_timeout(Some(HUB_CLI_TIMEOUT));
                    send_hub_cli_over_stream(stream, token, req).map_err(|source| {
                        DirectPipeFailure::PipeHttpIo {
                            endpoint: endpoint_label,
                            source,
                        }
                    })
                }
                ValidatedWinHubEndpoint::LocalNamedPipe(pipe_path) => {
                    let pipe =
                        connect_named_pipe(pipe_path, Duration::from_secs(5), HUB_CLI_TIMEOUT)
                            .map_err(|source| DirectPipeFailure::ConnectNamedPipe {
                                endpoint: endpoint_label.clone(),
                                source,
                            })?;
                    send_hub_cli_over_stream(pipe, token, req).map_err(|source| {
                        DirectPipeFailure::PipeHttpIo {
                            endpoint: endpoint_label,
                            source,
                        }
                    })
                }
                ValidatedWinHubEndpoint::UnsupportedLocalPath
                | ValidatedWinHubEndpoint::ForbiddenRemoteOrUrl => unreachable!(),
            }
        },
        (&mut stdout, &mut stderr),
    )
}

fn format_exe_line(exe: Result<&Path, &io::Error>) -> String {
    match exe {
        Ok(path) => path.display().to_string(),
        Err(err) => format!("<unavailable: {}>", format_io_error_fields(err)),
    }
}

fn format_failure_diagnostic(
    exe: Result<&Path, &io::Error>,
    cfg_err: &ConfigLoadError,
    env_summary: HubEnvSummary,
    pipe_failure: &DirectPipeFailure,
) -> String {
    format!(
        "{}\n  exe: {}\n  hub.json: {}\n  env: {}\n  direct_pipe: {}",
        cfg_err.headline(),
        format_exe_line(exe),
        cfg_err.detail_line(),
        env_summary.detail_line(),
        pipe_failure.detail_line(),
    )
}

fn format_spawn_failure_diagnostic(
    exe: Result<&Path, &io::Error>,
    cfg: &HubShimConfig,
    spawn_err: &io::Error,
    env_summary: HubEnvSummary,
    pipe_failure: &DirectPipeFailure,
) -> String {
    format!(
        "hub：启动 {} 失败（{}）\n  exe: {}\n  main: {}\n  env: {}\n  direct_pipe: {}",
        cfg.node,
        format_io_error_fields(spawn_err),
        format_exe_line(exe),
        cfg.main,
        env_summary.detail_line(),
        pipe_failure.detail_line(),
    )
}

fn main() {
    let exe_result = env::current_exe();
    let cfg_result = read_adjacent_config(exe_result.as_deref());
    let env_summary = HubEnvSummary::from_process_env();
    let raw_os_args: Vec<_> = env::args_os().skip(1).collect();
    let utf8_args: Option<Vec<String>> = raw_os_args
        .iter()
        .map(|os| os.to_str().map(str::to_string))
        .collect();

    #[cfg(windows)]
    let pipe_failure = {
        let allow_direct = cfg_result.as_ref().map(|c| c.direct_pipe).unwrap_or(true);
        if !allow_direct {
            DirectPipeFailure::DisabledByConfig
        } else if let Some(ref args) = utf8_args {
            match try_direct_pipe(args) {
                DirectPipeOutcome::Exit(code) => std::process::exit(code),
                DirectPipeOutcome::Fallback(failure) => failure,
            }
        } else {
            DirectPipeFailure::NonUtf8Args
        }
    };
    #[cfg(not(windows))]
    let pipe_failure = {
        let _ = utf8_args;
        DirectPipeFailure::UnsupportedPlatform
    };

    let cfg = match cfg_result {
        Ok(cfg) => cfg,
        Err(cfg_err) => {
            eprintln!(
                "{}",
                format_failure_diagnostic(
                    exe_result.as_deref(),
                    &cfg_err,
                    env_summary,
                    &pipe_failure
                )
            );
            std::process::exit(3);
        }
    };

    let status = Command::new(&cfg.node)
        .arg(&cfg.main)
        .args(&raw_os_args)
        .status();
    match status {
        Ok(s) => std::process::exit(s.code().unwrap_or(1)),
        Err(err) => {
            eprintln!(
                "{}",
                format_spawn_failure_diagnostic(
                    exe_result.as_deref(),
                    &cfg,
                    &err,
                    env_summary,
                    &pipe_failure
                )
            );
            std::process::exit(4);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use tempfile::TempDir;

    #[test]
    fn parses_loopback_tcp_endpoint_strictly() {
        assert_eq!(
            parse_loopback_tcp_endpoint("tcp://127.0.0.1:4317"),
            Some(4317)
        );
        assert_eq!(parse_loopback_tcp_endpoint("tcp://127.0.0.1:0"), None);
        assert_eq!(parse_loopback_tcp_endpoint("tcp://127.0.0.1:04317"), None);
        assert_eq!(parse_loopback_tcp_endpoint("tcp://0.0.0.0:4317"), None);
        assert_eq!(parse_loopback_tcp_endpoint("tcp://localhost:4317"), None);
        assert_eq!(
            parse_loopback_tcp_endpoint("tcp://evil.example.com:4317"),
            None
        );
        assert_eq!(parse_loopback_tcp_endpoint(r"\\.\pipe\fusa-abc-hub"), None);

        assert_eq!(
            classify_win_hub_endpoint("tcp://127.0.0.1:4317"),
            ValidatedWinHubEndpoint::LoopbackTcp(4317)
        );
        assert_eq!(
            classify_win_hub_endpoint(r"\\.\pipe\fusa-abc-hub"),
            ValidatedWinHubEndpoint::LocalNamedPipe(r"\\.\pipe\fusa-abc-hub".to_string())
        );
        for forbidden in [
            "tcp://0.0.0.0:4317",
            "tcp://localhost:4317",
            "tcp://192.168.1.10:4317",
            "http://127.0.0.1:4317",
            r"\\evil-smb\pipe\fusa-hub",
            "//evil-smb/pipe/fusa-hub",
            r"\\?\UNC\evil\share\hub.sock",
            r"\\.\pipe\nested\bad",
        ] {
            assert_eq!(
                classify_win_hub_endpoint(forbidden),
                ValidatedWinHubEndpoint::ForbiddenRemoteOrUrl,
                "expected forbidden for {forbidden}"
            );
        }
    }

    #[test]
    fn read_config_distinguishes_not_found_parse_error_and_permission_denied() {
        let tmp = TempDir::new().unwrap();
        let fake_exe = tmp.path().join("hub.exe");

        let missing = read_config_from_exe(&fake_exe).unwrap_err();
        assert!(matches!(
            missing,
            ConfigLoadError::ReadIo { ref source, .. } if source.kind() == io::ErrorKind::NotFound
        ));
        assert!(missing.headline().contains("NotFound"));
        assert!(missing.detail_line().contains("error=NotFound"));

        let json_path = tmp.path().join("hub.json");
        fs::write(&json_path, "{invalid json").unwrap();
        let bad_json = read_config_from_exe(&fake_exe).unwrap_err();
        assert!(matches!(bad_json, ConfigLoadError::ParseJson { .. }));
        assert!(bad_json.headline().contains("ParseError"));
        assert!(bad_json.detail_line().contains("error=ParseError"));

        let perm_err = ConfigLoadError::ReadIo {
            path: json_path.clone(),
            source: io::Error::new(
                io::ErrorKind::PermissionDenied,
                "access is denied (os error 5)",
            ),
        };
        assert!(perm_err.headline().contains("PermissionDenied"));
        assert!(perm_err.detail_line().contains("error=PermissionDenied"));

        fs::write(
            &json_path,
            r#"{"node":"C:\\node\\node.exe","main":"C:\\daemon\\hub.ts","direct_pipe":true}"#,
        )
        .unwrap();
        let ok = read_config_from_exe(&fake_exe).unwrap();
        assert_eq!(ok.node, r"C:\node\node.exe");
        assert!(ok.direct_pipe);
    }

    #[test]
    fn direct_pipe_surfaces_real_os_errors_and_never_leaks_hub_token() {
        let secret_token = "super_secret_hub_token_987654321";
        let pipe = r"\\.\pipe\fusa-123456789abc-hub";
        let env_map: HashMap<&str, String> = [
            ("HUB_SOCK", pipe.to_string()),
            ("HUB_TOKEN", secret_token.to_string()),
        ]
        .into_iter()
        .collect();
        let get_env = |k: &str| env_map.get(k).cloned().ok_or(env::VarError::NotPresent);

        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let outcome = try_direct_pipe_with(
            &["status".to_string()],
            r"C:\repo",
            get_env,
            || Ok(Vec::new()),
            |ep, _tok, _req| {
                Err(DirectPipeFailure::ConnectNamedPipe {
                    endpoint: ep.display_endpoint(),
                    source: io::Error::from_raw_os_error(5),
                })
            },
            (&mut stdout, &mut stderr),
        );

        let failure = match outcome {
            DirectPipeOutcome::Fallback(f) => f,
            DirectPipeOutcome::Exit(code) => panic!("expected Fallback, got Exit({code})"),
        };
        let diag = format_failure_diagnostic(
            Ok(Path::new(r"C:\Users\alice\.agent-hub\run\bin\hub.exe")),
            &ConfigLoadError::ReadIo {
                path: PathBuf::from(r"C:\Users\alice\.agent-hub\run\bin\hub.json"),
                source: io::Error::new(io::ErrorKind::PermissionDenied, "access denied"),
            },
            HubEnvSummary {
                hub_sock: EnvPresence::Present,
                hub_token: EnvPresence::Present,
            },
            &failure,
        );
        assert!(diag.contains(r"exe: C:\Users\alice\.agent-hub\run\bin\hub.exe"));
        assert!(diag.contains("PermissionDenied"));
        assert!(diag.contains("HUB_SOCK=present HUB_TOKEN=present"));
        assert!(diag.contains("stage=connect_named_pipe"));
        assert!(diag.contains("os_error=5"));
        assert!(diag.contains(pipe));
        assert!(
            !diag.contains(secret_token),
            "diagnostic output leaked HUB_TOKEN: {diag}"
        );
    }

    #[test]
    fn direct_pipe_reports_invalid_token_and_missing_env_without_leaking_values() {
        let bad_token = "secret_with spaces_and_newline\r\n";
        let env_map: HashMap<&str, String> = [
            ("HUB_SOCK", "tcp://127.0.0.1:4317".to_string()),
            ("HUB_TOKEN", bad_token.to_string()),
        ]
        .into_iter()
        .collect();

        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let outcome = try_direct_pipe_with(
            &["status".to_string()],
            r"C:\repo",
            |k| env_map.get(k).cloned().ok_or(env::VarError::NotPresent),
            || Ok(Vec::new()),
            |_, _, _| panic!("connector must not run with invalid token"),
            (&mut stdout, &mut stderr),
        );

        let failure = match outcome {
            DirectPipeOutcome::Fallback(f) => f,
            DirectPipeOutcome::Exit(code) => panic!("expected Fallback, got Exit({code})"),
        };
        let line = failure.detail_line();
        assert_eq!(line, "stage=env_check reason=hub_token_invalid_chars");
        assert!(!line.contains("secret_with"));

        let missing_sock = try_direct_pipe_with(
            &["status".to_string()],
            r"C:\repo",
            |_| Err(env::VarError::NotPresent),
            || Ok(Vec::new()),
            |_, _, _| panic!("connector must not run without HUB_SOCK"),
            (&mut stdout, &mut stderr),
        );
        match missing_sock {
            DirectPipeOutcome::Fallback(f) => {
                assert_eq!(f.detail_line(), "stage=env_check reason=hub_sock_missing");
            }
            DirectPipeOutcome::Exit(code) => panic!("expected Fallback, got Exit({code})"),
        }
    }

    #[test]
    fn direct_pipe_reports_pipe_io_and_http_response_failures_and_preserves_timeout() {
        let env_map: HashMap<&str, String> = [
            ("HUB_SOCK", "tcp://127.0.0.1:4317".to_string()),
            ("HUB_TOKEN", "valid_token_123".to_string()),
        ]
        .into_iter()
        .collect();
        let get_env = |k: &str| env_map.get(k).cloned().ok_or(env::VarError::NotPresent);

        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let timeout_outcome = try_direct_pipe_with(
            &["status".to_string()],
            r"C:\repo",
            get_env,
            || Ok(Vec::new()),
            |ep, _, _| {
                Err(DirectPipeFailure::PipeHttpIo {
                    endpoint: ep.display_endpoint(),
                    source: io::Error::new(io::ErrorKind::TimedOut, "timed out"),
                })
            },
            (&mut stdout, &mut stderr),
        );
        assert!(matches!(timeout_outcome, DirectPipeOutcome::Exit(1)));
        assert!(String::from_utf8_lossy(&stderr).contains("超时"));

        stderr.clear();
        let not_found = try_direct_pipe_with(
            &["status".to_string()],
            r"C:\repo",
            get_env,
            || Ok(Vec::new()),
            |_, _, _| Ok((404, b"not found".to_vec())),
            (&mut stdout, &mut stderr),
        );
        match not_found {
            DirectPipeOutcome::Fallback(f) => {
                assert_eq!(
                    f.detail_line(),
                    "stage=http_response endpoint=tcp://127.0.0.1:4317 status=404"
                );
            }
            DirectPipeOutcome::Exit(code) => panic!("expected Fallback, got Exit({code})"),
        }

        let bad_resp = try_direct_pipe_with(
            &["status".to_string()],
            r"C:\repo",
            get_env,
            || Ok(Vec::new()),
            |_, _, _| Ok((502, b"bad gateway".to_vec())),
            (&mut stdout, &mut stderr),
        );
        match bad_resp {
            DirectPipeOutcome::Fallback(f) => {
                let line = f.detail_line();
                assert!(line.contains("stage=http_response"));
                assert!(line.contains("status=502"));
            }
            DirectPipeOutcome::Exit(code) => panic!("expected Fallback, got Exit({code})"),
        }

        let help_outcome = try_direct_pipe_with(
            &["--help".to_string()],
            ".",
            read_env_var,
            || Ok(Vec::new()),
            |_, _, _| unreachable!(),
            (&mut stdout, &mut stderr),
        );
        assert!(matches!(
            help_outcome,
            DirectPipeOutcome::Fallback(DirectPipeFailure::SkippedHelp)
        ));
    }
}
