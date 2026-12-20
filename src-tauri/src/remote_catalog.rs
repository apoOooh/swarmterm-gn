//! Explicit, file-only desktop catalog. Never take a path or session ID from
//! the phone. The renderer resolves its connection-local handles before IPC.
use crate::sessions::{self, thread};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
};
use tauri::Manager;

const FILE_LIMIT: u64 = 32 * 1024 * 1024;
const LINE_LIMIT: u64 = 1024 * 1024;
const UNAVAILABLE: &str = "Recent sessions unavailable";

#[derive(Serialize)]
#[serde(untagged)]
pub enum Response {
    List(Vec<Recent>),
    Preview(thread::Thread),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recent {
    session_id: String,
    title: String,
    updated_at_ms: u64,
}

pub async fn query(
    window: tauri::WebviewWindow,
    folder: String,
    agent: String,
    account: Option<String>,
    session: Option<String>,
) -> Result<Response, String> {
    window
        .state::<crate::pty::AppState>()
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::remote::TranscriptStore::select(&agent, account.as_deref(), || {
            crate::accounts::list(window.app_handle())
        })
        .ok()?
        .root()?;
        scan(&root, &folder, agent == "codex", session.as_deref())
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| UNAVAILABLE.to_owned())
}

// On Windows hold every ancestor open without delete sharing, so a checked
// directory cannot be replaced by a junction while traversing its children.
pub(crate) fn open_plain(path: &Path, directory: bool) -> Option<File> {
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
    if fs::symlink_metadata(path).ok()?.is_symlink() {
        return None;
    }
    let file = options.open(path).ok()?;
    let meta = file.metadata().ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return None;
        }
    }
    (if directory {
        meta.is_dir()
    } else {
        meta.is_file()
    })
    .then_some(file)
}

pub(crate) fn guard(path: &Path) -> Option<Vec<File>> {
    guard_existing(path)?
}

