//! Explicit, file-only desktop catalog. Never take a path or session ID from
//! the phone. The renderer resolves its connection-local handles before IPC.
use crate::{
    remote::pages::{Page, Pager, Request, ToolDetail, MAX_TIMESTAMP},
    remote_titles::{codex_index, first_prompt, observe_claude_title, ClaudeTitles},
    sessions::{self, thread},
};
use serde::Serialize;
use sha2::{Digest, Sha256};
pub(crate) mod picker;
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
};
use tauri::Manager;

const FILE_LIMIT: u64 = 32 * 1024 * 1024;
// As much as the pager reads per record. A pasted image alone passes 1 MiB.
const LINE_LIMIT: u64 = 8 * 1024 * 1024;
const WALK_LIMIT: usize = 32_768;
// Rollouts of every folder share one store. Checking whether one belongs
// here reads a single record, so look past the others, but not forever.
const CANDIDATES: usize = 512;
const SESSIONS: usize = 64;
const ROWS: usize = 20;
const UNAVAILABLE: &str = "Recent sessions unavailable";

#[derive(Serialize)]
#[serde(untagged)]
pub enum Response {
    List(Listing),
    Preview(Page),
    Tool(ToolDetail),
}

/// Says what the list leaves out. An empty list must not look like proof
/// that this folder has no sessions.
#[derive(Default, Serialize)]
pub struct Listing {
    sessions: Vec<Recent>,
    /// Sessions of this folder that could not be verified. The renderer
    /// drops the ones that are open and tells the phone only how many remain.
    omitted: Vec<String>,
    /// A limit was reached, or a file could not be assigned to any folder.
    partial: bool,
}

/// Why a file is not in the list.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Skip {
    /// Another folder's file, a subagent's or a session without a prompt.
    Unrelated,
    /// A session of this folder that failed a check.
    Unverified,
    /// Nobody can say, for lack of access or budget.
    Unknown,
    Oversized,
}

/// Bytes left to read in one scan.
struct Budget {
    file: u64,
    sessions: u64,
    /// Records read only to learn whether a file belongs to the folder.
    probes: u64,
}

struct Verified {
    title: String,
    view: Response,
    owner: Option<String>,
    version: String,
    history_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recent {
    session_id: String,
    title: String,
    updated_at_ms: u64,
}

#[allow(clippy::too_many_arguments)]
pub async fn query(
    webview: tauri::Webview,
    folder: String,
    agent: String,
    account: Option<String>,
    session: Option<String>,
    before: Option<String>,
    detail: Option<String>,
    revision: Option<String>,
) -> Result<Response, String> {
    webview
        .state::<crate::pty::AppState>()
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(revision) = revision {
            let accounts = crate::accounts::list(webview.app_handle()).ok()?;
            return picker::check(
                &accounts,
                &folder,
                &agent,
                session.as_deref()?,
                Request {
                    account: account.as_deref(),
                    before: before.as_deref(),
                    detail: detail.as_deref(),
                },
                picker::Proof::Preview(&revision),
                true,
            );
        }
        let root = crate::remote::TranscriptStore::select(&agent, account.as_deref(), || {
            crate::accounts::list(webview.app_handle())
        })
        .ok()?
        .root()?;
        scan(
            &root,
            &folder,
            agent == "codex",
            session.as_deref(),
            Request {
                account: account.as_deref(),
                before: before.as_deref(),
                detail: detail.as_deref(),
            },
        )
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| UNAVAILABLE.to_owned())
}

// On Windows hold every ancestor open without delete sharing, so a checked
// directory cannot be replaced by a junction while traversing its children.
pub(crate) fn open_plain(path: &Path, directory: bool) -> Option<File> {
    try_open_plain(path, directory).ok().flatten()
}

// Most readers can omit unavailable files. A live watch must distinguish
// absence from a sharing violation without weakening any link checks.
pub(crate) fn try_open_plain(path: &Path, directory: bool) -> std::io::Result<Option<File>> {
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        };
        options
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
    }
    let before = match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    if before.is_symlink() {
        return Ok(None);
    }
    let file = options.open(path)?;
    let meta = file.metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Ok(None);
        }
    }
    let plain = if directory {
        meta.is_dir()
    } else {
        meta.is_file()
    };
    Ok(plain.then_some(file))
}

pub(crate) fn guard(path: &Path) -> Option<Vec<File>> {
    guard_existing(path)?
}

// A missing directory is normal before the first session. Check each
// ancestor before probing its child so a junction cannot redirect the probe.
pub(crate) fn guard_existing(path: &Path) -> Option<Option<Vec<File>>> {
    use std::path::Component;
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_)))
    {
        return None;
    }
    let ancestors: Vec<_> = path.ancestors().take(128).collect();
    if ancestors.len() == 128 {
        return None;
    }
    let mut handles = Vec::new();
    for dir in ancestors.into_iter().rev() {
        match fs::symlink_metadata(dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(None),
            Err(_) => return None,
            Ok(_) => handles.push(open_plain(dir, true)?),
        }
    }
    Some(Some(handles))
}

pub(crate) type Candidates = HashMap<String, Option<(u64, PathBuf)>>;

