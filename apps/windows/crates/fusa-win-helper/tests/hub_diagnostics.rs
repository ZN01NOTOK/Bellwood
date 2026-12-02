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
    let canonical_exe = fs::canonicalize(&bare_exe).unwrap();
    let expected_exe_raw = canonical_exe.to_string_lossy();
    let expected_exe = expected_exe_raw
        .strip_prefix(r"\\?\")
        .unwrap_or(&expected_exe_raw);
    let exe_matched = if cfg!(windows) {
        stderr
            .to_ascii_lowercase()
            .contains(&expected_exe.to_ascii_lowercase())
    } else {
        stderr.contains(expected_exe)
    };
    assert!(
        exe_matched,
        "expected exe path ({expected_exe}) in stderr, got:\n{stderr}"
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
}
