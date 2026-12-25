//! `service.log` next to the program, a folder only administrators can write
//! to. Times, states and Windows error codes, nothing about the owner.
use std::io::Write;
use std::path::{Path, PathBuf};
use windows_sys::Win32::System::SystemInformation::{GetLocalTime, GetTickCount64};

const LIMIT: u64 = 256 * 1024;
pub const FILE: &str = "service.log";

pub struct Log(Option<PathBuf>);
impl Log {
    pub fn beside(exe: &Path) -> Self {
        Log(exe.parent().map(|dir| dir.join(FILE)))
    }
    pub fn write(&self, line: &str) {
        let Some(file) = &self.0 else { return };
        if std::fs::metadata(file).is_ok_and(|m| m.len() > LIMIT) {
            let _ = std::fs::rename(file, file.with_extension("old.log"));
        }
        // SAFETY: a writable structure, and a call without arguments.
        let (now, uptime) = unsafe {
            let mut now = std::mem::zeroed();
            GetLocalTime(&mut now);
            (now, GetTickCount64() / 1000)
        };
        // A log that cannot be written must not stop the service.
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(file)
            .and_then(|mut f| {
                writeln!(
                    f,
                    "{:04}-{:02}-{:02} {:02}:{:02}:{:02} +{uptime}s {line}",
                    now.wYear, now.wMonth, now.wDay, now.wHour, now.wMinute, now.wSecond
                )
            });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_log_keeps_one_old_file_and_stays_small() {
        let dir = std::env::temp_dir().join(format!("swarmterm-boot-log-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = Log::beside(&dir.join("x.exe"));
        std::fs::write(dir.join(FILE), vec![b'x'; LIMIT as usize + 1]).unwrap();
        log.write("started");
        let text = std::fs::read_to_string(dir.join(FILE)).unwrap();
        assert!(text.ends_with("started\n") && text.len() < 80);
        assert!(dir.join("service.old.log").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
