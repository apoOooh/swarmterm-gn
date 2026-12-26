//! The owner's logon without a password, and the limited token made of it.
//!
//! Windows gives an administrator's password-free (S4U) logon the full
//! administrator rights. The worker therefore gets a limited token: the full
//! one is only used to load the profile and to derive it, and the result is
//! checked again. This limits what the token can do directly. It does not
//! limit the logon session: Windows answers a program's connection to the file
//! sharing of its own PC with the full token cached for that session, and S4U
//! offers no logon type without it (only network and batch work). Nothing here
//! can close that. Disabling the `LanmanServer` service does (measured), but it
//! ends all sharing from the PC, so it stays the owner's choice. The set-up
//! script and `docs/remote-before-login.md` say so.
use crate::win::*;
use std::mem::{size_of, transmute, zeroed};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{HANDLE, LUID};
use windows_sys::Win32::Security::Authentication::Identity::*;
use windows_sys::Win32::Security::*;
use windows_sys::Win32::System::SystemServices::SE_GROUP_INTEGRITY;
use windows_sys::Win32::UI::Shell::{
    GetProfileType, LoadUserProfileW, UnloadUserProfile, PROFILEINFOW,
};

const PACKAGE: &[u8] = b"MICROSOFT_AUTHENTICATION_PACKAGE_V1_0";
const ORIGIN: &[u8] = b"Swarmterm";
/// A network logon, like that of Windows' own sshd. Its sessions have no store
/// of saved passwords. In a batch logon they have one that Windows cannot
/// unlock: the first program that reads a password there makes Windows delete
/// the owner's saved ones.
const LOGON_TYPE_NETWORK: i32 = 3;
const PROFILE_WITHOUT_DIALOGS: u32 = 1;
const PT_TEMPORARY: u32 = 1;
pub const MEDIUM: u32 = 0x2000;
/// What an ordinary desktop of an administrator may hold. Everything else is
/// removed, whatever Windows left in the token.
const HARMLESS: [&str; 6] = [
    "SeShutdownPrivilege",
    "SeChangeNotifyPrivilege",
    "SeUndockPrivilege",
    "SeIncreaseWorkingSetPrivilege",
    "SeTimeZonePrivilege",
    "SeCreateSymbolicLinkPrivilege",
];

fn lsa(text: &[u8]) -> LSA_STRING {
    LSA_STRING {
        Length: text.len() as u16,
        MaximumLength: text.len() as u16,
        // LSA only reads it.
        Buffer: text.as_ptr() as *mut _,
    }
}
fn ok(status: i32, step: &'static str) -> Res<()> {
    if status == 0 {
        Ok(())
    } else {
        Err(Fail(step, status as u32))
    }
}

/// The account's current name and domain. The SID survives a rename.
pub fn account(sid: &Sid) -> Res<(String, String)> {
    let (mut name, mut domain) = ([0u16; 257], [0u16; 257]);
    let (mut n, mut d, mut kind) = (257, 257, 0);
    // SAFETY: both buffers have the announced size.
    unsafe {
        check(
            LookupAccountSidW(
                null(),
                sid.ptr(),
                name.as_mut_ptr(),
                &mut n,
                domain.as_mut_ptr(),
                &mut d,
                &mut kind,
            ),
            "account lookup",
        )?;
        Ok((text(name.as_ptr()), text(domain.as_ptr())))
    }
}

