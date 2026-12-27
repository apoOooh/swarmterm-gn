//! Windows owner and child lifetime. No handles to this job may escape.
//! In particular, assigning *after* CreateProcessW would leak a suspended
//! root if the console owner were killed between those two calls.
use crate::Priority;
use std::collections::BTreeSet;
use std::sync::Mutex;
use windows_sys::Win32::System::SystemInformation::GROUP_AFFINITY;

#[link(name = "ntdll")]
extern "system" {
    fn NtSetInformationProcess(process: HANDLE, class: u32, data: *const u32, length: u32) -> i32;
}

fn lower_priority(h: HANDLE) -> u32 {
    let io = 1u32;
    let memory = 2u32;
    // ProcessIoPriority (33) and MEMORY_PRIORITY_INFORMATION are DWORDs.
    // Both requests are best effort and independent of hard CPU containment.
    unsafe {
        u32::from(NtSetInformationProcess(h, 33, &io, 4) < 0)
            + u32::from(
                SetProcessInformation(h, ProcessMemoryPriority, (&raw const memory).cast(), 4) == 0,
            )
    }
}
use std::{
    ffi::{OsStr, OsString},
    io,
    mem::{size_of_val, zeroed},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    time::{Duration, Instant},
};
use windows_sys::Win32::System::ProcessStatus::{
    K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX,
};
use windows_sys::Win32::{
    Foundation::*,
    System::{Console::*, JobObjects::*, SystemInformation::GetSystemDirectoryW, Threading::*},
};

fn error(what: &str) -> String {
    format!("{what}: {}", io::Error::last_os_error())
}

fn own(h: HANDLE, what: &str) -> Result<OwnedHandle, String> {
    if h.is_null() || h == INVALID_HANDLE_VALUE {
        Err(error(what))
    } else {
        // SAFETY: only called on a freshly created non-pseudo handle.
        Ok(unsafe { OwnedHandle::from_raw_handle(h) })
    }
}

pub fn affinity(h: HANDLE) -> Result<usize, String> {
    let (mut process, mut system) = (0, 0);
    if unsafe { GetProcessAffinityMask(h, &mut process, &mut system) } == 0 {
        return Err(error("GetProcessAffinityMask"));
    }
    Ok(process)
}

fn born(h: HANDLE) -> Result<u64, String> {
    unsafe {
        let (mut a, mut b, mut c, mut d) = (zeroed(), zeroed(), zeroed(), zeroed());
        if GetProcessTimes(h, &mut a, &mut b, &mut c, &mut d) == 0 {
            return Err(error("GetProcessTimes"));
        }
        Ok((u64::from(a.dwHighDateTime) << 32) | u64::from(a.dwLowDateTime))
    }
}
pub fn birth() -> Result<u64, String> {
    born(unsafe { GetCurrentProcess() })
}
pub fn alive(pid: u32, birth: u64) -> Option<bool> {
    let handle = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if handle.is_null() {
        return (io::Error::last_os_error().raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32))
            .then_some(false);
    }
    let h = own(handle, "open owner").ok()?;
    match unsafe { WaitForSingleObject(h.as_raw_handle(), 0) } {
        WAIT_OBJECT_0 => Some(false),
        WAIT_TIMEOUT => Some(born(h.as_raw_handle()).ok()? == birth),
        _ => None,
    }
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain([0]).collect()
}
fn system_cmd() -> Result<PathBuf, String> {
    let mut buf = [0; 512];
    let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if len == 0 || len >= buf.len() {
        return Err("cannot resolve Windows system directory".into());
    }
    Ok(PathBuf::from(OsString::from_wide(&buf[..len])).join("cmd.exe"))
}

