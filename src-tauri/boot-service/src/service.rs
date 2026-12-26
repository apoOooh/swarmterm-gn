//! The service itself: keep the owner's worker running until it says that it
//! is finished, whatever goes wrong in between.
use crate::launch::{self, Child};
use crate::log::Log;
use crate::win::*;
use crate::{setup, token};
use std::ffi::c_void;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{ERROR_CALL_NOT_IMPLEMENTED, NO_ERROR, WAIT_OBJECT_0};
use windows_sys::Win32::System::Services::*;
use windows_sys::Win32::System::Threading::{
    CreateEventW, SetEvent, WaitForMultipleObjects, INFINITE,
};

pub const NAME: &str = "SwarmtermGNBoot";
/// Custom control: run the check once. Part of the contract with the app.
pub const CONTROL_CHECK: u32 = 200;
/// The worker needs up to 60 s to hand its sessions over.
const DRAIN: Duration = Duration::from_secs(75);
/// Reserved for an app that no longer supports this version of the contract.
const UNSUPPORTED: u32 = 78;
const CHECK_LIMIT: Duration = Duration::from_secs(120);

/// While no worker runs, nobody else keeps the PC from falling asleep. The
/// worker does so itself and lets go once a desktop has taken over.
fn keep_awake(on: bool) {
    use windows_sys::Win32::System::Power::{
        SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
    };
    let state = if on { ES_SYSTEM_REQUIRED } else { 0 };
    // SAFETY: a request of this thread, which Windows drops with it.
    unsafe { SetThreadExecutionState(ES_CONTINUOUS | state) };
}

/// A worker that runs at least this long counts as started.
const STABLE_START: Duration = Duration::from_secs(30);

/// How long a PC is kept awake for a worker that cannot be started.
const AWAKE_FOR_FAILURES: Duration = Duration::from_secs(600);

/// Whether the power request stays: always at first, and for failing starts
/// only for a bounded time.
fn awake_wanted(failing: Option<Duration>) -> bool {
    failing.is_none_or(|time| time < AWAKE_FOR_FAILURES)
}

/// 1, 2, 4 ... 60 seconds. A worker that ran for a while starts over.
#[derive(Default)]
struct Backoff(u32);
impl Backoff {
    fn next(&mut self, ran: Duration) -> Duration {
        if ran >= Duration::from_secs(300) {
            self.0 = 0;
        }
        let wait = Duration::from_secs(1 << self.0).min(Duration::from_secs(60));
        self.0 = (self.0 + 1).min(6);
        wait
    }
}

struct Shared {
    status: AtomicStatus,
    stop: Owned,
    check: Owned,
    /// Windows is shutting down: nothing to wait for.
    closing: AtomicBool,
}
struct AtomicStatus(std::sync::atomic::AtomicPtr<c_void>, AtomicU32);
static SHARED: OnceLock<Shared> = OnceLock::new();

impl Shared {
    fn report(&self, state: SERVICE_STATUS_CURRENT_STATE, code: u32) {
        let pending = matches!(state, SERVICE_START_PENDING | SERVICE_STOP_PENDING);
        let status = SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: state,
            dwControlsAccepted: if state == SERVICE_RUNNING {
                SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
            } else {
                0
            },
            dwWin32ExitCode: code,
            dwServiceSpecificExitCode: 0,
            dwCheckPoint: if pending {
                self.status.1.fetch_add(1, Ordering::SeqCst) + 1
            } else {
                0
            },
            dwWaitHint: if pending { 10_000 } else { 0 },
        };
        let handle = self.status.0.load(Ordering::SeqCst);
        if !handle.is_null() {
            // SAFETY: the handle Windows gave this service.
            unsafe { SetServiceStatus(handle, &status) };
        }
    }
    fn signal(event: &Owned) {
        // SAFETY: a live event handle.
        unsafe { SetEvent(event.0) };
    }
}

fn event(manual: bool) -> Owned {
    // SAFETY: an unnamed event without special access.
    Owned(unsafe { CreateEventW(null(), i32::from(manual), 0, null()) })
}

unsafe extern "system" fn control(code: u32, _: u32, _: *mut c_void, _: *mut c_void) -> u32 {
    let Some(shared) = SHARED.get() else {
        return NO_ERROR;
    };
    match code {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
            if code == SERVICE_CONTROL_SHUTDOWN {
                shared.closing.store(true, Ordering::SeqCst);
            }
            shared.report(SERVICE_STOP_PENDING, 0);
            Shared::signal(&shared.stop);
            NO_ERROR
        }
        CONTROL_CHECK => {
            Shared::signal(&shared.check);
            NO_ERROR
        }
        SERVICE_CONTROL_INTERROGATE => NO_ERROR,
        _ => ERROR_CALL_NOT_IMPLEMENTED,
    }
}

unsafe extern "system" fn service_main(_: u32, _: *mut *mut u16) {
    let shared = SHARED.get_or_init(|| Shared {
        status: AtomicStatus(null_mut::<c_void>().into(), AtomicU32::new(0)),
        stop: event(true),
        check: event(false),
        closing: AtomicBool::new(false),
    });
    let handle = RegisterServiceCtrlHandlerExW(wide(NAME).as_ptr(), Some(control), null());
    shared.status.0.store(handle, Ordering::SeqCst);
    shared.report(SERVICE_RUNNING, 0);
    let exe = std::env::current_exe().unwrap_or_default();
    let log = Arc::new(Log::beside(&exe));
    log.write(&format!("service {} started", env!("CARGO_PKG_VERSION")));
    serve(shared, &log);
    log.write("service stopped");
    shared.report(SERVICE_STOPPED, 0);
}

