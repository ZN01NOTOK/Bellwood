use super::*;
use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
use windows_sys::Win32::System::Threading::{
    OpenProcess, CREATE_NO_WINDOW, PROCESS_QUERY_LIMITED_INFORMATION, STARTUPINFOW,
};

fn spec(ticket: Option<&str>) -> RunSessionSpec<'_> {
    RunSessionSpec {
        sandbox: &SandboxMode::None,
        ctrl_state_dir: None,
        terminal: false,
        ctrl_pipe: None,
        exit_ticket: ticket,
        cwd: None,
        raw_tail: None,
        program: "cmd.exe",
        args: &[],
    }
}

#[test]
fn protected_creation_failure_rejects_legacy_fallback() {
    let failure = || Err(io::Error::from(io::ErrorKind::PermissionDenied));
    assert!(spec(None).session_job(failure()).unwrap().is_none());
    assert!(spec(Some("YWJj")).session_job(failure()).is_err());
}

fn runs_after_failed_assignment(ticket: Option<&str>) -> bool {
    let root = tempfile::tempdir().unwrap();
    let cmd = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/cmd.exe");
    let mut line = to_wide("cmd.exe /d /c echo ran>marker");
    let si = STARTUPINFOW {
        cb: std::mem::size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut pi = PROCESS_INFORMATION::default();
    let job = SessionJob::create(false).unwrap();
    let ok = unsafe {
        CreateProcessW(
            to_wide(cmd).as_ptr(),
            line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            CREATE_SUSPENDED | CREATE_NO_WINDOW,
            std::ptr::null(),
            to_wide(root.path()).as_ptr(),
            &si,
            &mut pi,
        )
    };
    assert_ne!(ok, 0, "{}", io::Error::last_os_error());
    let process = OwnedHandle(pi.hProcess);
    let thread = OwnedHandle(pi.hThread);
    let limited =
        OwnedHandle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pi.dwProcessId) });
    let assignment = if limited.is_valid() {
        unsafe { job.assign(limited.0) }
    } else {
        Err(io::Error::last_os_error())
    };
    let denied = limited.is_valid() && assignment.is_err();
    let result = resume_target(&spec(ticket), &process, &thread, assignment);
    let waited = unsafe { WaitForSingleObject(process.0, 10_000) };
    if waited != WAIT_OBJECT_0 {
        unsafe { TerminateProcess(process.0, 1) };
        panic!("child did not exit");
    }
    assert!(denied, "assignment must fail for a query-only handle");
    assert_eq!(job.active_processes().unwrap(), 0);
    let ran = root.path().join("marker").exists();
    assert_eq!(ran, result.is_ok());
    ran
}

#[test]
fn protected_assignment_failure_never_resumes_target() {
    assert!(runs_after_failed_assignment(None));
    assert!(
        !runs_after_failed_assignment(Some("YWJj")),
        "unassigned target ran"
    );
}
