//! Discovery of resumable agent-CLI sessions for the composer's "Resume
//! sessions" list. Read-only over stores owned by other programs, and
//! fail-open everywhere: any parse/IO error degrades to "no suggestions",
//! never to an error the renderer must handle (roadmap doctrine: a display-
//! only surface may collapse `error` into `absent`).

pub mod claude;
pub mod codex;
pub mod live;
pub mod opencode;
pub mod qwen;
pub mod share;
pub mod thread;

use serde::Serialize;
use std::io::Read;
use std::path::Path;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedPane {
    pub account_id: Option<String>,
    pub cwd: String,
    pub agent_id: String,
    pub session_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneInspection {
    pub account_available: bool,
    pub directory_available: bool,
    pub session_available: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedInspection {
    pub root_available: bool,
    pub panes: Vec<PaneInspection>,
}

pub async fn inspect_saved(
    cwd: String,
    panes: Vec<SavedPane>,
    accounts: Vec<crate::accounts::AgentAccount>,
) -> Result<SavedInspection, String> {
    if panes.len() > 1024
        || cwd.len() > 32768
        || panes
            .iter()
            .any(|p| p.cwd.len() > 32768 || p.session_id.as_ref().is_some_and(|s| s.len() > 128))
    {
        return Err("Saved workspace is too large".into());
    }
    let mut opencode_matches = std::collections::HashSet::new();
    for pane in &panes {
        if pane.agent_id == "opencode"
            && pane.session_id.as_deref().is_some_and(|s| {
                s.starts_with("ses_") && s[4..].chars().all(|c| c.is_ascii_alphanumeric())
            })
            && Path::new(&pane.cwd).is_dir()
            && opencode::scan(&pane.cwd)
                .await
                .iter()
                .any(|s| Some(&s.session_id) == pane.session_id.as_ref())
        {
            opencode_matches.insert((pane.cwd.clone(), pane.session_id.clone()));
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let root_available = Path::new(&cwd).is_dir();
        let panes = panes
            .into_iter()
            .map(|pane| {
                let directory_available = Path::new(&pane.cwd).is_dir();
                let account = pane.account_id.as_deref().and_then(|id| {
                    accounts
                        .iter()
                        .find(|a| a.id == id && a.agent_id == pane.agent_id)
                });
                let account_available = pane.account_id.is_none()
                    || account.is_some_and(|a| Path::new(&a.config_dir).is_dir());
                let session_available = directory_available
                    && account_available
                    && pane.session_id.as_deref().is_some_and(|id| {
                        if pane.agent_id == "opencode" {
                            return opencode_matches
                                .contains(&(pane.cwd.clone(), pane.session_id.clone()));
                        }
                        if !is_uuid(id) {
                            return false;
                        }
                        match pane.agent_id.as_str() {
                            "claude-code" => account
                                .map(|a| Path::new(&a.config_dir).join("projects"))
                                .or_else(claude_projects_root)
                                .is_some_and(|root| {
                                    root.join(claude::encode_project_dir(&pane.cwd))
                                        .join(format!("{id}.jsonl"))
                                        .is_file()
                                }),
                            "codex" => account
                                .map(|a| Path::new(&a.config_dir).join("sessions"))
                                .or_else(codex_sessions_root)
                                .is_some_and(|root| codex::session_exists(&root, &pane.cwd, id)),
                            "qwen" => qwen_projects_root().is_some_and(|root| {
                                qwen::scan(&root, &pane.cwd)
                                    .iter()
                                    .any(|s| s.session_id == id)
                            }),
                            _ => false,
                        }
                    });
                PaneInspection {
                    account_available,
                    directory_available,
                    session_available,
                }
            })
            .collect();
        SavedInspection {
            root_available,
            panes,
        }
    })
    .await
    .map_err(|_| "Could not inspect saved workspace".into())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub agent_id: String,
    pub session_id: String,
    pub title: String,
    pub cwd: String,
    pub updated_at_ms: u64,
}

/// First 128 KB of a session file, lossily decoded. Session files can be
/// hundreds of MB; the title always lives in the first few lines.
const HEAD_CAP: usize = 128 * 1024;

pub(crate) fn read_head(path: &Path) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut buf = vec![0u8; HEAD_CAP];
    let mut filled = 0;
    // Loop: File::read may return short counts well before EOF.
    loop {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => {
                filled += n;
                if filled == buf.len() {
                    break;
                }
            }
            Err(_) => return None,
        }
    }
    buf.truncate(filled);
    Some(String::from_utf8_lossy(&buf).into_owned())
}

