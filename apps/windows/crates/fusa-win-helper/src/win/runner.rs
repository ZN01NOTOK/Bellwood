use crate::cli::{is_job_target, SandboxMode};
use crate::cmdline::build_windows_command_line;
use crate::sids::sids_file_path;
use crate::win::acl::{build_worker_denied_pipe_security, PipeSecurity};
use crate::win::evidence::Evidence;
use crate::win::job::SessionJob;
use crate::win::token::create_worker_restricted_token;
use crate::win::util::{last_os_error, to_wide, OwnedHandle};
use std::ffi::c_void;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use windows_sys::Win32::Foundation::{
    SetHandleInformation, ERROR_BROKEN_PIPE, ERROR_PIPE_CONNECTED, HANDLE, HANDLE_FLAG_INHERIT,
    INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Storage::FileSystem::{
    ReadFile, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_INBOUND,
};
use windows_sys::Win32::System::Console::{
    AllocConsole, FreeConsole, GenerateConsoleCtrlEvent, GetStdHandle, SetConsoleCtrlHandler,
    SetStdHandle, CTRL_BREAK_EVENT, CTRL_C_EVENT, STD_ERROR_HANDLE, STD_INPUT_HANDLE,
    STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE,
    PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, ResumeThread, TerminateProcess, UpdateProcThreadAttribute,
    WaitForSingleObject, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
    PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    STARTF_USESTDHANDLES, STARTUPINFOEXW,
};
use windows_sys::Win32::System::WindowsProgramming::{
    PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_DISABLE_PROCESS_TREE,
    PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_OVERRIDE,
};

unsafe extern "system" fn swallow_ctrl_handler(ctrl_type: u32) -> i32 {
    if ctrl_type == CTRL_C_EVENT || ctrl_type == CTRL_BREAK_EVENT {
        1
    } else {
        0
    }
}

fn setup_private_console(stdin_h: HANDLE, stdout_h: HANDLE, stderr_h: HANDLE) -> bool {
    unsafe {
        let _ = FreeConsole();
        let isolated = AllocConsole() != 0;
        if !stdin_h.is_null() && stdin_h != INVALID_HANDLE_VALUE {
            let _ = SetStdHandle(STD_INPUT_HANDLE, stdin_h);
        }
        if !stdout_h.is_null() && stdout_h != INVALID_HANDLE_VALUE {
            let _ = SetStdHandle(STD_OUTPUT_HANDLE, stdout_h);
        }
        if !stderr_h.is_null() && stderr_h != INVALID_HANDLE_VALUE {
            let _ = SetStdHandle(STD_ERROR_HANDLE, stderr_h);
        }
        SetConsoleCtrlHandler(Some(swallow_ctrl_handler), 1) != 0 && isolated
    }
}

const CTRL_MAX_LINE_BYTES: usize = 256;

pub(super) fn interrupt() -> io::Result<()> {
    if unsafe { GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0) } == 0 {
        return Err(last_os_error("GenerateConsoleCtrlEvent"));
    }
    Ok(())
}

fn handle_ctrl_command(raw_line: &[u8], job: Option<&Arc<SessionJob>>) -> bool {
    let Ok(text) = std::str::from_utf8(raw_line) else {
        return false;
    };
    match text.trim() {
        "interrupt" => {
            let _ = interrupt();
            false
        }
        "kill" => {
            if let Some(j) = job {
                let _ = j.terminate(1);
            }
            true
        }
        _ => false,
    }
}