/// MSV1_0_S4U_LOGON followed by the two strings it points to.
fn request(user: &str, domain: &str) -> Vec<u64> {
    let user: Vec<u16> = user.encode_utf16().collect();
    let domain: Vec<u16> = domain.encode_utf16().collect();
    let head = size_of::<MSV1_0_S4U_LOGON>();
    let total = head + (user.len() + domain.len()) * 2;
    let mut buffer = vec![0u64; total.div_ceil(8)];
    let base = buffer.as_mut_ptr().cast::<u8>();
    // SAFETY: the buffer holds the structure and both strings. It is moved
    // out, but its heap memory and so the pointers into it stay in place.
    unsafe {
        let place = |offset: usize, s: &[u16]| {
            let at = base.add(offset).cast::<u16>();
            std::ptr::copy_nonoverlapping(s.as_ptr(), at, s.len());
            LSA_UNICODE_STRING {
                Length: (s.len() * 2) as u16,
                MaximumLength: (s.len() * 2) as u16,
                Buffer: at,
            }
        };
        let logon = &mut *base.cast::<MSV1_0_S4U_LOGON>();
        logon.MessageType = MsV1_0S4ULogon;
        logon.Flags = 0;
        logon.UserPrincipalName = place(head, &user);
        logon.DomainName = place(head + user.len() * 2, &domain);
    }
    buffer
}

/// The owner's full token. Needs SeTcbPrivilege, which only the service has.
fn logon(owner: &Sid) -> Res<Owned> {
    let (user, domain) = account(owner)?;
    let origin = lsa(ORIGIN);
    // SAFETY: every pointer refers to a live local. Handles and buffers
    // returned by LSA are released on all paths.
    unsafe {
        let mut connection = null_mut();
        let mut mode: u32 = 0;
        ok(
            LsaRegisterLogonProcess(&origin, &mut connection, (&mut mode as *mut u32).cast()),
            "logon service",
        )?;
        let result = (|| {
            let mut package = 0;
            ok(
                LsaLookupAuthenticationPackage(connection, &lsa(PACKAGE), &mut package),
                "logon package",
            )?;
            let data = request(&user, &domain);
            let mut source: TOKEN_SOURCE = zeroed();
            for (to, from) in source.SourceName.iter_mut().zip(b"Swarmtrm") {
                *to = *from as _;
            }
            check(
                AllocateLocallyUniqueId(&mut source.SourceIdentifier),
                "logon id",
            )?;
            let (mut profile, mut length) = (null_mut(), 0);
            let mut id: LUID = zeroed();
            let mut token = Owned(null_mut());
            let mut quota: QUOTA_LIMITS = zeroed();
            let mut detail = 0;
            let status = LsaLogonUser(
                connection,
                &origin,
                transmute::<i32, SECURITY_LOGON_TYPE>(LOGON_TYPE_NETWORK),
                package,
                data.as_ptr().cast(),
                (data.len() * 8) as u32,
                null(),
                &source,
                &mut profile,
                &mut length,
                &mut id,
                (&mut token.0 as *mut HANDLE).cast(),
                &mut quota,
                &mut detail,
            );
            if !profile.is_null() {
                LsaFreeReturnBuffer(profile);
            }
            ok(status, "logon")?;
            let mut primary = Owned(null_mut());
            check(
                DuplicateTokenEx(
                    token.0,
                    TOKEN_ALL_ACCESS,
                    null(),
                    SecurityImpersonation,
                    TokenPrimary,
                    &mut primary.0,
                ),
                "logon token",
            )?;
            Ok(primary)
        })();
        LsaDeregisterLogonProcess(connection);
        let token = result?;
        let user = token_info(token.0, TokenUser)?;
        if EqualSid((*user.as_ptr().cast::<TOKEN_USER>()).User.Sid, owner.ptr()) == 0 {
            return Err(Fail("logon returned another account", 0));
        }
        Ok(token)
    }
}

