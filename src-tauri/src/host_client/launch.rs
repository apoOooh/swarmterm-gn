//! Find or start the terminal host for this app instance (ADR 0001,
//! lifecycle). Everything lives in the app's *local* data dir, so the
//! installed app and a dev build (own identifier) each get their own hosts,
//! pipes and discovery files, mirroring `tauri.dev-instance.conf.json`.
//!
//! Versioned layout (SWA-82, ADR 0001 "Update"): the installer ships
//! `swarmterm-host.exe` next to the app, but it never runs from there.
//! Before a start it is copied to `<local data>\host\<version>-<hash>\` and
//! runs from that copy, with that directory as its data dir. So the
//! installer can always replace the shipped binary, and since the pipe name
//! and the discovery file derive from the data dir, every host build is a
//! host of its own: an updated app starts a new one for new panes while the
//! old one keeps the panes it holds until they exit. Directories whose host
//! is gone are pruned. Debug builds keep the unversioned layout (host next
//! to the exe, data dir = local data dir) unless `SWARMTERM_HOST_VERSIONED=1`,
//! because `cargo build -p swarmterm-host` and the perf scripts rely on it.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Deserialize;

pub const ENDPOINT_FILE: &str = "host-endpoint.json";
pub const HOST_EXE: &str = "swarmterm-host.exe";
/// Parent of the version directories, inside the local data dir.
pub const HOSTS_DIR: &str = "host";
/// A freshly started host needs well under a second to publish its file.
const START_TIMEOUT: Duration = Duration::from_secs(5);
/// Hex digits of the binary's SHA-256 in a version directory's name.
const HASH_CHARS: usize = 12;

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Endpoint {
    pub pipe: String,
    pub token: String,
    pub pid: u32,
}

pub fn read_endpoint(data_dir: &Path) -> Option<Endpoint> {
    std::fs::read_to_string(data_dir.join(ENDPOINT_FILE))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

/// The host binary the installer (or `cargo build -p swarmterm-host`) put
/// next to the app exe.
pub fn bundled_exe() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let path = exe
        .parent()
        .ok_or("app has no parent directory")?
        .join(HOST_EXE);
    if path.is_file() {
        Ok(path)
    } else {
        Err(format!("terminal host not found at {}", path.display()))
    }
}

/// Release builds always use the versioned layout; debug builds only on
/// request (testlab).
pub fn versioned_layout() -> bool {
    !cfg!(debug_assertions) || std::env::var("SWARMTERM_HOST_VERSIONED").is_ok_and(|v| v == "1")
}

/// One host: its data dir (pipe name and discovery file derive from it) and
/// the binary started for it. `source` is set in the versioned layout: the
/// shipped binary and its SHA-256, which `install` copies to `exe`.
#[derive(Debug, Clone, PartialEq)]
pub struct HostDir {
    pub data_dir: PathBuf,
    pub exe: PathBuf,
    source: Option<(PathBuf, String)>,
}

impl HostDir {
    /// A host found on disk (another version): only ever connected to.
    pub fn found(data_dir: PathBuf) -> Self {
        HostDir {
            exe: data_dir.join(HOST_EXE),
            data_dir,
            source: None,
        }
    }
}

/// The host this build starts for new panes; `bundled` is the shipped
/// binary (`bundled_exe`).
pub fn locate(
    local: &Path,
    app_version: &str,
    bundled: &Path,
    versioned: bool,
) -> Result<HostDir, String> {
    if !versioned {
        return Ok(HostDir {
            data_dir: local.to_path_buf(),
            exe: bundled.to_path_buf(),
            source: None,
        });
    }
    let hash = sha256_file(bundled).map_err(|e| format!("read {}: {e}", bundled.display()))?;
    let data_dir = local
        .join(HOSTS_DIR)
        .join(format!("{app_version}-{}", &hash[..HASH_CHARS]));
    Ok(HostDir {
        exe: data_dir.join(HOST_EXE),
        data_dir,
        source: Some((bundled.to_path_buf(), hash)),
    })
}

/// Marks the directory of a host the pre-login worker started. That host
/// runs in Windows' service session, so it must never be this build's
/// ordinary host: the desktop only attaches its panes, new ones run in the
/// signed-in session.
const BOOT_SUFFIX: &str = "-boot";
const PIPES: &str = r"\\.\pipe\";