// Complete the bounded filename walk before accepting any ID. A duplicate
// rollout (even under another date) must not select a different resume target.
pub(crate) fn walk(dir: &Path, depth: usize, left: &mut usize, out: &mut Candidates) -> Option<()> {
    let _guard = open_plain(dir, true)?;
    for item in fs::read_dir(dir).ok()? {
        *left = left.checked_sub(1)?;
        let item = item.ok()?;
        let path = item.path();
        let name = item.file_name();
        let name = name.to_str()?;
        if depth > 0 {
            let width = if depth == 3 { 4 } else { 2 };
            if name.len() == width && name.bytes().all(|b| b.is_ascii_digit()) {
                walk(&path, depth - 1, left, out)?;
            }
            continue;
        }
        let Some(stem) = name.strip_suffix(".jsonl") else {
            continue;
        };
        let id = if stem.starts_with("rollout-") {
            let Some(id) = stem.get(stem.len().saturating_sub(36)..) else {
                continue;
            };
            id
        } else {
            stem
        };
        if !sessions::is_uuid(id) {
            continue;
        }
        let meta = fs::symlink_metadata(&path).ok()?;
        let time = meta
            .modified()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?;
        out.entry(id.to_ascii_lowercase())
            .and_modify(|slot| *slot = None)
            .or_insert(Some((time.as_millis() as u64, path)));
    }
    Some(())
}

fn scan(
    root: &Path,
    folder: &str,
    codex: bool,
    wanted: Option<&str>,
    request: Request<'_>,
) -> Option<Response> {
    if wanted.is_some_and(|id| !sessions::is_uuid(id)) || (wanted.is_none() && request.continues())
    {
        return None;
    }
    let _workspace = guard(Path::new(folder))?;
    let dir = if codex {
        root.to_owned()
    } else {
        root.join(sessions::claude::encode_project_dir(folder))
    };
    let Some(_profile) = guard_existing(&dir)? else {
        return unavailable(wanted, request, Listing::default());
    };
    let mut paths = Candidates::new();
    walk(
        &dir,
        if codex { 3 } else { 0 },
        &mut WALK_LIMIT.clone(),
        &mut paths,
    )?;
    let mut list = Listing::default();
    let mut candidates: Vec<_> = paths
        .into_iter()
        .filter_map(|(id, entry)| {
            // Two files claim this ID. Neither may be opened or resumed.
            list.partial |= entry.is_none();
            let (time, path) = entry?;
            let stem = path.file_stem()?.to_str()?;
            let valid = if codex {
                stem.starts_with("rollout-") && stem.ends_with(&format!("-{id}"))
            } else {
                stem == id
            };
            (valid && wanted.is_none_or(|s| s == id)).then_some((time, id, path))
        })
        .collect();
    candidates.sort_unstable_by(|a, b| b.cmp(a));
    // The index is display metadata only. It cannot admit a rollout, bypass
    // transcript verification or change which file a continuation reads.
    let mut names = (codex && wanted.is_none()).then(|| codex_index(root));
    let mut budget = Budget {
        file: FILE_LIMIT,
        sessions: 2 * FILE_LIMIT,
        probes: 2 * FILE_LIMIT,
    };
    let mut checked = 0;
    for (index, (updated_at_ms, session_id, path)) in candidates.into_iter().enumerate() {
        if index == CANDIDATES || checked == SESSIONS || list.sessions.len() == ROWS {
            list.partial = true;
            break;
        }
        let mut skip = Skip::Unrelated;
        let verified = verify(
            &path,
            &session_id,
            folder,
            codex,
            &mut budget,
            wanted.map(|_| request),
            &mut skip,
        );
        checked += usize::from(verified.is_some() || skip == Skip::Unverified);
        let Some(Verified { title, view, .. }) = verified else {
            match skip {
                Skip::Unrelated => {}
                Skip::Unverified | Skip::Oversized => list.omitted.push(session_id),
                Skip::Unknown => list.partial = true,
            }
            continue;
        };
        if wanted.is_some() {
            return Some(view);
        }
        let title = names
            .as_mut()
            .and_then(|index| index.remove(&session_id))
            .unwrap_or(title);
        list.sessions.push(Recent {
            session_id,
            title,
            updated_at_ms,
        });
    }
    unavailable(wanted, request, list)
}

fn unavailable(wanted: Option<&str>, request: Request<'_>, list: Listing) -> Option<Response> {
    match (wanted, request.continues()) {
        (None, _) => Some(Response::List(list)),
        (Some(_), false) => Some(Response::Preview(Page::default())),
        (Some(_), true) => None,
    }
}

#[cfg(windows)]
fn directory_id(path: &Path) -> Option<(u32, u32, u32)> {
    crate::remote::pages::file_id(guard(path)?.last()?)
}

pub(crate) fn same_folder(
    value: &serde_json::Value,
    folder: &str,
    alias: &mut Option<String>,
) -> bool {
    let Some(s) = value.as_str() else {
        return false;
    };
    if Path::new(s) == Path::new(folder) || alias.as_deref() == Some(s) {
        return true;
    }
    // Case-sensitive directories can coexist on Windows. Accept at most one
    // spelling variation per transcript, after comparing actual directory IDs.
    #[cfg(windows)]
    if alias.is_none()
        && s.replace('/', "\\")
            .eq_ignore_ascii_case(&folder.replace('/', "\\"))
    {
        if let Some(id) = directory_id(Path::new(folder)) {
            if directory_id(Path::new(s)) == Some(id) {
                *alias = Some(s.to_owned());
                return true;
            }
        }
    }
    false
}

/// An agent can change into a subfolder during a session. Compare the exact
/// spelling of the verified folder: another case can be another directory.
fn in_folder(
    value: &serde_json::Value,
    folder: &str,
    alias: &mut Option<String>,
    last_child: &mut Option<String>,
) -> bool {
    use std::path::{Component, MAIN_SEPARATOR};
    if same_folder(value, folder, alias) {
        return true;
    }
    let plain = |s: &str| {
        if cfg!(windows) {
            s.replace('/', "\\")
        } else {
            s.to_owned()
        }
    };
    let Some(path) = value.as_str().map(plain) else {
        return false;
    };
    if last_child.as_ref() == Some(&path) {
        return true;
    }
    let valid = !Path::new(&path)
        .components()
        .any(|c| matches!(c, Component::ParentDir))
        && [Some(folder), alias.as_deref()]
            .into_iter()
            .flatten()
            .any(|base| {
                path.strip_prefix(plain(base).trim_end_matches(MAIN_SEPARATOR))
                    .is_some_and(|rest| rest.starts_with(MAIN_SEPARATOR))
            })
        && guard_existing(Path::new(&path)).is_some();
    if valid {
        *last_child = Some(path);
    }
    valid
}

