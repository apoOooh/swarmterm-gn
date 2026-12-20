//! Only the main window may load this installation's remote credentials.
pub(crate) mod pages;

use crate::{
    remote_catalog::{guard, guard_existing, open_plain},
    sessions,
};
use pages::{Page, Pager, Request};
use std::{
    fs::{File, Metadata},
    io::Seek,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::Manager;

/// Live updates and catalog previews must agree on the profile. Decide
/// identity before resolving defaults so a missing account never falls back
/// to the user's home, even when the account store cannot be read.
#[derive(Debug, PartialEq)]
pub(super) enum TranscriptStore {
    Claude(Option<PathBuf>),
    Codex(Option<PathBuf>),
}

impl TranscriptStore {
    pub(super) fn select(
        agent: &str,
        account: Option<&str>,
        list: impl FnOnce() -> Result<Vec<crate::accounts::AgentAccount>, String>,
    ) -> Result<Self, String> {
        let store: fn(Option<PathBuf>) -> Self = match agent {
            "claude-code" => Self::Claude,
            "codex" => Self::Codex,
            _ => return Err("Remote thread unavailable".into()),
        };
        let Some(id) = account else {
            return Ok(store(None));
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
        Ok(store(Some(base)))
    }

    pub(super) fn root(self) -> Option<PathBuf> {
        // History, titles and the catalog must resolve the same store. Only
        // the app's managed Claude junction may redirect a selected profile.
        match self {
            Self::Claude(None) => {
                sessions::share::remote_root(sessions::claude_projects_root()?, true)
            }
            Self::Claude(Some(base)) => sessions::share::remote_root(base.join("projects"), false),
            Self::Codex(None) => sessions::codex_sessions_root(),
            Self::Codex(Some(base)) => Some(base.join("sessions")),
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

// Unlike the local desktop readers, Remote must not even probe a file
// through a redirected directory. Pin each directory while visiting its
// descendants. Keep the existing layout depths and stop on the first exact
// match without collecting the entire profile or applying Recent's limits.
fn find_in_subdirs(
    dir: &Path,
    depth: usize,
    visit: &impl Fn(&Path) -> Option<PathBuf>,
) -> Option<PathBuf> {
    if depth == 0 {
        return visit(dir);
    }
    std::fs::read_dir(dir).ok()?.flatten().find_map(|entry| {
        let child = entry.path();
        let _guard = open_plain(&child, true)?;
        find_in_subdirs(&child, depth - 1, visit)
    })
}

fn discover(root: &Path, agent: &str, session: &str) -> Option<PathBuf> {
    let _root = guard(root)?;
    let name = format!("{session}.jsonl");
    match agent {
        "claude-code" => find_in_subdirs(root, 1, &|project| {
            let path = project.join(&name);
            open_plain(&path, false)?;
            Some(path)
        }),
        "codex" => {
            let suffix = format!("-{name}");
            find_in_subdirs(root, 3, &|day| {
                std::fs::read_dir(day).ok()?.flatten().find_map(|entry| {
                    let name = entry.file_name();
                    let name = name.to_str()?;
                    if !name.starts_with("rollout-") || !name.ends_with(&suffix) {
                        return None;
                    }
                    let path = entry.path();
                    let file = open_plain(&path, false)?;
                    sessions::codex::rollout_matches(&file, session).then_some(path)
                })
            })
        }
        _ => None,
    }
}

fn locate(
    slot: &mut Option<Location>,
    root: PathBuf,
    agent: &str,
    session: &str,
    now: Instant,
) -> Option<PathBuf> {
    if !sessions::is_uuid(session) {
        return None;
    }
    if let Some(last) = slot.as_ref() {
        let ttl = if last.path.is_some() { 60 } else { 3 };
        if last.root == root
            && last.agent == agent
            && last.session == session
            && now.saturating_duration_since(last.checked) < Duration::from_secs(ttl)
            && last.path.as_ref().is_none_or(|path| {
                path.parent()
                    .and_then(guard)
                    .is_some_and(|_parents| open_plain(path, false).is_some())
            })
        {
            return last.path.clone();
        }
    }
    let path = discover(&root, agent, session);
    *slot = Some(Location {
        root,
        agent: agent.into(),
        session: session.into(),
        path: path.clone(),
        checked: now,
    });
    path
}

pub(crate) type Update = (String, Option<Page>);

fn retry(previous: Option<&str>) -> Result<Update, String> {
    // A watch must retain the last good page and retry from scratch. Explicit
    // page requests get an error, never a successful-looking missing thread.
    if previous.is_some() {
        Ok((String::new(), None))
    } else {
        Err("Remote thread unavailable".into())
    }
}

fn missing(previous: Option<&str>, request: Request<'_>) -> Result<Update, String> {
    if request.before.is_some() {
        return Err("Remote thread unavailable".into());
    }
    Ok((
        "missing".into(),
        (previous != Some("missing")).then(Page::default),
    ))
}

fn snapshot(
    mut file: &File,
    mut meta: Metadata,
    path: &Path,
    agent: &str,
    session: &str,
    previous: Option<&str>,
    request: Request<'_>,
) -> Result<Update, String> {
    let codex = match agent {
        "codex" => true,
        "claude-code" => false,
        _ => return missing(previous, request),
    };
    // A watch can wait for the next poll. The first read and earlier-page
    // requests have no previous version, so repeat once on the same handle,
    // rechecking both the Codex header and the supplied continuation.
    for attempt in 0..2 {
        if codex && !sessions::codex::rollout_matches(file, session) {
            return missing(previous, request);
        }
        let Some(pager) = Pager::new(file, &meta, path, codex, session, None, request) else {
            return retry(previous);
        };
        let version = pager.version(&meta);
        if previous == Some(&version) {
            return Ok((version, None));
        }
        let Some(page) = pager.read() else {
            return retry(previous);
        };
        let Ok(after) = file.metadata() else {
            return retry(previous);
        };
        if after.len() == meta.len() && after.modified().ok() == meta.modified().ok() {
            return Ok((version, Some(page)));
        }
        if previous.is_some() || attempt == 1 || file.rewind().is_err() {
            break;
        }
        meta = after;
    }
    retry(previous)
}

fn update(
    path: Option<PathBuf>,
    agent: &str,
    session: &str,
    previous: Option<&str>,
    request: Request<'_>,
) -> Result<Update, String> {
    let previous = previous.filter(|_| request.before.is_none());
    let Some(path) = path else {
        return missing(previous, request);
    };
    // Discovery supplies a candidate only. Do not reopen it between the
    // identity check, version calculation, cursor check and page read.
    let _parents = match path.parent().and_then(guard_existing) {
        Some(Some(parents)) => parents,
        Some(None) => return missing(previous, request),
        None => return retry(previous),
    };
    let Some(file) = open_plain(&path, false) else {
        return match std::fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => missing(previous, request),
            Ok(meta) if meta.is_dir() => missing(previous, request),
            _ => retry(previous),
        };
    };
    let Ok(meta) = file.metadata() else {
        return retry(previous);
    };
    snapshot(&file, meta, &path, agent, session, previous, request)
}

pub(crate) async fn remote_thread_update(
    window: tauri::WebviewWindow,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
    previous: Option<String>,
    before: Option<String>,
) -> Result<Update, String> {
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
        update(
            path,
            &agent_id,
            &session_id,
            previous.as_deref(),
            Request {
                account: account_id.as_deref(),
                before: before.as_deref(),
            },
        )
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
        assert_eq!(select("codex").unwrap(), TranscriptStore::Codex(None));
        assert_eq!(
            select("claude-code").unwrap(),
            TranscriptStore::Claude(None)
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

    fn latest(
        path: Option<PathBuf>,
        agent: &str,
        session: &str,
        previous: Option<String>,
    ) -> Update {
        update(
            path,
            agent,
            session,
            previous.as_deref(),
            Request::default(),
        )
        .unwrap()
    }

    #[test]
    fn remote_store_rechecks_cached_transcript_parents() {
        let tmp = tempfile::tempdir().unwrap();
        let path = write_claude(tmp.path(), "project", ID, "original");
        let folder = path.parent().unwrap();
        let other = tmp.path().join("different");
        fs::rename(folder, &other).unwrap();
        #[cfg(windows)]
        junction::create(&other, folder).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&other, folder).unwrap();
        assert!(update(Some(path), "claude-code", ID, None, Request::default()).is_err());
    }

    #[test]
    fn remote_pages_reach_the_first_of_1501_messages() {
        let tmp = tempfile::tempdir().unwrap();
        let path = write_claude(tmp.path(), "repo", ID, "first");
        let reply = json!({"type":"assistant","message":{"content":"again"}});
        let first = fs::read_to_string(&path).unwrap();
        fs::write(&path, first + &format!("\n{reply}").repeat(1500)).unwrap();
        let mut keys = std::collections::HashSet::new();
        let mut cursor = None;
        for i in 0..=25 {
            let request = Request {
                before: cursor.as_deref(),
                ..Request::default()
            };
            let (_, page) = update(Some(path.clone()), "claude-code", ID, None, request).unwrap();
            let page = page.unwrap();
            assert!(page.found && !page.truncated);
            assert!(page.messages.iter().all(|m| keys.insert(m.key.clone())));
            if i < 25 {
                assert_eq!(page.messages.len(), 60);
                assert!(page.older.is_some(), "no way back to first message");
            } else {
                assert_eq!(page.messages.len(), 1);
                assert_eq!(page.messages[0].content.text, "first");
                assert!(page.older.is_none());
            }
            cursor = page.older;
        }
        assert_eq!(keys.len(), 1501);
    }

    #[test]
    fn remote_pages_concurrent_append_keeps_the_last_good_watch_page_and_retries() {
        use std::io::Write;
        let tmp = tempfile::tempdir().unwrap();
        let path = write_claude(tmp.path(), "repo", ID, "first");
        let file = File::open(&path).unwrap();
        let meta = file.metadata().unwrap();
        // Pin the length, then deterministically append before the final
        // metadata check. An accidental "missing" here used to flash on phone.
        let row = json!({"type":"assistant","message":{"content":"second"}});
        write!(File::options().append(true).open(&path).unwrap(), "\n{row}").unwrap();
        let (version, result) = snapshot(
            &file,
            meta,
            &path,
            "claude-code",
            ID,
            Some("previous"),
            Request::default(),
        )
        .unwrap();
        assert!(version.is_empty());
        assert_eq!(result, None);
        let (_, fresh) = latest(Some(path), "claude-code", ID, Some(version));
        assert_eq!(fresh.unwrap().messages[1].content.text, "second");
    }

    #[test]
    fn remote_pages_review_append_during_initial_or_older_read_retries() {
        use std::io::Write;
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("rollout.jsonl");
        let header = json!({"type":"session_meta","payload":{"id":ID}});
        let first = json!({"type":"response_item","payload":{"type":"message","role":"user",
            "content":[{"type":"input_text","text":"first"}]}});
        let row = json!({"type":"response_item","payload":{"type":"function_call","name":"call"}});
        for older in [false, true] {
            fs::write(
                &path,
                format!("{header}\n{first}{}", format!("\n{row}").repeat(60)),
            )
            .unwrap();
            let (_, tail) = latest(Some(path.clone()), "codex", ID, None);
            let cursor = tail.unwrap().older.unwrap();
            let request = Request {
                before: older.then_some(cursor.as_str()),
                account: None,
            };
            let file = File::open(&path).unwrap();
            let meta = file.metadata().unwrap();
            // The first pass sees the old length. An explicit read (including
            // an older page) has no last good poll version to fall back to.
            write!(File::options().append(true).open(&path).unwrap(), "\n{row}").unwrap();
            let (version, result) =
                snapshot(&file, meta, &path, "codex", ID, None, request).unwrap();
            let (fresh_version, fresh) =
                update(Some(path.clone()), "codex", ID, None, request).unwrap();
            assert_eq!(version, fresh_version);
            assert_eq!(result, fresh);
            if older {
                assert_eq!(result.unwrap().messages[0].content.text, "first");
            }
        }
    }

    #[test]
    fn remote_location_rejects_redirected_claude_projects_and_codex_dates() {
        for (agent, dir, redirect) in [
            ("claude-code", "project", "project"),
            ("codex", "2026/12/18", "2026"),
            ("codex", "2026/12/18", "2026/12"),
            ("codex", "2026/12/18", "2026/12/18"),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().join("store");
            let path = if agent == "codex" {
                let day = root.join(dir);
                fs::create_dir_all(&day).unwrap();
                let path = day.join(format!("rollout-first-{ID}.jsonl"));
                let meta = json!({"type":"session_meta","payload":{"id":ID}});
                fs::write(&path, meta.to_string()).unwrap();
                path
            } else {
                write_claude(&root, dir, ID, "first")
            };
            let mut slot = None;
            let find = |cache: &mut Option<Location>| {
                locate(cache, root.clone(), agent, ID, Instant::now())
            };
            assert_eq!(find(&mut slot), Some(path));
            let link = root.join(redirect);
            let foreign = tmp.path().join("foreign");
            fs::rename(&link, &foreign).unwrap();
            #[cfg(windows)]
            junction::create(&foreign, &link).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(&foreign, &link).unwrap();
            let cached = find(&mut slot);
            let cold = find(&mut None);
            assert_eq!((cached, cold), (None, None), "followed {redirect}");
        }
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
        assert!(!latest(file, "unsupported", ID, None).1.unwrap().found);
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
        let (version, result) = latest(Some(old.clone()), "claude-code", ID, None);
        assert_eq!(result.unwrap().messages[0].content.text, "old");
        fs::remove_file(old).unwrap();
        let replacement = write_claude(root, "second", ID, "new");
        assert_eq!(find(5), Some(replacement));
        let (_, result) = latest(find(5), "claude-code", ID, Some(version));
        assert_eq!(result.unwrap().messages[0].content.text, "new");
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
        let (version, result) = latest(find(3), "codex", ID, None);
        assert_eq!(result.unwrap().messages[0].content.text, "question");
        assert!(latest(find(4), "codex", ID, Some(version.clone()))
            .1
            .is_none());
        fs::write(&path, format!("{meta}\n{prompt}\n{answer}")).unwrap();
        let (changed, result) = latest(find(5), "codex", ID, Some(version));
        let messages = result.unwrap().messages;
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].content.role, sessions::thread::Role::Assistant);
        assert_eq!(messages[1].content.text, "answer");
        let cached = find(6);
        assert_eq!(cached.as_ref(), Some(&path));
        fs::rename(&path, dir.join("old.jsonl")).unwrap();
        let replacement = format!("{}\n{answer}", meta.to_string().replace(ID, OTHER));
        fs::write(&path, replacement).unwrap();
        let (_, rejected) = latest(cached, "codex", ID, Some(changed.clone()));
        assert_eq!(rejected.unwrap(), Page::default());
        fs::remove_file(&path).unwrap();
        let (missing, result) = latest(Some(path), "codex", ID, Some(changed));
        assert!(!result.unwrap().found);
        assert!(latest(find(9), "codex", ID, Some(missing)).1.is_none());
        assert!(!latest(Some(dir), "codex", ID, None).1.unwrap().found);
    }
}
