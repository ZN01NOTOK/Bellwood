use std::fs;
use std::process::Command;
use tempfile::TempDir;

#[test]
fn bare_hub_reports_structured_diagnostics_and_never_leaks_token() {
    let tmp = TempDir::new().unwrap();
    let bare_exe = tmp
        .path()
        .join(if cfg!(windows) { "hub.exe" } else { "hub" });
    fs::copy(env!("CARGO_BIN_EXE_hub"), &bare_exe).unwrap();

    let canary_token = "canary_secret_hub_token_do_not_leak_98765";
    let missing_pipe = r"\\.\pipe\fusa-nonexistent-diag-test-000000";

    let out = Command::new(&bare_exe)
        .arg("status")
        .env("HUB_SOCK", missing_pipe)
        .env("HUB_TOKEN", canary_token)
        .output()
        .unwrap();

    assert_eq!(out.status.code(), Some(3));
    let stderr = String::from_utf8_lossy(&out.stderr);
    let reported_exe = stderr
        .lines()
        .find_map(|line| line.trim().strip_prefix("exe: "))
        .unwrap_or_else(|| panic!("expected `exe:` line in stderr, got:\n{stderr}"));
    assert_eq!(
        fs::canonicalize(reported_exe).unwrap(),
        fs::canonicalize(&bare_exe).unwrap(),
        "reported exe path ({reported_exe}) did not resolve to bare_exe ({}), stderr:\n{stderr}",
        bare_exe.display()
    );
    assert!(
        stderr.contains("NotFound"),
        "expected NotFound for missing hub.json, got:\n{stderr}"
    );
    assert!(
        stderr.contains("HUB_SOCK=present"),
        "expected HUB_SOCK=present in stderr, got:\n{stderr}"
    );
    assert!(
        stderr.contains("HUB_TOKEN=present"),
        "expected HUB_TOKEN=present in stderr, got:\n{stderr}"
    );
    assert!(
        !stderr.contains(canary_token),
        "stderr must never leak HUB_TOKEN plaintext, got:\n{stderr}"
    );
    if cfg!(windows) {
        assert!(
            stderr.contains("stage=connect_named_pipe"),
            "expected connect_named_pipe stage on Windows, got:\n{stderr}"
        );
        assert!(
            stderr.contains("os_error=2"),
            "expected os_error=2 for missing named pipe on Windows, got:\n{stderr}"
        );
    }
}

#[test]
fn invalid_hub_json_reports_parse_error_and_missing_env() {
    let tmp = TempDir::new().unwrap();
    let exe = tmp
        .path()
        .join(if cfg!(windows) { "hub.exe" } else { "hub" });
    fs::copy(env!("CARGO_BIN_EXE_hub"), &exe).unwrap();
    fs::write(tmp.path().join("hub.json"), "{not-valid-json").unwrap();

    let out = Command::new(&exe)
        .arg("status")
        .env_remove("HUB_SOCK")
        .env_remove("HUB_TOKEN")
        .output()
        .unwrap();

    assert_eq!(out.status.code(), Some(3));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("ParseError"),
        "expected ParseError for invalid hub.json, got:\n{stderr}"
    );
    assert!(
        stderr.contains("HUB_SOCK=missing"),
        "expected HUB_SOCK=missing in stderr, got:\n{stderr}"
    );
    assert!(
        stderr.contains("HUB_TOKEN=missing"),
        "expected HUB_TOKEN=missing in stderr, got:\n{stderr}"
    );
    assert!(
        stderr.contains("HUB_SESSION_GRANT=missing"),
        "expected HUB_SESSION_GRANT=missing in stderr, got:\n{stderr}"
    );
}

#[test]
fn hub_session_grant_reports_presence_and_never_leaks_canary() {
    let tmp = TempDir::new().unwrap();
    let bare_exe = tmp
        .path()
        .join(if cfg!(windows) { "hub.exe" } else { "hub" });
    fs::copy(env!("CARGO_BIN_EXE_hub"), &bare_exe).unwrap();

    let canary_grant = "canary_secret_hub_session_grant_do_not_leak_54321";
    let missing_pipe = r"\\.\pipe\fusa-nonexistent-grant-diag-test-000000";

    let out = Command::new(&bare_exe)
        .arg("status")
        .env("HUB_SOCK", missing_pipe)
        .env_remove("HUB_TOKEN")
        .env("HUB_SESSION_GRANT", canary_grant)
        .output()
        .unwrap();

    assert_eq!(out.status.code(), Some(3));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("HUB_TOKEN=missing"),
        "expected HUB_TOKEN=missing in stderr, got:\n{stderr}"
    );
    assert!(
        stderr.contains("HUB_SESSION_GRANT=present"),
        "expected HUB_SESSION_GRANT=present in stderr, got:\n{stderr}"
    );
    assert!(
        !stderr.contains(canary_grant),
        "stderr must never leak HUB_SESSION_GRANT plaintext, got:\n{stderr}"
    );

    let out_empty = Command::new(&bare_exe)
        .arg("status")
        .env("HUB_SOCK", missing_pipe)
        .env("HUB_TOKEN", "")
        .env("HUB_SESSION_GRANT", "")
        .output()
        .unwrap();
    assert_eq!(out_empty.status.code(), Some(3));
    let stderr_empty = String::from_utf8_lossy(&out_empty.stderr);
    assert!(
        stderr_empty.contains("HUB_TOKEN=empty"),
        "expected HUB_TOKEN=empty in stderr, got:\n{stderr_empty}"
    );
    assert!(
        stderr_empty.contains("HUB_SESSION_GRANT=empty"),
        "expected HUB_SESSION_GRANT=empty in stderr, got:\n{stderr_empty}"
    );
}
