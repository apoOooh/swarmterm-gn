//! Read-only agent sessions. A phone handle is never interpreted as a path.
//! Rebuild ancestry under the authorized account before each read.
use super::*;
use crate::account_status::parse_rfc3339_ms;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read, SeekFrom};

const LIMIT: usize = 128;
const ERROR: &str = "Agent session unavailable";

#[derive(Serialize, Default)]
pub(crate) struct Tree {
    agents: Vec<Node>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page: Option<Page>,
    partial: bool,
}
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Node {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent: Option<String>,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ended_at: Option<u64>,
    state: &'static str,
}

// A Claude branch can copy sidechain files verbatim and append rows under
// its new id. Accept only lineage recorded by this authorized root, and
// only inside its own subagents folder. Never follow ids to another path.
type ClaudeLineage = std::collections::HashSet<String>;

fn lineage(path: &Path, root: &str) -> ClaudeLineage {
    let mut ids = ClaudeLineage::from([root.to_owned()]);
    let Some(mut file) = open_plain(path, false) else {
        return ids;
    };
    let Ok(meta) = file.metadata() else {
        return ids;
    };
    const WINDOW: u64 = 8 * 1024 * 1024;
    let tail = meta.len().saturating_sub(WINDOW);
    for start in [0, tail] {
        if file.seek(SeekFrom::Start(start.saturating_sub(1))).is_err() {
            break;
        }
        let mut bytes = Vec::new();
        if (&mut file)
            .take(WINDOW + u64::from(start != 0))
            .read_to_end(&mut bytes)
            .is_err()
        {
            break;
        }
        for line in bytes
            .split_inclusive(|b| *b == b'\n')
            .skip(usize::from(start != 0))
        {
            if !line.ends_with(b"\n")
                || line.len() > 128 * 1024
                || !std::str::from_utf8(line).is_ok_and(|s| s.contains(r#""derived-from""#))
            {
                continue;
            }
            let Ok(v) = serde_json::from_slice::<Value>(line) else {
                continue;
            };
            if v["type"] != "derived-from" || v["sessionId"] != root || v["v"] != 1 {
                continue;
            }
            if let Some(sessions) = v["sessions"].as_array() {
                for link in sessions {
                    if link["type"] == "claude_code_session"
                        && matches!(
                            link["via"].as_str(),
                            Some("branch" | "fork" | "compact" | "resume")
                        )
                    {
                        if let Some(id) = link["id"].as_str().filter(|id| sessions::is_uuid(id)) {
                            ids.insert(id.to_owned());
                        }
                    }
                    if ids.len() >= 256 {
                        return ids;
                    }
                }
            }
        }
        if tail == 0 {
            break;
        }
    }
    ids
}

fn belongs(v: &Value, id: &str, ids: &ClaudeLineage) -> bool {
    v["agentId"] == id
        && v["isSidechain"] == true
        && v["sessionId"].as_str().is_some_and(|s| ids.contains(s))
}

#[derive(Clone)]
pub(super) struct Child {
    pub(super) floor: u64,
    claude: Option<(ClaudeLineage, String)>,
    agent_path: Option<String>,
}
impl Child {
    pub(super) fn prepare(&self, v: &mut Value) -> bool {
        if let Some((session, id)) = &self.claude {
            if !belongs(v, id, session) {
                return false;
            }
            v["isSidechain"] = false.into();
        } else if v["type"] == "response_item" && v["payload"]["type"] == "agent_message" {
            let Some(path) = &self.agent_path else {
                return false;
            };
            let p = &mut v["payload"];
            let role = if p["author"] == *path {
                "assistant"
            } else if p["recipient"] == *path {
                "user"
            } else {
                return false;
            };
            // Codex stores the readable envelope and the unavailable body
            // separately. Never expose the encrypted bytes or imply the
            // sender issued an empty task. Leave ordinary text intact.
            if let Some(blocks) = p["content"].as_array_mut() {
                for block in blocks {
                    if block["type"] == "encrypted_content" {
                        *block = serde_json::json!({
                            "type": "input_text",
                            "text": "Message body unavailable (encrypted by Codex)."
                        });
                    }
                }
            }
            p["type"] = "message".into();
            p["role"] = role.into();
        }
        true
    }
}
struct Candidate {
    sidecar_stamp: Stamp,
    id: String,
    parent: String,
    path: PathBuf,
    node: Node,
    agent_path: Option<String>,
}
fn text(v: &Value) -> Option<String> {
    let s: String = v
        .as_str()?
        .chars()
        .filter(|c| !c.is_control())
        .take(160)
        .collect();
    (!s.trim().is_empty()).then(|| s.trim().to_owned())
}
fn header(file: &File) -> Option<Value> {
    limited_header(file, &mut (1024 * 1024))
}
fn limited_header(file: &File, budget: &mut u64) -> Option<Value> {
    let mut buf = Vec::new();
    BufReader::new(file.take((*budget).min(1024 * 1024)))
        .read_until(b'\n', &mut buf)
        .ok()?;
    *budget -= buf.len() as u64;
    serde_json::from_slice(&buf).ok()
}
fn time(v: &Value) -> Option<u64> {
    parse_rfc3339_ms(v["timestamp"].as_str()?)
}
fn spawn<'a>(v: &'a Value, id: &str) -> Option<&'a str> {
    let p = &v["payload"];
    if v["type"] != "session_meta" || p["id"] != id {
        return None;
    }
    let link = &p["source"]["subagent"]["thread_spawn"];
    let parent = link["parent_thread_id"].as_str()?;
    if !sessions::is_uuid(parent)
        || (p["parent_thread_id"] != Value::Null && p["parent_thread_id"] != parent)
    {
        return None;
    }
    Some(parent)
}

