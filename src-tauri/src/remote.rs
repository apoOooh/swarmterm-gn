//! Only the main window may load this installation's remote credentials.
use crate::sessions::{
    self,
    thread::{self, Thread},
};
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::Manager;

/// Live updates and catalog previews must agree on the profile. Decide
/// identity before resolving defaults so a missing account never falls back
/// to the user's home, even when the account store cannot be read.
#[derive(Debug, PartialEq)]
pub(super) enum TranscriptStore {
    DefaultClaude,
    DefaultCodex,
    Profile(PathBuf),
}

impl TranscriptStore {
    pub(super) fn select(
        agent: &str,
        account: Option<&str>,
        list: impl FnOnce() -> Result<Vec<crate::accounts::AgentAccount>, String>,
    ) -> Result<Self, String> {
        let (default, subdir) = match agent {
            "claude-code" => (Self::DefaultClaude, "projects"),
            "codex" => (Self::DefaultCodex, "sessions"),
            _ => return Err("Remote thread unavailable".into()),
        };
        let Some(id) = account else {
            return Ok(default);
        };
        let mut matches = list()?.into_iter().filter(|a| a.id == id);
        let account = matches.next().ok_or("Unknown account")?;
        if matches.next().is_some() || account.agent_id != agent || id.is_empty() {
            return Err("Unknown account".into());
        }
        let base = PathBuf::from(account.config_dir);
        if !base.is_absolute() {
            return Err("Unknown account".into());
        }
        Ok(Self::Profile(base.join(subdir)))
    }

    pub(super) fn root(self) -> Option<PathBuf> {
        match self {
            Self::DefaultClaude => sessions::claude_projects_root(),
            Self::DefaultCodex => sessions::codex_sessions_root(),
            Self::Profile(root) => Some(root),
        }
    }
}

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

fn locate(
    slot: &mut Option<Location>,
    root: PathBuf,
    agent: &str,
    session: &str,
    now: Instant,
) -> Option<PathBuf> {
    if let Some(last) = slot.as_ref() {
        let ttl = if last.path.is_some() { 60 } else { 3 };
        if last.root == root
            && last.agent == agent
            && last.session == session
            && now.saturating_duration_since(last.checked) < Duration::from_secs(ttl)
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
        checked: now,
    });
    path
}

