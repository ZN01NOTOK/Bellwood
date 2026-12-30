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
            hub_session_grant: EnvPresence::Missing,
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

#[test]
fn direct_pipe_falls_back_to_hub_session_grant_only_when_hub_token_missing_or_empty() {
    let pipe = r"\\.\pipe\fusa-grant-test-hub";
    let mut seen_token = String::new();
    let ok_body = serde_json::to_vec(&HubCliPipeResponse {
        exit_code: 0,
        stdout: "ok\n".to_string(),
        stderr: String::new(),
    })
    .unwrap();

    for primary in [None, Some("")] {
        let mut env_map: HashMap<&str, String> = [
            ("HUB_SOCK", pipe.to_string()),
            ("HUB_SESSION_GRANT", "grant_tok_456".to_string()),
        ]
        .into_iter()
        .collect();
        if let Some(v) = primary {
            env_map.insert("HUB_TOKEN", v.to_string());
        }
        seen_token.clear();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let outcome = try_direct_pipe_with(
            &["status".to_string()],
            r"C:\repo",
            |k| env_map.get(k).cloned().ok_or(env::VarError::NotPresent),
            || Ok(Vec::new()),
            |_, tok, _| {
                seen_token = tok.to_string();
                Ok((200, ok_body.clone()))
            },
            (&mut stdout, &mut stderr),
        );
        assert!(matches!(outcome, DirectPipeOutcome::Exit(0)));
        assert_eq!(seen_token, "grant_tok_456");
    }

    let both_valid: HashMap<&str, String> = [
        ("HUB_SOCK", pipe.to_string()),
        ("HUB_TOKEN", "primary_tok_123".to_string()),
        ("HUB_SESSION_GRANT", "grant_tok_456".to_string()),
    ]
    .into_iter()
    .collect();
    seen_token.clear();
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let primary_wins = try_direct_pipe_with(
        &["status".to_string()],
        r"C:\repo",
        |k| both_valid.get(k).cloned().ok_or(env::VarError::NotPresent),
        || Ok(Vec::new()),
        |_, tok, _| {
            seen_token = tok.to_string();
            Ok((200, ok_body.clone()))
        },
        (&mut stdout, &mut stderr),
    );
    assert!(matches!(primary_wins, DirectPipeOutcome::Exit(0)));
    assert_eq!(seen_token, "primary_tok_123");

    let invalid_primary: HashMap<&str, String> = [
        ("HUB_SOCK", pipe.to_string()),
        ("HUB_TOKEN", "bad primary\ntoken".to_string()),
        ("HUB_SESSION_GRANT", "grant_tok_456".to_string()),
    ]
    .into_iter()
    .collect();
    let no_fallback = try_direct_pipe_with(
        &["status".to_string()],
        r"C:\repo",
        |k| {
            invalid_primary
                .get(k)
                .cloned()
                .ok_or(env::VarError::NotPresent)
        },
        || Ok(Vec::new()),
        |_, _, _| panic!("connector must not run when HUB_TOKEN has invalid chars"),
        (&mut stdout, &mut stderr),
    );
    match no_fallback {
        DirectPipeOutcome::Fallback(f) => {
            assert_eq!(
                f.detail_line(),
                "stage=env_check reason=hub_token_invalid_chars"
            );
        }
        DirectPipeOutcome::Exit(code) => panic!("expected Fallback, got Exit({code})"),
    }

    let invalid_grant: HashMap<&str, String> = [
        ("HUB_SOCK", pipe.to_string()),
        (
            "HUB_SESSION_GRANT",
            "secret_bad_grant with spaces".to_string(),
        ),
    ]
    .into_iter()
    .collect();
    let bad_grant = try_direct_pipe_with(
        &["status".to_string()],
        r"C:\repo",
        |k| {
            invalid_grant
                .get(k)
                .cloned()
                .ok_or(env::VarError::NotPresent)
        },
        || Ok(Vec::new()),
        |_, _, _| panic!("connector must not run when HUB_SESSION_GRANT has invalid chars"),
        (&mut stdout, &mut stderr),
    );
    match bad_grant {
        DirectPipeOutcome::Fallback(f) => {
            let line = f.detail_line();
            assert_eq!(
                line,
                "stage=env_check reason=hub_session_grant_invalid_chars"
            );
            assert!(!line.contains("secret_bad_grant"));
        }
        DirectPipeOutcome::Exit(code) => panic!("expected Fallback, got Exit({code})"),
    }
}