pub fn is_boot_dir(dir: &Path) -> bool {
    dir.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.ends_with(BOOT_SUFFIX))
        && dir
            .parent()
            .and_then(Path::file_name)
            .is_some_and(|n| n == HOSTS_DIR)
}

/// The host the pre-login worker uses, always in the versioned layout.
pub fn locate_boot(local: &Path, app_version: &str, bundled: &Path) -> Result<HostDir, String> {
    let mut host = locate(local, app_version, bundled, true)?;
    let mut name = host.data_dir.into_os_string();
    name.push(BOOT_SUFFIX);
    host.data_dir = PathBuf::from(name);
    host.exe = host.data_dir.join(HOST_EXE);
    Ok(host)
}

/// A verified copy of the shipped host in a folder of its own.
pub fn at(data_dir: &Path, bundled: &Path) -> Result<HostDir, String> {
    let hash = sha256_file(bundled).map_err(|e| format!("read {}: {e}", bundled.display()))?;
    Ok(HostDir {
        exe: data_dir.join(HOST_EXE),
        data_dir: data_dir.to_path_buf(),
        source: Some((bundled.to_path_buf(), hash)),
    })
}

/// Data dirs of the hosts other than `own` whose pipe exists. The pipe
/// decides, not the pid: a discovery file outlives a reboot and its pid can
/// belong to any process by then.
pub fn running(local: &Path, own: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut pipes: std::collections::HashMap<String, PathBuf> = others(local, own)
        .into_iter()
        .filter_map(|d| {
            let pipe = read_endpoint(&d)?.pipe;
            Some((pipe.strip_prefix(PIPES)?.to_lowercase(), d))
        })
        .collect();
    let mut found = Vec::new();
    if pipes.is_empty() {
        return Ok(found);
    }
    for entry in std::fs::read_dir(PIPES)? {
        found.extend(pipes.remove(&entry?.file_name().to_string_lossy().to_lowercase()));
    }
    Ok(found)
}

/// Copy the shipped binary into the version directory unless an intact
/// copy is there. Checked by hash on every start, not by existence: a copy
/// that was cut short or altered must not run. Written under a temporary
/// name and renamed, so a half-written file never has the final name.
pub fn install(host: &HostDir) -> Result<(), String> {
    let Some((source, hash)) = &host.source else {
        return Ok(());
    };
    if sha256_file(&host.exe).is_ok_and(|h| &h == hash) {
        return Ok(());
    }
    std::fs::create_dir_all(&host.data_dir).map_err(|e| format!("create host dir: {e}"))?;
    let part = host
        .data_dir
        .join(format!("{HOST_EXE}.{}.part", std::process::id()));
    let result = (|| {
        std::fs::copy(source, &part).map_err(|e| format!("copy terminal host: {e}"))?;
        if sha256_file(&part).map_err(|e| e.to_string())? != *hash {
            return Err("terminal host copy does not match the shipped binary".to_string());
        }
        std::fs::rename(&part, &host.exe).map_err(|e| format!("install terminal host: {e}"))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    result
}

/// Data dirs of every other host that may run: the unversioned layout's
/// (the local data dir itself) and each version directory, if it holds a
/// discovery file. Whether that host still runs is for the connect to find.
pub fn others(local: &Path, current: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if local != current && local.join(ENDPOINT_FILE).is_file() {
        out.push(local.to_path_buf());
    }
    out.extend(
        version_dirs(local)
            .into_iter()
            .filter(|d| d != current && d.join(ENDPOINT_FILE).is_file()),
    );
    out
}

/// Remove version directories no host runs from: no discovery file (the
/// host deletes it on exit) or one whose pid is gone (a crash). A running
/// host also locks its binary, so a wrong guess fails to delete instead of
/// breaking it. Returns the removed directories.
pub fn prune(local: &Path, current: &Path) -> Vec<PathBuf> {
    prune_with(local, current, is_running)
}

fn prune_with(local: &Path, current: &Path, alive: impl Fn(u32) -> bool) -> Vec<PathBuf> {
    version_dirs(local)
        .into_iter()
        .filter(|d| d != current)
        .filter(|d| !read_endpoint(d).is_some_and(|ep| alive(ep.pid)))
        .filter(|d| std::fs::remove_dir_all(d).is_ok())
        .collect()
}

/// Real directories directly under `<local>\host`; links are skipped, so
/// pruning never follows one out of the tree.
fn version_dirs(local: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(local.join(HOSTS_DIR)) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.path())
        .collect();
    dirs.sort();
    dirs
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher)?;
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

/// A discovery record can outlive a reboot. A live PID alone does not
/// identify the server. Preserve uncertainty if Windows refuses inspection:
/// the boot handoff must not treat a possibly outstanding create as absent.
pub(super) fn endpoint_may_be_live(host: &HostDir) -> bool {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let Some(ep) = read_endpoint(&host.data_dir) else {
        return host
            .data_dir
            .join(ENDPOINT_FILE)
            .try_exists()
            .unwrap_or(true);
    };
    let mut image = vec![0u16; 32768];
    let mut len = image.len() as u32;
    // SAFETY: both queries use the same live handle. The buffer holds len
    // UTF-16 code units, and the handle is closed before inspecting results.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, ep.pid);
        if handle.is_null() {
            return std::io::Error::last_os_error().raw_os_error() != Some(87);
        }
        let mut code = 0;
        let known = GetExitCodeProcess(handle, &mut code) != 0;
        let named =
            QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, image.as_mut_ptr(), &mut len);
        CloseHandle(handle);
        if known && code != STILL_ACTIVE as u32 {
            return false;
        }
        if named == 0 {
            return true;
        }
    }
    let actual = PathBuf::from(std::ffi::OsString::from_wide(&image[..len as usize]));
    if actual
        .file_name()
        .is_some_and(|name| !name.eq_ignore_ascii_case(HOST_EXE))
    {
        return false;
    }
    // A pre-versioned host could run beside the desktop executable.
    if host
        .data_dir
        .parent()
        .and_then(Path::file_name)
        .is_none_or(|name| name != HOSTS_DIR)
    {
        return true;
    }
    match (actual.canonicalize(), host.exe.canonicalize()) {
        (Ok(actual), Ok(expected)) => actual == expected,
        _ => true,
    }
}

