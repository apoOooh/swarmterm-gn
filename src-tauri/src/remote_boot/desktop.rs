//! The desktop's share in Remote before sign-in: keep its service running,
//! have it rehearsed once a day, and give the connection back when the window
//! that holds it no longer runs.
use super::*;
use std::sync::atomic::AtomicU32;
use tauri::Manager;

/// Written by installer and upgrade while they replace the files. The app
/// must not start the service under their hands.
const HOLD: &str = "remote-boot.hold";
/// A leftover of an upgrade that was cut off.
const HOLD_LIMIT: Duration = Duration::from_secs(15 * 60);
const MINUTE: Duration = Duration::from_secs(60);
const DAY: u32 = 24 * 60;
/// Minutes without a sign of life from the window.
const HUNG: u32 = 10;
/// Milliseconds within which a second hang ends the app for good.
const RELAPSE: u64 = 3_600_000;
const RELAUNCHED: &str = "remote-boot.relaunched";

/// Minutes since the window's last sign of life. Starts with the first one: a
/// window that never came up is the business of the takeover's watchdog.
static SILENT: AtomicU32 = AtomicU32::new(NEVER);
const NEVER: u32 = u32::MAX;

pub(crate) fn pulse(app: &tauri::AppHandle) -> bool {
    SILENT.store(0, Ordering::SeqCst);
    app.config().identifier == ID
        && app
            .path()
            .app_local_data_dir()
            .is_ok_and(|dir| configured_now(&dir))
}
/// One minute passed. Own turns, not time: a PC that slept must not take the
/// pause for a hung window.
fn silent_minute() -> bool {
    let update = |n| (n != NEVER).then(|| n + 1);
    SILENT
        .try_update(Ordering::SeqCst, Ordering::SeqCst, update)
        .is_ok_and(|before| before + 1 >= HUNG)
}

/// Start once per app. `deferred`: a takeover decides about the leases.
pub(crate) fn attend(app: &tauri::AppHandle, deferred: bool) {
    if cfg!(feature = "corp") || app.config().identifier != ID {
        return;
    }
    let Ok(dir) = app.path().app_local_data_dir() else {
        return;
    };
    let app = app.clone();
    std::thread::spawn(move || {
        // With the feature off the leases cost nothing. Holding them means
        // that switching it on cannot start a second connection.
        if !deferred {
            let (leases, ack) = loop {
                if let Some(all) = all_leases(&dir) {
                    break all;
                }
                std::thread::sleep(Duration::from_secs(5));
            };
            app.manage(leases);
            app.manage(ack);
        }
        let mut minutes = 0u32;
        loop {
            // Only a desktop that has the connection may start the worker's
            // service: it then waits for this desktop.
            if configured_now(&dir) && app.try_state::<Accepted>().is_some() {
                if !held(&dir) {
                    let _ = service::start();
                }
                if minutes % DAY == 1 {
                    let _ = service::request_check();
                }
                if silent_minute() && dir.join(copy::FILE).is_file() {
                    give_back(&dir);
                }
            }
            std::thread::sleep(MINUTE);
            minutes = minutes.wrapping_add(1);
        }
    });
}

fn all_leases(dir: &Path) -> Option<(DesktopLease, Accepted)> {
    let take = |name| lease(dir, name).ok().flatten();
    let intent = take(INTENT)?;
    let owner = take(OWNER)?;
    let ack = take(READY)?;
    Some((
        DesktopLease {
            _intent: intent,
            _owner: owner,
        },
        Accepted { _ack: ack },
    ))
}

fn held(dir: &Path) -> bool {
    let written = fs::metadata(dir.join(HOLD)).and_then(|m| m.modified());
    written.is_ok_and(|at| at.elapsed().is_ok_and(|age| age < HOLD_LIMIT))
}

/// The window hangs, and with it the only connection to the phone. End like a
/// crash: the terminals stay in their host, and no Quit is recorded, so the
/// worker returns if the app does not.
fn give_back(dir: &Path) -> ! {
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
    let (id, uptime) = this_start();
    if !relapsed(
        &fs::read_to_string(dir.join(RELAUNCHED)).unwrap_or_default(),
        (id, uptime),
    ) {
        let noted = fs::write(dir.join(RELAUNCHED), format!("{id} {uptime}"));
        if let (Ok(()), Ok(exe)) = (noted, std::env::current_exe()) {
            let _ = crate::terminal_env::command(exe)
                .args(["--relaunch", &std::process::id().to_string()])
                .spawn();
        }
    }
    // SAFETY: ends this process at once. An orderly exit could wait for the
    // very thread that hangs.
    unsafe { TerminateProcess(GetCurrentProcess(), 1) };
    std::process::exit(1)
}
fn relapsed(noted: &str, now: (u32, u64)) -> bool {
    let at = noted.split_once(' ').and_then(|(_, at)| at.parse().ok());
    same_start(noted, now) && at.is_some_and(|at: u64| now.1 - at < RELAPSE)
}

/// `--relaunch <pid>`: start the app again once that process is gone. A
/// second instance would only wake up the first one.
pub fn relaunch(pid: &str) -> i32 {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };
    let (Ok(pid), Ok(exe)) = (pid.parse(), std::env::current_exe()) else {
        return 1;
    };
    // SAFETY: the handle is checked and closed here.
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if !process.is_null() {
            WaitForSingleObject(process, 60_000);
            CloseHandle(process);
        }
    }
    i32::from(crate::terminal_env::command(exe).spawn().is_err())
}

