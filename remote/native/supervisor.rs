//! Own the complete native test tree even if the desktop exits. A private
//! non-breakaway job also covers the host's fallback launch and nested pane jobs.
use std::io::{self, Read, Write};
use std::mem::{size_of, size_of_val, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    CloseHandle, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT,
};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
};
use windows_sys::Win32::System::JobObjects::*;
use windows_sys::Win32::System::Threading::*;

// Do not contact a CDP listener until Windows attributes the selected loopback
// port to a member of this launch's private job. Never return unrelated rows.
fn owns_listener(job: HANDLE, port: u16) -> bool {
    let mut size = 0;
    // SAFETY: IPv4 listener table starts with a DWORD count followed by
    // DWORD-aligned MIB_TCPROW_OWNER_PID rows. Discard changed-size snapshots.
    unsafe {
        GetExtendedTcpTable(null_mut(), &mut size, 0, 2, TCP_TABLE_OWNER_PID_LISTENER, 0);
        if size < 4 {
            return false;
        }
        let mut table = vec![0u32; (size as usize).div_ceil(4)];
        if GetExtendedTcpTable(
            table.as_mut_ptr().cast(),
            &mut size,
            0,
            2,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        ) != 0
        {
            return false;
        }
        let n = table[0] as usize;
        if size < 4 || n > (size as usize - 4) / size_of::<MIB_TCPROW_OWNER_PID>() {
            return false;
        }
        let rows = std::slice::from_raw_parts(
            table.as_ptr().add(1).cast::<MIB_TCPROW_OWNER_PID>(),
            n,
        );
        for row in rows {
            if row.dwLocalAddr.to_ne_bytes() != [127, 0, 0, 1]
                || u16::from_be(row.dwLocalPort as u16) != port
            {
                continue;
            }
            let process = OpenProcess(PROCESS_QUERY_INFORMATION, 0, row.dwOwningPid);
            if process.is_null() {
                return false;
            }
            let mut member = 0;
            let ok = IsProcessInJob(process, job, &mut member);
            CloseHandle(process);
            return ok != 0 && member != 0;
        }
    }
    false
}

fn main() {
    let port: u16 = std::env::args().nth(1).unwrap().parse().unwrap();
    let path = std::env::current_dir().unwrap().join("bin/swarmterm.exe");
    let app: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();

    // SAFETY: all structures are Win32 POD with their documented sizes.
    // The launcher alone holds the job handle until process exit, including
    // on failures. Explicitly inherit only NUL and the private stderr pipe.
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
        let nul = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open("NUL")
            .unwrap();
        let handles = [nul.as_raw_handle(), io::stderr().as_raw_handle()];
        for handle in handles {
            assert_ne!(SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), 0);
        }
        let mut size = 0;
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let mut si: STARTUPINFOEXW = zeroed();
        si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = handles[0];
        si.StartupInfo.hStdOutput = handles[0];
        si.StartupInfo.hStdError = handles[1];
        si.lpAttributeList = storage.as_mut_ptr().cast();
        assert_ne!(InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &mut size), 0);
        assert_ne!(
            UpdateProcThreadAttribute(
                si.lpAttributeList,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                handles.as_ptr().cast(),
                size_of_val(&handles),
                null_mut(),
                null(),
            ),
            0
        );
        let mut pi: PROCESS_INFORMATION = zeroed();
        assert_ne!(
            CreateProcessW(
                app.as_ptr(),
                null_mut(),
                null(),
                null(),
                1,
                CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                null(),
                null(),
                &si.StartupInfo,
                &mut pi,
            ),
            0
        );
        DeleteProcThreadAttributeList(si.lpAttributeList);
        if AssignProcessToJobObject(job, pi.hProcess) == 0 {
            TerminateProcess(pi.hProcess, 1);
            panic!("could not contain desktop");
        }
        assert_ne!(ResumeThread(pi.hThread), u32::MAX);
        CloseHandle(pi.hThread);
        let started = Instant::now();
        loop {
            if WaitForSingleObject(pi.hProcess, 100) == 0 {
                let mut code = 0;
                GetExitCodeProcess(pi.hProcess, &mut code);
                let mut stats: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
                QueryInformationJobObject(
                    job,
                    JobObjectBasicAccountingInformation,
                    (&mut stats as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    null_mut(),
                );
                println!("desktop-exited:{code}:{}", stats.TotalProcesses);
                break;
            }
            if owns_listener(job, port) {
                println!("owned");
                break;
            }
            if started.elapsed() > Duration::from_secs(40) {
                println!("unverified");
                break;
            }
        }
        io::stdout().flush().unwrap();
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
