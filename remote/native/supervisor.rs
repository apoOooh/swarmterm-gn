//! Own the complete native test tree even if the desktop exits. A private
//! non-breakaway job also covers the host's fallback launch and nested pane jobs.
use std::io::{self, Read};
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::CloseHandle;
use windows_sys::Win32::System::JobObjects::*;
use windows_sys::Win32::System::Threading::*;

fn main() {
    let path = std::env::current_dir().unwrap().join("bin/swarmterm.exe");
    let app: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();

    // SAFETY: all structures are Win32 POD with their documented sizes.
    // The launcher alone holds the job handle until process exit, including
    // on failures. No inherited handles, especially no copy of our stdin pipe.
    unsafe {
        let job = CreateJobObjectW(null(), null());
        assert!(!job.is_null());
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        assert_ne!(
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ),
            0
        );
        let mut si: STARTUPINFOW = zeroed();
        si.cb = size_of::<STARTUPINFOW>() as u32;
        let mut pi: PROCESS_INFORMATION = zeroed();
        assert_ne!(
            CreateProcessW(
                app.as_ptr(),
                null_mut(),
                null(),
                null(),
                0,
                CREATE_SUSPENDED | CREATE_NO_WINDOW,
                null(),
                null(),
                &si,
                &mut pi,
            ),
            0
        );
        if AssignProcessToJobObject(job, pi.hProcess) == 0 {
            TerminateProcess(pi.hProcess, 1);
            panic!("could not contain desktop");
        }
        assert_ne!(ResumeThread(pi.hThread), u32::MAX);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);

        // A byte or EOF (also when Node exits) ends the test. A successful
        // supervisor exit proves the OS reported no active job members.
        let _ = io::stdin().read(&mut [0u8]);
        assert_ne!(TerminateJobObject(job, 1), 0);
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let mut stats: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
            assert_ne!(
                QueryInformationJobObject(
                    job,
                    JobObjectBasicAccountingInformation,
                    (&mut stats as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    null_mut(),
                ),
                0
            );
            if stats.ActiveProcesses == 0 {
                break;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(50));
        }
        CloseHandle(job);
    }
}