fn environment(threads: usize, cache: &Path, isolated: bool) -> Vec<u16> {
    let mut vars = std::collections::BTreeMap::new();
    for (name, value) in std::env::vars_os() {
        let key = name.to_string_lossy().to_uppercase();
        if isolated
            && !matches!(
                key.as_str(),
                "SYSTEMROOT"
                    | "WINDIR"
                    | "SYSTEMDRIVE"
                    | "COMSPEC"
                    | "OS"
                    | "NUMBER_OF_PROCESSORS"
                    | "PROCESSOR_ARCHITECTURE"
                    | "PATH"
                    | "PATHEXT"
                    | "PROGRAMDATA"
                    | "PROGRAMFILES"
                    | "PROGRAMFILES(X86)"
                    | "PROGRAMW6432"
                    | "COMMONPROGRAMFILES"
                    | "COMMONPROGRAMFILES(X86)"
                    | "COMMONPROGRAMW6432"
                    | "APPDATA"
                    | "LOCALAPPDATA"
                    | "HOME"
                    | "USERPROFILE"
                    | "HOMEDRIVE"
                    | "HOMEPATH"
                    | "TEMP"
                    | "TMP"
                    | "__PSLOCKDOWNPOLICY"
                    | "SCCACHE_DIR"
                    | "SCCACHE_CACHE_SIZE"
            )
        {
            continue;
        }
        if key.starts_with("SWARMTERM_") || key == "OPENCODE_CONFIG_CONTENT" {
            continue;
        }
        vars.insert(key, (name, value));
    }
    for key in [
        "CARGO_BUILD_JOBS",
        "GOMAXPROCS",
        "RAYON_NUM_THREADS",
        "HEAVY_THREADS",
    ] {
        vars.insert(key.into(), (key.into(), threads.to_string().into()));
    }
    vars.insert(
        "SWARMTERM_TASK_ACTIVE".into(),
        ("SWARMTERM_TASK_ACTIVE".into(), "1".into()),
    );
    for (name, value) in [
        ("SCCACHE_DIR", cache.as_os_str()),
        ("SCCACHE_CACHE_SIZE", OsStr::new("80G")),
    ] {
        if vars.get(name).is_none_or(|(_, v)| v.is_empty()) {
            vars.insert(name.into(), (name.into(), value.into()));
        }
    }
    let mut result = Vec::new();
    for (_, (name, value)) in vars {
        result.extend(name.encode_wide());
        result.push(b'=' as u16);
        result.extend(wide(&value));
    }
    result.push(0);
    result
}

fn stream(id: u32, isolated: bool) -> Result<OwnedHandle, String> {
    // Restrict inheritance to fresh handles for the three standard streams.
    unsafe {
        let this = GetCurrentProcess();
        let std = GetStdHandle(id);
        if isolated || std.is_null() || std == INVALID_HANDLE_VALUE {
            let nul = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open("NUL")
                .map_err(|e| e.to_string())?;
            return duplicate(this, nul.as_raw_handle());
        }
        duplicate(this, std)
    }
}

pub(crate) fn duplicate(this: HANDLE, source: HANDLE) -> Result<OwnedHandle, String> {
    let mut result = null_mut();
    if unsafe { DuplicateHandle(this, source, this, &mut result, 0, 1, DUPLICATE_SAME_ACCESS) } == 0
    {
        return Err(error("duplicate standard handle"));
    }
    own(result, "duplicate standard handle")
}

struct Attributes(Vec<usize>);
impl Attributes {
    fn new() -> Result<Self, String> {
        let mut size = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size);
            if size == 0 || size > 1024 * 1024 {
                return Err(error("attribute size"));
            }
            let mut buf: Vec<usize> = vec![0; size.div_ceil(size_of::<usize>())];
            if InitializeProcThreadAttributeList(buf.as_mut_ptr().cast(), 2, 0, &mut size) == 0 {
                return Err(error("initialize process attributes"));
            }
            Ok(Self(buf))
        }
    }
    // SAFETY: handles and the slice backing them must outlive the list.
    unsafe fn add(&mut self, attribute: u32, handles: &[HANDLE]) -> Result<(), String> {
        if UpdateProcThreadAttribute(
            self.0.as_mut_ptr().cast(),
            0,
            attribute as usize,
            handles.as_ptr().cast(),
            std::mem::size_of_val(handles),
            null_mut(),
            null(),
        ) == 0
        {
            return Err(error("set process attribute"));
        }
        Ok(())
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.0.as_mut_ptr().cast()) }
    }
}

