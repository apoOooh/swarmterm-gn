//! Only the main window may load this installation's remote credentials.
pub(crate) mod agents;
pub(crate) mod model;
pub(crate) mod pages;

use crate::{
    remote_catalog::{guard, guard_existing, open_plain, try_open_plain},
    sessions,
};
use pages::{Page, Pager, Request, ToolDetail};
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
    webview: tauri::Webview,
    save: Option<String>,
) -> Result<String, String> {
    if save.as_deref() != Some("") {
        webview
            .state::<crate::pty::AppState>()
            .admin_policy
            .check(crate::policy::Lock::RemoteControl)?;
    }
    let dir = webview
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?;
    // DPAPI and disk access can block. Keep them off the main WebView thread.
    tauri::async_runtime::spawn_blocking(move || credential(dir, save))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn credential(dir: PathBuf, save: Option<String>) -> Result<String, String> {
    if let Some(value) = save {
        // The copy for the time before sign-in must never outlive a pairing.
        #[cfg(windows)]
        crate::remote_boot::follow(&dir, &value, || store(&dir, &value))?;
        #[cfg(not(windows))]
        store(&dir, &value)?;
        return Ok(String::new());
    }
    let own = stored(&dir);
    #[cfg(windows)]
    if own.as_deref().is_ok_and(str::is_empty) || own.is_err() {
        if let Some(pairing) = crate::remote_boot::pairing(&dir) {
            return Ok(pairing);
        }
    }
    own
}

fn store(dir: &Path, value: &str) -> Result<(), String> {
    let path = dir.join("remote-control.bin");
    if value.is_empty() {
        if path.try_exists().map_err(|e| e.to_string())? {
            std::fs::remove_file(path).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    if !cfg!(windows) {
        return Err("Remote control disabled by policy".into());
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join("remote-control.tmp");
    let sealed = protect(value.as_bytes().to_vec(), true)?;
    // On disk before the rename: a power cut must not leave an empty pairing.
    std::fs::File::create(&tmp)
        .and_then(|mut file| {
            std::io::Write::write_all(&mut file, &sealed)?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(tmp, path))
        .map_err(|e| e.to_string())
}

/// What `remote-control.bin` holds, empty without one.
pub(crate) fn stored(dir: &Path) -> Result<String, String> {
    match std::fs::read(dir.join("remote-control.bin")) {
        Ok(data) => String::from_utf8(protect(data, false)?).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(not(windows))]
pub(crate) fn protect(_: Vec<u8>, _: bool) -> Result<Vec<u8>, String> {
    Err("Windows required".into())
}

#[cfg(windows)]
pub(crate) fn protect(bytes: Vec<u8>, seal: bool) -> Result<Vec<u8>, String> {
    dpapi(bytes, seal, 0)
}

/// Opens in every logon on this PC. The file's access list has to keep other
/// users out.
#[cfg(windows)]
pub(crate) fn protect_for_this_pc(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Security::Cryptography::CRYPTPROTECT_LOCAL_MACHINE;
    dpapi(bytes, true, CRYPTPROTECT_LOCAL_MACHINE)
}

#[cfg(windows)]
pub(crate) const MAX_SEALED: usize = 65536 + 4096;

#[cfg(windows)]
fn dpapi(mut bytes: Vec<u8>, seal: bool, scope: u32) -> Result<Vec<u8>, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
    // A sealed DPAPI blob includes provider metadata and padding.
    let limit = if seal { 65536 } else { MAX_SEALED };
    if bytes.is_empty() || bytes.len() > limit {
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
                CRYPTPROTECT_UI_FORBIDDEN | scope,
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
    blocked: &std::cell::Cell<bool>,
    visit: &mut impl FnMut(&Path) -> Option<PathBuf>,
) -> Option<PathBuf> {
    if depth == 0 {
        return visit(dir);
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        blocked.set(true);
        return None;
    };
    entries.flatten().find_map(|entry| {
        let child = entry.path();
        if entry.file_type().is_ok_and(|t| t.is_file()) {
            return None;
        }
        let _guard = probe(&child, true, blocked)?;
        find_in_subdirs(&child, depth - 1, blocked, visit)
    })
}

// Something that exists but may not be used cannot confirm a miss.
fn probe(path: &Path, directory: bool, blocked: &std::cell::Cell<bool>) -> Option<File> {
    let file = open_plain(path, directory);
    if file.is_none()
        && !matches!(std::fs::symlink_metadata(path), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    {
        blocked.set(true);
    }
    file
}

/// Nothing found is only certain while no candidate was blocked.
type Lookup = std::io::Result<Option<PathBuf>>;

fn blocked() -> std::io::Error {
    std::io::ErrorKind::PermissionDenied.into()
}

fn discover(root: &Path, agent: &str, session: &str) -> Lookup {
    let Some(_root) = guard_existing(root).ok_or_else(blocked)? else {
        return Ok(None);
    };
    // Keep searching for a verified match. A readable but unrelated file
    // cannot turn a locked candidate into a confirmed miss.
    let unavailable = std::cell::Cell::new(false);
    let name = format!("{session}.jsonl");
    let path = match agent {
        "claude-code" => find_in_subdirs(root, 1, &unavailable, &mut |project| {
            let path = project.join(&name);
            probe(&path, false, &unavailable)?;
            Some(path)
        }),
        "codex" => {
            let suffix = format!("-{name}");
            find_in_subdirs(root, 3, &unavailable, &mut |day| {
                let Ok(entries) = std::fs::read_dir(day) else {
                    unavailable.set(true);
                    return None;
                };
                entries.flatten().find_map(|entry| {
                    let name = entry.file_name();
                    let name = name.to_str()?;
                    if !name.starts_with("rollout-") || !name.ends_with(&suffix) {
                        return None;
                    }
                    let path = entry.path();
                    let file = probe(&path, false, &unavailable)?;
                    sessions::codex::rollout_matches(&file, session).then_some(path)
                })
            })
        }
        _ => None,
    };
    if path.is_none() && unavailable.get() {
        return Err(blocked());
    }
    Ok(path)
}

fn locate(
    slot: &mut Option<Location>,
    root: PathBuf,
    agent: &str,
    session: &str,
    now: Instant,
) -> Lookup {
    if !sessions::is_uuid(session) {
        return Ok(None);
    }
    if let Some(last) = slot.as_ref() {
        let ttl = if last.path.is_some() { 60 } else { 3 };
        if last.root == root
            && last.agent == agent
            && last.session == session
            && now.saturating_duration_since(last.checked) < Duration::from_secs(ttl)
        {
            let Some(path) = &last.path else {
                return Ok(None);
            };
            if let Some(_parents) = path.parent().and_then(guard) {
                if try_open_plain(path, false)?.is_some() {
                    return Ok(Some(path.clone()));
                }
            }
        }
    }
    let path = discover(&root, agent, session)?;
    *slot = Some(Location {
        root,
        agent: agent.into(),
        session: session.into(),
        path: path.clone(),
        checked: now,
    });
    Ok(path)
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
    unread("missing", false, previous, request)
}

/// Before the first message there is no transcript. That is not a failure.
fn absent(previous: Option<&str>, request: Request<'_>) -> Result<Update, String> {
    unread("absent", true, previous, request)
}

fn unread(
    version: &str,
    absent: bool,
    previous: Option<&str>,
    request: Request<'_>,
) -> Result<Update, String> {
    if request.continues() {
        return Err("Remote thread unavailable".into());
    }
    let page = || Page {
        absent,
        ..Page::default()
    };
    Ok((version.into(), (previous != Some(version)).then(page)))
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
    location: Lookup,
    agent: &str,
    session: &str,
    previous: Option<&str>,
    request: Request<'_>,
) -> Result<Update, String> {
    // An empty version is the one-shot retry signal, never a successful
    // version. If that retry also fails, surface the failure to the watch.
    let previous = previous.filter(|value| request.before.is_none() && !value.is_empty());
    let path = match location {
        Ok(Some(path)) => path,
        Ok(None) => return absent(previous, request),
        Err(_) => return retry(previous),
    };
    // Discovery supplies a candidate only. Do not reopen it between the
    // identity check, version calculation, cursor check and page read.
    let _parents = match path.parent().and_then(guard_existing) {
        Some(Some(parents)) => parents,
        Some(None) => return missing(previous, request),
        None => return retry(previous),
    };
    let file = match try_open_plain(&path, false) {
        Ok(Some(file)) => file,
        Ok(None) => return missing(previous, request),
        Err(_) => return retry(previous),
    };
    let Ok(meta) = file.metadata() else {
        return retry(previous);
    };
    snapshot(&file, meta, &path, agent, session, previous, request)
}

pub(crate) async fn remote_thread_update(
    webview: tauri::Webview,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
    previous: Option<String>,
    before: Option<String>,
) -> Result<Update, String> {
    webview
        .state::<crate::pty::AppState>()
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    if !sessions::is_uuid(&session_id) {
        return Err("Remote thread unavailable".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let path = transcript(&webview, &agent_id, &session_id, account_id.as_deref())?;
        update(
            path,
            &agent_id,
            &session_id,
            previous.as_deref(),
            Request {
                account: account_id.as_deref(),
                before: before.as_deref(),
                detail: None,
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

fn transcript(
    webview: &tauri::Webview,
    agent: &str,
    session: &str,
    account: Option<&str>,
) -> Result<Lookup, String> {
    let store = TranscriptStore::select(agent, account, || {
        crate::accounts::list(webview.app_handle())
    })?;
    let Some(root) = store.root() else {
        return Ok(Err(blocked()));
    };
    let mut slot = LAST.lock().map_err(|_| "Remote thread unavailable")?;
    Ok(locate(&mut slot, root, agent, session, Instant::now()))
}

/// One tool row, from the same guarded file as the page that listed it.
fn tool_detail(
    path: &Path,
    agent: &str,
    session: &str,
    request: Request<'_>,
) -> Option<ToolDetail> {
    let codex = match agent {
        "codex" => true,
        "claude-code" => false,
        _ => return None,
    };
    let _parents = guard(path.parent()?)?;
    let file = open_plain(path, false)?;
    if codex && !sessions::codex::rollout_matches(&file, session) {
        return None;
    }
    let meta = file.metadata().ok()?;
    Pager::new(&file, &meta, path, codex, session, None, request)?.detail(request.detail?)
}

pub(crate) async fn remote_tool_detail(
    webview: tauri::Webview,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
    detail: String,
) -> Result<ToolDetail, String> {
    webview
        .state::<crate::pty::AppState>()
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    tauri::async_runtime::spawn_blocking(move || {
        let account = account_id.as_deref();
        let request = Request {
            account,
            before: None,
            detail: Some(&detail),
        };
        transcript(&webview, &agent_id, &session_id, account)?
            .ok()
            .flatten()
            .and_then(|path| tool_detail(&path, &agent_id, &session_id, request))
            .ok_or_else(|| "Remote tool details unavailable".to_owned())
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
            Ok(path),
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
        assert!(update(Ok(Some(path)), "claude-code", ID, None, Request::default()).is_err());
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
            let (_, page) =
                update(Ok(Some(path.clone())), "claude-code", ID, None, request).unwrap();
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
                ..Request::default()
            };
            let file = File::open(&path).unwrap();
            let meta = file.metadata().unwrap();
            // The first pass sees the old length. An explicit read (including
            // an older page) has no last good poll version to fall back to.
            write!(File::options().append(true).open(&path).unwrap(), "\n{row}").unwrap();
            let (version, result) =
                snapshot(&file, meta, &path, "codex", ID, None, request).unwrap();
            let (fresh_version, fresh) =
                update(Ok(Some(path.clone())), "codex", ID, None, request).unwrap();
            assert_eq!(version, fresh_version);
            assert_eq!(result, fresh);
            if older {
                assert_eq!(result.unwrap().messages[0].content.text, "first");
            }
        }
    }

    #[test]
    #[cfg(windows)]
    fn remote_location_locked_transcripts_retry_without_caching_a_miss() {
        use std::os::windows::fs::OpenOptionsExt;
        for agent in ["claude-code", "codex"] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path();
            let path = if agent == "codex" {
                let dir = root.join("2026/12/18");
                fs::create_dir_all(&dir).unwrap();
                let path = dir.join(format!("rollout-match-{ID}.jsonl"));
                let header = json!({"type":"session_meta","payload":{"id":ID}});
                let prompt = json!({"type":"response_item","payload":{"type":"message","role":"user",
                    "content":[{"type":"input_text","text":"Hello"}]}});
                fs::write(&path, format!("{header}\n{prompt}")).unwrap();
                // A readable same-suffix file with a different header cannot
                // prove that the locked transcript is missing.
                for name in ["aaa", "zzz"] {
                    fs::write(
                        dir.join(format!("rollout-{name}-{ID}.jsonl")),
                        header.to_string().replace(ID, OTHER),
                    )
                    .unwrap();
                }
                path
            } else {
                write_claude(root, "unrelated", OTHER, "other");
                write_claude(root, "project", ID, "Hello")
            };
            // Hold the clock fixed. Recovery cannot rely on a miss expiring.
            let now = Instant::now();
            let read = |cache: &mut Option<Location>, previous: Option<&str>| {
                let path = locate(cache, root.to_owned(), agent, ID, now);
                update(path, agent, ID, previous, Request::default())
            };
            for warm in [false, true] {
                let mut cache = None;
                if warm {
                    assert!(read(&mut cache, None).unwrap().1.unwrap().found);
                }
                let lock = File::options()
                    .read(true)
                    .share_mode(0)
                    .open(&path)
                    .unwrap();
                // Also cover a writer winning the race after discovery.
                let raced = update(
                    Ok(Some(path.clone())),
                    agent,
                    ID,
                    Some("last good"),
                    Request::default(),
                );
                assert_eq!(raced.unwrap(), (String::new(), None));
                let (version, result) = read(&mut cache, Some("last good")).unwrap();
                assert!(
                    version.is_empty() && result.is_none(),
                    "{agent}, warm={warm}"
                );
                assert!(read(&mut cache, Some(&version)).is_err());
                assert!(read(&mut cache, None).is_err());
                assert!(cache.as_ref().is_none_or(|entry| entry.path.is_some()));
                drop(lock);
                let (_, recovered) = read(&mut cache, Some(&version)).unwrap();
                assert_eq!(recovered.unwrap().messages[0].content.text, "Hello");
            }
            if agent == "codex" {
                let other = path.with_file_name(format!("rollout-aaa-{ID}.jsonl"));
                let _lock = File::options()
                    .read(true)
                    .share_mode(0)
                    .open(other)
                    .unwrap();
                assert!(read(&mut None, None).unwrap().1.unwrap().found);
            }
            fs::remove_file(path).unwrap();
            let mut cache = None;
            let (version, missing) = read(&mut cache, Some("last good")).unwrap();
            assert_eq!(version, "absent");
            assert!(!missing.unwrap().found);
            assert!(cache.unwrap().path.is_none());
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
            assert_eq!(find(&mut slot).unwrap(), Some(path));
            let link = root.join(redirect);
            let foreign = tmp.path().join("foreign");
            fs::rename(&link, &foreign).unwrap();
            #[cfg(windows)]
            junction::create(&foreign, &link).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(&foreign, &link).unwrap();
            // Not followed, and not taken for a conversation without messages.
            assert!(find(&mut slot).is_err(), "followed {redirect}");
            assert!(find(&mut None).is_err(), "followed {redirect}");
        }
    }

    #[test]
    fn remote_thread_reports_a_transcript_that_is_not_written_yet() {
        let tmp = tempfile::tempdir().unwrap();
        for (root, agent) in [
            (tmp.path().join("no-profile-yet"), "claude-code"),
            (tmp.path().to_owned(), "claude-code"),
            (tmp.path().to_owned(), "codex"),
        ] {
            write_claude(tmp.path(), "repo", OTHER, "another session");
            let find = || locate(&mut None, root.clone(), agent, ID, Instant::now());
            let (version, page) = update(find(), agent, ID, None, Request::default()).unwrap();
            let page = page.unwrap();
            assert!(page.absent && !page.found);
            let again = update(find(), agent, ID, Some(&version), Request::default()).unwrap();
            assert!(again.1.is_none());
        }
        // A file that belongs to another session is there, so say nothing.
        let path = tmp.path().join("rollout.jsonl");
        fs::write(&path, "{}").unwrap();
        let (_, page) = latest(Some(path), "codex", ID, None);
        assert!(!page.unwrap().absent);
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
        let mut find = |root: &std::path::Path, agent, id| {
            locate(&mut slot, root.to_owned(), agent, id, now).unwrap()
        };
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
            locate(&mut slot, root.to_owned(), "claude-code", ID, now).unwrap()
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
            locate(&mut slot, tmp.path().to_owned(), "codex", ID, now).unwrap()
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
        // A later search confirms that no transcript exists at all.
        let (absent, result) = latest(find(9), "codex", ID, Some(missing));
        assert!(result.unwrap().absent);
        assert!(latest(find(12), "codex", ID, Some(absent)).1.is_none());
        assert!(!latest(Some(dir), "codex", ID, None).1.unwrap().found);
    }

    #[test]
    fn remote_tool_details_require_the_same_agent_session_and_account() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("rollout.jsonl");
        let meta = json!({"type":"session_meta","payload":{"id":ID}});
        let call = json!({"type":"response_item","payload":{"type":"function_call","name":"shell",
            "call_id":"call_1","arguments":"{\"command\":\"ls\"}"}});
        fs::write(&path, format!("{meta}\n{call}\n")).unwrap();
        let location = || Ok(Some(path.clone()));
        let (_, page) = update(location(), "codex", ID, None, Request::default()).unwrap();
        let page = serde_json::to_value(page.unwrap()).unwrap();
        let handle = page["messages"][0]["activity"]["detail"].as_str().unwrap();
        let read = |agent, session, account| {
            let request = Request {
                account,
                before: None,
                detail: Some(handle),
            };
            tool_detail(&path, agent, session, request)
        };
        assert!(read("codex", ID, None).is_some());
        assert!(read("codex", OTHER, None).is_none());
        assert!(read("codex", ID, Some("other")).is_none());
        assert!(read("claude-code", ID, None).is_none());
        assert!(read("terminal", ID, None).is_none());
        assert!(tool_detail(&path, "codex", ID, Request::default()).is_none());
    }
}
