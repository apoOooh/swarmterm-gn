//! `install` and `remove`, run once with administrator rights by
//! `RemoteBoot.ps1`. Both can be repeated: `install` is also the update.
use crate::launch::plain_path;
use crate::service::NAME;
use crate::token::account;
use crate::win::*;
use std::fs;
use std::mem::zeroed;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_BAD_PATHNAME, ERROR_ELEVATION_REQUIRED, ERROR_NOT_SUPPORTED,
    ERROR_SERVICE_ALREADY_RUNNING, ERROR_SERVICE_DOES_NOT_EXIST, ERROR_SERVICE_REQUEST_TIMEOUT,
    ERROR_WRITE_FAULT,
};
use windows_sys::Win32::Security::{
    EqualSid, SetFileSecurityW, TokenElevation, TokenUser, DACL_SECURITY_INFORMATION,
    OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, TOKEN_ELEVATION, TOKEN_QUERY,
    TOKEN_USER,
};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::Registry::*;
use windows_sys::Win32::System::Services::*;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows_sys::Win32::System::WindowsProgramming::GetComputerNameW;
use windows_sys::Win32::UI::Shell::{FOLDERID_ProgramFiles, SHGetKnownFolderPath};

pub const EXE: &str = "swarmterm-boot-service.exe";
const FOLDER: &str = "Swarmterm GN Boot";
/// Raised when the app has to refuse an older service.
const CONTRACT: u32 = 1;
/// Everything the service needs to log on its owner, load the profile and
/// start a process. Windows removes all other privileges of LocalSystem.
const PRIVILEGES: [&str; 7] = [
    "SeTcbPrivilege",
    "SeAssignPrimaryTokenPrivilege",
    "SeIncreaseQuotaPrivilege",
    "SeImpersonatePrivilege",
    "SeBackupPrivilege",
    "SeRestorePrivilege",
    "SeChangeNotifyPrivilege",
];

pub struct Parameters {
    pub owner: String,
    pub app: String,
}
fn key() -> String {
    format!(r"SYSTEM\CurrentControlSet\Services\{NAME}\Parameters")
}

pub fn parameters() -> Res<Parameters> {
    let read = |name: &str| -> Res<String> {
        let mut data = [0u16; 1024];
        let mut size = std::mem::size_of_val(&data) as u32;
        // SAFETY: the buffer has the announced size. RegGetValueW always
        // terminates a string.
        let code = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                wide(&key()).as_ptr(),
                wide(name).as_ptr(),
                RRF_RT_REG_SZ,
                null_mut(),
                data.as_mut_ptr().cast(),
                &mut size,
            )
        };
        if code != 0 {
            return Err(Fail("service settings", code));
        }
        // SAFETY: terminated, see above.
        Ok(unsafe { text(data.as_ptr()) })
    };
    Ok(Parameters {
        owner: read("Owner")?,
        app: read("App")?,
    })
}

fn write_parameters(p: &Parameters) -> Res<()> {
    let mut hkey = null_mut();
    // SAFETY: the key is closed below, the values live through their calls.
    unsafe {
        let code = RegCreateKeyExW(
            HKEY_LOCAL_MACHINE,
            wide(&key()).as_ptr(),
            0,
            null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            null(),
            &mut hkey,
            null_mut(),
        );
        if code != 0 {
            return Err(Fail("service settings", code));
        }
        let mut code = 0;
        for (name, value) in [("Owner", &p.owner), ("App", &p.app)] {
            let value = wide(value);
            code |= RegSetValueExW(
                hkey,
                wide(name).as_ptr(),
                0,
                REG_SZ,
                value.as_ptr().cast(),
                (value.len() * 2) as u32,
            );
        }
        code |= RegSetValueExW(
            hkey,
            wide("Contract").as_ptr(),
            0,
            REG_DWORD,
            (&CONTRACT as *const u32).cast(),
            4,
        );
        RegCloseKey(hkey);
        if code != 0 {
            return Err(Fail("service settings", code));
        }
    }
    Ok(())
}

