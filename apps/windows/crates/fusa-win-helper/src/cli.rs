use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SandboxMode {
    None,
    Worker {
        state_dir: PathBuf,
        worker_id: String,
        // Per-session reader key: the token also carries `FusaRead-<key>`, which is only ever granted read, never write.
        reader: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredRevQuery {
    Exact(String),
    Suffix(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FusaRunCommand {
    Run {
        sandbox: SandboxMode,
        ctrl_state_dir: Option<PathBuf>,
        terminal: bool,
        ctrl_pipe: Option<String>,
        exit_ticket: Option<String>,
        cwd: Option<PathBuf>,
        raw_tail: Option<String>,
        program: String,
        args: Vec<String>,
    },
    Probe {
        state_dir: Option<PathBuf>,
    },
    AclProtectRoot {
        state_dir: PathBuf,
        path: PathBuf,
    },
    AclAllowWorker {
        state_dir: PathBuf,
        worker_id: String,
        path: PathBuf,
    },
    AclHarden {
        state_dir: PathBuf,
        path: PathBuf,
    },
    AclDenyRead {
        state_dir: PathBuf,
        path: PathBuf,
    },
    AclAllowRead {
        state_dir: PathBuf,
        reader: Option<String>,
        path: PathBuf,
    },
    AclAllowPipe {
        path: String,
    },
    AclDenyPipe {
        state_dir: PathBuf,
        path: String,
    },
    Inspect {
        pid: u32,
    },
    WhoLocks {
        path: PathBuf,
    },
    KeepAwake {
        parent_pid: u32,
    },
    CredRev {
        query: CredRevQuery,
    },
    InternalProbeChild {
        denied_file: PathBuf,
        allowed_file: PathBuf,
        outside_file: PathBuf,
        secret_file: PathBuf,
        peer_file: PathBuf,
    },
}

fn next_val<'a>(iter: &mut impl Iterator<Item = &'a str>, flag: &str) -> Result<String, String> {
    iter.next()
        .map(|s| s.to_string())
        .ok_or_else(|| format!("missing value for {flag}"))
}

fn is_job_drive_path(path: &str) -> bool {
    let [drive, b':', b'/' | b'\\', ..] = path.as_bytes() else {
        return false;
    };
    if !drive.is_ascii_alphabetic()
        || path[3..].contains([':', '<', '>', '"', '|', '?', '*'])
        || path.bytes().any(|b| b < 32)
    {
        return false;
    }
    !path[3..].split(['/', '\\']).any(|part| {
        let name = part
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end_matches(' ')
            .to_ascii_uppercase();
        matches!(
            name.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CLOCK$" | "CONIN$" | "CONOUT$"
        ) || matches!(
            name.strip_suffix(|c| matches!(c, '1'..='9' | '¹' | '²' | '³')),
            Some("COM" | "LPT")
        )
    })
}

pub(crate) fn is_job_target(program: &str, cwd: Option<&Path>) -> bool {
    let binary = program.rsplit(['/', '\\']).next().unwrap_or_default();
    is_job_drive_path(program)
        && binary.to_ascii_lowercase().ends_with(".exe")
        && !binary.eq_ignore_ascii_case("fusa-run.exe")
        && cwd.and_then(Path::to_str).is_some_and(is_job_drive_path)
}

pub fn parse_fusa_run_args(raw_args: &[String]) -> Result<FusaRunCommand, String> {
    if raw_args.is_empty() {
        return Err("usage: fusa-run <subcommand | [options] -- <program> [args...]>".to_string());
    }

    match raw_args[0].as_str() {
        "probe" => {
            let mut state_dir = None;
            let mut it = raw_args[1..].iter().map(String::as_str);
            while let Some(arg) = it.next() {
                match arg {
                    "--state-dir" => {
                        state_dir = Some(PathBuf::from(next_val(&mut it, "--state-dir")?))
                    }
                    other => return Err(format!("unknown probe option: {other}")),
                }
            }
            return Ok(FusaRunCommand::Probe { state_dir });
        }
        "inspect" => {
            let mut pid: Option<u32> = None;
            let mut it = raw_args[1..].iter().map(String::as_str);
            while let Some(arg) = it.next() {
                match arg {
                    "--pid" => {
                        let v = next_val(&mut it, "--pid")?;
                        pid = Some(
                            v.parse::<u32>()
                                .map_err(|_| format!("invalid --pid: {v}"))?,
                        );
                    }
                    other => return Err(format!("unknown inspect option: {other}")),
                }
            }
            let pid = pid.ok_or_else(|| "inspect requires --pid <N>".to_string())?;
            return Ok(FusaRunCommand::Inspect { pid });
        }
        "who-locks" => {
            let path = raw_args
                .get(1)
                .ok_or_else(|| "who-locks requires <path>".to_string())?;
            return Ok(FusaRunCommand::WhoLocks {
                path: PathBuf::from(path),
            });
        }
        "keep-awake" => {
            let mut parent_pid: Option<u32> = None;
            let mut it = raw_args[1..].iter().map(String::as_str);
            while let Some(arg) = it.next() {
                match arg {
                    "--parent" => {
                        let v = next_val(&mut it, "--parent")?;
                        parent_pid = Some(
                            v.parse::<u32>()
                                .map_err(|_| format!("invalid --parent: {v}"))?,
                        );
                    }
                    other => return Err(format!("unknown keep-awake option: {other}")),
                }
            }
            let parent_pid =
                parent_pid.ok_or_else(|| "keep-awake requires --parent <pid>".to_string())?;
            return Ok(FusaRunCommand::KeepAwake { parent_pid });
        }
        "cred-rev" => {
            let mut exact: Option<String> = None;
            let mut suffix: Option<String> = None;
            let mut it = raw_args[1..].iter().map(String::as_str);
            while let Some(arg) = it.next() {
                match arg {
                    "--exact" => exact = Some(next_val(&mut it, "--exact")?),
                    "--suffix" => suffix = Some(next_val(&mut it, "--suffix")?),
                    other => return Err(format!("unknown cred-rev option: {other}")),
                }
            }
            let query = match (exact, suffix) {
                (Some(t), None) if !t.is_empty() => CredRevQuery::Exact(t),
                (None, Some(s)) if !s.is_empty() => CredRevQuery::Suffix(s),
                (Some(_), Some(_)) => {
                    return Err("cred-rev accepts only one of --exact or --suffix".to_string())
                }
                _ => {
                    return Err(
                        "cred-rev requires non-empty --exact <target> or --suffix <suffix>"
                            .to_string(),
                    )
                }
            };
            return Ok(FusaRunCommand::CredRev { query });
        }
        "acl" => {
            let action = raw_args
                .get(1)
                .map(String::as_str)
                .ok_or_else(|| {
                    "acl requires subcommand: protect-root | allow-worker | harden | deny-read | allow-read | allow-pipe | deny-pipe".to_string()
                })?;
            let mut state_dir: Option<PathBuf> = None;
            let mut worker_id: Option<String> = None;
            let mut reader: Option<String> = None;
            let mut path_raw: Option<String> = None;
            let mut it = raw_args[2..].iter().map(String::as_str);
            while let Some(arg) = it.next() {
                match arg {
                    "--state-dir" => {
                        state_dir = Some(PathBuf::from(next_val(&mut it, "--state-dir")?))
                    }
                    "--worker" => worker_id = Some(next_val(&mut it, "--worker")?),
                    "--reader" => reader = Some(next_val(&mut it, "--reader")?),
                    "--path" => path_raw = Some(next_val(&mut it, "--path")?),
                    other => return Err(format!("unknown acl option: {other}")),
                }
            }
            let path_raw = path_raw.ok_or_else(|| "acl requires --path <target>".to_string())?;
            if action == "allow-pipe" {
                return Ok(FusaRunCommand::AclAllowPipe { path: path_raw });
            }
            let state_dir =
                state_dir.ok_or_else(|| "acl requires --state-dir <dir>".to_string())?;
            if action == "deny-pipe" {
                return Ok(FusaRunCommand::AclDenyPipe {
                    state_dir,
                    path: path_raw,
                });
            }
            let path = PathBuf::from(path_raw);
            return match action {
                "protect-root" => Ok(FusaRunCommand::AclProtectRoot { state_dir, path }),
                "allow-worker" => {
                    let worker_id = worker_id
                        .ok_or_else(|| "acl allow-worker requires --worker <id>".to_string())?;
                    Ok(FusaRunCommand::AclAllowWorker {
                        state_dir,
                        worker_id,
                        path,
                    })
                }
                "harden" => Ok(FusaRunCommand::AclHarden { state_dir, path }),
                "deny-read" => Ok(FusaRunCommand::AclDenyRead { state_dir, path }),
                "allow-read" => Ok(FusaRunCommand::AclAllowRead {
                    state_dir,
                    reader,
                    path,
                }),
                other => Err(format!("unknown acl action: {other}")),
            };
        }
        "internal-probe-child" => {
            if raw_args.len() != 6 {
                return Err("internal-probe-child requires 5 file paths".to_string());
            }
            return Ok(FusaRunCommand::InternalProbeChild {
                denied_file: PathBuf::from(&raw_args[1]),
                allowed_file: PathBuf::from(&raw_args[2]),
                outside_file: PathBuf::from(&raw_args[3]),
                secret_file: PathBuf::from(&raw_args[4]),
                peer_file: PathBuf::from(&raw_args[5]),
            });
        }
        _ => {}
    }

    let sep = raw_args
        .iter()
        .position(|a| a == "--")
        .ok_or_else(|| "fusa-run run mode requires `-- <program> [args...]`".to_string())?;
    let head = &raw_args[..sep];
    let tail = &raw_args[sep + 1..];
    let program = tail
        .first()
        .cloned()
        .ok_or_else(|| "missing <program> after `--`".to_string())?;
    let args = tail[1..].to_vec();

    let mut sandbox_kind = "none".to_string();
    let mut state_dir: Option<PathBuf> = None;
    let mut worker_id: Option<String> = None;
    let mut reader: Option<String> = None;
    let mut terminal = false;
    let mut ctrl_pipe: Option<String> = None;
    let mut exit_ticket = None;
    let mut cwd: Option<PathBuf> = None;
    let mut raw_tail: Option<String> = None;

    let mut it = head.iter().map(String::as_str);
    while let Some(arg) = it.next() {
        match arg {
            "--sandbox" => sandbox_kind = next_val(&mut it, "--sandbox")?,
            "--state-dir" => state_dir = Some(PathBuf::from(next_val(&mut it, "--state-dir")?)),
            "--worker" => worker_id = Some(next_val(&mut it, "--worker")?),
            "--reader" => reader = Some(next_val(&mut it, "--reader")?),
            "--terminal" => terminal = true,
            "--ctrl-pipe" => ctrl_pipe = Some(next_val(&mut it, "--ctrl-pipe")?),
            "--exit-ticket" if exit_ticket.is_none() => {
                exit_ticket = Some(next_val(&mut it, "--exit-ticket")?);
            }
            "--cwd" => cwd = Some(PathBuf::from(next_val(&mut it, "--cwd")?)),
            "--raw-tail" => raw_tail = Some(next_val(&mut it, "--raw-tail")?),
            other => return Err(format!("unknown run option: {other}")),
        }
    }

    let (sandbox, ctrl_state_dir) = match sandbox_kind.as_str() {
        "none" => (SandboxMode::None, state_dir),
        "worker" => {
            let state_dir = state_dir
                .ok_or_else(|| "--sandbox worker requires --state-dir <dir>".to_string())?;
            let worker_id =
                worker_id.ok_or_else(|| "--sandbox worker requires --worker <id>".to_string())?;
            (
                SandboxMode::Worker {
                    state_dir,
                    worker_id,
                    reader,
                },
                None,
            )
        }
        other => return Err(format!("unsupported --sandbox mode: {other}")),
    };

    if let Some(ticket) = &exit_ticket {
        if ticket.is_empty()
            || ticket.len() > 192
            || !ticket
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            || terminal
            || sandbox != SandboxMode::None
            || ctrl_pipe.is_some()
            || raw_tail.is_some()
            || !is_job_target(&program, cwd.as_deref())
            || args
                .iter()
                .any(|arg| arg.to_ascii_lowercase().contains("mxc-runner."))
        {
            return Err("unsupported protected run".into());
        }
    }
    Ok(FusaRunCommand::Run {
        sandbox,
        ctrl_state_dir,
        terminal,
        ctrl_pipe,
        exit_ticket,
        cwd,
        raw_tail,
        program,
        args,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vec_s(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn protected_run_is_explicit_and_excludes_unverified_routes() {
        let target = ["--cwd", r"C:\work", "--", r"C:\bin\target.exe"];
        let parse = |flags: &[&str]| parse_fusa_run_args(&vec_s(&[flags, &target].concat()));
        assert!(parse(&["--exit-ticket", "YWJj"]).is_ok());
        for extra in [
            vec!["--terminal"],
            vec!["--ctrl-pipe", "x"],
            vec!["--exit-ticket", "again"],
            vec!["--sandbox", "worker", "--state-dir", "s", "--worker", "1"],
            vec!["--raw-tail", "tail"],
        ] {
            assert!(parse(&[&["--exit-ticket", "YWJj"][..], &extra].concat()).is_err());
        }
        for bad in ["", "a\nb", &"x".repeat(193)] {
            assert!(parse(&["--exit-ticket", bad]).is_err());
        }
        for (program, arg) in [
            (r"C:\bin\fusa-run.exe", "probe"),
            (r"C:\node.exe", r"C:\mxc-runner.ts"),
        ] {
            let args = ["--exit-ticket", "YWJj", "--cwd", r"C:\", "--", program, arg];
            assert!(parse_fusa_run_args(&vec_s(&args)).is_err());
        }
    }

    #[test]
    fn protected_run_requires_drive_rooted_program_and_explicit_cwd() {
        let program = r"C:\工具 列表\run.EXE";
        let cwd = "d:/工作 区";
        let parse = |exe: &str, dir: &str| {
            parse_fusa_run_args(&vec_s(&["--exit-ticket", "YWJj", "--cwd", dir, "--", exe]))
        };
        assert!(parse(program, cwd).is_ok());
        assert!(parse("e:/tools/run.exe", r"C:\").is_ok());
        assert!(parse_fusa_run_args(&vec_s(&["--", "run.exe"])).is_ok());
        assert!(parse_fusa_run_args(&vec_s(&["--exit-ticket", "YWJj", "--", program])).is_err());
        assert!(parse(program, "").is_err());
        assert!(parse("C:/tools/run.cmd", cwd).is_err());
        for path in [
            "run.exe",
            "C:run.exe",
            r"\run.exe",
            "/run.exe",
            r"\\server\share\run.exe",
            "//server/share/run.exe",
            r"\\?\C:\run.exe",
            "//?/C:/run.exe",
            r"\\?\UNC\server\share\run.exe",
            r"\\.\C:\run.exe",
            "//./C:/run.exe",
            r"1:\run.exe",
            r"C:\run:stream.exe",
            r"C:\NUL.exe",
            "c:/COM¹.exe",
            "C:/bad\0name.exe",
        ] {
            assert!(parse(path, cwd).is_err(), "accepted program {path}");
            assert!(parse(program, path).is_err(), "accepted cwd {path}");
        }
    }

    #[test]
    fn parses_worker_sandbox_and_subcommands() {
        let cmd = parse_fusa_run_args(&vec_s(&[
            "--sandbox",
            "worker",
            "--state-dir",
            "C:\\Users\\u\\.agent-hub\\state",
            "--worker",
            "524",
            "--reader",
            "7",
            "--ctrl-pipe",
            "\\\\.\\pipe\\fusa-ctrl-1",
            "--",
            "C:\\Program Files\\nodejs\\node.exe",
            "cli.js",
            "--flag",
        ]))
        .expect("parse run");
        assert_eq!(
            cmd,
            FusaRunCommand::Run {
                sandbox: SandboxMode::Worker {
                    state_dir: PathBuf::from("C:\\Users\\u\\.agent-hub\\state"),
                    worker_id: "524".to_string(),
                    reader: Some("7".to_string()),
                },
                ctrl_state_dir: None,
                terminal: false,
                ctrl_pipe: Some("\\\\.\\pipe\\fusa-ctrl-1".to_string()),
                exit_ticket: None,
                cwd: None,
                raw_tail: None,
                program: "C:\\Program Files\\nodejs\\node.exe".to_string(),
                args: vec_s(&["cli.js", "--flag"]),
            }
        );

        assert!(parse_fusa_run_args(&vec_s(&[
            "--sandbox",
            "worker",
            "--state-dir",
            "C:\\state",
            "--readonly-fallback",
            "--",
            "agy.exe",
        ]))
        .is_err());

        assert!(parse_fusa_run_args(&vec_s(&[
            "--sandbox",
            "worker",
            "--state-dir",
            "C:\\state",
            "--",
            "agy.exe",
        ]))
        .is_err());

        assert_eq!(
            parse_fusa_run_args(&vec_s(&["inspect", "--pid", "4321"])).expect("inspect"),
            FusaRunCommand::Inspect { pid: 4321 }
        );
        assert_eq!(
            parse_fusa_run_args(&vec_s(&[
                "acl",
                "allow-pipe",
                "--path",
                "\\\\.\\pipe\\fusa-test-hub"
            ]))
            .expect("allow-pipe"),
            FusaRunCommand::AclAllowPipe {
                path: "\\\\.\\pipe\\fusa-test-hub".to_string()
            }
        );
    }

    #[test]
    fn parses_read_boundary_subcommands() {
        assert_eq!(
            parse_fusa_run_args(&vec_s(&[
                "acl",
                "deny-read",
                "--state-dir",
                "C:\\s",
                "--path",
                "C:\\d"
            ]))
            .expect("deny-read"),
            FusaRunCommand::AclDenyRead {
                state_dir: PathBuf::from("C:\\s"),
                path: PathBuf::from("C:\\d"),
            }
        );
        assert_eq!(
            parse_fusa_run_args(&vec_s(&[
                "acl",
                "allow-read",
                "--state-dir",
                "C:\\s",
                "--path",
                "C:\\d\\worktrees"
            ]))
            .expect("allow-read for every worker"),
            FusaRunCommand::AclAllowRead {
                state_dir: PathBuf::from("C:\\s"),
                reader: None,
                path: PathBuf::from("C:\\d\\worktrees"),
            }
        );
        assert_eq!(
            parse_fusa_run_args(&vec_s(&[
                "acl",
                "allow-read",
                "--state-dir",
                "C:\\s",
                "--reader",
                "7",
                "--path",
                "C:\\d\\state\\launch\\7"
            ]))
            .expect("allow-read for one session"),
            FusaRunCommand::AclAllowRead {
                state_dir: PathBuf::from("C:\\s"),
                reader: Some("7".to_string()),
                path: PathBuf::from("C:\\d\\state\\launch\\7"),
            }
        );
        assert_eq!(
            parse_fusa_run_args(&vec_s(&[
                "acl",
                "deny-pipe",
                "--state-dir",
                "C:\\s",
                "--path",
                "\\\\.\\pipe\\fusa-x-admin"
            ]))
            .expect("deny-pipe"),
            FusaRunCommand::AclDenyPipe {
                state_dir: PathBuf::from("C:\\s"),
                path: "\\\\.\\pipe\\fusa-x-admin".to_string(),
            }
        );
        assert!(
            parse_fusa_run_args(&vec_s(&["acl", "deny-pipe", "--path", "\\\\.\\pipe\\x"])).is_err()
        );
    }

    #[test]
    fn parses_cred_rev_subcommand() {
        assert_eq!(
            parse_fusa_run_args(&vec_s(&["cred-rev", "--exact", "gemini:antigravity"]))
                .expect("cred-rev exact"),
            FusaRunCommand::CredRev {
                query: CredRevQuery::Exact("gemini:antigravity".to_string()),
            }
        );
        assert_eq!(
            parse_fusa_run_args(&vec_s(&["cred-rev", "--suffix", ".Codex Auth"]))
                .expect("cred-rev suffix"),
            FusaRunCommand::CredRev {
                query: CredRevQuery::Suffix(".Codex Auth".to_string()),
            }
        );
        assert!(parse_fusa_run_args(&vec_s(&["cred-rev"])).is_err());
        assert!(parse_fusa_run_args(&vec_s(&["cred-rev", "--exact", ""])).is_err());
        assert!(
            parse_fusa_run_args(&vec_s(&["cred-rev", "--exact", "a", "--suffix", "b"])).is_err()
        );
        assert!(parse_fusa_run_args(&vec_s(&["cred-rev", "--bad", "a"])).is_err());
    }
}
