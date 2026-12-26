//! Small safe wrappers around the Windows calls this service needs.
use std::ffi::c_void;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, LocalFree, HANDLE};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    ConvertStringSidToSidW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{GetTokenInformation, PSID, TOKEN_INFORMATION_CLASS};

/// A step that failed and the Windows error code. Goes into the log, so it
/// never names a user, a path or anything typed.
#[derive(Debug, Clone, PartialEq)]
pub struct Fail(pub &'static str, pub u32);
impl std::fmt::Display for Fail {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "{} failed ({:#x})", self.0, self.1)
    }
}
pub type Res<T> = Result<T, Fail>;

pub fn last(step: &'static str) -> Fail {
    // SAFETY: no arguments, cannot fail.
    Fail(step, unsafe { GetLastError() })
}
/// For the calls that return zero on failure.
pub fn check(ok: i32, step: &'static str) -> Res<()> {
    if ok == 0 {
        Err(last(step))
    } else {
        Ok(())
    }
}

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

/// # Safety
/// `p` points to a NUL-terminated string.
pub unsafe fn text(p: *const u16) -> String {
    let len = (0..).take_while(|i| *p.add(*i) != 0).count();
    String::from_utf16_lossy(std::slice::from_raw_parts(p, len))
}

/// Closes the handle when dropped.
pub struct Owned(pub HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: owned by this value and closed once.
            unsafe { CloseHandle(self.0) };
        }
    }
}
// SAFETY: a kernel handle may be used from any thread.
unsafe impl Send for Owned {}
unsafe impl Sync for Owned {}

/// Memory Windows allocated with LocalAlloc.
pub struct Local(pub *mut c_void);
impl Drop for Local {
    fn drop(&mut self) {
        // SAFETY: allocated by the API that filled it, freed once.
        unsafe { LocalFree(self.0) };
    }
}

pub struct Sid(Local);
impl Sid {
    pub fn parse(s: &str) -> Res<Self> {
        let mut sid: PSID = null_mut();
        // SAFETY: a NUL-terminated string and a writable pointer.
        check(
            unsafe { ConvertStringSidToSidW(wide(s).as_ptr(), &mut sid) },
            "account id",
        )?;
        Ok(Sid(Local(sid)))
    }
    pub fn ptr(&self) -> PSID {
        self.0 .0
    }
}

/// # Safety
/// `sid` is a valid SID.
pub unsafe fn sid_text(sid: PSID) -> Res<String> {
    let mut p = null_mut();
    check(ConvertSidToStringSidW(sid, &mut p), "account id text")?;
    let owned = Local(p.cast());
    Ok(text(owned.0.cast()))
}

/// A security descriptor from its SDDL text.
pub fn descriptor(sddl: &str) -> Res<Local> {
    let mut sd = null_mut();
    // SAFETY: a NUL-terminated string and a writable pointer.
    check(
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide(sddl).as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        },
        "security descriptor",
    )?;
    Ok(Local(sd))
}

/// Raw bytes of one token property, aligned for any of its structures.
pub fn token_info(token: HANDLE, class: TOKEN_INFORMATION_CLASS) -> Res<Vec<u64>> {
    let mut size = 0;
    // SAFETY: the first call only asks for the size, the second gets a
    // buffer of at least that size.
    unsafe {
        GetTokenInformation(token, class, null_mut(), 0, &mut size);
        let mut data = vec![0u64; (size as usize).div_ceil(8).max(1)];
        // Exactly the size asked for: some classes refuse a larger one.
        check(
            GetTokenInformation(token, class, data.as_mut_ptr().cast(), size, &mut size),
            "token query",
        )?;
        Ok(data)
    }
}