/// End the host of this directory with everything it runs (its panes live in
/// kill-on-close jobs). Found by its executable, not by the discovery file,
/// whose pid may be missing, stale or reused.
pub(crate) fn end(host: &HostDir) -> Result<(), String> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        PROCESS_TERMINATE,
    };
    let Ok(expected) = host.exe.canonicalize() else {
        return Err("Terminal host executable not found".into());
    };
    let recorded = read_endpoint(&host.data_dir).map(|ep| ep.pid);
    let mut pids = Vec::new();
    // SAFETY: the snapshot handle is checked and closed here, and the entry
    // has its size set as the API requires.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err("Cannot list processes".into());
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry) != 0;
        while more {
            let len = entry.szExeFile.iter().position(|c| *c == 0);
            let name = String::from_utf16_lossy(&entry.szExeFile[..len.unwrap_or(0)]);
            if name.eq_ignore_ascii_case(HOST_EXE) {
                pids.push(entry.th32ProcessID);
            }
            more = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }
    for pid in pids {
        let mut image = vec![0u16; 32768];
        let mut len = image.len() as u32;
        // SAFETY: every call uses the same live handle, which is closed on
        // each path, and the buffer holds len UTF-16 code units.
        let ended = unsafe {
            let handle = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
                0,
                pid,
            );
            if handle.is_null() {
                // Another Windows user's host, unless this is the one we know.
                recorded != Some(pid) || !is_running(pid)
            } else {
                let named = QueryFullProcessImageNameW(
                    handle,
                    PROCESS_NAME_WIN32,
                    image.as_mut_ptr(),
                    &mut len,
                ) != 0;
                let path = PathBuf::from(std::ffi::OsString::from_wide(&image[..len as usize]));
                let ours = named && path.canonicalize().is_ok_and(|p| p == expected);
                let ended = !ours
                    || (TerminateProcess(handle, 1) != 0
                        && WaitForSingleObject(handle, 5000) == WAIT_OBJECT_0);
                CloseHandle(handle);
                ended
            }
        };
        if !ended {
            return Err("Cannot end the terminal host".into());
        }
    }
    Ok(())
}

/// Whether a process with this pid runs (or exists but may not be queried).
pub fn is_running(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // SAFETY: the handle is checked before use and closed here.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            // Access denied: it exists (a process we may not query).
            return std::io::Error::last_os_error().raw_os_error() == Some(5);
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(h, &mut code) != 0;
        CloseHandle(h);
        ok && code == STILL_ACTIVE as u32
    }
}

