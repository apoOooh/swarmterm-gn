//! Optional labels for desktop-selected sessions. Never list by "latest in
//! folder" or accept a path to a transcript. One worker services a bounded
//! batch, sharing the Codex index and any rollout walk across each profile.
use crate::{
    remote::TranscriptStore,
    remote_catalog::{guard, open_plain, same_folder, walk, Candidates},
    sessions,
};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::Path,
};
use tauri::Manager;

const MAX_BATCH: usize = 64;
const INDEX_BYTES: u64 = 2 * 1024 * 1024;
const CLAUDE_BYTES: u64 = 256 * 1024;
// A Codex session_meta can itself contain a large block of instructions.
const CODEX_BYTES: u64 = 1024 * 1024 + CLAUDE_BYTES;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    agent_id: String,
    account_id: Option<String>,
    session_id: String,
    cwd: String,
}

pub async fn query(
    window: tauri::WebviewWindow,
    targets: Vec<Target>,
) -> Result<Vec<Option<String>>, String> {
    window
        .state::<crate::pty::AppState>()
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    if targets.len() > MAX_BATCH {
        return Err("Too many title requests".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let accounts = if targets.iter().any(|t| t.account_id.is_some()) {
            crate::accounts::list(window.app_handle()).unwrap_or_default()
        } else {
            Vec::new()
        };
        titles(&targets, &accounts)
    })
    .await
    .map_err(|_| "Session titles unavailable".into())
}

fn titles(targets: &[Target], accounts: &[crate::accounts::AgentAccount]) -> Vec<Option<String>> {
    let mut result = vec![None; targets.len()];
    let mut groups = HashMap::new();
    for (i, t) in targets.iter().enumerate() {
        if sessions::is_uuid(&t.session_id) && Path::new(&t.cwd).is_absolute() {
            groups
                .entry((t.agent_id.as_str(), t.account_id.as_deref()))
                .or_insert_with(Vec::new)
                .push(i);
        }
    }
    for ((agent, account), group) in groups {
        let Some(root) = TranscriptStore::select(agent, account, || Ok(accounts.to_vec()))
            .ok()
            .and_then(TranscriptStore::root)
        else {
            continue;
        };
        if agent == "claude-code" {
            let Some(root) = sessions::share::remote_root(root, account.is_none()) else {
                continue;
            };
            for i in group {
                let t = &targets[i];
                let path = root
                    .join(sessions::claude::encode_project_dir(&t.cwd))
                    .join(format!("{}.jsonl", t.session_id));
                result[i] = claude_title(&path, t);
            }
            continue;
        }
        // The index proves neither membership in this folder nor uniqueness.
        // Perform the bounded rollout walk once per profile, including hits.
        let Some(_root) = guard(&root) else {
            continue;
        };
        let mut paths = Candidates::new();
        if walk(&root, 3, &mut 8192, &mut paths).is_none() {
            continue;
        }
        let names = codex_index(&root);
        for i in group {
            let t = &targets[i];
            let Some(Some((_, path))) = paths.get(&t.session_id) else {
                continue;
            };
            if path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|name| {
                    name.starts_with("rollout-")
                        && name.ends_with(&format!("-{}.jsonl", t.session_id))
                })
            {
                result[i] = codex_title(path, t, names.get(&t.session_id).map(String::as_str));
            }
        }
    }
    result
}

// Discard partial records at a bounded read's edges. A malformed row
// cannot supply a title or a session identity.
fn region(mut file: &File, len: u64, start: u64, limit: u64) -> Option<Vec<u8>> {
    file.seek(SeekFrom::Start(start)).ok()?;
    let count = (len - start).min(limit);
    let mut bytes = vec![0; count as usize];
    file.read_exact(&mut bytes).ok()?;
    if start + count < len {
        let end = bytes.iter().rposition(|&b| b == b'\n')?;
        bytes.truncate(end);
    }
    if start > 0 {
        let first = bytes.iter().position(|&b| b == b'\n')?;
        bytes.drain(..=first);
    }
    Some(bytes)
}