pub struct Job {
    handle: OwnedHandle,
    class: u32,
    tuned: Mutex<BTreeSet<(u32, u64)>>,
    failures: std::sync::atomic::AtomicU32,
}

fn private_usage(process: HANDLE) -> Option<u64> {
    // SAFETY: the owner holds the process handle open throughout the query.
    // The EX extension is selected by the size of the full output buffer.
    unsafe {
        let mut counters: PROCESS_MEMORY_COUNTERS_EX = zeroed();
        let size = size_of_val(&counters) as u32;
        counters.cb = size;
        if K32GetProcessMemoryInfo(process, (&raw mut counters).cast(), size) == 0 {
            return None;
        }
        Some(counters.PrivateUsage as u64)
    }
}

impl Job {
    pub fn tune_members(&self) {
        let Some(pids) = self.members() else { return };
        let Ok(mut tuned) = self.tuned.lock() else {
            return;
        };
        let mut current = BTreeSet::new();
        for pid in pids {
            let opened = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION,
                    0,
                    pid,
                )
            };
            let Ok(h) = own(opened, "open for priority") else {
                self.failures
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                continue;
            };
            let mut member = 0;
            if unsafe {
                IsProcessInJob(h.as_raw_handle(), self.handle.as_raw_handle(), &mut member)
            } == 0
                || member == 0
            {
                continue;
            }
            let Ok(stamp) = born(h.as_raw_handle()) else {
                continue;
            };
            current.insert((pid, stamp));
            if !tuned.contains(&(pid, stamp)) {
                self.failures.fetch_add(
                    lower_priority(h.as_raw_handle()),
                    std::sync::atomic::Ordering::Relaxed,
                );
            }
        }
        *tuned = current;
    }

    pub fn tuning_failures(&self) -> u32 {
        self.failures.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn cpu_ms(&self) -> Option<u64> {
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
        if unsafe {
            QueryInformationJobObject(
                self.handle.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&raw mut info).cast(),
                size_of_val(&info) as u32,
                null_mut(),
            )
        } == 0
        {
            return None;
        }
        Some((info.TotalUserTime as u64 + info.TotalKernelTime as u64) / 10000)
    }

    pub fn peak(&self) -> Option<u64> {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        if unsafe {
            QueryInformationJobObject(
                self.handle.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw mut info).cast(),
                size_of_val(&info) as u32,
                null_mut(),
            )
        } == 0
        {
            return None;
        }
        (info.PeakJobMemoryUsed > 0).then_some(info.PeakJobMemoryUsed as u64)
    }
    fn members(&self) -> Option<Vec<u32>> {
        // JobObjectBasicProcessIdList is two DWORDs followed by a variable
        // number of ULONG_PTRs. A truncated enumeration is never a sample.
        #[repr(C)]
        struct Members {
            assigned: u32,
            listed: u32,
            pids: [usize; 4096],
        }
        // SAFETY: repr(C) matches JOBOBJECT_BASIC_PROCESS_ID_LIST. Windows
        // receives the exact capacity and only the returned prefix is read.
        let list = unsafe {
            let mut list: Members = zeroed();
            if QueryInformationJobObject(
                self.handle.as_raw_handle(),
                JobObjectBasicProcessIdList,
                (&raw mut list).cast(),
                size_of_val(&list) as u32,
                null_mut(),
            ) == 0
            {
                return None;
            }
            list
        };
        if list.assigned != list.listed || list.listed == 0 {
            return None;
        }
        let mut pids = list
            .pids
            .get(..list.listed as usize)?
            .iter()
            .map(|&pid| u32::try_from(pid).ok())
            .collect::<Option<Vec<_>>>()?;
        pids.sort_unstable();
        Some(pids)
    }

    pub fn private_bytes(&self) -> Option<u64> {
        // Never trust a recycled PID. Open only members enumerated by this
        // owned job, then recheck membership on that same process handle.
        let pids = self.members()?;
        let mut bytes = 0u64;
        for &pid in &pids {
            let h = own(
                unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid) },
                "open job member",
            )
            .ok()?;
            let mut member = 0;
            if unsafe {
                IsProcessInJob(h.as_raw_handle(), self.handle.as_raw_handle(), &mut member)
            } == 0
                || member == 0
            {
                return None;
            }
            bytes = bytes.checked_add(private_usage(h.as_raw_handle())?)?;
        }
        (bytes > 0 && self.members()? == pids).then_some(bytes)
    }
    pub fn new(priority: Priority, mask: usize) -> Result<Self, String> {
        let class = match priority {
            Priority::Idle => IDLE_PRIORITY_CLASS,
            Priority::BelowNormal => BELOW_NORMAL_PRIORITY_CLASS,
        };
        let handle = own(
            unsafe { CreateJobObjectW(null(), null()) },
            "CreateJobObject",
        )?;
        let job = Self {
            handle,
            class,
            tuned: Mutex::default(),
            failures: Default::default(),
        };
        if unsafe { GetActiveProcessorGroupCount() } > 1 {
            let group = 0u16;
            if unsafe {
                SetInformationJobObject(
                    job.handle.as_raw_handle(),
                    JobObjectGroupInformation,
                    (&raw const group).cast(),
                    2,
                )
            } == 0
            {
                return Err(error("cannot restrict job to processor group 0"));
            }
        }
        job.set_limits(mask, true)?;
        Ok(job)
    }
    fn set_limits(&self, mask: usize, initial: bool) -> Result<(), String> {
        if mask == 0 {
            return Err("empty task affinity".into());
        }
        // SAFETY: fixed-size POD, job is owned until this method returns.
        unsafe {
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            let grouped = GetActiveProcessorGroupCount() > 1;
            info.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_PRIORITY_CLASS;
            info.BasicLimitInformation.PriorityClass = self.class;
            if !grouped {
                info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_AFFINITY;
                info.BasicLimitInformation.Affinity = mask;
            }
            // On multi-group hardware resizes update only group affinity.
            // Replacing unrelated extended limits can temporarily remove
            // the existing group mask before its successor takes effect.
            if (initial || !grouped)
                && SetInformationJobObject(
                    self.handle.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    (&raw const info).cast(),
                    size_of_val(&info) as u32,
                ) == 0
            {
                return Err(error("set task job limits"));
            }
            if grouped {
                let group = GROUP_AFFINITY {
                    Mask: mask,
                    Group: 0,
                    Reserved: [0; 3],
                };
                if SetInformationJobObject(
                    self.handle.as_raw_handle(),
                    JobObjectGroupInformationEx,
                    (&raw const group).cast(),
                    size_of_val(&group) as u32,
                ) == 0
                {
                    return Err(error("set group 0 job affinity"));
                }
                let mut actual: GROUP_AFFINITY = zeroed();
                if QueryInformationJobObject(
                    self.handle.as_raw_handle(),
                    JobObjectGroupInformationEx,
                    (&raw mut actual).cast(),
                    size_of_val(&actual) as u32,
                    null_mut(),
                ) == 0
                    || actual.Group != 0
                    || actual.Mask != mask
                {
                    return Err("unverified group 0 job affinity".into());
                }
            }
        }
        Ok(())
    }

    pub fn spawn(
        &self,
        request: &crate::cli::Request,
        entry: &crate::Entry,
        cache: &Path,
        isolated: bool,
        before_resume: impl FnOnce(u32) -> Result<(), String>,
    ) -> Result<OwnedHandle, String> {
        let cmd = system_cmd()?;
        let exe = wide(cmd.as_os_str());
        let redirect = crate::capture::log_redirect(request);
        let run = match redirect {
            Some((body, _, _)) if request.run.trim_end().ends_with("2>&1") => {
                format!("{body} 2>&1")
            }
            Some((body, _, _)) => format!("{body} "),
            None => request.run.clone(),
        };
        let line = format!("\"{}\" /d /s /c \"{}\"", cmd.display(), run);
        let mut line = wide(OsStr::new(&line));
        let cwd = wide(request.cwd.as_os_str());
        let env = environment(entry.threads, cache, isolated);
        let input = stream(STD_INPUT_HANDLE, isolated)?;
        let output = stream(STD_OUTPUT_HANDLE, isolated)?;
        let error_output = stream(STD_ERROR_HANDLE, isolated)?;
        let (output, error_output) =
            crate::capture::streams(request, redirect, output, error_output)?;
        let handles = [
            input.as_raw_handle(),
            output.as_raw_handle(),
            error_output.as_raw_handle(),
        ];
        let jobs = [self.handle.as_raw_handle()];
        let mut attrs = Attributes::new()?;
        // SAFETY: all arrays and handles outlive attrs and CreateProcessW.
        // The narrow inheritance list never includes the job handle itself.
        unsafe {
            attrs.add(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
            attrs.add(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
            let mut startup: STARTUPINFOEXW = zeroed();
            startup.StartupInfo.cb = size_of_val(&startup) as u32;
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = handles[0];
            startup.StartupInfo.hStdOutput = handles[1];
            startup.StartupInfo.hStdError = handles[2];
            startup.lpAttributeList = attrs.0.as_mut_ptr().cast();
            let mut pi: PROCESS_INFORMATION = zeroed();
            if CreateProcessW(
                exe.as_ptr(),
                line.as_mut_ptr(),
                null(),
                null(),
                1,
                EXTENDED_STARTUPINFO_PRESENT
                    | CREATE_SUSPENDED
                    | CREATE_UNICODE_ENVIRONMENT
                    | self.class,
                env.as_ptr().cast(),
                cwd.as_ptr(),
                &startup.StartupInfo,
                &mut pi,
            ) == 0
            {
                return Err(error("create suspended cmd.exe in task job"));
            }
            let process = own(pi.hProcess, "task process")?;
            let thread = own(pi.hThread, "task thread")?;

            let mut member = 0;
            let class = GetPriorityClass(pi.hProcess);
            if IsProcessInJob(pi.hProcess, self.handle.as_raw_handle(), &mut member) == 0
                || member == 0
                || (class != self.class && class != IDLE_PRIORITY_CLASS)
                || !group_zero(pi.hProcess)
                || affinity(pi.hProcess)? != crate::topology::mask(&entry.cpus)?
            {
                TerminateProcess(pi.hProcess, 1);
                return Err(
                    "task job containment, priority or affinity could not be verified".into(),
                );
            }
            self.failures.fetch_add(
                lower_priority(pi.hProcess),
                std::sync::atomic::Ordering::Relaxed,
            );
            if let Ok(stamp) = born(pi.hProcess) {
                if let Ok(mut seen) = self.tuned.lock() {
                    seen.insert((pi.dwProcessId, stamp));
                }
            }
            // Release exactly our creation suspension. A scanner/debugger
            // can hold additional suspensions. Only DWORD(-1) signals
            // API failure, in which case GetLastError is meaningful.
            before_resume(pi.dwProcessId)?;
            match ResumeThread(thread.as_raw_handle()) {
                u32::MAX => return Err(error("resume task")),
                0 => return Err("task was already resumed externally".into()),
                _ => {}
            }
            Ok(process)
        }
    }

    pub fn resize(&self, root: &OwnedHandle, mask: usize) -> Result<(), String> {
        #[cfg(debug_assertions)]
        if std::env::var_os("SWARMTERM_TASK_TEST_DIR").is_some()
            && std::env::var_os("SWARMTERM_TASK_TEST_RESIZE_FAIL").is_some()
        {
            return Err("injected resize failure".into());
        }
        self.set_limits(mask, false)?;
        if !group_zero(root.as_raw_handle()) || affinity(root.as_raw_handle())? != mask {
            return Err("task affinity change could not be verified".into());
        }
        self.verify_members(mask).map(|_| ())
    }

    // The job limit constrains future children. Check existing descendants
    // through verified handles before publishing any released CPU.
    fn verify_members(&self, mask: usize) -> Result<usize, String> {
        let mut verified = 0;
        for pid in self.members().ok_or("cannot enumerate job members")? {
            let opened = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    0,
                    pid,
                )
            };
            let Ok(h) = own(opened, "open job member") else {
                if self.members().is_some_and(|ids| !ids.contains(&pid)) {
                    continue;
                }
                return Err("unavailable job member".into());
            };
            let handle = h.as_raw_handle();
            let mut member = 0;
            if unsafe { IsProcessInJob(handle, self.handle.as_raw_handle(), &mut member) } == 0 {
                return Err(error("verify job membership"));
            }
            if member == 0 || wait(&h, Duration::ZERO)?.is_some() {
                continue;
            }
            if !group_zero(handle)
                || !affinity(handle).is_ok_and(|bits| bits != 0 && bits & !mask == 0)
            {
                if wait(&h, Duration::ZERO)?.is_some() {
                    continue;
                }
                return Err("descendant affinity could not be verified".into());
            }
            verified += 1;
        }
        Ok(verified)
    }
    pub fn terminate(&self) {
        unsafe {
            TerminateJobObject(self.handle.as_raw_handle(), 98);
        }
    }
    pub fn drain(&self) -> Result<(), String> {
        self.terminate();
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            unsafe {
                let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
                if QueryInformationJobObject(
                    self.handle.as_raw_handle(),
                    JobObjectBasicAccountingInformation,
                    (&raw mut accounting).cast(),
                    size_of_val(&accounting) as u32,
                    null_mut(),
                ) == 0
                {
                    return Err(error("query terminated job"));
                }
                if accounting.ActiveProcesses == 0 {
                    return Ok(());
                }
            }
            if Instant::now() >= deadline {
                return Err("task job did not drain in 30 seconds".into());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

fn group_zero(h: HANDLE) -> bool {
    let mut count = 1u16;
    let mut group = u16::MAX;
    unsafe { GetProcessGroupAffinity(h, &mut count, &mut group) != 0 && count == 1 && group == 0 }
}

pub fn wait(child: &OwnedHandle, timeout: Duration) -> Result<Option<i32>, String> {
    let h = child.as_raw_handle();
    match unsafe { WaitForSingleObject(h, timeout.as_millis().min(3000) as u32) } {
        WAIT_OBJECT_0 => {
            let mut code = 0;
            if unsafe { GetExitCodeProcess(h, &mut code) } == 0 {
                return Err(error("read task exit status"));
            }
            Ok(Some(code as i32))
        }
        WAIT_TIMEOUT => Ok(None),
        _ => Err(error("wait for task")),
    }
}

/// Keep the original caller handle open across both launches. A recycled PID
/// cannot restore a lost relationship.
pub(crate) fn caller() -> Result<OwnedHandle, String> {
    use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
    unsafe {
        let snap = own(
            CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0),
            "snapshot caller",
        )?;
        let mut entry: PROCESSENTRY32W = zeroed();
        entry.dwSize = size_of_val(&entry) as u32;
        let mut ok = Process32FirstW(snap.as_raw_handle(), &mut entry);
        while ok != 0 {
            if entry.th32ProcessID == std::process::id() {
                let parent = own(
                    OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                        0,
                        entry.th32ParentProcessID,
                    ),
                    "open caller",
                )?;
                if born(parent.as_raw_handle())? <= birth()?
                    && wait(&parent, Duration::ZERO)?.is_none()
                {
                    return Ok(parent);
                }
                break;
            }
            ok = Process32NextW(snap.as_raw_handle(), &mut entry);
        }
    }
    Err("Original caller unavailable".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{cli::Request, topology::cpus, Entry, Kind, State};

    #[test]
    fn nested_job_changes_affinity_without_restarting() {
        let cwd = tempfile::tempdir().unwrap();
        let inherited = affinity(unsafe { GetCurrentProcess() }).unwrap();
        let one = inherited.isolate_lowest_one();
        let rest = inherited ^ one;
        let two = one | rest.isolate_lowest_one();
        assert_ne!(
            one, two,
            "affinity check blocked: two logical CPUs required"
        );
        eprintln!("checking live affinity {two:#x} -> {one:#x} -> {two:#x}");
        let priority = Priority::BelowNormal;
        // The Windows CI speech build adds more native build directories
        // than cmd.exe can search. Resolve the fixture beside system cmd.
        let ping = system_cmd().unwrap().with_file_name("PING.EXE");
        let request = Request {
            title: None,
            min_cores: None,
            restartable: false,
            log_file: None,
            kind: Kind::Test,
            run: format!(r#""{}" -n 31 127.0.0.1 >nul"#, ping.display()),
            cwd: cwd.path().into(),
            max: 1,
            wait: 1,
            priority,
            no_rebalance: false,
            urgent: false,
        };
        let entry = Entry {
            id: "test".into(),
            pid: 0,
            kind: Kind::Test,
            state: State::Running,
            cwd: String::new(),
            max_run_minutes: 1,
            queued_ms: 0,
            started_ms: Some(0),
            private_bytes: None,
            private_sampled_ms: None,
            cpus: cpus(two),
            threads: 1,
            priority,
            urgent: false,
            no_rebalance: false,
            demand: 1,
            physical_cores: 1,
            estimate_gb: 1.0,
            peak_bytes: None,
            tuning_failures: 0,
            wait_reason: None,
            pending: None,
            topology: String::new(),
            label: String::new(),
            manual_cores: None,
            min_cores: 0,
            scheduler_version: 0,
            restartable: false,
            requeue_pending: false,
            predecessor: None,
        };
        let _capture = crate::capture::start(&request, &uuid::Uuid::new_v4().to_string());
        let task = Job::new(priority, two).unwrap();
        let child = task
            .spawn(&request, &entry, cwd.path(), false, |_| Ok(()))
            .unwrap();
        let handle = child.as_raw_handle();
        // Wait for cmd.exe's ping child, then verify the job includes
        // more memory than the single root process accounts for.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(code) = wait(&child, Duration::ZERO).unwrap() {
                panic!("cmd.exe exited with code {code} before descendant memory was measurable for {ping:?}");
            }
            let root = private_usage(handle).unwrap();
            let members = task.members();
            let total = task.private_bytes();
            if members.as_ref().is_some_and(|pids| pids.len() >= 2)
                && total.is_some_and(|total| total > root)
            {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "no descendant memory after 5s, members={members:?}, root={root}, total={total:?}"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        let class = unsafe { GetPriorityClass(handle) };
        // The outer heavy wrapper may force Idle. Never try to loosen it.
        assert!(matches!(
            class,
            IDLE_PRIORITY_CLASS | BELOW_NORMAL_PRIORITY_CLASS
        ));
        assert_eq!(affinity(handle).unwrap(), two);
        for bits in [one, two] {
            task.resize(&child, bits).unwrap();
            assert!(task.verify_members(bits).unwrap() >= 2);
            assert_eq!(affinity(handle).unwrap(), bits);
            assert_eq!(unsafe { GetPriorityClass(handle) }, class);
        }
        assert!(wait(&child, Duration::ZERO).unwrap().is_none());
        task.drain().unwrap();
        assert_eq!(wait(&child, Duration::from_secs(2)).unwrap(), Some(98));
    }
}