fn codex(path: PathBuf, bytes: &mut u64) -> Option<Candidate> {
    let name = path
        .file_name()?
        .to_str()?
        .strip_prefix("rollout-")?
        .strip_suffix(".jsonl")?;
    let id = name.get(name.len().checked_sub(36)?..)?;
    if !sessions::is_uuid(id) {
        return None;
    }
    let h = limited_header(&open_plain(&path, false)?, bytes)?;
    let parent = spawn(&h, id)?.to_owned();
    let p = &h["payload"];
    let link = &p["source"]["subagent"]["thread_spawn"];
    let agent_path = text(&link["agent_path"]).or_else(|| text(&p["agent_path"]));
    let title = agent_path
        .as_deref()
        .and_then(|s| s.strip_prefix("/root/"))
        .and_then(|s| s.rsplit('/').next())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| text(&link["agent_nickname"]))
        .or_else(|| text(&p["agent_nickname"]))
        .unwrap_or_else(|| "Codex agent".into());
    let title = text(&p["title"]).unwrap_or_else(|| {
        match text(&link["agent_nickname"]).or_else(|| text(&p["agent_nickname"])) {
            Some(name) if name != title => format!("{title} ({name})"),
            _ => title,
        }
    });
    Some(Candidate {
        sidecar_stamp: None,
        id: id.to_owned(),
        parent,
        path,
        agent_path,
        node: Node {
            title,
            role: text(&link["agent_role"]),
            started_at: time(&h),
            state: "unknown",
            ..Default::default()
        },
    })
}

fn claude(path: PathBuf, session: &str, bytes: &mut u64) -> Option<Candidate> {
    let name = path.file_name()?.to_str()?;
    let id = name.strip_prefix("agent-")?.strip_suffix(".jsonl")?;
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return None;
    }
    let meta = path.with_extension("meta.json");
    // Capture before parsing so a finish during discovery invalidates this tree.
    let sidecar = open_plain(&meta, false);
    let sidecar_stamp = sidecar.as_ref().and_then(|file| {
        let info = file.metadata().ok()?;
        Some((info.len(), info.modified().ok()?))
    });
    let m = sidecar
        .and_then(|f| limited_header(&f, bytes))
        .unwrap_or(Value::Null);
    let parent = m["parentAgentId"].as_str().unwrap_or(session).to_owned();
    let title = text(&m["description"])
        .or_else(|| text(&m["name"]))
        .or_else(|| text(&m["agentType"]))
        .unwrap_or_else(|| "Claude agent".into());
    let state = if m["stoppedByUser"] == true {
        "failed"
    } else if m["finished"] == true {
        "completed"
    } else {
        "unknown"
    };
    Some(Candidate {
        sidecar_stamp,
        id: id.to_owned(),
        parent,
        path,
        agent_path: None,
        node: Node {
            title,
            role: text(&m["agentType"]),
            model: text(&m["model"]),
            effort: text(&m["effort"]),
            state,
            ..Default::default()
        },
    })
}

// Keep only change hints for the most recently viewed tree. Never reuse
// authorization, ancestry, messages or agent handles across requests.
type Stamp = Option<(u64, std::time::SystemTime)>;
#[derive(Default)]
struct Watch {
    dirs: Vec<(PathBuf, Stamp)>,
    files: Vec<(PathBuf, Stamp)>,
    codex: Vec<(PathBuf, u64)>,
    notified: bool,
}
fn stamp(path: &Path, dir: bool) -> Stamp {
    let _guard = guard(path.parent()?)?;
    let meta = open_plain(path, dir)?.metadata().ok()?;
    Some((meta.len(), meta.modified().ok()?))
}
impl Watch {
    fn directory(&mut self, path: &Path) {
        // Discovery walks newest dates first. Include the year and month
        // so creating a new day folder is visible across midnight.
        if self.dirs.len() < 12 {
            self.dirs.push((path.to_owned(), stamp(path, true)));
        }
    }
    fn changed(&mut self) -> bool {
        if self.notified {
            return false;
        }
        let mut budget = 1024 * 1024;
        self.notified = self.dirs.iter().any(|(p, old)| stamp(p, true) != *old)
            || self.files.iter().any(|(p, old)| stamp(p, false) != *old)
            || self
                .codex
                .iter_mut()
                .any(|(p, offset)| relevant_append(p, offset, &mut budget).unwrap_or(true));
        self.notified
    }
}