fn update(
    path: Option<PathBuf>,
    agent: &str,
    session: &str,
    previous: Option<String>,
) -> (String, Option<Thread>) {
    let source = path.and_then(|p| {
        // Discovery only supplies a candidate path. Never reopen it between
        // the identity check, the version calculation and the bounded read.
        let file = std::fs::File::open(&p).ok()?;
        let meta = file.metadata().ok()?;
        if !meta.is_file() {
            return None;
        }
        let parse: fn(&str, &mut Vec<thread::ThreadMessage>) = match agent {
            "codex" if sessions::codex::rollout_matches(&file, session) => thread::parse_codex_line,
            "claude-code" => thread::parse_claude_line,
            _ => return None,
        };
        Some((p, file, meta, parse))
    });
    let missing = || {
        (
            "missing".into(),
            (previous.as_deref() != Some("missing")).then(Thread::default),
        )
    };
    let Some((path, file, meta, parse)) = source else {
        return missing();
    };
    // This cursor stays inside the desktop. It is never sent over the wire.
    let version = format!("{:?}:{}:{:?}", path, meta.len(), meta.modified());
    if previous.as_ref() == Some(&version) {
        return (version, None);
    }
    let result = thread::read_open_file(&file, parse, thread::TAIL_CAP);
    // A rename cannot redirect the open handle. Discard an in-place write
    // observed during parsing too, so the next poll reads a fresh snapshot.
    if !file.metadata().is_ok_and(|after| {
        after.len() == meta.len() && after.modified().ok() == meta.modified().ok()
    }) {
        return missing();
    }
    (version, Some(result))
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
        let store = TranscriptStore::select(&agent_id, account_id.as_deref(), || {
            crate::accounts::list(window.app_handle())
        })?;
        let path = store.root().and_then(|root| {
            let mut slot = LAST.lock().ok()?;
            locate(&mut slot, root, &agent_id, &session_id, Instant::now())
        });
        Ok(update(path, &agent_id, &session_id, previous))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    const ID: &str = "018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f";
    const OTHER: &str = "018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e60";

    #[cfg(windows)]
    #[test]
    fn remote_credentials_round_trip() {
        let sealed = protect(b"test credential".to_vec(), true).unwrap();
        assert_ne!(sealed, b"test credential");
        assert_eq!(protect(sealed, false).unwrap(), b"test credential");
    }

    #[cfg(windows)]
    #[test]
    fn remote_credentials_persist_replace_and_remove() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("remote-control.bin");
        let store =
            |value: Option<&str>| credential(dir.path().to_owned(), value.map(str::to_owned));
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

    #[cfg(windows)]
    #[test]
    fn remote_credentials_fail_closed_on_io_and_invalid_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("remote-control.bin");
        let store =
            |value: Option<&str>| credential(dir.path().to_owned(), value.map(str::to_owned));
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

    #[test]
    fn remote_store_defaults_are_agent_specific_and_never_list_accounts() {
        let select = |agent| TranscriptStore::select(agent, None, || panic!("unexpected lookup"));
        assert_eq!(select("codex").unwrap(), TranscriptStore::DefaultCodex);
        assert_eq!(
            select("claude-code").unwrap(),
            TranscriptStore::DefaultClaude
        );
        assert!(select("unsupported").is_err());
    }

    #[test]
    fn remote_store_named_profiles_never_fall_back() {
        let tmp = tempfile::tempdir().unwrap();
        let profile = crate::accounts::AgentAccount {
            id: "one".into(),
            name: "test".into(),
            agent_id: "codex".into(),
            config_dir: tmp.path().to_str().unwrap().into(),
        };
        let select =
            |agent, id| TranscriptStore::select(agent, Some(id), || Ok(vec![profile.clone()]));
        assert_eq!(
            select("codex", "one").unwrap().root(),
            Some(tmp.path().join("sessions"))
        );
        assert!(select("codex", "unknown").is_err());
        assert!(select("claude-code", "one").is_err());
        assert!(select("unsupported", "one").is_err());
        let claude = crate::accounts::AgentAccount {
            agent_id: "claude-code".into(),
            ..profile.clone()
        };
        assert_eq!(
            TranscriptStore::select("claude-code", Some("one"), || Ok(vec![claude.clone()]))
                .unwrap()
                .root(),
            Some(tmp.path().join("projects"))
        );
        assert!(TranscriptStore::select("codex", Some("one"), || {
            Ok(vec![profile.clone(), claude])
        })
        .is_err());
        assert!(TranscriptStore::select("codex", Some("one"), || Err("I/O".into())).is_err());
        let relative = crate::accounts::AgentAccount {
            config_dir: "relative".into(),
            ..profile
        };
        assert!(TranscriptStore::select("codex", Some("one"), || Ok(vec![relative])).is_err());
    }

    fn write_claude(root: &std::path::Path, project: &str, id: &str, text: &str) -> PathBuf {
        let dir = root.join(project);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{id}.jsonl"));
        let prompt = json!({"type":"user","message":{"content":text}});
        fs::write(&path, prompt.to_string()).unwrap();
        path
    }

    #[test]
    fn remote_location_keys_include_root_agent_and_session() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        let first = write_claude(&a, "repo", ID, "first");
        let second = write_claude(&b, "repo", ID, "other account");
        let third = write_claude(&b, "repo", OTHER, "other session");
        let mut slot = None;
        let now = Instant::now();
        let mut find =
            |root: &std::path::Path, agent, id| locate(&mut slot, root.to_owned(), agent, id, now);
        assert_eq!(find(&a, "claude-code", ID), Some(first));
        assert_eq!(find(&b, "claude-code", ID), Some(second));
        assert_eq!(find(&b, "claude-code", OTHER), Some(third));
        assert!(find(&b, "codex", OTHER).is_none());
        assert!(find(&b, "unsupported", OTHER).is_none());
        let file = find(&b, "claude-code", ID);
        assert!(!update(file, "unsupported", ID, None).1.unwrap().found);
        assert!(find(&b, "claude-code", "../outside").is_none());
    }

    #[test]
    fn remote_location_expires_misses_and_invalidates_removed_hits() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut slot = None;
        let start = Instant::now();
        let mut find = |secs| {
            let now = start + Duration::from_secs(secs);
            locate(&mut slot, root.to_owned(), "claude-code", ID, now)
        };
        assert!(find(0).is_none());
        let old = write_claude(root, "first", ID, "old");
        assert!(find(2).is_none());
        assert_eq!(find(3), Some(old.clone()));
        assert_eq!(find(4), Some(old.clone()));
        let (version, result) = update(Some(old.clone()), "claude-code", ID, None);
        assert_eq!(result.unwrap().messages[0].text, "old");
        fs::remove_file(old).unwrap();
        let replacement = write_claude(root, "second", ID, "new");
        assert_eq!(find(5), Some(replacement));
        let (_, result) = update(find(5), "claude-code", ID, Some(version));
        assert_eq!(result.unwrap().messages[0].text, "new");
        assert!(find(65).is_some());
        assert_eq!(slot.unwrap().checked, start + Duration::from_secs(65));
    }

    #[test]
    fn remote_codex_detects_metadata_mismatch_changes_and_removal() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("2026/12/18");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("rollout-first-{ID}.jsonl"));
        let mut slot = None;
        let start = Instant::now();
        let mut find = |secs| {
            let now = start + Duration::from_secs(secs);
            locate(&mut slot, tmp.path().to_owned(), "codex", ID, now)
        };
        let meta = json!({"type":"session_meta","payload":{"id":ID}});
        let prompt = json!({"type":"response_item","payload":{"type":"message","role":"user",
            "content":[{"type":"input_text","text":"question"}]}});
        let answer = json!({"type":"response_item","payload":{"type":"message","role":"assistant",
            "content":[{"type":"output_text","text":"answer"}]}});
        fs::write(&path, meta.to_string().replace(ID, OTHER)).unwrap();
        assert!(find(0).is_none());
        fs::write(&path, format!("{meta}\n{prompt}")).unwrap();
        let (version, result) = update(find(3), "codex", ID, None);
        assert_eq!(result.unwrap().messages[0].text, "question");
        assert!(update(find(4), "codex", ID, Some(version.clone()))
            .1
            .is_none());
        fs::write(&path, format!("{meta}\n{prompt}\n{answer}")).unwrap();
        let (changed, result) = update(find(5), "codex", ID, Some(version));
        let messages = result.unwrap().messages;
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].role, thread::Role::Assistant);
        assert_eq!(messages[1].text, "answer");
        let cached = find(6);
        assert_eq!(cached.as_ref(), Some(&path));
        fs::rename(&path, dir.join("old.jsonl")).unwrap();
        let replacement = format!("{}\n{answer}", meta.to_string().replace(ID, OTHER));
        fs::write(&path, replacement).unwrap();
        let (_, rejected) = update(cached, "codex", ID, Some(changed.clone()));
        assert_eq!(rejected.unwrap(), Thread::default());
        fs::remove_file(&path).unwrap();
        let (missing, result) = update(Some(path), "codex", ID, Some(changed));
        assert!(!result.unwrap().found);
        assert!(update(find(9), "codex", ID, Some(missing)).1.is_none());
        assert!(!update(Some(dir), "codex", ID, None).1.unwrap().found);
    }
}