/// Program Files by its folder id: a variable could point anywhere.
fn folder() -> Res<PathBuf> {
    let mut path = null_mut();
    // SAFETY: the returned string is copied and then freed.
    unsafe {
        let code = SHGetKnownFolderPath(&FOLDERID_ProgramFiles, 0, null_mut(), &mut path);
        let result = if code == 0 {
            Ok(PathBuf::from(text(path)).join(FOLDER))
        } else {
            Err(Fail("program folder", code as u32))
        };
        CoTaskMemFree(path.cast());
        result
    }
}

/// Another administrator's console has another profile, another pairing and
/// other sessions, so only the owner may set this up.
fn authorized(owner: &Sid) -> Res<()> {
    let mut token = Owned(null_mut());
    // SAFETY: a pseudo handle and buffers with the documented structures.
    unsafe {
        check(
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token.0),
            "own token",
        )?;
        let elevated = token_info(token.0, TokenElevation)?;
        if (*elevated.as_ptr().cast::<TOKEN_ELEVATION>()).TokenIsElevated == 0 {
            return Err(Fail("administrator rights", ERROR_ELEVATION_REQUIRED));
        }
        let user = token_info(token.0, TokenUser)?;
        if EqualSid((*user.as_ptr().cast::<TOKEN_USER>()).User.Sid, owner.ptr()) == 0 {
            return Err(Fail(
                "this console belongs to another user, so set-up",
                ERROR_ACCESS_DENIED,
            ));
        }
    }
    Ok(())
}

/// A logon without a password exists only for accounts of this PC.
fn local_account(owner: &Sid) -> Res<()> {
    let (_, domain) = account(owner)?;
    let mut name = [0u16; 64];
    let mut size = name.len() as u32;
    // SAFETY: the buffer has the announced size.
    unsafe {
        check(
            GetComputerNameW(name.as_mut_ptr(), &mut size),
            "computer name",
        )?;
        if !domain.eq_ignore_ascii_case(&text(name.as_ptr())) {
            return Err(Fail(
                "not an account of this PC, so set-up",
                ERROR_NOT_SUPPORTED,
            ));
        }
    }
    Ok(())
}

/// One PC, one owner. A damaged entry without settings belongs to nobody.
fn own_service(owner: &str) -> Res<()> {
    if parameters().is_ok_and(|p| !p.owner.eq_ignore_ascii_case(owner)) {
        return Err(Fail(
            "the service belongs to another user, so this",
            ERROR_ACCESS_DENIED,
        ));
    }
    Ok(())
}

fn io(step: &'static str) -> impl Fn(std::io::Error) -> Fail {
    move |e| Fail(step, e.raw_os_error().unwrap_or(0) as u32)
}

fn protect(dir: &Path) -> Res<()> {
    let sd = descriptor("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)")?;
    // SAFETY: a NUL-terminated path and a valid descriptor.
    check(
        unsafe {
            SetFileSecurityW(
                wide(&dir.to_string_lossy()).as_ptr(),
                OWNER_SECURITY_INFORMATION
                    | DACL_SECURITY_INFORMATION
                    | PROTECTED_DACL_SECURITY_INFORMATION,
                sd.0,
            )
        },
        "folder access",
    )
}