/// Start a host and wait for its discovery file. `previous` is the stale
/// endpoint (if any): a file with the same token is not a fresh host.
pub fn start(host: &HostDir, previous: Option<&Endpoint>) -> Result<Endpoint, String> {
    // No console window, own process group (a Ctrl+C in the app's console
    // must not reach it), and out of the app's job if the job allows it: a
    // dev app started from a Swarmterm pane lives in that pane's
    // kill-on-close job, which would otherwise take the host down with it.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    install(host)?;
    let data_dir = host.data_dir.as_path();
    let line = command_line(&[
        host.exe.as_os_str(),
        "--data-dir".as_ref(),
        data_dir.as_os_str(),
    ]);
    let base = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP;
    let child = spawn_uninherited(&line, base | CREATE_BREAKAWAY_FROM_JOB)
        .or_else(|_| spawn_uninherited(&line, base))
        .map_err(|e| format!("start terminal host: {e}"))?;
    let deadline = Instant::now() + START_TIMEOUT;
    while Instant::now() < deadline {
        if let Some(ep) = read_endpoint(data_dir) {
            if previous.is_none_or(|p| p.token != ep.token) {
                return Ok(ep);
            }
        }
        // Exit code 3: another host owns this data dir (a race with a
        // second start); its file is the one to use.
        if let Some(code) = child.exit_code() {
            if code == 3 {
                if let Some(ep) = read_endpoint(data_dir) {
                    return Ok(ep);
                }
            } else {
                return Err(format!("terminal host exited with code {code}"));
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    Err("terminal host did not start in time".into())
}

/// The started host, only ever asked whether it exited.
struct HostProcess(windows_sys::Win32::Foundation::HANDLE);

impl HostProcess {
    fn exit_code(&self) -> Option<u32> {
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
        // SAFETY: the handle is ours until drop.
        unsafe {
            if WaitForSingleObject(self.0, 0) != WAIT_OBJECT_0 {
                return None;
            }
            let mut code = 0u32;
            (GetExitCodeProcess(self.0, &mut code) != 0).then_some(code)
        }
    }
}

impl Drop for HostProcess {
    fn drop(&mut self) {
        // SAFETY: closed once; the process itself lives on.
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0) };
    }
}

/// `CreateProcessW` with handle inheritance OFF. `std::process::Command`
/// always inherits every inheritable handle of the app, and the host outlives
/// the app: it kept the app's MCP listener alive after a crash (SWA-56 lab),
/// so the restarted app could never bind its old port again and every
/// surviving pane lost MCP. The host needs nothing from us but its command
/// line; it has no console, so no std handles either.
fn spawn_uninherited(line: &str, flags: u32) -> std::io::Result<HostProcess> {
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
    };
    let mut wide: Vec<u16> = line.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: zeroed POD structs; `wide` is a writable NUL-terminated buffer
    // as CreateProcessW requires; both handles are closed below or in drop.
    unsafe {
        let mut si: STARTUPINFOW = std::mem::zeroed();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
        let ok = CreateProcessW(
            std::ptr::null(),
            wide.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            flags,
            std::ptr::null(),
            std::ptr::null(),
            &si,
            &mut pi,
        );
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        windows_sys::Win32::Foundation::CloseHandle(pi.hThread);
        Ok(HostProcess(pi.hProcess))
    }
}