// A missing directory is normal before the first session. Check each
// ancestor before probing its child so a junction cannot redirect the probe.
fn guard_existing(path: &Path) -> Option<Option<Vec<File>>> {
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

fn scan(root: &Path, folder: &str, codex: bool, wanted: Option<&str>) -> Option<Response> {
    if wanted.is_some_and(|id| !sessions::is_uuid(id)) {
        return None;
    }
    let _workspace = guard(Path::new(folder))?;
    let dir = if codex {
        root.to_owned()
    } else {
        root.join(sessions::claude::encode_project_dir(folder))
    };
    let Some(_profile) = guard_existing(&dir)? else {
        return Some(if wanted.is_some() {
            Response::Preview(thread::Thread::default())
        } else {
            Response::List(Vec::new())
        });
    };
    let mut paths = Candidates::new();
    walk(&dir, if codex { 3 } else { 0 }, &mut 8192, &mut paths)?;
    let mut candidates: Vec<_> = paths
        .into_iter()
        .filter_map(|(id, entry)| {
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
    let mut budget = 2 * FILE_LIMIT;
    let mut rows = Vec::new();
    for (updated_at_ms, session_id, path) in candidates.into_iter().take(64) {
        if let Some((title, thread)) = verify(&path, &session_id, folder, codex, &mut budget) {
            if wanted.is_some() {
                return Some(Response::Preview(thread));
            }
            rows.push(Recent {
                session_id,
                title,
                updated_at_ms,
            });
            if rows.len() == 20 {
                break;
            }
        }
    }
    Some(if wanted.is_some() {
        Response::Preview(thread::Thread::default())
    } else {
        Response::List(rows)
    })
}

#[cfg(windows)]
fn directory_id(path: &Path) -> Option<(u32, u32, u32)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let handles = guard(path)?;
    let handle = handles.last()?.as_raw_handle();
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: handles keeps the directory open and success initializes info.
    let info = unsafe {
        if GetFileInformationByHandle(handle, info.as_mut_ptr()) == 0 {
            return None;
        }
        info.assume_init()
    };
    Some((
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    ))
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

// Verify and render the same open file. Full validation deliberately excludes
// oversized or mixed-scope transcripts instead of trusting an unchecked middle.
fn verify(
    path: &Path,
    id: &str,
    folder: &str,
    codex: bool,
    budget: &mut u64,
) -> Option<(String, thread::Thread)> {
    let _parents = guard(path.parent()?)?;
    let file = open_plain(path, false)?;
    let meta = file.metadata().ok()?;
    let len = meta.len();
    if len > FILE_LIMIT {
        return None;
    }
    *budget = budget.checked_sub(len)?;
    let mut reader = BufReader::new((&file).take(len));
    let mut line = String::new();
    let mut alias = None;
    let mut title = None;
    let mut result = thread::Thread::default();
    for index in 0..100_000 {
        line.clear();
        let size = reader
            .by_ref()
            .take(LINE_LIMIT + 1)
            .read_line(&mut line)
            .ok()?;
        if size == 0 {
            let after = file.metadata().ok()?;
            if len != after.len() || meta.modified().ok()? != after.modified().ok()? {
                return None;
            }
            result.found = true;
            return Some((title?, result));
        }
        if size as u64 > LINE_LIMIT {
            return None;
        }
        let v: serde_json::Value = serde_json::from_str(&line).ok()?;
        // Both parsers clone the timestamp per block before message trimming.
        if v["timestamp"].as_str().is_some_and(|s| s.len() > 128) {
            return None;
        }
        let kind = v["type"].as_str()?;
        let start = result.messages.len();
        if codex {
            let p = &v["payload"];
            if index == 0 {
                if kind != "session_meta"
                    || p["id"] != id
                    || !same_folder(&p["cwd"], folder, &mut alias)
                    || !matches!(p["source"].as_str(), Some("cli" | "vscode"))
                {
                    return None;
                }
            } else if kind == "session_meta"
                || p.get("cwd")
                    .is_some_and(|cwd| !same_folder(cwd, folder, &mut alias))
            {
                return None;
            }
            thread::parse_codex_line(&line, &mut result.messages);
        } else {
            if v.get("sessionId").is_some_and(|s| s != id)
                || v.get("cwd")
                    .is_some_and(|cwd| !same_folder(cwd, folder, &mut alias))
                || (matches!(kind, "user" | "assistant")
                    && (v["sessionId"] != id
                        || !same_folder(&v["cwd"], folder, &mut alias)
                        || v["isSidechain"] == true))
            {
                return None;
            }
            thread::parse_claude_line(&line, &mut result.messages);
        }
        if title.is_none() {
            title = result.messages[start..]
                .iter()
                .filter(|m| m.role == thread::Role::User)
                .find_map(|m| sessions::clean_title(&m.text));
        }
        if result.messages.len() > 1500 {
            result.messages.drain(..result.messages.len() - 1500);
            result.truncated = true;
        }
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
        matches!(scan(root, folder, codex, Some(ID)), Some(Response::Preview(t)) if t.found)
    }

    #[test]
    fn remote_catalog_matches_renderer_contract() {
        let list = Response::List(vec![Recent {
            session_id: ID.into(),
            title: "Hello".into(),
            updated_at_ms: 42,
        }]);
        assert_eq!(
            serde_json::to_value(list).unwrap(),
            json!([{"sessionId": ID, "title": "Hello", "updatedAtMs": 42}])
        );
        let preview = Response::Preview(thread::Thread {
            found: true,
            truncated: false,
            messages: vec![thread::ThreadMessage {
                role: thread::Role::User,
                text: "Hello".into(),
                at: None,
            }],
        });
        assert_eq!(
            serde_json::to_value(preview).unwrap(),
            json!({"found": true, "truncated": false, "messages": [{"role":"user","text":"Hello"}]})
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
        let Some(Response::List(rows)) = scan(root, folder, false, None) else {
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
        assert!(scan(root, folder, false, Some("../x")).is_none());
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
                json!({"type":"turn_context","payload":{"cwd":dir}})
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
                matches!(scan(dir, folder, codex, None), Some(Response::List(rows)) if rows.is_empty())
            );
            assert!(
                matches!(scan(dir, folder, codex, Some(ID)), Some(Response::Preview(t)) if !t.found)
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
        for bad in [
            sidechain.to_string(),
            oversized.to_string(),
            json!({"type":"metadata","sessionId":"other"}).to_string(),
            json!({"type":"metadata","cwd":dir}).to_string(),
            "malformed".to_owned(),
        ] {
            fs::write(&path, format!("{prompt}\n{bad}\n{prompt}")).unwrap();
            assert!(!found(root, folder, false));
            assert!(
                matches!(scan(root, folder, false, None), Some(Response::List(rows)) if rows.is_empty())
            );
        }
    }

    #[test]
    fn remote_catalog_limits_scan_budget_and_retains_newest_messages() {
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
        assert!(verify(&path, ID, folder, false, &mut (len - 1)).is_none());
        let mut budget = len;
        let (title, preview) = verify(&path, ID, folder, false, &mut budget).unwrap();
        assert_eq!(budget, 0);
        assert_eq!(title, "Hello");
        assert!(preview.found && preview.truncated);
        assert_eq!(preview.messages.len(), 1500);
        assert!(preview.messages.iter().all(|m| m.text == "reply"));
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