fn start_ctrl_pipe_listener(
    pipe_name: &str,
    ctrl_state_dir: Option<&Path>,
    job: Option<Arc<SessionJob>>,
) -> io::Result<()> {
    let mut pipe_security = match ctrl_state_dir {
        Some(dir) => Some(build_worker_denied_pipe_security(dir)?),
        None => None,
    };
    let sa = pipe_security
        .as_mut()
        .map(PipeSecurity::as_security_attributes);
    let sa_ptr = sa.as_ref().map_or(std::ptr::null(), |s| s as *const _);
    let wide = to_wide(pipe_name);
    let raw_pipe = unsafe {
        CreateNamedPipeW(
            wide.as_ptr(),
            PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            1024,
            1024,
            0,
            sa_ptr,
        )
    };
    if raw_pipe.is_null() || raw_pipe == INVALID_HANDLE_VALUE {
        return Err(last_os_error("CreateNamedPipeW(ctrl_pipe)"));
    }
    let pipe_addr = raw_pipe as usize;
    thread::spawn(move || {
        let pipe = OwnedHandle(pipe_addr as HANDLE);
        let mut chunk = [0u8; 256];
        let mut line_buf = Vec::with_capacity(64);

        loop {
            let connected = unsafe { ConnectNamedPipe(pipe.0, std::ptr::null_mut()) };
            if connected == 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() != Some(ERROR_PIPE_CONNECTED as i32) {
                    break;
                }
            }

            line_buf.clear();
            let mut discarding_overlong = false;
            let mut should_stop = false;

            loop {
                let mut read_len = 0u32;
                let ok = unsafe {
                    ReadFile(
                        pipe.0,
                        chunk.as_mut_ptr(),
                        chunk.len() as u32,
                        &mut read_len,
                        std::ptr::null_mut(),
                    )
                };
                if ok == 0 {
                    let err = io::Error::last_os_error();
                    if err.raw_os_error() != Some(ERROR_BROKEN_PIPE as i32) {
                        should_stop = true;
                    }
                    break;
                }
                if read_len == 0 {
                    break;
                }
                for &byte in &chunk[..read_len as usize] {
                    if byte == b'\n' {
                        if !discarding_overlong && handle_ctrl_command(&line_buf, job.as_ref()) {
                            should_stop = true;
                            break;
                        }
                        line_buf.clear();
                        discarding_overlong = false;
                    } else if !discarding_overlong {
                        if line_buf.len() < CTRL_MAX_LINE_BYTES {
                            line_buf.push(byte);
                        } else {
                            line_buf.clear();
                            discarding_overlong = true;
                        }
                    }
                }
                if should_stop {
                    break;
                }
            }

            if !should_stop && !discarding_overlong && !line_buf.is_empty() {
                should_stop = handle_ctrl_command(&line_buf, job.as_ref());
            }

            unsafe {
                let _ = DisconnectNamedPipe(pipe.0);
            }
            if should_stop {
                break;
            }
        }
    });
    Ok(())
}

struct AttrList {
    buf: Vec<u8>,
    handles: Vec<HANDLE>,
    desktop_policy: Box<u32>,
}

impl AttrList {
    fn build(handles: Vec<HANDLE>) -> io::Result<Self> {
        let attr_count = if handles.is_empty() { 1 } else { 2 };
        let mut size = 0usize;
        unsafe {
            let _ =
                InitializeProcThreadAttributeList(std::ptr::null_mut(), attr_count, 0, &mut size);
        }
        if size == 0 {
            return Err(last_os_error("InitializeProcThreadAttributeList(size)"));
        }
        let mut buf = vec![0u8; size];
        let ok = unsafe {
            InitializeProcThreadAttributeList(
                buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST,
                attr_count,
                0,
                &mut size,
            )
        };
        if ok == 0 {
            return Err(last_os_error("InitializeProcThreadAttributeList(init)"));
        }

        let mut me = Self {
            buf,
            handles,
            desktop_policy: Box::new(
                PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_DISABLE_PROCESS_TREE
                    | PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_OVERRIDE,
            ),
        };

        if !me.handles.is_empty() {
            let ok_h = unsafe {
                UpdateProcThreadAttribute(
                    me.as_mut_ptr(),
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    me.handles.as_mut_ptr() as *mut c_void,
                    me.handles.len() * std::mem::size_of::<HANDLE>(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            if ok_h == 0 {
                return Err(last_os_error("UpdateProcThreadAttribute(HANDLE_LIST)"));
            }
        }

        // Best effort: Windows builds without DESKTOP_APP_POLICY ignore the failure.
        unsafe {
            let _ = UpdateProcThreadAttribute(
                me.as_mut_ptr(),
                0,
                PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY as usize,
                (&mut *me.desktop_policy) as *mut u32 as *mut c_void,
                std::mem::size_of::<u32>(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            );
        }
        Ok(me)
    }

    fn as_mut_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST
    }
}

impl Drop for AttrList {
    fn drop(&mut self) {
        unsafe {
            DeleteProcThreadAttributeList(self.as_mut_ptr());
        }
    }
}

pub struct RunSessionSpec<'a> {
    pub sandbox: &'a SandboxMode,
    pub ctrl_state_dir: Option<&'a Path>,
    pub terminal: bool,
    pub ctrl_pipe: Option<&'a str>,
    pub exit_ticket: Option<&'a str>,
    pub cwd: Option<&'a Path>,
    pub raw_tail: Option<&'a str>,
    pub program: &'a str,
    pub args: &'a [String],
}

fn resolve_ctrl_pipe_state_dir(spec: &RunSessionSpec<'_>) -> Option<PathBuf> {
    if let SandboxMode::Worker { state_dir, .. } = spec.sandbox {
        return Some(state_dir.clone());
    }
    if let Some(dir) = spec.ctrl_state_dir {
        return Some(dir.to_path_buf());
    }
    [
        std::env::var_os("AGENT_HUB_HOME").map(|h| PathBuf::from(h).join("state")),
        std::env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join(".agent-hub").join("state")),
    ]
    .into_iter()
    .flatten()
    .find(|env_dir| sids_file_path(env_dir).is_file())
}

impl RunSessionSpec<'_> {
    fn requires_job(&self) -> bool {
        self.exit_ticket.is_some()
            || self.terminal
            || matches!(self.sandbox, SandboxMode::Worker { .. })
    }