/// What the owner should know: empty while everything works or is off.
pub(crate) fn report(app: &tauri::AppHandle) -> Vec<String> {
    let Ok(dir) = app.path().app_local_data_dir() else {
        return Vec::new();
    };
    if app.config().identifier != ID || !configured_now(&dir) {
        return Vec::new();
    }
    findings(service::installed(), check::read(&dir), check::now())
}
fn findings(installed: bool, report: Option<check::Report>, now: u64) -> Vec<String> {
    if !installed {
        return vec!["service".into()];
    }
    match report {
        Some(report) if now.saturating_sub(report.at) < 2 * 86_400 => {
            report.problems.into_iter().chain(report.warnings).collect()
        }
        _ => vec!["no-check".into()],
    }
}

/// The owner may look, start and ask for a check without administrator rights.
mod service {
    use windows_sys::Win32::System::Services::*;

    struct Handle(SC_HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            // SAFETY: owned by this value and closed once.
            unsafe { CloseServiceHandle(self.0) };
        }
    }
    fn open(access: u32) -> Option<Handle> {
        let name: Vec<u16> = "SwarmtermGNBoot\0".encode_utf16().collect();
        let null = std::ptr::null;
        // SAFETY: a NUL-terminated name. Both handles are checked and owned.
        unsafe {
            let manager = OpenSCManagerW(null(), null(), SC_MANAGER_CONNECT);
            let manager = (!manager.is_null()).then_some(Handle(manager))?;
            let service = OpenServiceW(manager.0, name.as_ptr(), access);
            (!service.is_null()).then_some(Handle(service))
        }
    }
    pub fn installed() -> bool {
        open(SERVICE_QUERY_STATUS).is_some()
    }
    /// Does nothing while it runs.
    pub fn start() -> bool {
        // SAFETY: a live handle, no arguments.
        open(SERVICE_START).is_some_and(|s| unsafe { StartServiceW(s.0, 0, std::ptr::null()) != 0 })
    }
    /// Contract 1: control 200 runs the check.
    pub fn request_check() -> bool {
        open(SERVICE_USER_DEFINED_CONTROL).is_some_and(|s| {
            // SAFETY: a live handle and a writable structure.
            unsafe {
                let mut status: SERVICE_STATUS = std::mem::zeroed();
                ControlService(s.0, 200, &mut status) != 0
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_counts_as_hung_only_after_it_once_ran() {
        SILENT.store(NEVER, Ordering::SeqCst);
        assert!((0..100).all(|_| !silent_minute()));
        let alive = || SILENT.store(0, Ordering::SeqCst);
        alive();
        for _ in 0..3 {
            assert!((1..HUNG).all(|_| !silent_minute()));
            alive();
        }
        assert!((1..HUNG).all(|_| !silent_minute()));
        assert!(silent_minute());
    }

    #[test]
    fn a_second_hang_within_the_hour_is_a_relapse() {
        assert!(!relapsed("", (7, 5000)));
        assert!(relapsed("7 5000", (7, 5000 + RELAPSE - 1)));
        assert!(!relapsed("7 5000", (7, 5000 + RELAPSE)));
        // Noted before Windows started.
        assert!(!relapsed("6 5000", (7, 6000)));
        assert!(!relapsed("7 5000", (7, 4000)));
    }

    #[test]
    fn a_desktop_without_the_feature_keeps_a_later_worker_waiting() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let held = all_leases(dir).unwrap();
        assert!(all_leases(dir).is_none());
        assert!(!configured(dir).unwrap());
        fs::write(dir.join(CONFIG), "{}").unwrap();
        let root = dir.to_owned();
        let waiting = std::thread::spawn(move || run(&root, &root, &root, &Life::default()));
        std::thread::sleep(Duration::from_millis(300));
        assert!(!waiting.is_finished());
        drop(held);
        assert_eq!(waiting.join().unwrap(), Ok(End::Resume));
    }

    #[test]
    fn an_upgrade_holds_the_service_only_for_a_while() {
        let d = tempfile::tempdir().unwrap();
        assert!(!super::held(d.path()));
        let file = File::create(d.path().join(HOLD)).unwrap();
        assert!(super::held(d.path()));
        file.set_modified(std::time::SystemTime::now() - HOLD_LIMIT)
            .unwrap();
        assert!(!super::held(d.path()));
    }

    #[test]
    fn findings_are_complete_and_never_outdated() {
        let report = |at| {
            Some(check::Report {
                at,
                problems: vec!["gateway".into()],
                warnings: vec!["cli:codex".into()],
                ..Default::default()
            })
        };
        assert_eq!(findings(false, report(100), 100), ["service"]);
        assert_eq!(findings(true, report(100), 200), ["gateway", "cli:codex"]);
        assert_eq!(findings(true, report(100), 100 + 2 * 86_400), ["no-check"]);
        assert_eq!(findings(true, None, 5), ["no-check"]);
        let fine = check::Report {
            at: 100,
            ..Default::default()
        };
        assert!(findings(true, Some(fine), 200).is_empty());
    }
}