/// root is the selected profile's sessions directory. Codex appends a row
/// for each rename, so later valid entries supersede earlier ones.
pub(crate) fn codex_index(root: &Path) -> HashMap<String, String> {
    fn read(root: &Path) -> Option<HashMap<String, String>> {
        let base = root.parent()?;
        let _parents = guard(base)?;
        let file = open_plain(&base.join("session_index.jsonl"), false)?;
        let len = file.metadata().ok()?.len();
        let data = region(&file, len, len.saturating_sub(INDEX_BYTES), INDEX_BYTES)?;
        let mut names = HashMap::new();
        for line in data.split(|&b| b == b'\n') {
            let Ok(v) = serde_json::from_slice::<Value>(line) else {
                continue;
            };
            let (Some(id), Some(name)) = (v["id"].as_str(), v["thread_name"].as_str()) else {
                continue;
            };
            if sessions::is_uuid(id) {
                if let Some(name) = sessions::clean_title(name) {
                    names.insert(id.to_owned(), name);
                } else {
                    names.remove(id);
                }
            }
        }
        Some(names)
    }
    read(root).unwrap_or_default()
}

#[derive(Default)]
pub(crate) struct ClaudeTitles {
    custom: Option<String>,
    generated: Option<String>,
}

impl ClaudeTitles {
    pub(crate) fn resolve(self) -> Option<String> {
        self.custom.or(self.generated)
    }
}

pub(crate) fn observe_claude_title(v: &Value, id: &str, titles: &mut ClaudeTitles) {
    if v["sessionId"] != id || v["isSidechain"] == true || v["isMeta"] == true {
        return;
    }
    match v["type"].as_str() {
        Some("custom-title") => {
            if let Some(raw) = v["customTitle"].as_str() {
                titles.custom = sessions::clean_title(raw);
            }
        }
        Some("ai-title") => {
            if let Some(title) = v["aiTitle"].as_str().and_then(sessions::clean_title) {
                titles.generated = Some(title);
            }
        }
        _ => {}
    }
}

fn first_prompt(text: &str) -> Option<String> {
    let text = text.trim_start();
    if text.starts_with("# AGENTS.md instructions")
        || text.starts_with("# Context from my IDE setup:")
        || text.starts_with("[Request interrupted")
    {
        return None;
    }
    sessions::clean_title(text)
}

fn input_text(blocks: &Value, kind: &str) -> Option<String> {
    blocks.as_array()?.iter().find_map(|block| {
        if block["type"] != kind {
            return None;
        }
        first_prompt(block["text"].as_str()?)
    })
}

fn claude_title(path: &Path, t: &Target) -> Option<String> {
    let _parents = guard(path.parent()?)?;
    let file = open_plain(path, false)?;
    let len = file.metadata().ok()?.len();
    let head = region(&file, len, 0, CLAUDE_BYTES)?;
    let mut alias = None;
    let mut prompt = None;
    let mut renamed = ClaudeTitles::default();
    let mut verified = false;
    for line in head.split(|&b| b == b'\n').filter(|line| !line.is_empty()) {
        let v: Value = serde_json::from_slice(line).ok()?;
        if v.get("sessionId").is_some_and(|id| id != &t.session_id)
            || v.get("cwd")
                .is_some_and(|cwd| !same_folder(cwd, &t.cwd, &mut alias))
        {
            return None;
        }
        observe_claude_title(&v, &t.session_id, &mut renamed);
        // Distinct folders can encode to the same slug. A title record
        // normally has no cwd, so require a matching main conversation
        // message on this handle before disclosing any metadata.
        if matches!(v["type"].as_str(), Some("user" | "assistant"))
            && v["sessionId"] == t.session_id
            && v.get("cwd").is_some()
            && v["isSidechain"] != true
            && v["isMeta"] != true
            && v["isCompactSummary"] != true
            && v["message"]
                .get("role")
                .is_none_or(|role| role == &v["type"])
            && matches!(v["message"]["content"], Value::String(_) | Value::Array(_))
        {
            verified = true;
            if prompt.is_some() || v["type"] != "user" {
                continue;
            }
            let content = &v["message"]["content"];
            prompt = content
                .as_str()
                .and_then(first_prompt)
                .or_else(|| input_text(content, "text"));
        }
    }
    if !verified {
        return None;
    }
    // A rename can be the last record in a very large conversation. Never
    // use a tail message as a substitute for the user's original prompt.
    if len > CLAUDE_BYTES {
        if let Some(tail) = region(&file, len, len - CLAUDE_BYTES, CLAUDE_BYTES) {
            for line in tail.split(|&b| b == b'\n') {
                let Ok(v) = serde_json::from_slice::<Value>(line) else {
                    continue;
                };
                if v.get("cwd")
                    .is_none_or(|cwd| same_folder(cwd, &t.cwd, &mut alias))
                {
                    observe_claude_title(&v, &t.session_id, &mut renamed);
                }
            }
        }
    }
    renamed.resolve().or(prompt)
}

