//! Start the installed app as the owner. The contract with the app must stay
//! stable, because this service is updated separately: one argument, a stdin
//! pipe that closes when the service is gone, and exit code 0 for "finished
//! until the next start".
use crate::token::as_user;
use crate::win::*;
use std::io::Read;
use std::mem::{size_of, zeroed};
use std::path::Path;
use std::ptr::{null, null_mut};
use std::time::Duration;
use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::*;

pub const WORKER: &str = "--remote-boot";
pub const CHECK: &str = "--remote-boot-check";
/// Text inside every app that knows the two arguments. An older one would
/// ignore them and open its whole desktop where nobody can see it.
const MARKER: &[u8] = b"swarmterm-remote-boot-contract:1;";
/// Tells the app which contract this service speaks.
const CONTRACT: (&str, &str) = ("SWARMTERM_BOOT_SERVICE", "1");

pub struct Child {
    pub process: Owned,
    /// Closing it asks the program to hand over and end.
    lifetime: Option<Owned>,
}

impl Child {
    pub fn release(&mut self) {
        self.lifetime = None;
    }
    pub fn wait(&self, limit: Duration) -> bool {
        // SAFETY: a live process handle.
        unsafe { WaitForSingleObject(self.process.0, limit.as_millis() as u32) == 0 }
    }
    /// Only this process. The sessions live in the terminal host.
    pub fn end(&self) {
        // SAFETY: a live process handle.
        unsafe { TerminateProcess(self.process.0, 1) };
    }
    pub fn exit_code(&self) -> u32 {
        let mut code = u32::MAX;
        // SAFETY: a live process handle and a writable value.
        unsafe { GetExitCodeProcess(self.process.0, &mut code) };
        code
    }
}

/// A path that cannot end its own quotes or be resolved in another folder.
pub fn plain_path(app: &str) -> bool {
    let bytes = app.as_bytes();
    bytes.len() > 3
        && bytes.len() < 1024
        && bytes[0].is_ascii_alphabetic()
        && &bytes[1..3] == b":\\"
        && !app.contains(['"', '/', '%', '\0', '\r', '\n'])
        && !app.split('\\').any(|part| part == "..")
        && app.to_ascii_lowercase().ends_with("\\swarmterm.exe")
}

/// Look for the marker without interpreting the file.
fn has_marker(mut file: impl Read) -> std::io::Result<bool> {
    let mut data = vec![0; 1 << 20];
    let mut kept = 0;
    loop {
        let read = file.read(&mut data[kept..])?;
        if read == 0 {
            return Ok(false);
        }
        let end = kept + read;
        if data[..end].windows(MARKER.len()).any(|w| w == MARKER) {
            return Ok(true);
        }
        kept = end.min(MARKER.len() - 1);
        data.copy_within(end - kept..end, 0);
    }
}

/// The owner's environment plus the contract number.
fn environment(token: &Owned) -> Res<Vec<u16>> {
    let mut block = null_mut();
    // SAFETY: the block ends with an empty string and is freed after the copy.
    unsafe {
        check(
            CreateEnvironmentBlock(&mut block, token.0, 0),
            "environment",
        )?;
        let start = block.cast::<u16>();
        let mut end = 0;
        while *start.add(end) != 0 {
            while *start.add(end) != 0 {
                end += 1;
            }
            end += 1;
        }
        let mut all = std::slice::from_raw_parts(start, end).to_vec();
        DestroyEnvironmentBlock(block);
        all.extend(wide(&format!("{}={}", CONTRACT.0, CONTRACT.1)));
        all.push(0);
        Ok(all)
    }
}