#[test]
fn search_help_and_connection_failures_can_use_node() {
    for args in ["search --help", "search term -h", "help search"] {
        let outcome = try_direct_pipe_with(
            &args
                .split_whitespace()
                .map(String::from)
                .collect::<Vec<_>>(),
            ".",
            |_| unreachable!(),
            || unreachable!(),
            |_, _, _| unreachable!(),
            (&mut Vec::new(), &mut Vec::new()),
        );
        assert!(matches!(
            outcome,
            DirectPipeOutcome::Fallback(DirectPipeFailure::SkippedHelp)
        ));
    }
    let outcome = try_direct_pipe_with(
        &["search".into(), "term".into()],
        ".",
        search_env,
        || unreachable!(),
        |ep, _, _| {
            Err(DirectPipeFailure::ConnectNamedPipe {
                endpoint: ep.display_endpoint(),
                source: io::ErrorKind::NotFound.into(),
            })
        },
        (&mut Vec::new(), &mut Vec::new()),
    );
    let DirectPipeOutcome::Fallback(failure) = outcome else {
        panic!("expected Node fallback before sending");
    };
    let message = format_spawn_failure_diagnostic(
        Ok(Path::new("hub.exe")),
        &HubShimConfig {
            node: "node.exe".into(),
            main: "main.ts".into(),
            direct_pipe: true,
        },
        &io::ErrorKind::PermissionDenied.into(),
        HubEnvSummary {
            hub_sock: EnvPresence::Present,
            hub_token: EnvPresence::Present,
            hub_session_grant: EnvPresence::Missing,
        },
        &failure,
    );
    assert!(message.contains("PermissionDenied"));
    assert!(message.contains("stage=connect_named_pipe"));
}

fn search_env(key: &str) -> Result<String, env::VarError> {
    match key {
        "HUB_SOCK" => Ok(r"\\.\pipe\test-hub".into()),
        "HUB_TOKEN" => Ok("test".into()),
        _ => Err(env::VarError::NotPresent),
    }
}

#[test]
fn graph_node_named_search_preserves_stdin_and_fallback() {
    for args in [
        "--stdin graph --stdin ask search --question Q",
        "--stdin graph --stdin done search",
        "--stdin graph --stdin ask search --help",
    ] {
        let argv = args
            .split_whitespace()
            .map(String::from)
            .collect::<Vec<_>>();
        let outcome = try_direct_pipe_with(
            &argv,
            ".",
            search_env,
            || Ok(b"details".to_vec()),
            |_, _, req| {
                assert_eq!(req.stdin_utf8.as_deref(), Some("details"));
                Ok((404, Vec::new()))
            },
            (&mut Vec::new(), &mut Vec::new()),
        );
        assert!(matches!(
            outcome,
            DirectPipeOutcome::Fallback(DirectPipeFailure::HttpNotFound404 { .. })
        ));
    }
}

#[test]
fn search_never_falls_back_after_sending() {
    for args in [
        "search -- --help --stdin",
        "--scope user search term",
        "--scope=chat search term",
        "--scope user --limit=2 search -- --stdin",
        "--at 1 --around 0 search",
        "--cursor search search",
        "--scope chat --after 1 -- search",
        "-- search term",
    ] {
        for reply in [
            Err(io::ErrorKind::TimedOut),
            Err(io::ErrorKind::UnexpectedEof),
            Ok((404, Vec::new())),
            Ok((200, b"invalid".to_vec())),
        ] {
            let mut stderr = Vec::new();
            let outcome = try_direct_pipe_with(
                &args
                    .split_whitespace()
                    .map(String::from)
                    .collect::<Vec<_>>(),
                ".",
                search_env,
                || unreachable!(),
                |ep, _, _| {
                    reply.map_err(|kind| DirectPipeFailure::PipeHttpIo {
                        endpoint: ep.display_endpoint(),
                        source: kind.into(),
                    })
                },
                (&mut Vec::new(), &mut stderr),
            );
            assert!(matches!(outcome, DirectPipeOutcome::Exit(1 | 3)));
            assert!(String::from_utf8_lossy(&stderr).contains("可能已经执行"));
        }
    }
    assert!(!is_search_invocation(&[
        "--title".into(),
        "search".into(),
        "worker".into(),
        "start".into(),
    ]));
}
