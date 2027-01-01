//! Fast local suggestions. Opening a suggestion always goes through the
//! full verifier. Cache labels and opaque versions only, never prompts or
//! provider IDs beyond what is needed to label a row.
use super::*;
use sessions::SessionEntry;
use std::io::{Seek, SeekFrom};
use std::sync::{LazyLock, Mutex};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopEntry {
    #[serde(flatten)]
    entry: SessionEntry,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    shared_accounts: Vec<Option<String>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    owner_unknown: bool,
    #[serde(skip)]
    matches: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    history_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<String>,
}

impl From<SessionEntry> for DesktopEntry {
    fn from(entry: SessionEntry) -> Self {
        Self {
            entry,
            shared_accounts: vec![],
            owner_unknown: false,
            matches: 0,
            history_id: None,
            revision: None,
        }
    }
}

#[derive(Clone)]
struct Summary {
    title: String,
    owner: Option<Option<String>>,
    history: String,
}

fn summarize(
    file: &mut File,
    store: &Store,
    item: &Candidate,
    folder: &str,
    version: &str,
    duplicate: bool,
) -> Option<Summary> {
    let head = sessions::read_open_head(file)?;
    let (title, owner) = if store.codex() {
        let (id, _, title) = sessions::codex::summary(&head, folder)?;
        if id != item.id {
            return None;
        }
        (title, store.owner(None))
    } else {
        let mut titles = ClaudeTitles::default();
        let mut owner = None;
        let mut date = None;
        let mut observe = |line: &str| {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
                return;
            };
            observe_claude_title(&v, &item.id, &mut titles);
            observe_owner(&v, &item.id, &mut owner);
            if date.is_none()
                && v["sessionId"] == item.id
                && v["isSidechain"] != true
                && v["isMeta"] != true
                && matches!(v["type"].as_str(), Some("user" | "assistant"))
            {
                date = v["timestamp"]
                    .as_str()
                    .and_then(|s| s.get(..10))
                    .filter(|s| s.bytes().all(|b| b.is_ascii_digit() || b == b'-'))
                    .map(str::to_string);
            }
        };
        // Most entries have their first prompt and owner in the head.
        // A later rename is usually in the last few records.
        head.lines().for_each(&mut observe);
        let len = file.metadata().ok()?.len();
        if len > head.len() as u64 {
            let start = (head.len() as u64).max(len.saturating_sub(64 << 10));
            file.seek(SeekFrom::Start(start)).ok()?;
            let mut tail = vec![];
            file.take(64 << 10).read_to_end(&mut tail).ok()?;
            let partial = usize::from(start > head.len() as u64);
            String::from_utf8_lossy(&tail)
                .lines()
                .skip(partial)
                .for_each(observe);
        }
        let title = titles
            .resolve()
            .or_else(|| sessions::claude::extract_title(&head))
            .or_else(|| date.map(|day| format!("Claude session {day}")))
            // A prompt entirely between the two bounded reads is not
            // evidence of an empty session. The row also displays its
            // modification date. A full check still precedes launch.
            .or_else(|| {
                (len > head.len() as u64).then(|| format!("Claude session {}", &item.id[..8]))
            })?;
        (title, store.owner(owner.as_deref()))
    };
    // Only independent stores claiming the same session ID require a
    // byte comparison. A newer timestamp alone never hides another copy.
    let history = if duplicate && file.metadata().ok()?.len() <= 512 << 20 {
        file.rewind().ok()?;
        let mut digest = Sha256::new();
        std::io::copy(&mut file.take((512 << 20) + 1), &mut digest).ok()?;
        format!("{:x}", digest.finalize())
    } else {
        version.to_owned()
    };
    Some(Summary {
        title,
        owner,
        history,
    })
}