// A child's ordinary output must not force another discovery walk. Only
// inspect the appended suffix for lifecycle events or new model settings.
// Never return content from this hint. The actual tree rechecks ancestry.
fn relevant_append(path: &Path, offset: &mut u64, budget: &mut u64) -> Option<bool> {
    let _guard = guard(path.parent()?)?;
    let mut file = open_plain(path, false)?;
    let len = file.metadata().ok()?.len();
    if len <= *offset {
        return Some(len != *offset);
    }
    let bytes = (len - *offset).min(128 * 1024).min(*budget);
    if bytes == 0 {
        return Some(false);
    }
    *budget -= bytes;
    let start = len - bytes;
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut data = Vec::new();
    file.take(bytes).read_to_end(&mut data).ok()?;
    let mut pos = start;
    for line in data.split_inclusive(|b| *b == b'\n') {
        pos += line.len() as u64;
        if line.ends_with(b"\n") {
            *offset = pos;
        }
        let Ok(line) = std::str::from_utf8(line) else {
            continue;
        };
        if !line.contains("turn_context") && !line.contains("event_msg") {
            continue;
        }
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if row["type"] == "turn_context"
            || (row["type"] == "event_msg"
                && matches!(
                    row["payload"]["type"].as_str(),
                    Some(
                        "task_started"
                            | "turn_started"
                            | "task_complete"
                            | "turn_complete"
                            | "turn_aborted"
                            | "task_failed"
                    )
                ))
        {
            return Some(true);
        }
    }
    Some(false)
}

type SharedWatch = std::sync::Arc<Mutex<Watch>>;
static WATCH: Mutex<Option<(PathBuf, SharedWatch)>> = Mutex::new(None);

pub(super) fn changed(path: &Path) -> bool {
    let watch = WATCH.lock().ok().and_then(|slot| {
        slot.as_ref()
            .filter(|(p, _)| p == path)
            .map(|(_, w)| w.clone())
    });
    watch.is_some_and(|w| w.lock().is_ok_and(|mut watch| watch.changed()))
}

#[allow(clippy::too_many_arguments)]
fn collect(
    watch: &mut Watch,
    folder: &Path,
    depth: usize,
    session: &str,
    codex_mode: bool,
    budget: &mut (usize, u64),
    out: &mut Vec<Candidate>,
    partial: &mut bool,
) {
    watch.directory(folder);
    let Some(_guard) = guard(folder) else { return };
    let Ok(dir) = std::fs::read_dir(folder) else {
        *partial = true;
        return;
    };
    let mut entries: Vec<_> = dir
        .take(budget.0 + 1)
        .filter_map(|entry| {
            if entry.is_err() {
                *partial = true;
            }
            entry.ok()
        })
        .collect();
    if entries.len() > budget.0 {
        *partial = true;
    }
    entries.sort_by_cached_key(|e| std::cmp::Reverse(e.file_name()));
    for entry in entries {
        if budget.0 == 0 || budget.1 == 0 {
            *partial = true;
            break;
        }
        budget.0 -= 1;
        let path = entry.path();
        if depth > 0 {
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                collect(
                    watch,
                    &path,
                    depth - 1,
                    session,
                    codex_mode,
                    budget,
                    out,
                    partial,
                )
            }
        } else if let Some(c) = if codex_mode {
            codex(path, &mut budget.1)
        } else {
            claude(path, session, &mut budget.1)
        } {
            out.push(c)
        }
    }
}

