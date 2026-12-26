//! What the Windows service and the supervisor agreed on (contract 1): two
//! arguments, one environment variable, a stdin pipe that closes when the
//! service wants the supervisor to end or is gone itself, and the exit code.
//! The service is updated with administrator rights only, this program
//! without, so any later version has to keep contract 1 working.
use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// The service searches the program for this text before it starts it. An
/// older version would ignore the argument and open its whole desktop where
/// nobody can see it. The Corp edition must not contain it.
#[cfg(not(feature = "corp"))]
#[used]
pub static CONTRACT: [u8; 34] = *b"swarmterm-remote-boot-contract:1;\0";

/// Finished for this start of Windows: the service does not start us again.
pub const FINISHED: i32 = 0;
/// Try again.
pub const FAILED: i32 = 1;
/// Contract not supported. The service reports it.
pub const UNSUPPORTED: i32 = 78;

/// Whether the service speaks a contract this version knows.
pub fn supported() -> bool {
    #[cfg(not(feature = "corp"))]
    return !std::hint::black_box(&CONTRACT).is_empty()
        && std::env::var("SWARMTERM_BOOT_SERVICE").is_ok_and(|v| v == "1");
    #[cfg(feature = "corp")]
    false
}

/// Turns without a sign of life after which the process gives up.
const HUNG: u32 = 120;
/// The desktop waits 70 s for the hand-over, the service a little longer.
const LEAVE: u32 = 70;

/// Signs of life in both directions. An orphan or a hung supervisor would
/// keep the leases, and nobody else could take the connection over.
#[derive(Default)]
pub struct Life {
    ending: AtomicBool,
    silent: AtomicU32,
}
impl Life {
    /// The service asked to end or is gone.
    pub fn ending(&self) -> bool {
        self.ending.load(Ordering::SeqCst)
    }
    /// Called by every loop of the supervisor.
    pub fn beat(&self) {
        self.silent.store(0, Ordering::SeqCst);
    }
    #[cfg(test)]
    pub fn end(&self) {
        self.ending.store(true, Ordering::SeqCst);
    }
    /// Pause in short steps, less if the service wants us to end or `over`.
    pub fn pause_unless(&self, seconds: u64, over: impl Fn() -> bool) {
        for _ in 0..seconds * 4 {
            if self.ending() || over() {
                return;
            }
            self.beat();
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    /// Watch the pipe and the main thread. Counts own turns, not time: a PC
    /// that slept must not take the pause for a hung thread.
    pub fn watch(self: &Arc<Self>, mut pipe: impl Read + Send + 'static) {
        let life = self.clone();
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut pipe, &mut std::io::sink());
            life.ending.store(true, Ordering::SeqCst);
        });
        let life = self.clone();
        std::thread::spawn(move || {
            let mut leaving = 0;
            loop {
                std::thread::sleep(Duration::from_secs(1));
                if life.turn(&mut leaving) {
                    std::process::exit(FAILED);
                }
            }
        });
    }
    /// One second of the watcher. True: end the process now.
    fn turn(&self, leaving: &mut u32) -> bool {
        *leaving += u32::from(self.ending());
        self.silent.fetch_add(1, Ordering::SeqCst) + 1 >= HUNG || *leaving >= LEAVE
    }
}

/// Keep the PC awake. Asked by the thread that lives as long as the process,
/// because Windows drops the request with the thread.
pub fn keep_awake(on: bool) {
    use windows_sys::Win32::System::Power::{
        SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
    };
    let state = if on { ES_SYSTEM_REQUIRED } else { 0 };
    // SAFETY: no pointers, only a request of this thread.
    unsafe { SetThreadExecutionState(ES_CONTINUOUS | state) };
}

/// Administrator rights have no place here: the sessions run what a phone
/// types. The service drops them, and this is the second lock.
pub fn elevated() -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::Security::{
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenElevation,
        TokenIntegrityLevel, TOKEN_ELEVATION, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    /// `SECURITY_MANDATORY_HIGH_RID`
    const HIGH: u32 = 0x3000;
    let mut token = std::ptr::null_mut();
    let mut raised = TOKEN_ELEVATION { TokenIsElevated: 1 };
    // Aligned for the structure, and large enough for it with its SID.
    let mut label = [0u64; 16];
    let mut size = 0;
    // SAFETY: a pseudo handle, a token that is closed below and buffers with
    // their real sizes. The SID lies inside `label`. Any failure counts as
    // elevated.
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return true;
        }
        let known = GetTokenInformation(
            token,
            TokenElevation,
            (&mut raised as *mut TOKEN_ELEVATION).cast(),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut size,
        ) != 0
            && GetTokenInformation(
                token,
                TokenIntegrityLevel,
                label.as_mut_ptr().cast(),
                std::mem::size_of_val(&label) as u32,
                &mut size,
            ) != 0;
        CloseHandle(token);
        if !known || raised.TokenIsElevated != 0 {
            return true;
        }
        let sid = (*label.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        let last = u32::from(*GetSidSubAuthorityCount(sid)).saturating_sub(1);
        *GetSidSubAuthority(sid, last) >= HIGH
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hung_or_orphaned_supervisor_ends_and_a_live_one_does_not() {
        let life = Life::default();
        let mut leaving = 0;
        for _ in 0..HUNG * 3 {
            life.beat();
            assert!(!life.turn(&mut leaving));
        }
        // The last turn above was the first silent one.
        assert!((2..HUNG).all(|_| !life.turn(&mut leaving)));
        assert!(life.turn(&mut leaving));
        let life = Life::default();
        life.end();
        for _ in 1..LEAVE {
            life.beat();
            assert!(!life.turn(&mut leaving));
        }
        assert!(life.turn(&mut leaving));
    }

    #[test]
    fn the_closed_pipe_ends_every_pause() {
        let life = Arc::new(Life::default());
        let (pipe, writer) = std::io::pipe().unwrap();
        life.watch(pipe);
        std::thread::sleep(Duration::from_millis(100));
        assert!(!life.ending());
        drop(writer);
        let began = std::time::Instant::now();
        life.pause_unless(60, || false);
        assert!(began.elapsed() < Duration::from_secs(10));
        assert!(life.ending());
    }

    #[test]
    fn service_and_app_agree_on_the_contract() {
        let service = include_str!("../../boot-service/src/launch.rs");
        let program = include_str!("../../boot-service/src/service.rs");
        assert!(service.contains(r#"b"swarmterm-remote-boot-contract:1;""#));
        assert!(service.contains(r#"("SWARMTERM_BOOT_SERVICE", "1")"#));
        assert!(service.contains(r#""--remote-boot""#));
        assert!(service.contains(r#""--remote-boot-check""#));
        assert!(program.contains(&format!("UNSUPPORTED: u32 = {UNSUPPORTED};")));
    }
}
