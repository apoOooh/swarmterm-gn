//! `remote-boot.bin`: what the worker needs before sign-in, and nothing else
//! gives it. A logon without a password cannot open the owner's secrets
//! (user-scope DPAPI), so this one file is sealed for this PC and readable
//! only for its owner and Windows. It holds the pairing and the sessions to
//! reopen, never a command, an executable or an account login.
//!
//! The pairing in `remote-control.bin` stays the original. A removed pairing
//! leaves the copy first, a new one enters it last: after a crash in between
//! the copy is missing or outdated, and the gateway refuses an outdated one.
use super::{checked, configured_now, Saved};
use crate::remote;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

pub(super) const FILE: &str = "remote-boot.bin";
pub(super) const LIMIT: usize = 65536;
const VERSION: u32 = 2;

/// Only what a worker can connect with. A device without its secret waits
/// for a phone.
#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
pub(super) struct Device {
    pub id: String,
    pub token: String,
    pub secret: String,
}
impl Device {
    fn parse(text: &str) -> Option<Self> {
        let device: Self = serde_json::from_str(text).ok()?;
        device.valid().then_some(device)
    }
    fn valid(&self) -> bool {
        [&self.id, &self.token, &self.secret].iter().all(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
    }
}

#[derive(Deserialize)]
pub(super) struct Copy {
    v: u32,
    pub device: Device,
    /// Checked row by row: a damaged list must not cost the connection.
    #[serde(default)]
    pub panes: Value,
    #[serde(default)]
    pub skipped: usize,
}
#[derive(Serialize)]
struct Stored<'a, T> {
    v: u32,
    device: &'a Device,
    panes: &'a [T],
    skipped: usize,
}

/// Both files change under one lock.
fn lock() -> Result<MutexGuard<'static, ()>, String> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().map_err(|_| "Pairing storage busy".into())
}

pub(super) fn read(dir: &Path) -> Result<Copy, String> {
    let sealed = fs::read(dir.join(FILE)).map_err(|_| "No pairing copy")?;
    let bytes = remote::protect(sealed, false)?;
    let copy: Copy = serde_json::from_slice(&bytes).map_err(|_| "Invalid pairing copy")?;
    if copy.v != VERSION || !copy.device.valid() {
        return Err("Invalid pairing copy".into());
    }
    Ok(copy)
}

