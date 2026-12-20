use std::fs::{self, OpenOptions};
use std::io;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use std::path::Path;
use std::process::{self, ExitCode};
use std::time::{Duration, Instant};

fn main() -> io::Result<ExitCode> {
    match std::env::args().nth(1).as_deref() {
        Some("exit-7") => return Ok(ExitCode::from(7)),
        Some("hold") => {}
        _ => return Err(io::Error::other("expected hold or exit-7")),
    }

    let mut options = OpenOptions::new();
    options.read(true).write(true);
    #[cfg(windows)]
    options.share_mode(0);
    let file = options.open("held.dll")?;
    #[cfg(unix)]
    file.try_lock()?;

    fs::write("ready.tmp", process::id().to_string())?;
    fs::rename("ready.tmp", "ready")?;
    let deadline = Instant::now() + Duration::from_secs(60);
    while !Path::new("release").try_exists()? {
        if Instant::now() >= deadline {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "no release"));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    drop(file);
    Ok(ExitCode::SUCCESS)
}
