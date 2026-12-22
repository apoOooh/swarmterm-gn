//! Short-lived helper processes that cannot leave anything behind.
use std::process::{Child, Command};

/// A process whose whole tree ends with `stop`.
pub(crate) struct Contained {
    pub child: Child,
    #[cfg(windows)]
    job: crate::pty::job::JobHandle,
}

impl Contained {
    /// End the tree. This also closes every inherited pipe, so a detached
    /// reader thread sees EOF.
    pub fn stop(&mut self) {
        #[cfg(windows)]
        self.job.terminate();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Start `command` without a window, inside a kill-on-close job.
///
/// The process is created suspended and resumed only once it is in the job:
/// a running wrapper (`claude.cmd`, a version manager shim) could start a
/// pipe-holding child and exit before `AssignProcessToJobObject`, which then
/// fails (access denied on a dead root), and that child would outlive the
/// probe. `None` if it cannot be started or contained.
pub(crate) fn spawn(mut command: Command) -> Option<Contained> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_SUSPENDED: u32 = 0x0000_0004;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW);
        let mut child = command.spawn().ok()?;
        match crate::pty::job::JobHandle::capturing(child.id()) {
            Some(job) if resume(child.id()) => Some(Contained { child, job }),
            // Not in the job, or never resumed: kill it before it runs a
            // single instruction (a resumed-but-failed case dies with the
            // job's drop).
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                None
            }
        }
    }
    #[cfg(not(windows))]
    {
        let child = command.spawn().ok()?;
        Some(Contained { child })
    }
}

/// Resume every thread of the suspended process `pid` (a fresh process has
/// exactly one). `std` keeps the primary thread handle to itself, so the
/// threads are found by snapshot. False if none could be resumed.
#[cfg(windows)]
pub(crate) fn resume(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
    };
    use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};
    // SAFETY: every handle is opened and closed here; the entry is a plain
    // out-struct with its size set as the API requires.
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snap == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
        let mut resumed = false;
        let mut more = Thread32First(snap, &mut entry) != 0;
        while more {
            if entry.th32OwnerProcessID == pid {
                let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if !thread.is_null() {
                    resumed |= ResumeThread(thread) != u32::MAX;
                    CloseHandle(thread);
                }
            }
            more = Thread32Next(snap, &mut entry) != 0;
        }
        CloseHandle(snap);
        resumed
    }
}