const TITLE_CACHE_PRUNE_AT: usize = 4096;

/// `read_head` + title extraction, memoized per file on (mtime, size). Every
/// discovery opened and parsed the head of every session file again; an
/// unchanged file now costs one metadata call. Entries are a path plus a short
/// title, so the cache stays small even for long histories.
pub(crate) fn cached_head_title(
    path: &Path,
    extract: fn(&str) -> Option<String>,
) -> Option<String> {
    use std::collections::HashMap;
    use std::sync::Mutex;
    type Key = (std::path::PathBuf, usize);
    type Entry = (std::time::SystemTime, u64, Option<String>);
    static CACHE: Mutex<Option<HashMap<Key, Entry>>> = Mutex::new(None);
    let meta = std::fs::metadata(path).ok()?;
    let stamp = (meta.modified().ok()?, meta.len());
    // The extractor is part of the key: one file is only ever read by one
    // agent's scanner, but keying on it keeps the cache obviously correct.
    let key = (path.to_path_buf(), extract as usize);
    if let Some((m, l, title)) = CACHE
        .lock()
        .ok()?
        .get_or_insert_with(HashMap::new)
        .get(&key)
    {
        if (*m, *l) == stamp {
            return title.clone();
        }
    }
    let title = read_head(path).as_deref().and_then(extract);
    if let Ok(mut cache) = CACHE.lock() {
        let cache = cache.get_or_insert_with(HashMap::new);
        // Bound growth from deleted/rotated files: drop entries whose file is
        // gone once the map gets large (rare, and costs one stat per entry).
        if cache.len() >= TITLE_CACHE_PRUNE_AT {
            cache.retain(|(p, _), _| p.exists());
            // Still mostly live: start over rather than re-stat it all on
            // every later miss.
            if cache.len() >= TITLE_CACHE_PRUNE_AT * 3 / 4 {
                cache.clear();
            }
        }
        cache.insert(key, (stamp.0, stamp.1, title.clone()));
    }
    title
}

pub(crate) fn mtime_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Normalize a raw prompt/title for one-line display. Rejects synthetic
/// entries (command wrappers, env-context blocks — they start with `<`).
pub(crate) fn clean_title(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('<') {
        return None;
    }
    let collapsed: String = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(collapsed.chars().take(80).collect())
}

/// Strict hyphenated-UUID shape — the session file stem for claude and qwen.
pub(crate) fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.chars().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// `$CLAUDE_CONFIG_DIR` else `<home>/.claude`, then `projects/`.
pub(crate) fn claude_projects_root() -> Option<std::path::PathBuf> {
    let base = std::env::var("CLAUDE_CONFIG_DIR")
        .ok()
        .map(std::path::PathBuf::from)
        .or_else(|| home_dir().map(|h| h.join(".claude")))?;
    Some(base.join("projects"))
}

