//! Cargo's native build folders can make PATH too long for cmd.exe on CI.
//! Keep the wait fixtures independent of PATH and PATHEXT.
use std::{ffi::OsString, os::windows::ffi::OsStringExt, path::PathBuf};
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

pub fn ping_exe() -> PathBuf {
    let mut system = [0; 512];
    // SAFETY: the count is the writable buffer length in UTF-16 units.
    let n = unsafe { GetSystemDirectoryW(system.as_mut_ptr(), system.len() as u32) } as usize;
    assert!(
        (1..system.len()).contains(&n),
        "cannot resolve Windows system directory"
    );
    let path = PathBuf::from(OsString::from_wide(&system[..n])).join("PING.EXE");
    assert!(path.is_file(), "missing fixture executable {path:?}");
    path
}

pub fn ping(count: u8) -> String {
    format!(r#""{}" -n {count} 127.0.0.1"#, ping_exe().display())
}