/// Windows command line for `args` (MSVCRT rules): an argument with a space
/// or tab is quoted, and its trailing backslashes doubled so they do not
/// escape the closing quote. Paths cannot contain `"`, but a data dir may
/// contain spaces.
fn command_line(args: &[&std::ffi::OsStr]) -> String {
    args.iter()
        .map(|a| {
            let a = a.to_string_lossy();
            if !a.is_empty() && !a.contains([' ', '\t']) {
                return a.into_owned();
            }
            let trailing = a.len() - a.trim_end_matches('\\').len();
            format!("\"{a}{}\"", "\\".repeat(trailing))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ending_a_host_spares_the_same_program_elsewhere() {
        let temp = tempfile::tempdir().unwrap();
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let run = |name: &str| {
            let host = HostDir::found(temp.path().join(HOSTS_DIR).join(name));
            std::fs::create_dir_all(&host.data_dir).unwrap();
            std::fs::copy(system.join("ping.exe"), &host.exe).unwrap();
            let child = crate::terminal_env::command(&host.exe)
                .args(["-n", "60", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap();
            (host, child)
        };
        let (host, mut child) = run("1.0.0-abc-boot");
        let (_other, mut spared) = run("1.0.0-abc");
        // The discovery file is not needed, and a stale pid in it is harmless.
        let stale = serde_json::json!({"pid": std::process::id(), "token": "t", "pipe": "p"});
        std::fs::write(host.data_dir.join(ENDPOINT_FILE), stale.to_string()).unwrap();
        let ended = end(&host);
        let survivor = spared.try_wait().unwrap();
        let _ = spared.kill();
        let _ = spared.wait();
        assert_eq!(ended, Ok(()));
        assert!(child.try_wait().unwrap().is_some());
        assert!(survivor.is_none());
        assert_eq!(end(&host), Ok(()), "nothing runs there any more");
    }

    #[test]
    fn command_line_quotes_spaces_and_trailing_backslashes() {
        let line = command_line(&[
            r"C:\Program Files\Swarmterm\swarmterm-host.exe".as_ref(),
            "--data-dir".as_ref(),
            r"C:\Users\a b\AppData\Local\x\".as_ref(),
        ]);
        assert_eq!(
            line,
            r#""C:\Program Files\Swarmterm\swarmterm-host.exe" --data-dir "C:\Users\a b\AppData\Local\x\\""#
        );
    }

    #[test]
    fn the_worker_host_is_never_this_builds_ordinary_host() {
        let tmp = tempfile::tempdir().unwrap();
        let shipped = tmp.path().join("shipped.exe");
        std::fs::write(&shipped, "host").unwrap();
        let usual = locate(tmp.path(), "1.2.3", &shipped, true).unwrap();
        let boot = locate_boot(tmp.path(), "1.2.3", &shipped).unwrap();
        assert_ne!(usual.data_dir, boot.data_dir);
        assert!(is_boot_dir(&boot.data_dir) && !is_boot_dir(&usual.data_dir));
        assert!(!is_boot_dir(Path::new(r"C:\x\other-boot")));
        // The desktop finds it as a host of another build.
        install(&boot).unwrap();
        std::fs::write(boot.data_dir.join(ENDPOINT_FILE), "{}").unwrap();
        assert_eq!(
            others(tmp.path(), &usual.data_dir),
            std::slice::from_ref(&boot.data_dir)
        );
        // A damaged copy is replaced, not refused forever.
        std::fs::write(&boot.exe, "cut").unwrap();
        install(&boot).unwrap();
        assert_eq!(std::fs::read(&boot.exe).unwrap(), b"host");
    }

    #[test]
    fn only_an_existing_pipe_counts_as_another_running_host() {
        use tokio::net::windows::named_pipe::ServerOptions;
        let tmp = tempfile::tempdir().unwrap();
        let own = tmp.path().join(HOSTS_DIR).join("2-boot");
        let other = tmp.path().join(HOSTS_DIR).join("1");
        let pipe = format!(r"{PIPES}swarmterm-test-{}", uuid::Uuid::new_v4());
        // This process lives, but it is not a host: a reused pid.
        let endpoint = serde_json::json!({"pipe": pipe, "token": "t", "pid": std::process::id()});
        for dir in [&own, &other] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join(ENDPOINT_FILE), endpoint.to_string()).unwrap();
        }
        assert!(running(tmp.path(), &own).unwrap().is_empty());
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let _guard = runtime.enter();
        let _server = ServerOptions::new().create(&pipe).unwrap();
        assert!(!running(tmp.path(), &own).unwrap().is_empty());
        assert_eq!(running(tmp.path(), &own).unwrap().len(), 1);
        std::fs::remove_dir_all(&other).unwrap();
        assert!(running(tmp.path(), &own).unwrap().is_empty());
    }

    #[test]
    fn a_started_process_reports_its_exit_without_inheriting_handles() {
        let cmd =
            std::env::var("ComSpec").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".into());
        let line = command_line(&[
            cmd.as_ref(),
            "/d".as_ref(),
            "/c".as_ref(),
            "exit 7".as_ref(),
        ]);
        let p = spawn_uninherited(&line, 0x0800_0000).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while p.exit_code().is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(p.exit_code(), Some(7));
    }

    #[test]
    fn reads_the_discovery_file_and_ignores_extra_fields() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read_endpoint(dir.path()), None);
        std::fs::write(
            dir.path().join(ENDPOINT_FILE),
            r#"{"version":1,"pipe":"\\\\.\\pipe\\x","token":"t","pid":7,"proto":[1],"hostVersion":"0.1.0"}"#,
        )
        .unwrap();
        assert_eq!(
            read_endpoint(dir.path()),
            Some(Endpoint {
                pipe: r"\\.\pipe\x".into(),
                token: "t".into(),
                pid: 7
            })
        );
    }

    fn shipped(dir: &Path, body: &[u8]) -> PathBuf {
        let p = dir.join("app").join(HOST_EXE);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, body).unwrap();
        p
    }

    #[test]
    fn unversioned_layout_runs_the_shipped_binary_in_the_local_dir() {
        let dir = tempfile::tempdir().unwrap();
        let src = shipped(dir.path(), b"host");
        let local = dir.path().join("local");
        let h = locate(&local, "1.2.3", &src, false).unwrap();
        assert_eq!(h.data_dir, local);
        assert_eq!(h.exe, src);
        install(&h).unwrap();
        assert!(!local.exists(), "nothing is copied without versioning");
    }

    #[test]
    fn version_directory_is_named_by_version_and_content() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("local");
        let a = locate(&local, "1.2.3", &shipped(dir.path(), b"one"), true).unwrap();
        let name = a
            .data_dir
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let (version, hash) = name.split_once('-').unwrap();
        assert_eq!(version, "1.2.3");
        assert_eq!(hash.len(), HASH_CHARS);
        assert_eq!(a.data_dir.parent().unwrap(), local.join(HOSTS_DIR));
        assert_eq!(a.exe, a.data_dir.join(HOST_EXE));
        // A rebuilt host of the same version is a different host.
        let b = locate(&local, "1.2.3", &shipped(dir.path(), b"two"), true).unwrap();
        assert_ne!(a.data_dir, b.data_dir);
    }

    #[test]
    fn install_copies_once_and_repairs_an_altered_copy() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("local");
        let h = locate(&local, "1.0.0", &shipped(dir.path(), b"binary"), true).unwrap();
        install(&h).unwrap();
        assert_eq!(std::fs::read(&h.exe).unwrap(), b"binary");
        std::fs::write(&h.exe, b"tampered").unwrap();
        install(&h).unwrap();
        assert_eq!(std::fs::read(&h.exe).unwrap(), b"binary");
        let leftovers: Vec<_> = std::fs::read_dir(&h.data_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".part"))
            .collect();
        assert!(leftovers.is_empty());
    }

    fn version_dir(local: &Path, name: &str, pid: Option<u32>) -> PathBuf {
        let d = local.join(HOSTS_DIR).join(name);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join(HOST_EXE), b"x").unwrap();
        if let Some(pid) = pid {
            std::fs::write(
                d.join(ENDPOINT_FILE),
                format!(r#"{{"pipe":"p","token":"t","pid":{pid}}}"#),
            )
            .unwrap();
        }
        d
    }

    #[test]
    fn others_lists_every_host_with_a_discovery_file_but_the_current() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path();
        let current = version_dir(local, "2.0.0-bbbbbbbbbbbb", Some(1));
        let old = version_dir(local, "1.0.0-aaaaaaaaaaaa", Some(2));
        version_dir(local, "0.9.0-cccccccccccc", None);
        assert_eq!(others(local, &current), vec![old.clone()]);
        // The unversioned layout of an older build counts as another host.
        std::fs::write(local.join(ENDPOINT_FILE), "{}").unwrap();
        assert_eq!(others(local, &current), vec![local.to_path_buf(), old]);
        assert!(!others(local, local).contains(&local.to_path_buf()));
    }

    #[test]
    fn prune_removes_only_directories_no_host_runs_from() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path();
        let current = version_dir(local, "3.0.0-cccccccccccc", None);
        let running = version_dir(local, "2.0.0-bbbbbbbbbbbb", Some(20));
        let crashed = version_dir(local, "1.5.0-dddddddddddd", Some(15));
        let exited = version_dir(local, "1.0.0-aaaaaaaaaaaa", None);
        let mut removed = prune_with(local, &current, |pid| pid == 20);
        removed.sort();
        assert_eq!(removed, vec![exited.clone(), crashed.clone()]);
        assert!(current.exists() && running.exists());
        assert!(!crashed.exists() && !exited.exists());
    }

    #[test]
    fn this_process_is_alive_and_a_finished_one_is_not() {
        assert!(is_running(std::process::id()));
        let mut child = std::process::Command::new(
            std::env::var("ComSpec").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".into()),
        )
        .args(["/d", "/c", "exit 0"])
        .spawn()
        .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        // The handle `child` still holds keeps the pid from being reused.
        assert!(!is_running(pid));
    }
}