/// `$QWEN_HOME` else `<home>/.qwen`, then `projects/`. Blank env treated as
/// unset — the same rule as `mcp::config::resolve_qwen_settings_path`, so
/// the two qwen features never read different roots from one variable.
fn qwen_projects_root() -> Option<std::path::PathBuf> {
    let base = std::env::var("QWEN_HOME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| home_dir().map(|h| h.join(".qwen")))?;
    Some(base.join("projects"))
}

/// `$CODEX_HOME` else `<home>/.codex`, then `sessions/`.
pub(crate) fn codex_sessions_root() -> Option<std::path::PathBuf> {
    let base = std::env::var("CODEX_HOME")
        .ok()
        .map(std::path::PathBuf::from)
        .or_else(|| home_dir().map(|h| h.join(".codex")))?;
    Some(base.join("sessions"))
}

/// HOME on unix, USERPROFILE on Windows — same convention as `agents.rs`.
pub(crate) fn home_dir() -> Option<std::path::PathBuf> {
    #[cfg(windows)]
    let var = "USERPROFILE";
    #[cfg(not(windows))]
    let var = "HOME";
    std::env::var(var).ok().map(std::path::PathBuf::from)
}

/// Everything resumable for `folder`, all three stores, fail-open each.
/// File scans run on a blocking thread (they touch possibly-cold disk);
/// the OpenCode subprocess is already async.
pub async fn list_all(
    folder: String,
    accounts: Vec<crate::accounts::AgentAccount>,
    account_id: Option<String>,
) -> Vec<SessionEntry> {
    let include_opencode = account_id.is_none();
    let scan_folder = folder.clone();
    let files = tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        if account_id.is_none() {
            if let Some(root) = claude_projects_root() {
                out.extend(claude::scan(&root, &scan_folder));
            }
            if let Some(root) = codex_sessions_root() {
                out.extend(codex::scan(&root, &scan_folder));
            }
            if let Some(root) = qwen_projects_root() {
                out.extend(qwen::scan(&root, &scan_folder));
            }
        }
        for account in accounts {
            if account_id.as_deref().is_some_and(|id| id != account.id) {
                continue;
            }
            let mut entries = match account.agent_id.as_str() {
                "claude-code" => claude::scan(
                    &Path::new(&account.config_dir).join("projects"),
                    &scan_folder,
                ),
                "codex" => codex::scan(
                    &Path::new(&account.config_dir).join("sessions"),
                    &scan_folder,
                ),
                _ => vec![],
            };
            for entry in &mut entries {
                entry.account_id = Some(account.id.clone());
            }
            out.extend(entries);
        }
        out
    });
    let mut entries = files.await.unwrap_or_default();
    entries = dedup_newest(entries);
    if include_opencode {
        entries.extend(opencode::scan(&folder).await);
    }
    entries
}

/// Share mode and transfers put one session in several stores; list it once,
/// under the store whose copy was written last. After a move to another
/// subscription that is the copy the user carried on with, not the stale
/// source.
fn dedup_newest(entries: Vec<SessionEntry>) -> Vec<SessionEntry> {
    let mut index: std::collections::HashMap<(String, String), usize> =
        std::collections::HashMap::new();
    let mut out: Vec<SessionEntry> = Vec::new();
    for entry in entries {
        let key = (entry.agent_id.clone(), entry.session_id.clone());
        match index.get(&key) {
            Some(&i) => {
                if entry.updated_at_ms > out[i].updated_at_ms {
                    out[i] = entry;
                }
            }
            None => {
                index.insert(key, out.len());
                out.push(entry);
            }
        }
    }
    out
}

/// One session's conversation for the read-only thread view. The store root
/// follows the pane's account profile (`account_id`), the default profile
/// otherwise; an unknown profile id finds nothing rather than falling back.
pub async fn read_thread(
    agent_id: String,
    session_id: String,
    accounts: Vec<crate::accounts::AgentAccount>,
    account_id: Option<String>,
) -> thread::Thread {
    tauri::async_runtime::spawn_blocking(move || {
        let base = match &account_id {
            Some(id) => match accounts
                .iter()
                .find(|a| &a.id == id && a.agent_id == agent_id)
            {
                Some(a) => Some(std::path::PathBuf::from(&a.config_dir)),
                None => return thread::Thread::default(),
            },
            None => None,
        };
        match agent_id.as_str() {
            "claude-code" => base
                .map(|b| b.join("projects"))
                .or_else(claude_projects_root)
                .map(|root| thread::read_claude(&root, &session_id))
                .unwrap_or_default(),
            "codex" => base
                .map(|b| b.join("sessions"))
                .or_else(codex_sessions_root)
                .map(|root| thread::read_codex(&root, &session_id))
                .unwrap_or_default(),
            _ => thread::Thread::default(),
        }
    })
    .await
    .unwrap_or_default()
}