// Require the first record on this same handle to identify the requested
// rollout. Stop reading as soon as the first genuine user prompt is found.
fn codex_title(path: &Path, t: &Target, indexed: Option<&str>) -> Option<String> {
    let _parents = guard(path.parent()?)?;
    let file = open_plain(path, false)?;
    let mut lines = BufReader::new(file.take(CODEX_BYTES)).split(b'\n');
    let meta: Value = serde_json::from_slice(&lines.next()?.ok()?).ok()?;
    let p = &meta["payload"];
    let mut alias = None;
    if meta["type"] != "session_meta"
        || p["id"] != t.session_id
        || !matches!(p["source"].as_str(), Some("cli" | "vscode"))
        || !same_folder(&p["cwd"], &t.cwd, &mut alias)
    {
        return None;
    }
    if let Some(title) = indexed {
        return Some(title.to_owned());
    }
    for line in lines {
        let v: Value = serde_json::from_slice(&line.ok()?).ok()?;
        let p = &v["payload"];
        if v["type"] == "session_meta"
            || p.get("cwd")
                .is_some_and(|cwd| !same_folder(cwd, &t.cwd, &mut alias))
        {
            return None;
        }
        let title = match (v["type"].as_str(), p["type"].as_str()) {
            (Some("event_msg"), Some("user_message")) => {
                p["message"].as_str().and_then(first_prompt)
            }
            (Some("response_item"), Some("message")) if p["role"] == "user" => {
                input_text(&p["content"], "input_text")
            }
            _ => None,
        };
        if title.is_some() {
            return title;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::AgentAccount;
    use serde_json::json;
    use std::{fs, path::PathBuf};

    const ID: &str = "01a29081-7c1d-4e0a-9b2f-1a2b3c4d5e6f";
    const OTHER: &str = "01a29081-7c1d-4e0a-9b2f-1a2b3c4d5e60";

    fn case(base: &Path, agent: &str, profile: &str) -> (Target, AgentAccount, PathBuf) {
        let home = base.join(profile);
        let account = AgentAccount {
            id: profile.into(),
            agent_id: agent.into(),
            name: profile.into(),
            config_dir: home.to_str().unwrap().into(),
        };
        let t = Target {
            agent_id: agent.into(),
            account_id: Some(profile.into()),
            session_id: ID.into(),
            cwd: base.to_str().unwrap().into(),
        };
        let file = if agent == "codex" {
            home.join("sessions/2026/12/18")
                .join(format!("rollout-first-{ID}.jsonl"))
        } else {
            home.join("projects")
                .join(sessions::claude::encode_project_dir(&t.cwd))
                .join(format!("{ID}.jsonl"))
        };
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        (t, account, file)
    }

    #[test]
    fn remote_titles_index_follows_renames_only_in_the_selected_profile() {
        let tmp = tempfile::tempdir().unwrap();
        let (one, a, first) = case(tmp.path(), "codex", "one");
        let (two, b, second) = case(tmp.path(), "codex", "two");
        let meta = json!({"type":"session_meta","payload":{"id":ID,"cwd":one.cwd,"source":"cli"}});
        for path in [first, second] {
            fs::write(path, meta.to_string()).unwrap();
        }
        let index = Path::new(&a.config_dir).join("session_index.jsonl");
        let row = |id, name| json!({"id": id, "thread_name": name});
        let initial = format!(
            "{}\n{}\nbad\n{}",
            row(ID, "Planning"),
            row(OTHER, "Wrong"),
            row(ID, "Review navigation")
        );
        fs::write(&index, &initial).unwrap();
        let requests = [one, two];
        let accounts = [a, b];
        assert_eq!(
            titles(&requests, &accounts),
            [Some("Review navigation".into()), None]
        );
        fs::write(&index, format!("{initial}\n{}", row(ID, "New name"))).unwrap();
        assert_eq!(
            titles(&requests, &accounts),
            [Some("New name".into()), None]
        );
        assert_eq!(titles(&requests, &[]), [None, None]);
    }

    #[test]
    fn remote_titles_index_requires_unique_matching_rollout_and_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let (t, a, path) = case(tmp.path(), "codex", "one");
        fs::write(
            Path::new(&a.config_dir).join("session_index.jsonl"),
            json!({"id":ID, "thread_name":"Wrong topic"}).to_string(),
        )
        .unwrap();
        let read = || {
            titles(std::slice::from_ref(&t), std::slice::from_ref(&a))
                .pop()
                .unwrap()
        };
        assert_eq!(read(), None);
        let mut meta = json!({"type":"session_meta","payload":{"id":ID,"cwd":tmp.path().join("elsewhere"),"source":"cli"}});
        fs::write(&path, meta.to_string()).unwrap();
        assert_eq!(read(), None);
        meta["payload"]["cwd"] = json!(t.cwd);
        fs::write(&path, meta.to_string().replace(ID, OTHER)).unwrap();
        assert_eq!(read(), None);
        fs::write(&path, meta.to_string()).unwrap();
        assert_eq!(read().as_deref(), Some("Wrong topic"));
        let copy = path.with_file_name(format!("rollout-copy-{ID}.jsonl"));
        fs::copy(&path, copy).unwrap();
        assert_eq!(read(), None);
    }

    #[test]
    fn remote_titles_codex_prompt_requires_an_exact_unique_rollout() {
        let tmp = tempfile::tempdir().unwrap();
        let (t, account, path) = case(tmp.path(), "codex", "one");
        let meta = json!({"type":"session_meta","payload":{"id":ID,"cwd":t.cwd,"source":"cli"}});
        let context = json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"# AGENTS.md instructions for project"},
            {"type":"input_text","text":"<environment_context>synthetic"},
        ]}});
        let user = json!({"type":"event_msg","payload":{"type":"user_message","message":"Explain   the parser"}});
        let source = format!("{meta}\n{context}\n{user}");
        let read = || {
            titles(std::slice::from_ref(&t), std::slice::from_ref(&account))
                .pop()
                .unwrap()
        };
        for bad in [
            source.replace(ID, OTHER),
            source.replace("cli", "exec"),
            user.to_string(),
            format!("\n{user}"),
        ] {
            fs::write(&path, bad).unwrap();
            assert_eq!(read(), None);
        }
        let answer = json!({"type":"response_item","payload":{"type":"message","role":"assistant",
            "content":[{"type":"output_text","text":"Never a title"}]}});
        let question = json!({"type":"response_item","payload":{"type":"message","role":"user",
            "content":[{"type":"input_text","text":"Plan revisions"}]}});
        fs::write(&path, format!("{meta}\n{context}\n{answer}\n{question}")).unwrap();
        assert_eq!(read().as_deref(), Some("Plan revisions"));
        fs::write(&path, &source).unwrap();
        assert_eq!(read().as_deref(), Some("Explain the parser"));
        let copy = path.with_file_name(format!("rollout-copy-{ID}.jsonl"));
        fs::copy(&path, copy).unwrap();
        assert_eq!(read(), None);
    }

    #[test]
    fn remote_titles_claude_needs_a_matching_main_session_for_metadata() {
        let mut label = ClaudeTitles::default();
        for invalid in [
            json!({"type":"custom-title","customTitle":"Other","sessionId":OTHER}),
            json!({"type":"custom-title","customTitle":"Missing id"}),
            json!({"type":"ai-title","aiTitle":"Nested","sessionId":ID,"isSidechain":true}),
            json!({"type":"agent-name","agentName":"Worker","sessionId":ID}),
        ] {
            observe_claude_title(&invalid, ID, &mut label);
        }
        assert_eq!(label.resolve(), None);
    }

    #[test]
    fn remote_titles_claude_rejects_unproven_cwd_and_slug_collisions() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("a-b");
        let collision = tmp.path().join("a_b");
        fs::create_dir(&collision).unwrap();
        let (t, account, path) = case(&folder, "claude-code", "claude");
        assert_eq!(
            sessions::claude::encode_project_dir(&t.cwd),
            sessions::claude::encode_project_dir(collision.to_str().unwrap())
        );
        let name = json!({"type":"custom-title","sessionId":ID,"customTitle":"Other project"});
        let read = || {
            titles(std::slice::from_ref(&t), std::slice::from_ref(&account))
                .pop()
                .unwrap()
        };
        for message in [
            json!({"type":"user","sessionId":ID,"cwd":collision,"message":{"content":"Other folder"}}),
            json!({"type":"user","sessionId":ID,"cwd":folder,"isSidechain":true,"message":{"content":"Nested"}}),
            json!({"type":"user","sessionId":ID,"message":{"content":"Missing cwd"}}),
            json!({"type":"progress","sessionId":ID,"cwd":folder}),
        ] {
            fs::write(&path, format!("{message}\n{name}")).unwrap();
            assert_eq!(read(), None);
        }
        fs::write(&path, name.to_string()).unwrap();
        assert_eq!(read(), None);
    }

    #[test]
    fn remote_titles_claude_prefers_exact_recent_rename_and_skips_synthetic_messages() {
        let tmp = tempfile::tempdir().unwrap();
        let (t, account, path) = case(tmp.path(), "claude-code", "claude");
        let user = json!({"type":"user","sessionId":ID,"cwd":t.cwd,"message":{"content":[
            {"type":"tool_result","content":"Private"},{"type":"text","text":"First question"}]}});
        let mut meta = user.clone();
        meta["isMeta"] = json!(true);
        meta["message"]["content"] = json!("Ignore me");
        let mut source = format!("{meta}\n{user}");
        let read = || {
            titles(std::slice::from_ref(&t), std::slice::from_ref(&account))
                .pop()
                .unwrap()
        };
        fs::write(&path, source.replace(ID, OTHER)).unwrap();
        assert_eq!(read(), None);
        fs::write(&path, &source).unwrap();
        assert_eq!(read().as_deref(), Some("First question"));
        let ai = json!({"type":"ai-title","aiTitle":"Automatic label","sessionId":ID});
        source.push_str(&format!("\n{ai}"));
        fs::write(&path, &source).unwrap();
        assert_eq!(read().as_deref(), Some("Automatic label"));
        let later = json!({"type":"ai-title","aiTitle":"Latest label","sessionId":ID});
        source.push_str(&format!("\n{later}"));
        fs::write(&path, &source).unwrap();
        assert_eq!(read().as_deref(), Some("Latest label"));
        let custom = |id, title| json!({"type":"custom-title","customTitle":title,"sessionId":id});
        let large = json!({"type":"progress","data":"x".repeat(600_000)});
        source.push_str(&format!(
            "\n{large}\n{}\n{}\n{ai}\n{}",
            custom(ID, "Earlier"),
            custom(ID, "New name"),
            custom(OTHER, "Wrong")
        ));
        fs::write(&path, &source).unwrap();
        assert_eq!(read().as_deref(), Some("New name"));
    }
}