fn remove(dir: &Path) -> io::Result<()> {
    match fs::remove_file(dir.join(FILE)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// A new file that inherits nothing from its folder. An existing one would
/// keep its own access list, so it must not exist.
fn create_private(path: &Path) -> io::Result<File> {
    use std::os::windows::{ffi::OsStrExt, io::FromRawHandle};
    use windows_sys::Win32::Foundation::{GENERIC_WRITE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{CreateFileW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL};
    let access =
        swarmterm_host::security::CurrentUserOnly::and_system().map_err(io::Error::other)?;
    let name: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: a NUL-terminated name and a descriptor that outlives the call.
    // The checked handle gets exactly one owner.
    unsafe {
        let file = CreateFileW(
            name.as_ptr(),
            GENERIC_WRITE,
            0,
            access.attributes().cast(),
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        );
        if file == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(File::from_raw_handle(file.cast()))
    }
}

/// In one step: after a power cut there is the old copy or the new one.
fn write(dir: &Path, device: &Device, panes: &[Saved], skipped: usize) -> Result<(), String> {
    // Keep the pairing and the current launch modes even when the new list
    // overflows. Reserve room for the largest possible skipped count.
    fn encode<T: Serialize>(device: &Device, rows: &[T], count: usize) -> Result<Vec<u8>, String> {
        serde_json::to_vec(&Stored {
            v: VERSION,
            device,
            panes: rows,
            skipped: count,
        })
        .map_err(|_| "Invalid saved panes".into())
    }
    let mut data = encode(device, panes, skipped)?;
    if data.len() > LIMIT {
        let mut left =
            LIMIT - encode(device, &panes[..0], skipped.saturating_add(panes.len()))?.len();
        let mut kept = Vec::new();
        for row in panes {
            let cost = serde_json::to_vec(row)
                .map_err(|_| "Invalid saved pane")?
                .len()
                + usize::from(!kept.is_empty());
            if cost <= left {
                kept.push(row);
                left -= cost;
            }
        }
        data = encode(
            device,
            &kept,
            skipped.saturating_add(panes.len() - kept.len()),
        )?;
    }
    let sealed = remote::protect_for_this_pc(data)?;
    if sealed.len() > remote::MAX_SEALED {
        return Err("Sealed snapshot too large".into());
    }
    let tmp = dir.join("remote-boot.tmp");
    let _ = fs::remove_file(&tmp);
    create_private(&tmp)
        .and_then(|mut file| {
            file.write_all(&sealed)?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&tmp, dir.join(FILE)))
        .map_err(|_| "Cannot save boot snapshot".into())
}

/// Store a changed pairing with `save` and let the copy follow. `value` is
/// empty when the pairing was removed.
pub(crate) fn follow(
    dir: &Path,
    value: &str,
    save: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let _guard = lock()?;
    let device = Device::parse(value);
    if device.is_none() {
        remove(dir).map_err(|_| "Cannot remove the pairing copy")?;
    }
    save()?;
    if let (Some(device), true) = (device, configured_now(dir)) {
        // The same owner's list, so it stays with a new phone. The pairing
        // itself is stored: a copy that fails is repeated with the next list.
        let (panes, skipped) = kept(dir);
        let _ = write(dir, &device, &panes, skipped);
    }
    Ok(())
}
fn kept(dir: &Path) -> (Vec<Saved>, usize) {
    let Ok(copy) = read(dir) else {
        return Default::default();
    };
    let (panes, invalid) = checked(copy.panes).unwrap_or_default();
    (panes, copy.skipped.saturating_add(invalid))
}

/// The pairing for a desktop whose own file is lost or damaged. Removing a
/// pairing removes the copy first, so one that exists was never given up.
pub(crate) fn pairing(dir: &Path) -> Option<String> {
    serde_json::to_string(&read(dir).ok()?.device).ok()
}

/// The desktop's current list. It also repairs a copy that is outdated.
pub(crate) fn save_if_allowed(dir: &Path, raw: Value, permitted: bool) -> Result<(), String> {
    if !configured_now(dir) {
        return Ok(());
    }
    let _guard = lock()?;
    if !permitted {
        remove(dir).map_err(|_| "Cannot remove the pairing copy")?;
        return Err("Remote control disabled".into());
    }
    let device = Device::parse(&remote::stored(dir).unwrap_or_default());
    let device = device.or_else(|| read(dir).ok().map(|copy| copy.device));
    let device = device.ok_or("Pair Remote first")?;
    let (panes, skipped) = checked(raw)?;
    write(dir, &device, &panes, skipped)
}

#[cfg(test)]
mod tests {
    use super::super::tests::pane;
    use super::super::CONFIG;
    use super::*;
    use serde_json::json;

    fn device(c: &str) -> String {
        json!({"id": c.repeat(64), "token": c.repeat(64), "secret": c.repeat(64)}).to_string()
    }
    fn pair(dir: &Path, value: &str) {
        remote::credential(dir.to_owned(), Some(value.into())).unwrap();
    }
    fn ready() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join(CONFIG), "{}").unwrap();
        pair(d.path(), &device("a"));
        d
    }

    #[test]
    fn the_copy_exists_only_after_opt_in_and_follows_the_pairing() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        pair(dir, &device("a"));
        save_if_allowed(dir, json!([pane()]), true).unwrap();
        assert!(!dir.join(FILE).exists());
        fs::write(dir.join(CONFIG), "{}").unwrap();
        save_if_allowed(dir, json!([pane(), pane()]), true).unwrap();
        let copy = read(dir).unwrap();
        assert_eq!(copy.device.id, "a".repeat(64));
        assert_eq!((copy.panes.as_array().unwrap().len(), copy.skipped), (1, 1));
        // A new phone sees the same sessions as the desktop does.
        pair(dir, &device("b"));
        let copy = read(dir).unwrap();
        assert_eq!(copy.device.id, "b".repeat(64));
        assert_eq!((copy.panes.as_array().unwrap().len(), copy.skipped), (1, 1));
        // Revoked: the device stays registered, without a secret.
        let waiting = json!({"id": "b".repeat(64), "token": "b".repeat(64)}).to_string();
        pair(dir, &waiting);
        assert!(!dir.join(FILE).exists());
        assert_eq!(
            save_if_allowed(dir, json!([pane()]), true),
            Err("Pair Remote first".into())
        );
        pair(dir, &device("c"));
        assert_eq!(read(dir).unwrap().panes, json!([]));
        pair(dir, "");
        assert!(!dir.join(FILE).exists());
        assert_eq!(remote::credential(dir.to_owned(), None).unwrap(), "");
    }

    #[test]
    fn malformed_input_is_rejected_but_oversize_rows_never_leave_stale_modes() {
        let d = ready();
        let dir = d.path();
        save_if_allowed(dir, json!([pane()]), true).unwrap();
        let before = fs::read(dir.join(FILE)).unwrap();
        assert!(save_if_allowed(dir, json!("text"), true).is_err());
        let mut long = pane();
        long["cwd"] = format!("C:\\{}", "x".repeat(LIMIT)).into();
        assert_eq!(fs::read(dir.join(FILE)).unwrap(), before);
        save_if_allowed(dir, json!([long]), true).unwrap();
        let copy = read(dir).unwrap();
        assert_eq!(copy.panes, json!([]));
        assert_eq!(copy.skipped, 1);
        save_if_allowed(dir, json!([]), true).unwrap();
        assert_eq!(read(dir).unwrap().panes, json!([]));
        assert!(save_if_allowed(dir, json!([]), false).is_err());
        assert!(!dir.join(FILE).exists());
    }

    #[test]
    fn a_full_plaintext_snapshot_survives_sealing_and_reopening() {
        let d = ready();
        let dir = d.path();
        let mut item = pane();
        item["cwd"] = json!("C:\\");
        let (mut panes, _) = checked(json!([item])).unwrap();
        save_if_allowed(dir, json!([]), true).unwrap();
        let device = read(dir).unwrap().device;
        let size = serde_json::to_vec(&Stored {
            v: VERSION,
            device: &device,
            panes: &panes,
            skipped: 0,
        })
        .unwrap()
        .len();
        panes[0]
            .cwd
            .as_mut_os_string()
            .push("x".repeat(LIMIT - size));
        write(dir, &device, &panes, 0).unwrap();
        let copy = read(dir).unwrap();
        assert_eq!(copy.device, device);
        assert_eq!(copy.panes.as_array().unwrap().len(), 1);
        assert_eq!(copy.skipped, 0);
    }

    #[test]
    fn a_lost_or_damaged_pairing_is_taken_from_the_copy() {
        let d = ready();
        let dir = d.path();
        save_if_allowed(dir, json!([pane()]), true).unwrap();
        let original = dir.join("remote-control.bin");
        fs::write(&original, "damaged").unwrap();
        for _ in 0..2 {
            let found = remote::credential(dir.to_owned(), None).unwrap();
            assert_eq!(Device::parse(&found).unwrap().id, "a".repeat(64));
            fs::remove_file(&original).unwrap_or_default();
        }
        // The list still reaches the worker.
        save_if_allowed(dir, json!([]), true).unwrap();
        assert_eq!(read(dir).unwrap().device.id, "a".repeat(64));
    }

    #[test]
    fn nobody_but_the_owner_and_windows_can_read_the_copy() {
        use windows_sys::Win32::Security::Authorization::*;
        use windows_sys::Win32::Security::DACL_SECURITY_INFORMATION;
        let d = ready();
        let dir = d.path();
        // A leftover that everybody may read must not pass its rights on.
        fs::write(dir.join("remote-boot.tmp"), "").unwrap();
        save_if_allowed(dir, json!([]), true).unwrap();
        let name: Vec<u16> = dir
            .join(FILE)
            .to_str()
            .unwrap()
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let sid = swarmterm_host::security::current_user_sid().unwrap();
        // Windows renders some SIDs as aliases (LA for the built-in
        // administrator). Canonicalize both DACLs with the same API.
        let expected: Vec<u16> = format!("D:P(A;;FA;;;{sid})(A;;FA;;;SY)")
            .encode_utf16()
            .chain(Some(0))
            .collect();
        // SAFETY: both inputs are NUL-terminated. Windows allocates the
        // descriptors and rendered strings, each freed after its last use.
        unsafe {
            use windows_sys::Win32::Foundation::LocalFree;
            let (mut sd, mut wanted) = (std::ptr::null_mut(), std::ptr::null_mut());
            let code = GetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut sd,
            );
            assert_eq!(code, 0);
            assert_ne!(
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    expected.as_ptr(),
                    SDDL_REVISION_1,
                    &mut wanted,
                    std::ptr::null_mut()
                ),
                0
            );
            let render = |descriptor| {
                let mut out = std::ptr::null_mut();
                assert_ne!(
                    ConvertSecurityDescriptorToStringSecurityDescriptorW(
                        descriptor,
                        SDDL_REVISION_1,
                        DACL_SECURITY_INFORMATION,
                        &mut out,
                        std::ptr::null_mut(),
                    ),
                    0
                );
                let len = (0..).take_while(|n| *out.add(*n) != 0).count();
                let text = String::from_utf16_lossy(std::slice::from_raw_parts(out, len));
                LocalFree(out.cast());
                text
            };
            let actual = render(sd);
            let expected = render(wanted);
            LocalFree(sd);
            LocalFree(wanted);
            assert_eq!(actual, expected);
        }
    }
}