#[cfg(test)]
mod account_tests {
    use super::*;

    #[test]
    fn duplicate_sessions_list_once_under_the_newest_copy() {
        let entry = |account: Option<&str>, id: &str, at: u64| SessionEntry {
            account_id: account.map(Into::into),
            agent_id: "claude-code".into(),
            session_id: id.into(),
            title: "t".into(),
            cwd: "C:/w".into(),
            updated_at_ms: at,
        };
        let out = dedup_newest(vec![
            entry(None, "a", 1),
            entry(None, "b", 5),
            entry(Some("p2"), "a", 9),
            entry(Some("p2"), "b", 2),
        ]);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].account_id.as_deref(), Some("p2"));
        assert_eq!(out[1].account_id, None);
    }

    #[test]
    fn exact_session_inspection_is_bound_to_its_account_profile() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("project");
        std::fs::create_dir(&folder).unwrap();
        let folder = folder.to_string_lossy().into_owned();
        let session_id = uuid::Uuid::new_v4().to_string();
        let accounts: Vec<_> = (0..2)
            .map(|index| {
                let dir = root.path().join(format!("account-{index}"));
                std::fs::create_dir(&dir).unwrap();
                crate::accounts::AgentAccount {
                    id: uuid::Uuid::new_v4().to_string(),
                    agent_id: "claude-code".into(),
                    name: format!("Account {index}"),
                    config_dir: dir.to_string_lossy().into_owned(),
                }
            })
            .collect();
        let project = Path::new(&accounts[0].config_dir)
            .join("projects")
            .join(claude::encode_project_dir(&folder));
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join(format!("{session_id}.jsonl")), "{}").unwrap();
        let panes = accounts
            .iter()
            .map(|account| SavedPane {
                cwd: folder.clone(),
                agent_id: "claude-code".into(),
                account_id: Some(account.id.clone()),
                session_id: Some(session_id.clone()),
            })
            .chain(std::iter::once(SavedPane {
                cwd: folder.clone(),
                agent_id: "claude-code".into(),
                account_id: Some(uuid::Uuid::new_v4().to_string()),
                session_id: Some(session_id.clone()),
            }))
            .collect();
        let result =
            tauri::async_runtime::block_on(inspect_saved(folder, panes, accounts)).unwrap();
        assert!(result.panes[0].account_available && result.panes[0].session_available);
        assert!(result.panes[1].account_available && !result.panes[1].session_available);
        assert!(!result.panes[2].account_available && !result.panes[2].session_available);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn first_line(head: &str) -> Option<String> {
        head.lines().next().map(str::to_owned)
    }

    #[test]
    fn cached_head_title_reuses_until_the_file_changes() {
        let dir =
            std::env::temp_dir().join(format!("swarmterm-title-cache-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        std::fs::write(&path, "one\n").unwrap();
        assert_eq!(cached_head_title(&path, first_line).as_deref(), Some("one"));
        // Size changes invalidate even within the same mtime tick.
        std::fs::write(&path, "second\n").unwrap();
        assert_eq!(
            cached_head_title(&path, first_line).as_deref(),
            Some("second")
        );
        assert_eq!(
            cached_head_title(&path, first_line).as_deref(),
            Some("second")
        );
        std::fs::remove_file(&path).unwrap();
        assert_eq!(cached_head_title(&path, first_line), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