/// The privileges of a token that are not on the list above.
fn excess(token: &Owned) -> Res<Vec<LUID_AND_ATTRIBUTES>> {
    let data = token_info(token.0, TokenPrivileges)?;
    // SAFETY: the buffer holds the documented structure with its array, and
    // every name has the announced size.
    unsafe {
        let mut harmless = Vec::new();
        for name in HARMLESS {
            let mut id: LUID = zeroed();
            check(
                LookupPrivilegeValueW(null(), wide(name).as_ptr(), &mut id),
                "privilege",
            )?;
            harmless.push((id.LowPart, id.HighPart));
        }
        let held = &*data.as_ptr().cast::<TOKEN_PRIVILEGES>();
        let held = std::slice::from_raw_parts(
            std::ptr::addr_of!(held.Privileges).cast::<LUID_AND_ATTRIBUTES>(),
            held.PrivilegeCount as usize,
        );
        Ok(held
            .iter()
            .filter(|p| !harmless.contains(&(p.Luid.LowPart, p.Luid.HighPart)))
            .copied()
            .collect())
    }
}

/// The rights of the owner's ordinary desktop: no administrator group, only
/// harmless privileges, medium integrity. New objects belong to the owner
/// and are open to the owner, so the desktop can take the processes over.
pub fn limited(full: &Owned) -> Res<Owned> {
    // SAFETY: the structures passed on live through the calls that read them.
    unsafe {
        let user = token_info(full.0, TokenUser)?;
        let user = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        let mut token = Owned(null_mut());
        let remove = excess(full)?;
        check(
            CreateRestrictedToken(
                full.0,
                LUA_TOKEN,
                0,
                null(),
                remove.len() as u32,
                remove.as_ptr(),
                0,
                null(),
                &mut token.0,
            ),
            "limited token",
        )?;
        let label = Sid::parse("S-1-16-8192")?;
        let label = TOKEN_MANDATORY_LABEL {
            Label: SID_AND_ATTRIBUTES {
                Sid: label.ptr(),
                Attributes: SE_GROUP_INTEGRITY as u32,
            },
        };
        let size = |bytes: usize| bytes as u32;
        check(
            SetTokenInformation(
                token.0,
                TokenIntegrityLevel,
                (&label as *const TOKEN_MANDATORY_LABEL).cast(),
                size(size_of::<TOKEN_MANDATORY_LABEL>()),
            ),
            "medium level",
        )?;
        let owner = TOKEN_OWNER { Owner: user };
        check(
            SetTokenInformation(
                token.0,
                TokenOwner,
                (&owner as *const TOKEN_OWNER).cast(),
                size(size_of::<TOKEN_OWNER>()),
            ),
            "default owner",
        )?;
        let sd = descriptor(&format!("D:(A;;GA;;;{})(A;;GA;;;SY)", sid_text(user)?))?;
        let (mut present, mut acl, mut inherited) = (0, null_mut(), 0);
        check(
            GetSecurityDescriptorDacl(sd.0, &mut present, &mut acl, &mut inherited),
            "default access",
        )?;
        let access = TOKEN_DEFAULT_DACL { DefaultDacl: acl };
        check(
            SetTokenInformation(
                token.0,
                TokenDefaultDacl,
                (&access as *const TOKEN_DEFAULT_DACL).cast(),
                size(size_of::<TOKEN_DEFAULT_DACL>()),
            ),
            "default access",
        )?;
        verify(&token)?;
        Ok(token)
    }
}