pub fn start(token: &Owned, app: &str, argument: &str) -> Res<Child> {
    if !plain_path(app) {
        return Err(Fail("program path", 0));
    }
    // Opened with the owner's rights, like everything in the owner's folders.
    let known = as_user(token, || std::fs::File::open(app).and_then(has_marker))?;
    match known {
        Ok(true) => {}
        Ok(false) => return Err(Fail("this version cannot run before sign-in, start", 0)),
        Err(e) => {
            return Err(Fail(
                "reading the program",
                e.raw_os_error().unwrap_or(0) as u32,
            ))
        }
    }
    let environment = environment(token)?;
    let folder = Path::new(app).parent().unwrap_or(Path::new("C:\\"));
    let folder = wide(&folder.to_string_lossy());
    let mut line = wide(&format!("\"{app}\" {argument}"));
    // SAFETY: every structure and buffer lives until CreateProcessAsUserW
    // returned. Only the read end of the pipe is inheritable and listed.
    unsafe {
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: null_mut(),
            bInheritHandle: 1,
        };
        let (mut read, mut write) = (Owned(null_mut()), Owned(null_mut()));
        check(
            CreatePipe(&mut read.0, &mut write.0, &attributes, 0),
            "lifetime pipe",
        )?;
        check(
            SetHandleInformation(write.0, HANDLE_FLAG_INHERIT, 0),
            "lifetime pipe",
        )?;
        let mut size = 0;
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
        let mut list = vec![0u64; size.div_ceil(8)];
        let list = list.as_mut_ptr().cast();
        check(
            InitializeProcThreadAttributeList(list, 1, 0, &mut size),
            "handle list",
        )?;
        let inherited: [HANDLE; 1] = [read.0];
        let mut result = check(
            UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                inherited.as_ptr().cast(),
                size_of::<HANDLE>(),
                null_mut(),
                null(),
            ),
            "handle list",
        );
        // An empty name gives the process a window station of its own. It may
        // not use the one of this service.
        let mut desktop = [0u16];
        let mut startup: STARTUPINFOEXW = zeroed();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.lpDesktop = desktop.as_mut_ptr();
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = read.0;
        startup.lpAttributeList = list;
        let mut process: PROCESS_INFORMATION = zeroed();
        if result.is_ok() {
            result = check(
                CreateProcessAsUserW(
                    token.0,
                    wide(app).as_ptr(),
                    line.as_mut_ptr(),
                    null(),
                    null(),
                    1,
                    CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                    environment.as_ptr().cast(),
                    folder.as_ptr(),
                    &startup.StartupInfo,
                    &mut process,
                ),
                "start",
            );
        }
        DeleteProcThreadAttributeList(list);
        result?;
        drop(Owned(process.hThread));
        Ok(Child {
            process: Owned(process.hProcess),
            lifetime: Some(write),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Hands out one byte less than asked for, so the marker gets split.
    struct Drip(Vec<u8>, usize);
    impl Read for Drip {
        fn read(&mut self, to: &mut [u8]) -> std::io::Result<usize> {
            let n = (self.0.len() - self.1).min(7).min(to.len());
            to[..n].copy_from_slice(&self.0[self.1..self.1 + n]);
            self.1 += n;
            Ok(n)
        }
    }
    #[test]
    fn an_app_without_the_marker_is_not_started() {
        let app = |middle: &[u8]| Drip([&[1; 500][..], middle, &[2; 500]].concat(), 0);
        assert!(has_marker(app(MARKER)).unwrap());
        assert!(!has_marker(app(&MARKER[1..])).unwrap());
        assert!(!has_marker(app(b"swarmterm-remote-boot-contract:2;")).unwrap());
        assert!(!has_marker(app(b"")).unwrap());
    }

    #[test]
    fn only_a_plain_local_path_to_the_app_is_started() {
        assert!(plain_path(
            r"C:\Users\Jörg Test\AppData\Local\Swarmterm GN\swarmterm.exe"
        ));
        for bad in [
            "",
            "swarmterm.exe",
            r"\\server\share\swarmterm.exe",
            r"\\?\C:\a\swarmterm.exe",
            r"C:\a\cmd.exe",
            r"C:\a\notswarmterm.exe",
            r"C:\a\..\b\swarmterm.exe",
            "C:/a/swarmterm.exe",
            "C:\\a\" --x \"\\swarmterm.exe",
            r"%LOCALAPPDATA%\swarmterm.exe",
            r"C:\%x%\swarmterm.exe",
        ] {
            assert!(!plain_path(bad), "{bad}");
        }
    }
}