// Codex forks may copy a multi-MiB parent prefix. Reuse its end only
// for metadata on append-only reads. A transcript always verifies its floor.
#[cfg(windows)]
type FloorKey = ((u32, u32, u32), u64, String);
#[cfg(windows)]
static FLOORS: Mutex<Vec<(FloorKey, u64)>> = Mutex::new(Vec::new());
fn since(file: &File, h: &Value, bytes: &mut u64, selected: bool) -> Option<u64> {
    let Some(rows) = h["payload"]["subagent_history_start_ordinal"].as_u64() else {
        return Some(0);
    };
    #[cfg(windows)]
    let key = (
        pages::file_id(file)?,
        rows,
        h["payload"]["id"].as_str()?.to_owned(),
    );
    #[cfg(windows)]
    if !selected {
        if let Some((_, offset)) = FLOORS.lock().ok()?.iter().find(|(k, _)| *k == key) {
            if *offset <= file.metadata().ok()?.len() {
                return Some(*offset);
            }
        }
    }
    let mut f = file;
    f.rewind().ok()?;
    let mut reader = BufReader::new(f.take((*bytes).min(64 * 1024 * 1024)));
    let mut offset = 0;
    for _ in 0..=rows {
        let mut line = Vec::new();
        reader
            .by_ref()
            .take(8 * 1024 * 1024)
            .read_until(b'\n', &mut line)
            .ok()?;
        *bytes -= line.len() as u64;
        if line.last() != Some(&b'\n') {
            return None;
        }
        offset += line.len() as u64;
    }
    #[cfg(windows)]
    {
        let mut cache = FLOORS.lock().ok()?;
        cache.retain(|(k, _)| *k != key);
        if cache.len() >= 512 {
            cache.remove(0);
        }
        cache.push((key, offset));
    }
    Some(offset)
}
fn annotate(
    file: &File,
    len: u64,
    node: &mut Node,
    codex_mode: bool,
    floor: u64,
    scope: Option<(&str, &ClaudeLineage)>,
) -> Option<()> {
    let mut reader = file;
    if floor > len {
        return None;
    }
    let start = if len - floor <= 256 * 1024 {
        floor
    } else {
        len - 128 * 1024
    };
    let mut head = Vec::new();
    if start > floor && codex_mode {
        reader.seek(SeekFrom::Start(floor)).ok()?;
        reader
            .take((start - floor).min(128 * 1024))
            .read_to_end(&mut head)
            .ok()?;
    }
    reader.seek(SeekFrom::Start(start)).ok()?;
    let mut tail = Vec::new();
    reader.take(len - start).read_to_end(&mut tail).ok()?;
    let mut latest = None;
    for line in head.split(|b| *b == b'\n').chain(
        tail.split(|b| *b == b'\n')
            .skip(usize::from(start != floor)),
    ) {
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if scope.is_some_and(|(id, ids)| !belongs(&v, id, ids)) {
            continue;
        }
        if let Some(t) = time(&v) {
            latest = Some(t)
        }
        let p = &v["payload"];
        if codex_mode {
            match v["type"].as_str() {
                Some("turn_context") => {
                    node.model = text(&p["model"]);
                    node.effort = text(&p["effort"]);
                }
                Some("event_msg") => match p["type"].as_str() {
                    Some("task_started" | "turn_started") => {
                        node.state = "running";
                        node.ended_at = None
                    }
                    Some("task_complete" | "turn_complete") => {
                        node.state = "completed";
                        node.ended_at = time(&v)
                    }
                    Some("turn_aborted" | "task_failed") => {
                        node.state = "failed";
                        node.ended_at = time(&v)
                    }
                    _ => {}
                },
                _ => {}
            }
        } else if node.model.is_none() {
            node.model = text(&v["message"]["model"])
        }
    }
    if !codex_mode && matches!(node.state, "failed" | "completed") {
        node.ended_at = latest
    }
    if matches!(node.state, "unknown" | "running") {
        if let Some(t) = latest {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?
                .as_millis() as u64;
            node.state = if now.saturating_sub(t) < 120_000 {
                "running"
            } else {
                "idle"
            };
        }
    }
    Some(())
}
impl Candidate {
    fn verify(
        &mut self,
        codex_mode: bool,
        root: &ClaudeLineage,
        (request, selected): (Request<'_>, bool),
        verified: &mut impl FnMut(&Candidate, &File, u64),
        bytes: &mut u64,
        owner: &Value,
    ) -> Option<Option<Page>> {
        let _guard = guard(self.path.parent()?)?;
        let file = open_plain(&self.path, false)?;
        let h = limited_header(&file, bytes)?;
        let meta = file.metadata().ok()?;

        if codex_mode {
            if ["creator_account_id", "creator_user_id"].iter().any(|k| {
                !owner["payload"][*k].is_null() && h["payload"][*k] != owner["payload"][*k]
            }) || spawn(&h, &self.id)? != self.parent
            {
                return None;
            }
        } else {
            if !belongs(&h, &self.id, root) {
                return None;
            }
            self.node.started_at = time(&h);
        }
        let floor = if codex_mode {
            since(&file, &h, bytes, selected)?
        } else {
            0
        };
        annotate(
            &file,
            meta.len(),
            &mut self.node,
            codex_mode,
            floor,
            (!codex_mode).then_some((self.id.as_str(), root)),
        )?;
        verified(self, &file, floor);
        if !selected {
            return Some(None);
        }
        let child = Child {
            floor,
            claude: (!codex_mode).then(|| (root.to_owned(), self.id.clone())),
            agent_path: self.agent_path.clone(),
        };
        let mut meta = meta;
        for _ in 0..2 {
            let page = Pager::new(
                &file,
                &meta,
                &self.path,
                codex_mode,
                &self.node.id,
                None,
                request,
            )?
            .child(child.clone())?;
            let after = file.metadata().ok()?;
            if meta.len() == after.len() && meta.modified().ok() == after.modified().ok() {
                return Some(Some(page));
            }
            meta = after;
        }
        None
    }
}
fn recover_missing_parents(candidates: &mut [Candidate], session: &str, partial: &mut bool) {
    // A branch can retain a child without copying its parent. Keep it
    // reachable only after the same file and record checks as any other
    // Claude child. Never bypass an existing but rejected parent.
    if !*partial {
        let known: std::collections::HashSet<_> = candidates.iter().map(|c| c.id.clone()).collect();
        for candidate in candidates {
            if candidate.parent != session && !known.contains(&candidate.parent) {
                *partial = true;
                candidate.parent = session.to_owned();
            }
        }
    }
}

fn build(
    path: &Path,
    session: &str,
    codex_mode: bool,
    branch: Option<&str>,
    request: Request<'_>,
) -> Option<Tree> {
    build_verified(
        path,
        session,
        codex_mode,
        branch,
        request,
        true,
        |_, _, _| {},
    )
}

fn build_verified(
    path: &Path,
    session: &str,
    codex_mode: bool,
    branch: Option<&str>,
    request: Request<'_>,
    watch_changes: bool,
    mut verified: impl FnMut(&Candidate, &File, u64),
) -> Option<Tree> {
    let mut tree = Tree::default();
    let owner = if codex_mode {
        header(&open_plain(path, false)?)?
    } else {
        Value::Null
    };
    let folder = if codex_mode {
        path.ancestors().nth(4)?.to_owned()
    } else {
        path.with_extension("").join("subagents")
    };
    let mut candidates = Vec::new();
    let mut watch = Watch::default();
    collect(
        &mut watch,
        &folder,
        if codex_mode { 3 } else { 0 },
        session,
        codex_mode,
        &mut (4096, 32 * 1024 * 1024),
        &mut candidates,
        &mut tree.partial,
    );
    let roots = if !codex_mode && !candidates.is_empty() {
        lineage(path, session)
    } else {
        ClaudeLineage::new()
    };
    if !codex_mode {
        recover_missing_parents(&mut candidates, session, &mut tree.partial);
    }
    let mut bytes = 96 * 1024 * 1024;
    let mut linked: std::collections::HashMap<String, Option<String>> =
        std::collections::HashMap::from([(session.to_owned(), None)]);
    loop {
        let count = linked.len();
        let mut pending = Vec::new();
        for mut c in candidates {
            if linked.contains_key(&c.id) {
                tree.partial = true;
                continue;
            }
            let Some(parent) = linked.get(&c.parent) else {
                pending.push(c);
                continue;
            };
            if tree.agents.len() >= LIMIT {
                tree.partial = true;
                break;
            }
            c.node.parent = parent.clone();
            c.node.id = format!(
                "{:x}",
                Sha256::digest(format!(
                    "{path:?}:{:?}:{session}:{}:{parent:?}",
                    request.account, c.id
                ))
            );
            let selected = branch == Some(c.node.id.as_str());
            let before = if codex_mode {
                stamp(&c.path, false)
            } else {
                None
            };
            let sidecar = (!codex_mode).then(|| c.path.with_extension("meta.json"));
            let Some(page) = c.verify(
                codex_mode,
                &roots,
                (request, selected),
                &mut verified,
                &mut bytes,
                &owner,
            ) else {
                tree.partial = true;
                continue;
            };
            if let Some(sidecar) = sidecar {
                watch.files.push((sidecar, c.sidecar_stamp));
            } else if let Some((len, _)) = before {
                watch.codex.push((c.path.clone(), len));
            }
            if selected {
                tree.page = page
            }
            linked.insert(c.id, Some(c.node.id.clone()));
            tree.agents.push(c.node);
        }
        if count == linked.len() || pending.is_empty() {
            break;
        }
        candidates = pending;
    }
    if branch.is_some() && tree.page.is_none() {
        return None;
    }
    tree.agents.sort_by_key(|n| (n.started_at, n.id.clone()));
    if watch_changes && request.before.is_none() {
        if let Ok(mut slot) = WATCH.lock() {
            *slot = Some((path.to_owned(), std::sync::Arc::new(Mutex::new(watch))));
        }
    }
    Some(tree)
}
pub(crate) async fn load(
    webview: tauri::Webview,
    agent: String,
    session: String,
    account: Option<String>,
    branch: Option<String>,
    before: Option<String>,
) -> Result<Tree, String> {
    webview
        .state::<crate::pty::AppState>()
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    if !sessions::is_uuid(&session) || (before.is_some() && branch.is_none()) {
        return Err(ERROR.into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let path =
            transcript(&webview, &agent, &session, account.as_deref())?.map_err(|_| ERROR)?;
        let Some(path) = path else {
            return if branch.is_none() {
                Ok(Tree::default())
            } else {
                Err(ERROR.into())
            };
        };
        let _guard = guard(path.parent().ok_or(ERROR)?).ok_or(ERROR)?;
        let file = open_plain(&path, false).ok_or(ERROR)?;
        if agent == "codex" && !sessions::codex::rollout_matches(&file, &session) {
            return Err(ERROR.into());
        }
        build(
            &path,
            &session,
            agent == "codex",
            branch.as_deref(),
            Request {
                account: account.as_deref(),
                before: before.as_deref(),
                detail: None,
            },
        )
        .ok_or_else(|| ERROR.to_owned())
    })
    .await
    .map_err(|_| ERROR.to_owned())?
}
#[cfg(windows)]
mod task_receipts;
#[cfg(windows)]
pub(crate) use task_receipts::task_branches;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    #[test]
    fn header_watch_detects_first_agent_and_child_appends() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("subagents");
        let mut watch = Watch::default();
        watch.directory(&dir);
        assert!(!watch.changed());
        fs::create_dir(&dir).unwrap();
        assert!(watch.changed());
        let child = dir.join("agent-x.jsonl");
        fs::write(&child, "running").unwrap();
        let mut watch = Watch::default();
        watch.files.push((child.clone(), stamp(&child, false)));
        assert!(!watch.changed());
        fs::write(&child, "completed").unwrap();
        assert!(watch.changed());
    }

    #[test]
    fn header_watch_ignores_token_counts_and_handles_split_completion() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("child.jsonl");
        let output = r#"{"type":"event_msg","payload":{"type":"token_count"}}"#;
        let done = r#"{"type":"event_msg","payload":{"type":"task_complete"}}"#;
        let mut watch = Watch::default();
        watch.codex.push((path.clone(), 0));
        fs::write(&path, format!("{output}\n{}", &done[..18])).unwrap();
        assert!(!watch.changed());
        fs::write(&path, format!("{output}\n{done}\n")).unwrap();
        assert!(watch.changed());
        assert!(!watch.changed());
    }

    #[test]
    fn header_watch_detects_claude_finish_during_discovery() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("agent-child.jsonl");
        let meta = path.with_extension("meta.json");
        fs::write(&meta, "{}").unwrap();
        let candidate = claude(path, ROOT, &mut 4096).unwrap();
        fs::write(&meta, r#"{"finished":true}"#).unwrap();
        let mut watch = Watch::default();
        watch.files.push((meta, candidate.sidecar_stamp));
        assert!(watch.changed());
    }

    const ROOT: &str = "11111111-1111-4111-8111-111111111111";
    const A: &str = "22222222-2222-4222-8222-222222222222";
    const B: &str = "33333333-3333-4333-8333-333333333333";
    const C: &str = "44444444-4444-4444-8444-444444444444";
    fn fixture() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("2026/12/23");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("rollout-day-{ROOT}.jsonl"));
        fs::write(
            &path,
            json!({"type":"session_meta","payload":{"id":ROOT}}).to_string(),
        )
        .unwrap();
        (tmp, path)
    }
    fn seed(root: &Path, id: &str, parent: &str) {
        let path = root.with_file_name(format!("rollout-day-{id}.jsonl"));
        let h = json!({"type":"session_meta","timestamp":"2026-01-01T00:00:00Z","payload":{"id":id,"source":{"subagent":{"thread_spawn":{"agent_role":"Developer","agent_path":"/root/Alpha","parent_thread_id":parent}}},"subagent_history_start_ordinal":1}});
        let inherited = json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"private"}]}});
        let task = json!({"type":"response_item","payload":{"type":"agent_message","author":"/root","recipient":"/root/Alpha","content":[{"type":"input_text","text":"task"}]}});
        let context = json!({"type":"turn_context","payload":{"model":"alpha","effort":"medium"}});
        let done = json!({"type":"event_msg","timestamp":"2026-01-01T00:01:00Z","payload":{"type":"task_complete"}});
        fs::write(
            path,
            format!("{h}\n{inherited}\n{context}\n{task}\n{done}\n"),
        )
        .unwrap();
    }
    #[test]
    fn encrypted_agent_message_has_a_readable_placeholder_without_ciphertext() {
        let (_tmp, root) = fixture();
        seed(&root, A, ROOT);
        let path = root.with_file_name(format!("rollout-day-{A}.jsonl"));
        let mut content = fs::read_to_string(&path).unwrap();
        for (author, recipient) in [("/root", "/root/Alpha"), ("/root/Alpha", "/root")] {
            let item = json!({"type":"response_item","payload":{
                "type":"agent_message","author":author,"recipient":recipient,
                "content":[{"type":"input_text","text":"Message Type: MESSAGE\nPayload:\n"},
                    {"type":"encrypted_content","encrypted_content":"hidden-sentinel"}]
            }});
            content.push_str(&format!("{item}\n"));
        }
        fs::write(path, content).unwrap();
        let tree = build(&root, ROOT, true, None, Request::default()).unwrap();
        let child = &tree.agents[0].id;
        let result = build(&root, ROOT, true, Some(child), Request::default()).unwrap();
        let page = serde_json::to_string(&result.page.unwrap()).unwrap();
        assert_eq!(page.matches("Message body unavailable").count(), 2);
        assert!(page.contains("task") && page.contains("Message Type: MESSAGE"));
        assert!(!page.contains("hidden-sentinel"));
    }

    #[test]
    fn codex_tree_revalidates_ancestry_and_hides_fork() {
        let (_tmp, root) = fixture();
        seed(&root, A, ROOT);
        seed(&root, B, A);
        seed(&root, C, C);
        let list = build(&root, ROOT, true, None, Request::default()).unwrap();
        assert_eq!(list.agents.len(), 2);
        let child = list.agents.iter().find(|c| c.parent.is_some()).unwrap();
        assert_eq!(child.title, "Alpha");
        assert_eq!(child.role.as_deref(), Some("Developer"));
        assert_eq!(child.model.as_deref(), Some("alpha"));
        assert_eq!(child.effort.as_deref(), Some("medium"));
        assert_eq!(child.state, "completed");
        assert_eq!(child.ended_at.unwrap() - child.started_at.unwrap(), 60_000);
        let read = || build(&root, ROOT, true, Some(&child.id), Request::default());
        let page = read().unwrap().page.unwrap();
        assert_eq!(page.messages.len(), 1);
        assert!(serde_json::to_string(&page).unwrap().contains("task"));
        assert!(build(
            &root,
            ROOT,
            true,
            Some(&child.id),
            Request {
                account: Some("other"),
                ..Default::default()
            }
        )
        .is_none());
        seed(&root, A, C);
        assert!(read().is_none());
    }
    #[test]
    fn codex_older_page_stops_at_nonzero_fork_floor() {
        let (_tmp, root) = fixture();
        seed(&root, A, ROOT);
        let path = root.with_file_name(format!("rollout-day-{A}.jsonl"));
        let original = fs::read_to_string(&path).unwrap();
        let mut lines = original.lines();
        let h = lines.next().unwrap();
        let inherited = lines.next().unwrap();
        let task = lines.nth(1).unwrap();
        fs::write(
            &path,
            format!("{h}\n{inherited}\n{}", format!("{task}\n").repeat(61)),
        )
        .unwrap();
        let list = build(&root, ROOT, true, None, Request::default()).unwrap();
        let id = &list.agents[0].id;
        let first = build(&root, ROOT, true, Some(id), Request::default())
            .unwrap()
            .page
            .unwrap();
        assert_eq!(first.messages.len(), 60);
        let older = build(
            &root,
            ROOT,
            true,
            Some(id),
            Request {
                before: Some(first.older.as_deref().unwrap()),
                ..Default::default()
            },
        )
        .unwrap()
        .page
        .unwrap();
        assert_eq!(older.messages.len(), 1);
        assert!(older.older.is_none());
        assert!(!serde_json::to_string(&older).unwrap().contains("private"));
    }

    #[test]
    fn incomplete_scan_cannot_promote_an_unseen_parent() {
        let (_tmp, root) = fixture();
        let file = root.with_file_name("agent-a.jsonl");
        fs::write(
            file.with_extension("meta.json"),
            r#"{"parentAgentId":"missing"}"#,
        )
        .unwrap();
        let mut candidates = [claude(file, ROOT, &mut 4096).unwrap()];
        let mut partial = true;
        recover_missing_parents(&mut candidates, ROOT, &mut partial);
        assert_eq!(candidates[0].parent, "missing");
    }

    #[test]
    fn lineage_includes_a_complete_record_on_the_tail_boundary() {
        let (_tmp, root) = fixture();
        let window = 8 * 1024 * 1024;
        let source = json!({"type":"derived-from","v":1,"sessionId":ROOT,"sessions":[
            {"type":"claude_code_session","via":"branch","id":A}
        ]});
        let mut contents = vec![b' '; window];
        contents.push(b'\n');
        contents.extend_from_slice(format!("{source}\n").as_bytes());
        contents.resize(2 * window + 1, b' ');
        fs::write(&root, contents).unwrap();
        assert!(lineage(&root, ROOT).contains(A));
    }

    #[test]
    fn copied_claude_parent_and_current_reviewer_are_both_reachable() {
        let (_tmp, root) = fixture();
        let folder = root.with_extension("").join("subagents");
        fs::create_dir_all(&folder).unwrap();
        let source = json!({"type":"derived-from","v":1,"sessionId":ROOT,"sessions":[
            {"type":"claude_code_session","via":"branch","id":A},
            {"type":"claude_code_session","via":"unrelated","id":B}
        ]});
        fs::write(&root, format!("{source}\n")).unwrap();
        let row = |id: &str, agent: &str, text: &str| json!({"type":"user","sessionId":id,"isSidechain":true,"agentId":agent,"message":{"content":text}});
        let rows = [
            row(A, "a", "inherited"),
            row(B, "a", "foreign"),
            json!({"agentId":"a","sessionId":A,"type":"user","message":{"content":"unmarked"}}),
            json!({"agentId":"a","sessionId":ROOT,"isSidechain":false,"type":"user","message":{"content":"main"}}),
            row(ROOT, "x", "wrong-agent"),
            row(ROOT, "a", "continued"),
        ];
        fs::write(
            folder.join("agent-a.jsonl"),
            rows.iter().map(|r| format!("{r}\n")).collect::<String>(),
        )
        .unwrap();
        fs::write(
            folder.join("agent-b.jsonl"),
            format!("{}\n", row(ROOT, "b", "review")),
        )
        .unwrap();
        fs::write(folder.join("agent-b.meta.json"), r#"{"parentAgentId":"a"}"#).unwrap();
        let list = build(&root, ROOT, false, None, Request::default()).unwrap();
        assert_eq!(list.agents.len(), 2);
        let id = list
            .agents
            .iter()
            .find_map(|n| n.parent.as_deref())
            .unwrap();
        let read = || build(&root, ROOT, false, Some(id), Request::default());
        let page = read().unwrap().page.unwrap();
        assert_eq!(page.messages.len(), 2);
        let text = serde_json::to_string(&page).unwrap();
        assert!(text.contains("inherited") && text.contains("continued"));
        assert!(!text.contains("foreign") && !text.contains("wrong-agent"));
        fs::write(
            folder.join("agent-c.jsonl"),
            format!("{}\n", row(A, "c", "orphan")),
        )
        .unwrap();
        fs::write(
            folder.join("agent-c.meta.json"),
            r#"{"parentAgentId":"missing"}"#,
        )
        .unwrap();
        let recovered = build(&root, ROOT, false, None, Request::default()).unwrap();
        assert_eq!(recovered.agents.len(), 3);
        assert!(recovered.partial);
        fs::write(&root, format!("{}\n", source.to_string().replace(ROOT, C))).unwrap();
        assert!(read().is_none());
    }
    #[test]
    fn claude_scoped_sidechain_pages() {
        let (_tmp, root) = fixture();
        let folder = root.with_extension("").join("subagents");
        fs::create_dir_all(&folder).unwrap();
        for (id, parent) in [("a", None), ("b", Some("a")), ("c", Some("missing"))] {
            let mut rows = String::new();
            for i in 0..65 {
                let row = json!({"sessionId":ROOT,"type":"user","agentId":id,"isSidechain":true,"message":{"content":format!("hello {i}")}});
                rows.push_str(&format!("{row}\n"));
            }
            let meta = json!({"agentType":"tester","description":"Example","parentAgentId":parent,"finished":true});
            fs::write(folder.join(format!("agent-{id}.jsonl")), rows).unwrap();
            fs::write(
                folder.join(format!("agent-{id}.meta.json")),
                meta.to_string(),
            )
            .unwrap();
        }
        let list = build(&root, ROOT, false, None, Request::default()).unwrap();
        assert_eq!(list.agents.len(), 3);
        assert!(list.partial);
        let child = list.agents.iter().find(|c| c.parent.is_some()).unwrap();
        let read = |id: &str, before: Option<&str>| {
            build(
                &root,
                ROOT,
                false,
                Some(id),
                Request {
                    before,
                    ..Default::default()
                },
            )
        };
        let page = read(&child.id, None).unwrap().page.unwrap();
        assert_eq!(page.messages.len(), 60);
        let cursor = page.older.as_deref().unwrap();
        assert_eq!(
            read(&child.id, Some(cursor))
                .unwrap()
                .page
                .unwrap()
                .messages
                .len(),
            5
        );
        assert!(read(child.parent.as_deref().unwrap(), Some(cursor)).is_none());
        assert!(read("../agent-a", None).is_none());
        fs::write(
            folder.join("agent-b.jsonl"),
            json!({"agentId":"b","sessionId":C}).to_string(),
        )
        .unwrap();
        assert!(read(&child.id, None).is_none());
    }
    #[test]
    #[ignore = "explicit local read-only smoke check"]
    fn smoke_agent_counts() {
        let path = PathBuf::from(std::env::var_os("TREE_SMOKE_ROOT").unwrap());
        let id = std::env::var("TREE_SMOKE_ID").unwrap();
        let codex_mode = path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("rollout-");
        let start = Instant::now();
        let list = build(&path, &id, codex_mode, None, Request::default()).unwrap();
        eprintln!("partial {}", list.partial);
        eprintln!(
            "{} agents, {} with model, {} with effort in {:?}",
            list.agents.len(),
            list.agents.iter().filter(|n| n.model.is_some()).count(),
            list.agents.iter().filter(|n| n.effort.is_some()).count(),
            start.elapsed()
        );
        let mut count = 0;
        for node in list.agents.iter().rev().take(3) {
            let page = build(&path, &id, codex_mode, Some(&node.id), Request::default())
                .unwrap()
                .page
                .unwrap();
            count += page.messages.len();
        }
        eprintln!("{count} visible rows");
        assert!(count > 0);
    }
}