// Verify and render the same open file. Full validation deliberately excludes
// oversized or mixed-scope transcripts instead of trusting an unchecked middle.
// Without a result, "skip" holds the reason.
fn verify(
    path: &Path,
    id: &str,
    folder: &str,
    codex: bool,
    budget: &mut Budget,
    request: Option<Request<'_>>,
    skip: &mut Skip,
) -> Option<Verified> {
    // Claude files sit in the folder's own directory. A rollout that cannot
    // be opened could be any folder's.
    *skip = if codex {
        Skip::Unknown
    } else {
        Skip::Unverified
    };
    let _parents = guard(path.parent()?)?;
    let file = open_plain(path, false)?;
    let meta = file.metadata().ok()?;
    let len = meta.len();
    let pager = |request| Pager::new(&file, &meta, path, codex, id, Some(folder), request);
    let mut preview = match request {
        Some(request) if request.detail.is_none() => Some(pager(request)?.preview()),
        _ => None,
    };
    let mut digest = Sha256::new();
    let mut owner = None;
    let mut pending_root = false;
    let mut admitted = false;
    // Only a file known to belong to this folder counts as a session of it.
    let admit = |sessions: &mut u64, skip: &mut Skip| {
        *skip = Skip::Unverified;
        if len > budget.file {
            *skip = Skip::Oversized;
            return None;
        }
        let Some(left) = sessions.checked_sub(len) else {
            *skip = Skip::Unknown;
            return None;
        };
        *sessions = left;
        Some(true)
    };
    let mut reader = BufReader::new((&file).take(len.min(budget.file)));
    let mut line = String::new();
    let mut alias = None;
    let mut last_child = None;
    let mut title = None;
    let mut renamed = ClaudeTitles::default();
    let mut offset = 0;
    for index in 0..100_000 {
        line.clear();
        let size = reader
            .by_ref()
            .take(LINE_LIMIT + 1)
            .read_line(&mut line)
            .ok()?;
        if size == 0 {
            if !admitted {
                if offset == 0 {
                    *skip = Skip::Unrelated;
                }
                return None;
            }
            // A tool row is read only after the whole file passed the checks.
            let result = match (preview, request.and_then(|r| r.detail)) {
                (Some(preview), _) => Response::Preview(preview.finish()?),
                (None, Some(handle)) => Response::Tool(pager(request?)?.detail(handle)?),
                (None, None) => Response::Preview(Page::default()),
            };
            let after = file.metadata().ok()?;
            if offset != len
                || len != after.len()
                || meta.modified().ok()? != after.modified().ok()?
            {
                return None;
            }
            // Still require a valid prompt even if the file has a title.
            // A session without one was never used and is no omission.
            if title.is_none() {
                *skip = Skip::Unrelated;
            }
            return Some(Verified {
                title: renamed.resolve().unwrap_or(title?),
                view: result,
                owner,
                version: picker::file_version(&file, path)?,
                history_id: format!("{:x}", digest.finalize()),
            });
        }
        if !admitted {
            let Some(left) = budget.probes.checked_sub(size as u64) else {
                *skip = Skip::Unknown;
                return None;
            };
            budget.probes = left;
        }
        if size as u64 > LINE_LIMIT {
            *skip = Skip::Oversized;
            return None;
        }
        digest.update(line.as_bytes());
        let v: serde_json::Value = serde_json::from_str(&line).ok()?;
        if v["timestamp"]
            .as_str()
            .is_some_and(|s| s.len() > MAX_TIMESTAMP)
        {
            return None;
        }
        let kind = v["type"].as_str()?;
        if codex {
            let p = &v["payload"];
            if index == 0 {
                if kind != "session_meta" || p["id"] != id {
                    return None;
                }
                if !same_folder(&p["cwd"], folder, &mut alias)
                    || !matches!(p["source"].as_str(), Some("cli" | "vscode"))
                {
                    *skip = Skip::Unrelated;
                    return None;
                }
                admitted = admit(&mut budget.sessions, skip)?;
            } else if kind == "session_meta"
                || p.get("cwd")
                    .is_some_and(|cwd| !in_folder(cwd, folder, &mut alias, &mut last_child))
            {
                return None;
            }
        } else {
            let turn =
                matches!(kind, "user" | "assistant") || thread::queued_human_prompt(&v).is_some();
            if turn && v["isSidechain"] == true {
                *skip = Skip::Unrelated;
                return None;
            }
            if v.get("sessionId").map_or(turn, |s| s != id) {
                return None;
            }
            match v.get("cwd") {
                // A leading tool or system record can name a child. In
                // that case require a later real turn in the exact root.
                Some(cwd) if !admitted => {
                    if same_folder(cwd, folder, &mut alias) {
                        if !pending_root || (turn && v["isMeta"] != true) {
                            admitted = admit(&mut budget.sessions, skip)?;
                        }
                    } else if in_folder(cwd, folder, &mut alias, &mut last_child) {
                        pending_root = true;
                    } else {
                        if !pending_root {
                            *skip = Skip::Unrelated;
                        }
                        return None;
                    }
                }
                Some(cwd) if !in_folder(cwd, folder, &mut alias, &mut last_child) => return None,
                None if turn => return None,
                _ => {}
            }
            if request.is_none() {
                observe_claude_title(&v, id, &mut renamed);
            }
            picker::observe_owner(&v, id, &mut owner);
        }
        if title.is_none() {
            title = thread::messages(&v, codex, usize::MAX)
                .filter(|(_, m)| m.role == thread::Role::User)
                .find_map(|(_, m)| first_prompt(&m.text));
        }
        if let Some(preview) = &mut preview {
            let record = line.trim_end_matches(['\r', '\n']).as_bytes();
            preview.record(&v, offset + record.len() as u64, record)?;
        }
        offset += size as u64;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f";

    fn claude(folder: &str) -> String {
        json!({"type":"user","sessionId":ID,"cwd":folder,"message":{"content":"Hello"}}).to_string()
    }

    fn found(root: &Path, folder: &str, codex: bool) -> bool {
        matches!(scan(root, folder, codex, Some(ID), Request::default()), Some(Response::Preview(t)) if t.found)
    }

    fn listed_titles(root: &Path, folder: &str, codex: bool) -> Vec<String> {
        let Some(Response::List(list)) = scan(root, folder, codex, None, Request::default()) else {
            panic!("expected a catalog")
        };
        list.sessions.into_iter().map(|row| row.title).collect()
    }

    #[test]
    fn remote_catalog_names_skip_synthetic_prompts_until_the_first_question() {
        for codex in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().join("store");
            let folder = tmp.path().to_str().unwrap();
            let (path, mut data) = if codex {
                let path = root
                    .join("2026/12/18")
                    .join(format!("rollout-first-{ID}.jsonl"));
                let meta =
                    json!({"type":"session_meta","payload":{"id":ID,"cwd":folder,"source":"cli"}});
                (path, format!("{meta}\n"))
            } else {
                let path = root
                    .join(sessions::claude::encode_project_dir(folder))
                    .join(format!("{ID}.jsonl"));
                (path, String::new())
            };
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            for text in [
                "# AGENTS.md instructions for the repository",
                "# Context from my IDE setup: editor contents",
                "[Request interrupted by user]",
                "Review navigation",
            ] {
                let prompt = if codex {
                    json!({"type":"response_item","payload":{"type":"message","role":"user",
                        "content":[{"type":"input_text","text":text}]}})
                } else {
                    json!({"type":"user","sessionId":ID,"cwd":folder,"message":{"content":text}})
                };
                data.push_str(&format!("{prompt}\n"));
                fs::write(&path, &data).unwrap();
                let titles = listed_titles(&root, folder, codex);
                if text == "Review navigation" {
                    assert_eq!(titles, [text]);
                    assert!(found(&root, folder, codex));
                } else {
                    assert!(titles.is_empty(), "unexpected title {titles:?}");
                    assert!(!found(&root, folder, codex));
                }
            }
        }
    }

    #[test]
    fn remote_catalog_names_codex_uses_only_the_verified_rollouts_own_index() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().to_str().unwrap();
        let root = tmp.path().join("first/sessions");
        let other = tmp.path().join("second/sessions");
        let meta = json!({"type":"session_meta","payload":{"id":ID,"cwd":folder,"source":"cli"}});
        let prompt = json!({"type":"response_item","payload":{"type":"message","role":"user",
            "content":[{"type":"input_text","text":"Hello"}]}});
        let body = format!("{meta}\n{prompt}");
        let relative = format!("2026/12/18/rollout-first-{ID}.jsonl");
        let path = root.join(&relative);
        for profile in [&root, &other] {
            let file = profile.join(&relative);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, &body).unwrap();
        }
        let row = |name| json!({"id":ID, "thread_name":name});
        fs::write(
            root.parent().unwrap().join("session_index.jsonl"),
            format!("{}\n{}", row("Previous"), row("Updated")),
        )
        .unwrap();
        assert_eq!(listed_titles(&root, folder, true), ["Updated"]);
        assert_eq!(listed_titles(&other, folder, true), ["Hello"]);
        let conflict = json!({"type":"turn_context","payload":{"cwd":tmp.path().parent()}});
        for bad in [
            meta.to_string(),
            format!("{body}\n{conflict}"),
            body.replace(ID, "other"),
        ] {
            fs::write(&path, bad).unwrap();
            assert!(listed_titles(&root, folder, true).is_empty());
        }
        fs::write(&path, &body).unwrap();
        fs::copy(
            &path,
            path.with_file_name(format!("rollout-copy-{ID}.jsonl")),
        )
        .unwrap();
        assert!(listed_titles(&root, folder, true).is_empty());
    }

    #[test]
    fn remote_catalog_names_claude_requires_a_fully_verified_main_conversation() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let folder = root.to_str().unwrap();
        let dir = root.join(sessions::claude::encode_project_dir(folder));
        fs::create_dir(&dir).unwrap();
        let path = dir.join(format!("{ID}.jsonl"));
        let ai = json!({"type":"ai-title","aiTitle":"Automatic","sessionId":ID});
        let manual = json!({"type":"custom-title","customTitle":"Selected","sessionId":ID});
        let nested =
            json!({"type":"custom-title","customTitle":"Nested","sessionId":ID,"isSidechain":true});
        let prompt = claude(folder);
        fs::write(&path, format!("{prompt}\n{ai}")).unwrap();
        assert_eq!(listed_titles(root, folder, false), ["Automatic"]);
        let renamed = format!("{prompt}\n{manual}\n{ai}\n{nested}");
        fs::write(&path, &renamed).unwrap();
        assert_eq!(listed_titles(root, folder, false), ["Selected"]);
        for bad in [
            manual.to_string(),
            format!("{renamed}\n{}", claude("another folder")),
            format!("{renamed}\n{}", manual.to_string().replace(ID, "wrong")),
        ] {
            fs::write(&path, bad).unwrap();
            assert!(listed_titles(root, folder, false).is_empty());
            assert!(!found(root, folder, false));
        }
    }

    #[test]
    fn remote_catalog_matches_renderer_contract() {
        let list = Response::List(Listing {
            sessions: vec![Recent {
                session_id: ID.into(),
                title: "Hello".into(),
                updated_at_ms: 42,
            }],
            omitted: vec![ID.into()],
            partial: true,
        });
        assert_eq!(
            serde_json::to_value(list).unwrap(),
            json!({"sessions": [{"sessionId": ID, "title": "Hello", "updatedAtMs": 42}],
                "omitted": [ID], "partial": true})
        );
        let preview = Response::Preview(Page {
            found: true,
            absent: false,
            truncated: false,
            older: Some("cursor".into()),
            messages: vec![crate::remote::pages::Message {
                codex_image: false,
                key: "key".into(),
                activity: None,
                content: thread::ThreadMessage {
                    role: thread::Role::User,
                    text: "Hello".into(),
                    at: None,
                },
            }],
        });
        assert_eq!(
            serde_json::to_value(preview).unwrap(),
            json!({"found": true, "truncated": false, "older":"cursor", "messages": [{"key":"key","role":"user","text":"Hello"}]})
        );
    }

    #[test]
    fn remote_catalog_claude_revalidates_collisions_and_membership() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cwd = root.join("a-b");
        fs::create_dir(&cwd).unwrap();
        let folder = cwd.to_str().unwrap();
        let dir = root.join(sessions::claude::encode_project_dir(folder));
        fs::create_dir(&dir).unwrap();
        let path = dir.join(format!("{ID}.jsonl"));
        fs::write(&path, claude(folder)).unwrap();
        let Some(Response::List(Listing { sessions: rows, .. })) =
            scan(root, folder, false, None, Request::default())
        else {
            panic!()
        };
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "Hello");
        assert!(found(root, folder, false));
        let other = root.join("a_b");
        let collision = claude(other.to_str().unwrap());
        for bad in [
            format!("{}\n{collision}", claude(folder)),
            collision,
            claude(folder).replace(ID, "other"),
            r#"{"type":"user","message":{"content":"Hello"}}"#.to_owned(),
        ] {
            fs::write(&path, bad).unwrap();
            assert!(!found(root, folder, false));
        }
        assert!(scan(root, folder, false, Some("../x"), Request::default()).is_none());
    }

    #[test]
    fn remote_catalog_codex_requires_unique_matching_rollout() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let folder = root.to_str().unwrap();
        let dir = root.join("2026/12/18");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("rollout-first-{ID}.jsonl"));
        let meta = json!({"type":"session_meta","payload":{"id":ID,"cwd":folder,"source":"cli"}});
        let prompt = json!({"type":"response_item","payload":{"type":"message","role":"user",
            "content":[{"type":"input_text","text":"Hello"}]}});
        let text = format!("{meta}\n{prompt}");
        for bad in [
            prompt.to_string(),
            text.replace(ID, "other"),
            text.replace("cli", "exec"),
            format!("{text}\n{meta}"),
            format!(
                "{text}\n{}",
                json!({"type":"turn_context","payload":{"cwd":null}})
            ),
            format!(
                "{text}\n{}",
                json!({"type":"turn_context","payload":{"cwd":root.parent()}})
            ),
        ] {
            fs::write(&path, bad).unwrap();
            assert!(!found(root, folder, true));
        }
        fs::write(&path, text).unwrap();
        assert!(found(root, folder, true));
        let copy = dir.join(format!("rollout-second-{ID}.jsonl"));
        fs::copy(&path, &copy).unwrap();
        assert!(!found(root, folder, true));
        fs::remove_file(copy).unwrap();
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_len(FILE_LIMIT + 1)
            .unwrap();
        assert!(!found(root, folder, true));
    }

    #[test]
    fn remote_catalog_rejects_linked_store() {
        let tmp = tempfile::tempdir().unwrap();
        let link = tmp.path().join("link");
        let store = tmp.path().join("store");
        fs::create_dir(&store).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&store, &link).unwrap();
        #[cfg(windows)]
        if let Err(e) = std::os::windows::fs::symlink_dir(&store, &link) {
            // Developer Mode or the create-symlink privilege is required.
            if e.raw_os_error() == Some(1314) {
                return;
            }
            panic!("{e}");
        }
        assert!(guard(&store).is_some());
        assert!(guard(&link).is_none());
    }

    #[test]
    fn remote_catalog_missing_stores_are_empty() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().to_str().unwrap();
        let root = tmp.path().join("missing");
        for (dir, codex) in [
            (root.as_path(), true),
            (root.as_path(), false),
            (tmp.path(), false),
        ] {
            assert!(
                matches!(scan(dir, folder, codex, None, Request::default()), Some(Response::List(list)) if list.sessions.is_empty())
            );
            assert!(
                matches!(scan(dir, folder, codex, Some(ID), Request::default()), Some(Response::Preview(t)) if !t.found)
            );
        }
    }

    #[test]
    fn remote_catalog_caps_timestamp_before_block_expansion() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().to_str().unwrap();
        let dir = tmp
            .path()
            .join(sessions::claude::encode_project_dir(folder));
        fs::create_dir(&dir).unwrap();
        let blocks = vec![json!({"type":"text","text":"Hello"}); 1600];
        let message = json!({"type":"user","sessionId":ID,"cwd":folder,
            "timestamp":"x".repeat(4096),"message":{"content":blocks}});
        fs::write(dir.join(format!("{ID}.jsonl")), message.to_string()).unwrap();
        assert!(!found(tmp.path(), folder, false));
    }

    #[test]
    fn remote_catalog_case_alias_requires_same_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("repo");
        let second = tmp.path().join("REPO");
        fs::create_dir(&first).unwrap();
        let distinct = match fs::create_dir(&second) {
            Ok(()) => true,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
            Err(e) => panic!("{e}"),
        };
        assert_eq!(
            same_folder(&json!(second), first.to_str().unwrap(), &mut None),
            cfg!(windows) && !distinct
        );
    }

    #[test]
    fn remote_catalog_rejects_bad_middle_records_for_list_and_preview() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let folder = root.to_str().unwrap();
        let dir = root.join(sessions::claude::encode_project_dir(folder));
        fs::create_dir(&dir).unwrap();
        let path = dir.join(format!("{ID}.jsonl"));
        let prompt = claude(folder);
        let sidechain = json!({"type":"assistant","cwd":folder,"sessionId":ID,
            "isSidechain":true,"message":{"content":"other branch"}});
        let oversized = json!({"type":"metadata","note":"x".repeat(LINE_LIMIT as usize)});
        let queued = json!({"type":"queued_command", "prompt":"private",
            "commandMode":"prompt", "origin":{"kind":"human"}, "humanTurn":true});
        for bad in [
            json!({"type":"attachment","sessionId":ID,"attachment":queued}).to_string(),
            json!({"type":"attachment","cwd":folder,"attachment":queued}).to_string(),
            sidechain.to_string(),
            oversized.to_string(),
            json!({"type":"metadata","sessionId":"other"}).to_string(),
            json!({"type":"metadata","cwd":root.parent()}).to_string(),
            "malformed".to_owned(),
        ] {
            fs::write(&path, format!("{prompt}\n{bad}\n{prompt}")).unwrap();
            assert!(!found(root, folder, false));
            assert!(
                matches!(scan(root, folder, false, None, Request::default()), Some(Response::List(list)) if list.sessions.is_empty())
            );
        }
    }

    fn listing(root: &Path, folder: &str, codex: bool) -> (usize, usize, bool) {
        let Some(Response::List(list)) = scan(root, folder, codex, None, Request::default()) else {
            panic!("expected a catalog")
        };
        (list.sessions.len(), list.omitted.len(), list.partial)
    }

    #[test]
    fn resume_picker_finishes_long_prompts_and_accepts_a_later_exact_root() {
        let t = tempfile::tempdir().unwrap();
        let base = t.path().join("workspace");
        let sub = base.join("project");
        fs::create_dir_all(&sub).unwrap();
        let folder = base.to_str().unwrap();
        let dir = t.path().join(sessions::claude::encode_project_dir(folder));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!("{ID}.jsonl"));
        let head = json!({"type":"system","sessionId":ID,"cwd":sub,"pad":"x".repeat(124700)});
        let ask = json!({"type":"user","sessionId":ID,"cwd":folder,"message":{"content":"Testing".repeat(2200)}});
        fs::write(&file, format!("{head}\n{ask}\n")).unwrap();
        assert_eq!(listed_titles(t.path(), folder, false).len(), 1);
        assert_eq!(sessions::claude::scan(t.path(), folder).len(), 1);
        let mut aligned = head.clone();
        aligned["cwd"] = json!(folder);
        fs::write(&file, format!("{aligned}\n{ask}\n")).unwrap();
        assert_eq!(listed_titles(t.path(), folder, false).len(), 1);
        assert_eq!(sessions::claude::scan(t.path(), folder).len(), 1);
        fs::write(&file, format!("{}\n{head}\n", claude(folder))).unwrap();
        assert_eq!(listed_titles(t.path(), folder, false).len(), 1);
        assert_eq!(sessions::claude::scan(t.path(), folder).len(), 1);
    }

    #[test]
    fn resume_picker_desktop_title_crosses_head_limit() {
        let t = tempfile::tempdir().unwrap();
        let folder = t.path().to_str().unwrap();
        let dir = t.path().join(sessions::claude::encode_project_dir(folder));
        fs::create_dir_all(&dir).unwrap();
        let head = json!({"type":"system","sessionId":ID,"cwd":folder,"pad":"x".repeat(124700)});
        let ask = json!({"type":"user","sessionId":ID,"cwd":folder,"message":{"content":"Testing".repeat(2200)}});
        fs::write(dir.join(format!("{ID}.jsonl")), format!("{head}\n{ask}\n")).unwrap();
        let rows = sessions::claude::scan(t.path(), folder);
        assert_eq!(rows.len(), 1);
        assert!(rows[0].title.starts_with("Testing"));
        let huge = json!({"type":"user","sessionId":ID,"cwd":folder,"message":{"content":"x".repeat(LINE_LIMIT as usize)}});
        fs::write(dir.join(format!("{ID}.jsonl")), huge.to_string()).unwrap();
        assert_eq!(
            sessions::claude::scan(t.path(), folder)[0].title,
            "Claude session 018f3b2a"
        );
        assert!(!found(t.path(), folder, false));
    }
    #[test]
    fn remote_catalog_accepts_subfolders_and_large_records() {
        type Record<'a> = Box<dyn Fn(&Path) -> String + 'a>;
        for codex in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path();
            let folder = root.join("project");
            let sub = folder.join("src");
            fs::create_dir_all(&sub).unwrap();
            let folder = folder.to_str().unwrap();
            let big = "x".repeat(2 * 1024 * 1024);
            let (path, first, later): (_, _, Record) = if codex {
                let meta =
                    json!({"type":"session_meta","payload":{"id":ID,"cwd":folder,"source":"cli"}});
                let prompt = json!({"type":"response_item","payload":{"type":"message","role":"user",
                    "content":[{"type":"input_text","text":"Hello"}]}});
                (
                    root.join(format!("2026/12/18/rollout-a-{ID}.jsonl")),
                    format!("{meta}\n{prompt}"),
                    Box::new(|cwd| {
                        json!({"type":"turn_context","payload":{"cwd":cwd,"note":big}}).to_string()
                    }),
                )
            } else {
                (
                    root.join(sessions::claude::encode_project_dir(folder))
                        .join(format!("{ID}.jsonl")),
                    claude(folder),
                    Box::new(|cwd| {
                        json!({"type":"user","sessionId":ID,"cwd":cwd,"message":{"content":big}})
                            .to_string()
                    }),
                )
            };
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, format!("{first}\n{}", later(&sub))).unwrap();
            assert_eq!(listing(root, folder, codex), (1, 0, false));
            assert!(found(root, folder, codex));
            // A sibling with the same prefix and a way out are not inside.
            for outside in [root.join("project-2"), sub.join("..\\..").join("other")] {
                fs::write(&path, format!("{first}\n{}", later(&outside))).unwrap();
                assert_eq!(listing(root, folder, codex), (0, 1, false), "{outside:?}");
            }
        }
    }

    #[test]
    fn remote_catalog_reports_only_sessions_of_this_folder_as_omitted() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let folder = root.to_str().unwrap();
        let dir = root.join(sessions::claude::encode_project_dir(folder));
        fs::create_dir(&dir).unwrap();
        let path = dir.join(format!("{ID}.jsonl"));
        let side = json!({"type":"user","sessionId":ID,"cwd":folder,"isSidechain":true,
            "message":{"content":"Hello"}});
        let unused = json!({"type":"system","sessionId":ID,"cwd":folder});
        for unrelated in [
            claude(root.parent().unwrap().to_str().unwrap()),
            side.to_string(),
            unused.to_string(),
        ] {
            fs::write(&path, unrelated).unwrap();
            assert_eq!(listing(root, folder, false), (0, 0, false));
        }
        fs::write(&path, format!("{}\n", claude(folder))).unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(FILE_LIMIT + 1)
            .unwrap();
        assert_eq!(listing(root, folder, false), (0, 1, false));
    }

    #[cfg(windows)]
    #[test]
    fn remote_catalog_reports_locked_and_ambiguous_files() {
        use std::os::windows::fs::OpenOptionsExt;
        for codex in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path();
            let folder = root.to_str().unwrap();
            let path = if codex {
                root.join(format!("2026/12/18/rollout-a-{ID}.jsonl"))
            } else {
                root.join(sessions::claude::encode_project_dir(folder))
                    .join(format!("{ID}.jsonl"))
            };
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, claude(folder)).unwrap();
            let lock = File::options()
                .read(true)
                .share_mode(0)
                .open(&path)
                .unwrap();
            // A rollout may be another folder's, so it is not counted.
            let expected = if codex { (0, 0, true) } else { (0, 1, false) };
            assert_eq!(listing(root, folder, codex), expected);
            drop(lock);
            if codex {
                fs::copy(&path, path.with_file_name(format!("rollout-b-{ID}.jsonl"))).unwrap();
                assert_eq!(listing(root, folder, codex), (0, 0, true));
            }
        }
    }

    #[test]
    fn remote_catalog_bounds_reads_before_and_after_a_file_is_admitted() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(format!("{ID}.jsonl"));
        let folder = tmp.path().to_str().unwrap();
        let foreign = json!({"type":"system","sessionId":ID});
        fs::write(&path, format!("{foreign}\n{}", claude(folder))).unwrap();
        let len = fs::metadata(&path).unwrap().len();
        let check = |sessions, probes| {
            let mut skip = Skip::Unrelated;
            let mut budget = Budget {
                file: FILE_LIMIT,
                sessions,
                probes,
            };
            let ok = verify(&path, ID, folder, false, &mut budget, None, &mut skip).is_some();
            (ok, skip)
        };
        assert!(check(len, len).0);
        // Running out of budget says nothing about the session.
        for (sessions, probes) in [(len - 1, len), (len, 10)] {
            assert_eq!(check(sessions, probes), (false, Skip::Unknown));
        }
    }

    #[test]
    fn remote_catalog_other_folders_do_not_use_up_the_scan() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let folder = root.to_str().unwrap();
        let dir = root.join("2026/12/18");
        fs::create_dir_all(&dir).unwrap();
        let write = |n: usize, cwd: &str| {
            let id = format!("018f3b2a-7c1d-4e0a-9b2f-{n:012x}");
            let meta = json!({"type":"session_meta","payload":{"id":id,"cwd":cwd,"source":"cli"}});
            let prompt = json!({"type":"response_item","payload":{"type":"message","role":"user",
                "content":[{"type":"input_text","text":"Hello"}]}});
            let path = dir.join(format!("rollout-a-{id}.jsonl"));
            fs::write(&path, format!("{meta}\n{prompt}")).unwrap();
            path
        };
        let old = write(0, folder);
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        File::options()
            .write(true)
            .open(old)
            .unwrap()
            .set_modified(past)
            .unwrap();
        for n in 1..=SESSIONS + 1 {
            write(n, "C:\\elsewhere");
        }
        assert_eq!(listing(root, folder, true), (1, 0, false));
        for n in 1..=ROWS {
            write(n, folder);
        }
        assert_eq!(listing(root, folder, true), (ROWS, 0, true));
    }

    #[test]
    fn remote_pages_catalog_retains_scan_budget_and_all_verified_blocks() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let folder = root.to_str().unwrap();
        let dir = root.join(sessions::claude::encode_project_dir(folder));
        fs::create_dir(&dir).unwrap();
        let path = dir.join(format!("{ID}.jsonl"));
        let blocks = vec![json!({"type":"text","text":"reply"}); 1500];
        let reply = json!({"type":"assistant","sessionId":ID,"cwd":folder,
            "message":{"content":blocks}});
        let data = format!("{}\n{reply}", claude(folder));
        fs::write(&path, &data).unwrap();
        let len = data.len() as u64;
        let mut skip = Skip::Unrelated;
        let mut budget = Budget {
            file: FILE_LIMIT,
            sessions: len,
            probes: len,
        };
        let Verified {
            title,
            view: preview,
            ..
        } = verify(
            &path,
            ID,
            folder,
            false,
            &mut budget,
            Some(Request::default()),
            &mut skip,
        )
        .unwrap();
        assert_eq!(budget.sessions, 0);
        assert_eq!(title, "Hello");
        let Response::Preview(preview) = preview else {
            panic!("expected a page")
        };
        assert!(preview.found && !preview.truncated);
        assert_eq!(preview.messages.len(), 60);
        assert!(preview.messages.iter().all(|m| m.content.text == "reply"));
        // A valid record with the same length and unchanged suffix still
        // invalidates its old continuation when an early block changed.
        let changed = data.replacen(r#""text":"reply""#, r#""text":"other""#, 1);
        assert_ne!(changed, data);
        fs::write(&path, changed).unwrap();
        let request = Request {
            before: preview.older.as_deref(),
            ..Request::default()
        };
        assert!(scan(root, folder, false, Some(ID), request).is_none());
        fs::write(&path, &data).unwrap();
        let mut keys = std::collections::HashSet::new();
        let mut page = preview;
        loop {
            assert!(page.messages.iter().all(|m| keys.insert(m.key.clone())));
            let Some(cursor) = page.older else { break };
            let request = Request {
                before: Some(&cursor),
                ..Request::default()
            };
            let Some(Response::Preview(older)) = scan(root, folder, false, Some(ID), request)
            else {
                panic!("valid continuation rejected")
            };
            page = older;
        }
        assert_eq!(keys.len(), 1501);
        assert_eq!(page.messages[0].content.text, "Hello");
    }

    #[test]
    fn remote_tool_details_in_the_catalog_reverify_the_whole_transcript() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let folder = root.to_str().unwrap();
        let dir = root.join("2026/12/18");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("rollout-first-{ID}.jsonl"));
        let item = |payload| json!({"type":"response_item","payload":payload});
        let valid = [
            json!({"type":"session_meta","payload":{"id":ID,"cwd":folder,"source":"cli"}}),
            item(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"Hello"}]})),
            item(json!({"type":"function_call","name":"shell","call_id":"call_1","arguments":"{\"command\":\"ls\"}"})),
            item(json!({"type":"function_call_output","call_id":"call_1","output":"done"})),
        ]
        .map(|v| v.to_string())
        .join("\n");
        fs::write(&path, &valid).unwrap();
        let Some(Response::Preview(page)) = scan(root, folder, true, Some(ID), Request::default())
        else {
            panic!("preview rejected")
        };
        let page = serde_json::to_value(page).unwrap();
        let handle = page["messages"][1]["activity"]["detail"].as_str().unwrap();
        let request = Request {
            detail: Some(handle),
            ..Request::default()
        };
        let Some(Response::Tool(tool)) = scan(root, folder, true, Some(ID), request) else {
            panic!("tool row rejected")
        };
        let tool = serde_json::to_value(tool).unwrap();
        assert_eq!(tool["input"][0]["text"], "ls");
        assert_eq!(tool["result"][0]["text"], "done");
        assert!(scan(root, folder, true, None, request).is_none());
        let foreign = json!({"type":"turn_context","payload":{"cwd":root.parent()}});
        fs::write(&path, format!("{valid}\n{foreign}")).unwrap();
        assert!(scan(root, folder, true, Some(ID), request).is_none());
        fs::remove_file(&path).unwrap();
        assert!(scan(root, folder, true, Some(ID), request).is_none());
    }

    #[test]
    fn remote_pages_catalog_rechecks_rollout_membership_and_collisions_after_cursor() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let folder = root.to_str().unwrap();
        let dir = root.join("2026/12/18");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("rollout-first-{ID}.jsonl"));
        let meta = json!({"type":"session_meta","payload":{"id":ID,"cwd":folder,"source":"cli"}});
        let prompt = json!({"type":"response_item","payload":{"type":"message","role":"user",
            "content":[{"type":"input_text","text":"Hello"}]}});
        let tool = json!({"type":"response_item","payload":{"type":"function_call","name":"call"}});
        let valid = format!("{meta}\r\n{prompt}\r\n{}", format!("{tool}\r\n").repeat(60));
        fs::write(&path, &valid).unwrap();
        let Some(Response::Preview(page)) = scan(root, folder, true, Some(ID), Request::default())
        else {
            panic!("preview rejected")
        };
        assert_eq!(page.messages.len(), 60);
        let request = Request {
            before: Some(page.older.as_deref().unwrap()),
            ..Request::default()
        };
        let preview = || scan(root, folder, true, Some(ID), request);
        assert!(scan(root, folder, true, None, request).is_none());
        let Some(Response::Preview(older)) = preview() else {
            panic!("continuation rejected")
        };
        assert_eq!(older.messages.len(), 1);
        assert_eq!(older.messages[0].content.text, "Hello");
        assert!(older.older.is_none());
        let foreign = json!({"type":"turn_context","payload":{"cwd":root.parent()}});
        fs::write(&path, format!("{valid}{foreign}")).unwrap();
        assert!(preview().is_none());
        fs::write(&path, &valid).unwrap();
        assert!(preview().is_some());
        fs::copy(&path, dir.join(format!("rollout-other-{ID}.jsonl"))).unwrap();
        assert!(preview().is_none());
    }

    #[test]
    fn remote_catalog_bounds_walk_and_ignores_unrelated_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for name in ["notes.txt", "rollout-short.jsonl", "invalid.jsonl"] {
            fs::write(root.join(name), b"").unwrap();
        }
        let mut paths = Candidates::new();
        assert!(walk(root, 0, &mut 2, &mut paths).is_none());
        assert!(walk(root, 0, &mut 3, &mut paths).is_some());
        assert!(paths.is_empty());
        assert!(guard(Path::new("relative")).is_none());
        assert!(guard(&root.join("..")).is_none());
        assert!(guard(&root.join("notes.txt")).is_none());
        assert!(open_plain(root, false).is_none());
    }
}
