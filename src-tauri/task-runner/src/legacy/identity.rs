//! Pin the directory by a non-delete-sharing Windows handle. A canonical
//! path alone would follow replacements at the same name.
use super::{io_error, reject_links};
use std::fs::{File, OpenOptions};
use std::os::windows::{
    ffi::OsStrExt,
    fs::OpenOptionsExt,
    io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::null_mut;
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::{
        Authorization::{GetSecurityInfo, SE_FILE_OBJECT},
        *,
    },
    Storage::FileSystem::*,
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

pub(super) fn local(path: &Path) -> Result<(), String> {
    let bad = "choose an absolute local path with no aliases or links";
    if !path.is_absolute()
        || !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
        || path.components().any(|c| {
            matches!(c, Component::ParentDir)
                || matches!(c,Component::Normal(s) if s.to_string_lossy().contains(':'))
        })
    {
        return Err(bad.into());
    }
    let root = path.ancestors().last().ok_or(bad)?;
    let wide: Vec<_> = root.as_os_str().encode_wide().chain([0]).collect();
    // SAFETY: NUL terminated drive root. DRIVE_FIXED = 3.
    if unsafe { GetDriveTypeW(wide.as_ptr()) } != 3 {
        return Err(bad.into());
    }
    reject_links(path)
}

pub(super) fn canonical(path: &Path) -> Result<PathBuf, String> {
    local(path)?;
    let path = dunce::canonicalize(path).map_err(io_error)?;
    reject_links(&path)?;
    Ok(path)
}

pub(super) fn pin(path: &Path) -> Result<File, String> {
    OpenOptions::new()
        .access_mode(READ_CONTROL | FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .open(path)
        .map_err(io_error)
}

const DENIED: &str = "workspace v1 requires a private queue directory owned by this user";
struct Descriptor(PSECURITY_DESCRIPTOR);
impl Drop for Descriptor {
    fn drop(&mut self) {
        // SAFETY: GetSecurityInfo allocated this descriptor with LocalAlloc.
        unsafe {
            LocalFree(self.0);
        }
    }
}

fn user_token() -> Result<Vec<usize>, String> {
    // SAFETY: valid current process pseudo-handle, fresh owned token, then a
    // word-aligned buffer sized by GetTokenInformation for TOKEN_USER and SID.
    unsafe {
        let mut token = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(DENIED.into());
        }
        let token = OwnedHandle::from_raw_handle(token);
        let mut size = 0;
        GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut size);
        if !(std::mem::size_of::<TOKEN_USER>()..=65536).contains(&(size as usize)) {
            return Err(DENIED.into());
        }
        let mut buf = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
        if GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            buf.as_mut_ptr().cast(),
            size,
            &mut size,
        ) == 0
        {
            return Err(DENIED.into());
        }
        Ok(buf)
    }
}

pub(super) fn identify(dir: &File) -> Result<(u32, String, String), String> {
    let user = user_token()?;
    // SAFETY: all returned pointers refer to the security descriptor retained
    // until the end of this block. Only inspect ordinary access-allowed ACEs.
    unsafe {
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        if GetFileInformationByHandle(dir.as_raw_handle(), &mut info) == 0
            || info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
                != FILE_ATTRIBUTE_DIRECTORY
        {
            return Err(DENIED.into());
        }
        let object = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
        if object == 0 {
            return Err(DENIED.into());
        }
        let (mut owner, mut acl, mut descriptor) = (null_mut(), null_mut(), null_mut());
        if GetSecurityInfo(
            dir.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut acl,
            null_mut(),
            &mut descriptor,
        ) != 0
        {
            return Err(DENIED.into());
        }
        let _owned = Descriptor(descriptor);
        let sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        if owner.is_null() || EqualSid(owner, sid) == 0 || acl.is_null() || IsValidAcl(acl) == 0 {
            return Err(DENIED.into());
        }
        for index in 0..(*acl).AceCount {
            let mut raw = null_mut();
            if GetAce(acl, index.into(), &mut raw) == 0 {
                return Err(DENIED.into());
            }
            match (*raw.cast::<ACE_HEADER>()).AceType {
                1 => continue, // ACCESS_DENIED_ACE_TYPE
                0 => (),       // ACCESS_ALLOWED_ACE_TYPE
                _ => return Err(DENIED.into()),
            }
            let ace = &*raw.cast::<ACCESS_ALLOWED_ACE>();
            let other = std::ptr::addr_of!(ace.SidStart).cast_mut().cast();
            if EqualSid(owner, other) == 0
                && IsWellKnownSid(other, WinLocalSystemSid) == 0
                && IsWellKnownSid(other, WinBuiltinAdministratorsSid) == 0
                && !(u32::from(ace.Header.AceFlags) & INHERIT_ONLY_ACE != 0
                    && IsWellKnownSid(other, WinCreatorOwnerSid) != 0)
            {
                return Err(DENIED.into());
            }
        }
        let raw = std::slice::from_raw_parts(owner.cast::<u8>(), GetLengthSid(owner) as usize);
        let owner = raw.iter().map(|b| format!("{b:02x}")).collect();
        Ok((info.dwVolumeSerialNumber, format!("{object:016x}"), owner))
    }
}