struct Handle(SC_HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: owned by this value and closed once.
        unsafe { CloseServiceHandle(self.0) };
    }
}
fn handle(h: SC_HANDLE, step: &'static str) -> Res<Handle> {
    if h.is_null() {
        Err(last(step))
    } else {
        Ok(Handle(h))
    }
}
fn manager() -> Res<Handle> {
    // SAFETY: the local service manager.
    let h = unsafe { OpenSCManagerW(null(), null(), SC_MANAGER_ALL_ACCESS) };
    handle(h, "service manager")
}
fn existing(manager: &Handle) -> Res<Option<Handle>> {
    // SAFETY: a live handle and a NUL-terminated name.
    let h = unsafe { OpenServiceW(manager.0, wide(NAME).as_ptr(), SERVICE_ALL_ACCESS) };
    match handle(h, "service") {
        Ok(h) => Ok(Some(h)),
        Err(Fail(_, ERROR_SERVICE_DOES_NOT_EXIST)) => Ok(None),
        Err(e) => Err(e),
    }
}
fn state(service: &Handle) -> Res<SERVICE_STATUS_CURRENT_STATE> {
    // SAFETY: a live handle and a writable structure.
    unsafe {
        let mut status: SERVICE_STATUS = zeroed();
        check(QueryServiceStatus(service.0, &mut status), "service state")?;
        Ok(status.dwCurrentState)
    }
}
fn stop(service: &Handle) -> Res<()> {
    let end = Instant::now() + Duration::from_secs(90);
    loop {
        match state(service)? {
            SERVICE_STOPPED => return Ok(()),
            // SAFETY: a live handle and a writable structure. A refusal
            // shows in the state.
            SERVICE_RUNNING => unsafe {
                let mut status: SERVICE_STATUS = zeroed();
                ControlService(service.0, SERVICE_CONTROL_STOP, &mut status);
            },
            _ => {}
        }
        if Instant::now() >= end {
            return Err(Fail("stopping the service", ERROR_SERVICE_REQUEST_TIMEOUT));
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

fn begin(service: &Handle) -> Res<()> {
    // SAFETY: a live handle without arguments.
    let started = check(
        unsafe { StartServiceW(service.0, 0, null()) },
        "starting the service",
    );
    match started {
        Err(Fail(_, ERROR_SERVICE_ALREADY_RUNNING)) | Ok(()) => {}
        Err(e) => return Err(e),
    }
    let end = Instant::now() + Duration::from_secs(20);
    while state(service)? != SERVICE_RUNNING {
        if Instant::now() >= end {
            return Err(Fail("starting the service", ERROR_SERVICE_REQUEST_TIMEOUT));
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Ok(())
}

/// Create the service or bring an existing one to exactly these settings.
fn configure(manager: &Handle, found: Option<Handle>, exe: &Path, owner: &str) -> Res<Handle> {
    let line = wide(&format!("\"{}\"", exe.display()));
    let title = wide("Swarmterm GN Remote before sign-in");
    let needs = wide("SamSs\0ProfSvc\0");
    let account = wide("LocalSystem");
    // SAFETY: live handles, NUL-terminated strings (the dependencies end with
    // two) and structures that live through their call.
    unsafe {
        let service = match found {
            Some(service) => {
                check(
                    ChangeServiceConfigW(
                        service.0,
                        SERVICE_WIN32_OWN_PROCESS,
                        SERVICE_AUTO_START,
                        SERVICE_ERROR_NORMAL,
                        line.as_ptr(),
                        null(),
                        null_mut(),
                        needs.as_ptr(),
                        account.as_ptr(),
                        null(),
                        title.as_ptr(),
                    ),
                    "service settings",
                )?;
                service
            }
            None => handle(
                CreateServiceW(
                    manager.0,
                    wide(NAME).as_ptr(),
                    title.as_ptr(),
                    SERVICE_ALL_ACCESS,
                    SERVICE_WIN32_OWN_PROCESS,
                    SERVICE_AUTO_START,
                    SERVICE_ERROR_NORMAL,
                    line.as_ptr(),
                    null(),
                    null_mut(),
                    needs.as_ptr(),
                    account.as_ptr(),
                    null(),
                ),
                "creating the service",
            )?,
        };
        let set = |level: SERVICE_CONFIG, info: *const core::ffi::c_void| {
            check(
                ChangeServiceConfig2W(service.0, level, info),
                "service settings",
            )
        };
        let mut about = wide(
            "Connects the paired phone with this PC while nobody is signed in. Starts Swarmterm \
             with the limited rights of its owner.",
        );
        let about = SERVICE_DESCRIPTIONW {
            lpDescription: about.as_mut_ptr(),
        };
        set(
            SERVICE_CONFIG_DESCRIPTION,
            (&about as *const SERVICE_DESCRIPTIONW).cast(),
        )?;
        let mut actions = [5_000, 30_000, 60_000].map(|delay| SC_ACTION {
            Type: SC_ACTION_RESTART,
            Delay: delay,
        });
        let failure = SERVICE_FAILURE_ACTIONSW {
            dwResetPeriod: 86_400,
            lpRebootMsg: null_mut(),
            lpCommand: null_mut(),
            cActions: actions.len() as u32,
            lpsaActions: actions.as_mut_ptr(),
        };
        set(
            SERVICE_CONFIG_FAILURE_ACTIONS,
            (&failure as *const SERVICE_FAILURE_ACTIONSW).cast(),
        )?;
        let flag = SERVICE_FAILURE_ACTIONS_FLAG {
            fFailureActionsOnNonCrashFailures: 1,
        };
        set(
            SERVICE_CONFIG_FAILURE_ACTIONS_FLAG,
            (&flag as *const SERVICE_FAILURE_ACTIONS_FLAG).cast(),
        )?;
        let mut privileges = wide(&format!("{}\0", PRIVILEGES.join("\0")));
        let privileges = SERVICE_REQUIRED_PRIVILEGES_INFOW {
            pmszRequiredPrivileges: privileges.as_mut_ptr(),
        };
        set(
            SERVICE_CONFIG_REQUIRED_PRIVILEGES_INFO,
            (&privileges as *const SERVICE_REQUIRED_PRIVILEGES_INFOW).cast(),
        )?;
        // The owner may look, start, stop and ask for a check, never change
        // it. An update of the app has to stop it without administrator rights.
        let access = descriptor(&format!(
            "D:P(A;;0xf01ff;;;SY)(A;;0xf01ff;;;BA)(A;;CCLCSWRPWPLOCRRC;;;{owner})"
        ))?;
        check(
            SetServiceObjectSecurity(service.0, DACL_SECURITY_INFORMATION, access.0),
            "service access",
        )?;
        Ok(service)
    }
}

fn preserve_binary(target: &Path, previous: &Path) -> Res<bool> {
    match fs::rename(target, previous) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(io("backing up the service")(e)),
    }
}

pub fn install(owner: &str, app: &str) -> Res<()> {
    let sid = Sid::parse(owner)?;
    authorized(&sid)?;
    local_account(&sid)?;
    if !plain_path(app) || !Path::new(app).is_file() {
        return Err(Fail("program path", ERROR_BAD_PATHNAME));
    }
    let manager = manager()?;
    let found = existing(&manager)?;
    if found.is_some() {
        own_service(owner)?;
    }
    let own = std::env::current_exe().map_err(io("own program"))?;
    let bytes = fs::read(&own).map_err(io("own program"))?;
    let dir = folder()?;
    // Only administrators can create anything in Program Files.
    if let Err(e) = fs::create_dir(&dir) {
        let meta = fs::symlink_metadata(&dir).map_err(io("program folder"))?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(io("program folder")(e));
        }
    }
    protect(&dir)?;
    let (target, fresh, previous) = (
        dir.join(EXE),
        dir.join(format!("{EXE}.new")),
        dir.join(format!("{EXE}.old")),
    );
    fs::write(&fresh, &bytes).map_err(io("copying the service"))?;
    if fs::read(&fresh).map_err(io("copying the service"))? != bytes {
        return Err(Fail("copying the service", ERROR_WRITE_FAULT));
    }
    let repairing = found.is_some();
    let before = found.as_ref().and_then(|_| parameters().ok());
    let restart = match &found {
        Some(service) => state(service)? != SERVICE_STOPPED,
        None => false,
    };
    if let Some(service) = &found {
        if let Err(why) = stop(service) {
            // An earlier service keeps running if the new one cannot be placed.
            let _ = fs::remove_file(&fresh);
            if restart {
                let _ = begin(service);
            }
            return Err(why);
        }
    }
    let _ = fs::remove_file(&previous);
    // A sharing violation is not an absent installation. Until the old
    // file is safe, leave both the executable and registration untouched.
    let replaced = preserve_binary(&target, &previous).inspect_err(|_| {
        let _ = fs::remove_file(&fresh);
        if let Some(service) = found.as_ref().filter(|_| restart) {
            let _ = begin(service);
        }
    })?;
    let result = fs::rename(&fresh, &target)
        .map_err(io("placing the service"))
        .and_then(|()| {
            let service = configure(&manager, found, &target, owner)?;
            write_parameters(&Parameters {
                owner: owner.into(),
                app: app.into(),
            })?;
            begin(&service)
        });
    if result.is_err() {
        let _ = fs::remove_file(&fresh);
        if repairing {
            let service = existing(&manager)?;
            if let Some(service) = &service {
                stop(service)?;
            }
            // Rename replaces the failed copy atomically. Keep the backup
            // if Windows refuses the restore, even when setup already failed.
            if replaced {
                fs::rename(&previous, &target).map_err(io("restoring the service"))?;
            }
            if let Some(before) = before {
                write_parameters(&before)?;
            }
            if let Some(service) = service.filter(|_| restart) {
                begin(&service)?;
            }
        } else {
            let _ = remove_all(&manager, &dir);
        }
    } else {
        let _ = fs::remove_file(previous);
    }
    result
}

fn remove_all(manager: &Handle, dir: &Path) -> Res<()> {
    if let Some(service) = existing(manager)? {
        stop(&service)?;
        // SAFETY: a live handle. Its registry key goes with it.
        check(unsafe { DeleteService(service.0) }, "removing the service")?;
    }
    // Windows may hold the file for a moment after the process has ended.
    let end = Instant::now() + Duration::from_secs(15);
    for name in [
        EXE.to_owned(),
        format!("{EXE}.new"),
        format!("{EXE}.old"),
        crate::log::FILE.to_owned(),
        "service.old.log".to_owned(),
    ] {
        let file = dir.join(name);
        while let Err(e) = fs::remove_file(&file) {
            if e.kind() == std::io::ErrorKind::NotFound {
                break;
            }
            if Instant::now() >= end {
                return Err(io("removing the program folder")(e));
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    match fs::remove_dir(dir) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(io("removing the program folder")(e))
        }
        _ => Ok(()),
    }
}

pub fn remove(owner: &str) -> Res<()> {
    authorized(&Sid::parse(owner)?)?;
    let manager = manager()?;
    if existing(&manager)?.is_some() {
        own_service(owner)?;
    }
    remove_all(&manager, &folder()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;

    #[test]
    fn repair_locked_binary_is_not_a_fresh_install() {
        let dir = std::env::temp_dir().join(format!("service-repair-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let target = dir.join(EXE);
        let previous = dir.join("service.old");
        assert_eq!(preserve_binary(&target, &previous), Ok(false));
        fs::write(&target, b"installed").unwrap();
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&target)
            .unwrap();
        let result = preserve_binary(&target, &previous);
        drop(locked);
        assert_eq!(fs::read(&target).unwrap(), b"installed");
        assert_eq!(preserve_binary(&target, &previous), Ok(true));
        assert_eq!(fs::read(&previous).unwrap(), b"installed");
        fs::remove_file(previous).unwrap();
        fs::remove_dir(dir).unwrap();
        assert!(result.is_err(), "never enter new-service cleanup on a lock");
    }
}