fn summary(
    store: &Store,
    item: &Candidate,
    folder: &str,
    duplicate: bool,
) -> Option<(Summary, String)> {
    static CACHE: LazyLock<Mutex<HashMap<String, Option<Summary>>>> =
        LazyLock::new(Default::default);
    let _parents = guard(item.path.parent()?)?;
    let mut file = open_plain(&item.path, false)?;
    let version = file_version(&file, &item.path)?;
    let key = hash((store.tokens(folder, &version, None), duplicate));
    if let Some(old) = CACHE.lock().ok()?.get(&key).cloned() {
        return old.map(|s| (s, version));
    }
    let value = summarize(&mut file, store, item, folder, &version, duplicate);
    if file_version(&file, &item.path)? != version {
        return None;
    }
    let mut cache = CACHE.lock().ok()?;
    if cache.len() >= 4096 {
        cache.clear();
    }
    cache.insert(key, value.clone());
    value.map(|s| (s, version))
}

pub(super) fn suggestions(
    folder: &str,
    stores: &[Store],
    filter: Option<&str>,
) -> Vec<DesktopEntry> {
    let files = candidates(stores, folder, &mut vec![]);
    let mut counts = HashMap::new();
    for f in &files {
        *counts
            .entry((&stores[f.store].agent, &f.id))
            .or_insert(0usize) += 1;
    }
    let mut positions = HashMap::new();
    let mut rows: Vec<DesktopEntry> = Vec::new();
    for f in &files {
        let store = &stores[f.store];
        let Some((data, version)) = summary(store, f, folder, counts[&(&store.agent, &f.id)] > 1)
        else {
            continue;
        };
        let tokens = store.tokens(folder, &version, None).join(".");
        let key = (&store.agent, &f.id, data.history.clone());
        let members = store.members.iter().map(|m| m.account.clone());
        if let Some(&pos) = positions.get(&key) {
            let row: &mut DesktopEntry = &mut rows[pos];
            row.shared_accounts.extend(members);
            row.revision
                .as_mut()
                .unwrap()
                .push_str(&format!(".{tokens}"));
            if let Some(owner) = data.owner {
                row.matches += 1;
                row.owner_unknown = row.matches != 1;
                if !row.owner_unknown {
                    row.entry.account_id = owner;
                }
            }
            continue;
        }
        positions.insert(key, rows.len());
        rows.push(DesktopEntry {
            entry: SessionEntry {
                agent_id: store.agent.clone(),
                account_id: data
                    .owner
                    .clone()
                    .unwrap_or_else(|| store.members[0].account.clone()),
                session_id: f.id.clone(),
                cwd: folder.to_owned(),
                title: data.title,
                updated_at_ms: f.time,
            },
            shared_accounts: members.collect(),
            owner_unknown: data.owner.is_none(),
            matches: usize::from(data.owner.is_some()),
            history_id: Some(data.history),
            revision: Some(format!("desktop:{tokens}")),
        });
    }
    if let Some(id) = filter {
        rows.retain(|row| row.shared_accounts.iter().any(|a| a.as_deref() == Some(id)));
    }
    rows
}

pub(crate) fn desktop(
    folder: &str,
    accounts: &[AgentAccount],
    filter: Option<&str>,
) -> Vec<DesktopEntry> {
    let Some(_folder) = guard(Path::new(folder)) else {
        return vec![];
    };
    let mut profiles: Vec<_> = ["claude-code", "codex"]
        .into_iter()
        .map(|agent| Profile {
            agent_id: agent.into(),
            account_id: None,
        })
        .collect();
    profiles.extend(
        accounts
            .iter()
            .filter(|a| matches!(a.agent_id.as_str(), "claude-code" | "codex"))
            .map(|a| Profile {
                agent_id: a.agent_id.clone(),
                account_id: Some(a.id.clone()),
            }),
    );
    suggestions(folder, &stores(profiles, accounts, &mut vec![]), filter)
}

#[cfg(test)]
pub(crate) fn scan_root(agent: &str, root: &Path, folder: &str) -> Vec<SessionEntry> {
    let store = Store {
        agent: agent.into(),
        root: root.into(),
        members: vec![Member {
            account: None,
            identity: String::new(),
            base: root.into(),
        }],
    };
    suggestions(folder, &[store], None)
        .into_iter()
        .map(|s| s.entry)
        .collect()
}
