use super::job::SessionJob;
use super::util::{last_os_error, OwnedHandle};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::windows::io::{AsRawHandle, BorrowedHandle};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::System::Pipes::PeekNamedPipe;
use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};

unsafe extern "C" {
    fn _get_osfhandle(fd: i32) -> isize;
}

pub(super) struct Evidence<'a> {
    ticket: &'a str,
    pipe: File,
}

impl<'a> Evidence<'a> {
    pub fn connect(ticket: &'a str) -> io::Result<Self> {
        // libuv passes the private duplex pipe as CRT fd 3. Never pass it on to the target.
        let raw = unsafe { _get_osfhandle(3) } as HANDLE;
        if raw.is_null()
            || (raw as isize) < 0
            || unsafe { SetHandleInformation(raw, HANDLE_FLAG_INHERIT, 0) } == 0
        {
            return Err(last_os_error("private control pipe"));
        }
        let handle = unsafe { BorrowedHandle::borrow_raw(raw) }.try_clone_to_owned()?;
        let pipe = File::from(handle);
        Ok(Self { ticket, pipe })
    }

    fn send(&mut self, message: &str) -> io::Result<()> {
        self.pipe
            .write_all(format!("1 {} {message}\n", self.ticket).as_bytes())
    }

    pub fn failed(&mut self, error: i32) -> io::Result<()> {
        self.send(&format!("failed {error}"))
    }

    pub fn authorize(&mut self) -> io::Result<bool> {
        self.send("ready")?;
        let mut line = [0; 256];
        for i in 0..line.len() {
            self.pipe.read_exact(&mut line[i..=i])?;
            if line[i] == b'\n' {
                if &line[..=i] == format!("1 {} go 0\n", self.ticket).as_bytes() {
                    return Ok(true);
                }
                if &line[..=i] == format!("1 {} cancel\n", self.ticket).as_bytes() {
                    self.send("cancelled")?;
                    return Ok(false);
                }
                break;
            }
        }
        Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid launch decision",
        ))
    }

    fn control(&mut self, job: &SessionJob) -> io::Result<()> {
        let mut available = 0;
        let ok = unsafe {
            PeekNamedPipe(
                self.pipe.as_raw_handle(),
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut available,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(last_os_error("PeekNamedPipe"));
        }
        if available >= 5 {
            let mut packet = [0; 5];
            self.pipe.read_exact(&mut packet)?;
            match packet {
                [b'k', 0, 0, 0, 0] => job.terminate(1)?,
                [b'i', 0, 0, 0, 0] => super::runner::interrupt()?,
                _ => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "invalid control",
                    ))
                }
            }
        }
        Ok(())
    }

    pub fn observe(&mut self, job: &SessionJob, process: OwnedHandle, pid: u32) -> io::Result<i32> {
        self.send(&format!("started {pid}"))?;
        loop {
            match unsafe { WaitForSingleObject(process.0, 50) } {
                WAIT_OBJECT_0 => break,
                WAIT_TIMEOUT => self.control(job)?,
                _ => return Err(last_os_error("WaitForSingleObject")),
            }
        }
        let mut code = 0;
        if unsafe { GetExitCodeProcess(process.0, &mut code) } == 0 {
            return Err(last_os_error("GetExitCodeProcess"));
        }
        drop(process);
        self.send(&format!("main {code}"))?;
        job.terminate(1)?;
        let deadline = Instant::now() + Duration::from_secs(5);
        while job.active_processes()? != 0 {
            if Instant::now() >= deadline {
                return Err(io::Error::new(io::ErrorKind::TimedOut, "Job still active"));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        self.send("empty")?;
        Ok(0)
    }
}