enum Woke {
    Stop,
    Check,
    Ended,
    Time,
}
fn wait(shared: &Shared, child: Option<&Child>, limit: Option<Duration>) -> Woke {
    let mut handles = vec![shared.stop.0, shared.check.0];
    handles.extend(child.map(|c| c.process.0));
    let limit = limit.map_or(INFINITE, |d| d.as_millis() as u32);
    // SAFETY: live handles, and their count.
    match unsafe { WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 0, limit) } {
        n if n == WAIT_OBJECT_0 => Woke::Stop,
        n if n == WAIT_OBJECT_0 + 1 => Woke::Check,
        n if n == WAIT_OBJECT_0 + 2 => Woke::Ended,
        _ => Woke::Time,
    }
}

/// The owner's logon, one per service process. Each would load the profile
/// again, so a worker that fails for days must not collect them.
type Session = Arc<Mutex<Option<Owned>>>;

fn start(session: &Session, argument: &str) -> Res<Child> {
    let config = setup::parameters()?;
    let mut token = session.lock().map_err(|_| Fail("logon", 0))?;
    if token.is_none() {
        *token = Some(token::owner_token(&config.owner)?);
    }
    let token = token.as_ref().ok_or(Fail("logon", 0))?;
    launch::start(token, &config.app, argument)
}

/// One at a time and never longer than its limit, beside the worker.
fn check(session: &Session, log: &Arc<Log>, busy: &Arc<AtomicBool>) {
    if busy.swap(true, Ordering::SeqCst) {
        return;
    }
    let (session, log, busy) = (session.clone(), log.clone(), busy.clone());
    std::thread::spawn(move || {
        match start(&session, launch::CHECK) {
            Ok(child) => {
                if child.wait(CHECK_LIMIT) {
                    log.write(&format!("check ended with {}", child.exit_code()));
                } else {
                    child.end();
                    log.write("check took too long");
                }
            }
            Err(why) => log.write(&format!("check: {why}")),
        }
        busy.store(false, Ordering::SeqCst);
    });
}

fn serve(shared: &Shared, log: &Arc<Log>) {
    let session = Session::default();
    let checking = Arc::new(AtomicBool::new(false));
    let mut backoff = Backoff::default();
    // The PC stays awake while a worker is being started, but not for ever when none can be:
    // after an uninstall, or a policy that refuses the logon, the service keeps trying quietly.
    let mut failing = None::<Instant>;
    loop {
        keep_awake(awake_wanted(failing.map(|since| since.elapsed())));
        let began = Instant::now();
        match start(&session, launch::WORKER) {
            Ok(mut child) => {
                keep_awake(false);
                log.write("worker started");
                loop {
                    match wait(shared, Some(&child), None) {
                        Woke::Check => check(&session, log, &checking),
                        Woke::Stop => return finish(shared, log, &mut child),
                        Woke::Ended => break,
                        // Only a failed wait. Never spin on it.
                        Woke::Time => std::thread::sleep(Duration::from_secs(1)),
                    }
                }
                let code = child.exit_code();
                log.write(&format!("worker ended with {code:#x}"));
                // One that ends within seconds is a failing start, whatever its code.
                if began.elapsed() < STABLE_START {
                    failing.get_or_insert(began);
                } else {
                    failing = None;
                }
                match code {
                    0 => return,
                    UNSUPPORTED => log.write("this Swarmterm does not know this service"),
                    _ => {}
                }
            }
            Err(why) => {
                failing.get_or_insert(began);
                log.write(&format!("worker: {why}"));
            }
        }
        if !awake_wanted(failing.map(|since| since.elapsed())) {
            keep_awake(false);
        }
        let until = Instant::now() + backoff.next(began.elapsed());
        loop {
            let left = until.saturating_duration_since(Instant::now());
            match wait(shared, None, Some(left)) {
                Woke::Stop => return,
                Woke::Check => check(&session, log, &checking),
                Woke::Ended | Woke::Time => break,
            }
        }
    }
}

fn finish(shared: &Shared, log: &Log, child: &mut Child) {
    child.release();
    let end = Instant::now() + DRAIN;
    while !shared.closing.load(Ordering::SeqCst) && Instant::now() < end {
        if child.wait(Duration::from_secs(2)) {
            return;
        }
        shared.report(SERVICE_STOP_PENDING, 0);
    }
    if !shared.closing.load(Ordering::SeqCst) {
        log.write("worker did not stop in time");
        child.end();
    }
}

/// Runs until the service has stopped. Fails at once outside the service
/// manager.
pub fn run() -> Res<()> {
    let mut name = wide(NAME);
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: name.as_mut_ptr(),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW {
            lpServiceName: null_mut(),
            lpServiceProc: None,
        },
    ];
    // SAFETY: a table with its terminating entry that lives through the call.
    crate::win::check(
        unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) },
        "service manager",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_worker_is_retried_forever_with_growing_pauses() {
        let mut backoff = Backoff::default();
        let short = Duration::from_secs(1);
        let waits: Vec<_> = (0..9).map(|_| backoff.next(short).as_secs()).collect();
        assert_eq!(waits, [1, 2, 4, 8, 16, 32, 60, 60, 60]);
        assert_eq!(backoff.next(Duration::from_secs(301)).as_secs(), 1);
        assert_eq!(backoff.next(short).as_secs(), 2);
    }

    #[test]
    fn the_pc_is_kept_awake_for_failing_starts_only_for_a_while() {
        assert!(awake_wanted(None));
        assert!(awake_wanted(Some(Duration::from_secs(599))));
        assert!(!awake_wanted(Some(Duration::from_secs(600))));
    }
}