    fn session_job(&self, result: io::Result<SessionJob>) -> io::Result<Option<Arc<SessionJob>>> {
        match result {
            Ok(j) => Ok(Some(Arc::new(j))),
            Err(err) if self.requires_job() => Err(io::Error::new(
                err.kind(),
                format!("failed to create required Job Object: {err}"),
            )),
            Err(err) => {
                eprintln!(
                    "[fusa-run] warning: SessionJob::create failed in non-sandbox mode: {err}"
                );
                Ok(None)
            }
        }
    }
}

pub fn run_session(spec: RunSessionSpec<'_>) -> io::Result<i32> {
    if spec.exit_ticket.is_some() && !is_job_target(spec.program, spec.cwd) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected drive-rooted executable and working directory",
        ));
    }
    let mut evidence = spec.exit_ticket.map(Evidence::connect).transpose()?;
    // Save the inherited stdio handles before switching to the private hidden console.
    let stdin_h = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
    let stdout_h = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    let stderr_h = unsafe { GetStdHandle(STD_ERROR_HANDLE) };

    if spec.terminal {
        unsafe { SetConsoleCtrlHandler(Some(swallow_ctrl_handler), 1) };
    } else if !setup_private_console(stdin_h, stdout_h, stderr_h) && evidence.is_some() {
        return Err(io::Error::other("private console unavailable"));
    }

    let mut unique_handles: Vec<HANDLE> = Vec::with_capacity(3);
    for h in [stdin_h, stdout_h, stderr_h] {
        if !spec.terminal && !h.is_null() && h != INVALID_HANDLE_VALUE {
            let ok = unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) };
            if ok == 0 {
                if evidence.is_some() {
                    return Err(last_os_error("SetHandleInformation"));
                }
                eprintln!(
                    "[fusa-run] warning: SetHandleInformation(HANDLE_FLAG_INHERIT) failed: {}",
                    io::Error::last_os_error()
                );
                continue;
            }
            if !unique_handles.contains(&h) {
                unique_handles.push(h);
            }
        }
    }

    let is_worker_sandbox = matches!(spec.sandbox, SandboxMode::Worker { .. });
    let job = spec.session_job(SessionJob::create(is_worker_sandbox))?;

    if let Some(pipe_name) = spec.ctrl_pipe {
        let ctrl_state_dir = resolve_ctrl_pipe_state_dir(&spec);
        start_ctrl_pipe_listener(
            pipe_name,
            ctrl_state_dir.as_deref(),
            job.as_ref().map(Arc::clone),
        )?;
    }

    let restricted_token = match spec.sandbox {
        SandboxMode::None => None,
        SandboxMode::Worker {
            state_dir,
            worker_id,
            reader,
        } => Some(create_worker_restricted_token(
            state_dir,
            worker_id,
            reader.as_deref(),
        )?),
    };

    let mut attr_list = AttrList::build(unique_handles.clone())?;
    let mut si_ex: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    si_ex.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
    si_ex.StartupInfo.dwFlags = if spec.terminal {
        0
    } else {
        STARTF_USESTDHANDLES
    };
    si_ex.StartupInfo.hStdInput = stdin_h;
    si_ex.StartupInfo.hStdOutput = stdout_h;
    si_ex.StartupInfo.hStdError = stderr_h;
    si_ex.lpAttributeList = attr_list.as_mut_ptr();

    let cmdline = build_windows_command_line(spec.program, spec.args, spec.raw_tail);
    let mut cmdline_wide = to_wide(&cmdline);
    let cwd_wide = spec.cwd.map(to_wide);
    let cwd_ptr = cwd_wide
        .as_ref()
        .map(|w| w.as_ptr())
        .unwrap_or(std::ptr::null());

    let flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT;
    let inherit = if unique_handles.is_empty() { 0 } else { 1 };
    let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };

    if let Some(channel) = &mut evidence {
        if !channel.authorize()? {
            return Ok(0);
        }
    }

    let created = unsafe {
        if let Some(ref tok) = restricted_token {
            CreateProcessAsUserW(
                tok.0,
                std::ptr::null(),
                cmdline_wide.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                inherit,
                flags,
                std::ptr::null(),
                cwd_ptr,
                &si_ex.StartupInfo,
                &mut pi,
            )
        } else {
            CreateProcessW(
                std::ptr::null(),
                cmdline_wide.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                inherit,
                flags,
                std::ptr::null(),
                cwd_ptr,
                &si_ex.StartupInfo,
                &mut pi,
            )
        }
    };
    if created == 0 {
        if let Some(channel) = &mut evidence {
            let err = io::Error::last_os_error();
            if let Some(code) = err.raw_os_error() {
                channel.failed(code)?;
            }
            return Err(err);
        }
        return Err(last_os_error(&format!(
            "CreateProcess failed for `{}`",
            spec.program
        )));
    }

    let proc_handle = OwnedHandle(pi.hProcess);
    let thread_handle = OwnedHandle(pi.hThread);

    let assignment = job.as_ref().map_or(Ok(()), |j| {
        unsafe { j.assign(proc_handle.0) }?;
        if evidence.is_some() && j.active_processes()? != 1 {
            return Err(io::Error::other("suspended target missing from Job"));
        }
        Ok(())
    });
    resume_target(&spec, &proc_handle, &thread_handle, assignment)?;
    drop(thread_handle);

    if let Some(mut channel) = evidence {
        return channel.observe(
            job.as_deref().expect("required job"),
            proc_handle,
            pi.dwProcessId,
        );
    }

    unsafe {
        let _ = WaitForSingleObject(proc_handle.0, INFINITE);
    }
    let mut exit_code = 1u32;
    unsafe {
        let _ = GetExitCodeProcess(proc_handle.0, &mut exit_code);
    }

    if let Some(ref job_ref) = job {
        let _ = job_ref.terminate(1);
    }

    Ok(exit_code as i32)
}

fn resume_target(
    spec: &RunSessionSpec<'_>,
    process: &OwnedHandle,
    thread: &OwnedHandle,
    assignment: io::Result<()>,
) -> io::Result<()> {
    if let Err(err) = assignment {
        if spec.requires_job() {
            unsafe { TerminateProcess(process.0, 1) };
            return Err(err);
        }
        eprintln!("[fusa-run] warning: AssignProcessToJobObject failed in non-sandbox mode, continuing without job nesting: {err}");
    }
    if unsafe { ResumeThread(thread.0) } == u32::MAX {
        let err = last_os_error("ResumeThread");
        unsafe { TerminateProcess(process.0, 1) };
        return Err(err);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