/// Do not trust the steps above: a token that still carries administrator
/// rights must never start anything.
fn verify(token: &Owned) -> Res<()> {
    // SAFETY: the buffers hold the structures Windows documents for each
    // class, the duplicate is closed by its owner.
    unsafe {
        let label = token_info(token.0, TokenIntegrityLevel)?;
        let sid = (*label.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        let level = *GetSidSubAuthority(sid, u32::from(*GetSidSubAuthorityCount(sid)) - 1);
        let elevated = token_info(token.0, TokenElevation)?;
        let elevated = (*elevated.as_ptr().cast::<TOKEN_ELEVATION>()).TokenIsElevated != 0;
        let mut probe = Owned(null_mut());
        check(
            DuplicateTokenEx(
                token.0,
                TOKEN_QUERY | TOKEN_IMPERSONATE,
                null(),
                SecurityIdentification,
                TokenImpersonation,
                &mut probe.0,
            ),
            "token check",
        )?;
        let admins = Sid::parse("S-1-5-32-544")?;
        let mut member = 1;
        check(
            CheckTokenMembership(probe.0, admins.ptr(), &mut member),
            "token check",
        )?;
        if level > MEDIUM || elevated || member != 0 || !excess(token)?.is_empty() {
            return Err(Fail("token still has administrator rights", level));
        }
        Ok(())
    }
}

/// Run `job` with the rights of `token` on this thread.
pub fn as_user<T>(token: &Owned, job: impl FnOnce() -> T) -> Res<T> {
    // SAFETY: a live token. The thread returns to its own rights below.
    check(
        unsafe { ImpersonateLoggedOnUser(token.0) },
        "acting as the owner",
    )?;
    let result = job();
    // SAFETY: no arguments. Going on as somebody else is not an option.
    if unsafe { RevertToSelf() } == 0 {
        std::process::abort();
    }
    Ok(result)
}

/// The owner's limited token with the profile loaded. The profile is left
/// loaded on purpose: the terminal host outlives this service and keeps using
/// the owner's registry. Windows releases it when it shuts down.
pub fn owner_token(owner: &str) -> Res<Owned> {
    let sid = Sid::parse(owner)?;
    let full = logon(&sid)?;
    let (name, _) = account(&sid)?;
    let mut name = wide(&name);
    // SAFETY: the structure and the name live through the call.
    unsafe {
        let mut profile: PROFILEINFOW = zeroed();
        profile.dwSize = size_of::<PROFILEINFOW>() as u32;
        profile.dwFlags = PROFILE_WITHOUT_DIALOGS;
        profile.lpUserName = name.as_mut_ptr();
        check(LoadUserProfileW(full.0, &mut profile), "profile")?;
        // Windows falls back to an empty profile when the real one is locked.
        // Nothing is configured there, and the owner would later sign in to it.
        let mut kind = 0;
        let known = as_user(&full, || GetProfileType(&mut kind) != 0)?;
        if !known || kind & PT_TEMPORARY != 0 {
            UnloadUserProfile(full.0, profile.hProfile);
            return Err(Fail("profile is not available yet, so its use", kind));
        }
    }
    limited(&full)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    fn own() -> Owned {
        let mut token = Owned(null_mut());
        // SAFETY: a pseudo handle and a writable pointer.
        unsafe {
            let access =
                TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT;
            check(
                OpenProcessToken(GetCurrentProcess(), access, &mut token.0),
                "open",
            )
            .unwrap();
        }
        token
    }

    #[test]
    fn a_limited_token_has_no_administrator_rights_and_belongs_to_the_user() {
        // CI runs elevated, a desk usually not. Both must end up the same.
        let token = limited(&own()).unwrap();
        verify(&token).unwrap();
        // SAFETY: the buffers hold the documented structures.
        unsafe {
            let user = token_info(token.0, TokenUser).unwrap();
            let owner = token_info(token.0, TokenOwner).unwrap();
            let user = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
            let owner = (*owner.as_ptr().cast::<TOKEN_OWNER>()).Owner;
            assert_ne!(EqualSid(user, owner), 0);
        }
    }

    #[test]
    fn the_logon_request_points_into_itself() {
        let data = request("jörg", "PC");
        // SAFETY: `request` built this structure in `data`.
        unsafe {
            let logon = &*data.as_ptr().cast::<MSV1_0_S4U_LOGON>();
            for (text, expected) in [
                (&logon.UserPrincipalName, "jörg"),
                (&logon.DomainName, "PC"),
            ] {
                let units = std::slice::from_raw_parts(text.Buffer, usize::from(text.Length) / 2);
                assert_eq!(String::from_utf16(units).unwrap(), expected);
                let end = text.Buffer.add(units.len()) as usize;
                assert!(end <= data.as_ptr_range().end as usize);
            }
        }
    }
}
