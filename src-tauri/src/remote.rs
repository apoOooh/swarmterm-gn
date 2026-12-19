//! Only the main window may load this installation's remote credentials.
use tauri::Manager;

pub(crate) async fn secret(
    window: tauri::WebviewWindow,
    save: Option<String>,
) -> Result<String, String> {
    if save.as_deref() != Some("") {
        window
            .state::<crate::pty::AppState>()
            .admin_policy
            .check(crate::policy::Lock::RemoteControl)?;
    }
    let dir = window
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?;
    // DPAPI and disk access can block. Keep them off the main WebView thread.
    tauri::async_runtime::spawn_blocking(move || credential(dir, save))
        .await
        .map_err(|e| e.to_string())?
}

fn credential(dir: PathBuf, save: Option<String>) -> Result<String, String> {
    let path = dir.join("remote-control.bin");
    if save.as_deref() == Some("") {
        if path.try_exists().map_err(|e| e.to_string())? {
            std::fs::remove_file(path).map_err(|e| e.to_string())?;
        }
        return Ok(String::new());
    }
    if !cfg!(windows) {
        return Err("Remote control disabled by policy".into());
    }
    if let Some(value) = save {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let tmp = dir.join("remote-control.tmp");
        std::fs::write(&tmp, protect(value.into_bytes(), true)?).map_err(|e| e.to_string())?;
        std::fs::rename(tmp, path).map_err(|e| e.to_string())?;
        return Ok(String::new());
    }
    match std::fs::read(path) {
        Ok(data) => String::from_utf8(protect(data, false)?).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(not(windows))]
fn protect(_: Vec<u8>, _: bool) -> Result<Vec<u8>, String> {
    Err("Windows required".into())
}

#[cfg(windows)]
fn protect(mut bytes: Vec<u8>, seal: bool) -> Result<Vec<u8>, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
    if bytes.is_empty() || bytes.len() > 65536 {
        return Err("Invalid remote credential size".into());
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_mut_ptr(),
    };
    let mut out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // SAFETY: input lives through the call. DPAPI owns the output until LocalFree.
    unsafe {
        let ok = if seal {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 || out.pbData.is_null() {
            return Err("Cannot access Windows remote credentials".into());
        }
        let result = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData.cast());
        Ok(result)
    }
}

#[cfg(all(test, windows))]
#[test]
fn remote_credentials_round_trip() {
    let sealed = protect(b"test credential".to_vec(), true).unwrap();
    assert_ne!(sealed, b"test credential");
    assert_eq!(protect(sealed, false).unwrap(), b"test credential");
}

#[cfg(all(test, windows))]
#[test]
fn remote_credentials_persist_replace_and_remove() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("remote-control.bin");
    let store = |value: Option<&str>| credential(dir.path().to_owned(), value.map(str::to_owned));
    assert_eq!(store(None).unwrap(), "");
    for value in ["fixture one", "fixture two"] {
        store(Some(value)).unwrap();
        assert_ne!(std::fs::read(&path).unwrap(), value.as_bytes());
        assert_eq!(store(None).unwrap(), value);
        assert!(!dir.path().join("remote-control.tmp").exists());
    }
    store(Some("")).unwrap();
    assert!(!path.exists());
    store(Some("")).unwrap();
    assert_eq!(store(None).unwrap(), "");
}

#[cfg(all(test, windows))]
#[test]
fn remote_credentials_fail_closed_on_io_and_invalid_data() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("remote-control.bin");
    let store = |value: Option<&str>| credential(dir.path().to_owned(), value.map(str::to_owned));
    store(Some("previous")).unwrap();
    std::fs::create_dir(dir.path().join("remote-control.tmp")).unwrap();
    assert!(store(Some("replacement")).is_err());
    assert_eq!(store(None).unwrap(), "previous");
    std::fs::write(&path, b"invalid").unwrap();
    assert!(store(None).is_err());
    std::fs::write(&path, protect(vec![0xff], true).unwrap()).unwrap();
    assert!(store(None).is_err());
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(store(Some("")).is_err());
}

use crate::sessions::{
    self,
    thread::{self, Thread},
};
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};

// Single subscribed conversation. Cache only the resolved location, never
// messages. Expire misses as well, since the CLI may create a file later.
struct Location {
    root: PathBuf,
    agent: String,
    session: String,
    path: Option<PathBuf>,
    checked: Instant,
}
static LAST: Mutex<Option<Location>> = Mutex::new(None);

fn locate(root: PathBuf, agent: &str, session: &str) -> Option<PathBuf> {
    let mut slot = LAST.lock().ok()?;
    if let Some(last) = slot.as_ref() {
        let ttl = if last.path.is_some() { 60 } else { 3 };
        if last.root == root
            && last.agent == agent
            && last.session == session
            && last.checked.elapsed() < Duration::from_secs(ttl)
            && last.path.as_ref().is_none_or(|p| p.is_file())
        {
            return last.path.clone();
        }
    }
    let path = match agent {
        "codex" => sessions::codex::find_rollout(&root, session),
        "claude-code" => thread::find_claude(&root, session),
        _ => return None,
    };
    *slot = Some(Location {
        root,
        agent: agent.into(),
        session: session.into(),
        path: path.clone(),
        checked: Instant::now(),
    });
    path
}

fn update(
    path: Option<PathBuf>,
    agent: &str,
    previous: Option<String>,
) -> (String, Option<Thread>) {
    let Some((path, meta)) = path.and_then(|p| p.metadata().ok().map(|m| (p, m))) else {
        return (
            "missing".into(),
            (previous.as_deref() != Some("missing")).then(Thread::default),
        );
    };
    // This cursor stays inside the desktop. It is never sent over the wire.
    let version = format!("{:?}:{}:{:?}", path, meta.len(), meta.modified());
    if previous.as_ref() == Some(&version) {
        return (version, None);
    }
    let parse = if agent == "codex" {
        thread::parse_codex_line
    } else {
        thread::parse_claude_line
    };
    (
        version,
        Some(thread::read_file(&path, parse, thread::TAIL_CAP)),
    )
}

pub(crate) async fn remote_thread_update(
    window: tauri::WebviewWindow,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
    previous: Option<String>,
) -> Result<(String, Option<Thread>), String> {
    window
        .state::<crate::pty::AppState>()
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    if !sessions::is_uuid(&session_id) {
        return Err("Remote thread unavailable".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let base = match account_id {
            Some(id) => Some(PathBuf::from(
                crate::accounts::list(window.app_handle())?
                    .into_iter()
                    .find(|a| a.id == id && a.agent_id == agent_id)
                    .ok_or("Unknown account")?
                    .config_dir,
            )),
            None => None,
        };
        let root = match agent_id.as_str() {
            "claude-code" => base
                .map(|p| p.join("projects"))
                .or_else(sessions::claude_projects_root),
            "codex" => base
                .map(|p| p.join("sessions"))
                .or_else(sessions::codex_sessions_root),
            _ => None,
        };
        Ok(update(
            root.and_then(|p| locate(p, &agent_id, &session_id)),
            &agent_id,
            previous,
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[test]
fn unchanged_transcript_skips_parsing() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
    let (version, first) = update(Some(path.clone()), "codex", None);
    assert!(first.is_some());
    assert!(update(Some(path), "codex", Some(version.clone()))
        .1
        .is_none());
    assert!(!update(None, "codex", Some(version)).1.unwrap().found);
}
