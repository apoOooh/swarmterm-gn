//! Selection metadata stays on the PC. All account paths are resolved
//! from the current registry, and only managed Claude junctions may redirect.
use super::*;
use crate::{accounts::AgentAccount, remote::TranscriptStore};
use serde::Deserialize;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

mod desktop;
#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) use desktop::scan_root;
pub(crate) use desktop::{desktop, DesktopEntry};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Profile {
    agent_id: String,
    account_id: Option<String>,
}

struct Member {
    account: Option<String>,
    identity: String,
    base: PathBuf,
}

struct Store {
    agent: String,
    root: PathBuf,
    members: Vec<Member>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    agent_id: String,
    session_id: String,
    title: String,
    updated_at_ms: u64,
    account_ids: Vec<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner_account_id: Option<Option<String>>,
    history_id: String,
    revision: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Omission {
    reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
}

#[derive(Serialize, Default)]
pub struct PageResult {
    sessions: Vec<Entry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cursor: Option<String>,
    omitted: Vec<Omission>,
}

struct Candidate {
    store: usize,
    id: String,
    path: PathBuf,
    time: u64,
    tie: String,
}

fn hash(value: impl std::fmt::Debug) -> String {
    format!("{:x}", Sha256::digest(format!("{value:?}")))
}

pub(super) fn file_version(file: &File, path: &Path) -> Option<String> {
    let meta = file.metadata().ok()?;
    #[cfg(windows)]
    let key = crate::remote::pages::file_id(file)?;
    #[cfg(unix)]
    let key = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    Some(hash((key, path, meta.len(), meta.modified().ok()?)))
}

/// Never use a displayed name or email to choose a profile. Malformed or
/// ambiguous owner metadata clears the hint rather than falling back.
pub(super) fn observe_owner(v: &serde_json::Value, id: &str, owner: &mut Option<String>) {
    if v["type"] != "session-owner" || v["isSidechain"] == true {
        return;
    }
    *owner = None;
    let (Some(a), Some(o)) = (v["accountUuid"].as_str(), v["organizationUuid"].as_str()) else {
        return;
    };
    if v["sessionId"] == id && sessions::is_uuid(a) && sessions::is_uuid(o) {
        *owner = Some(format!("{a}\0{o}"));
    }
}

impl Store {
    fn resolve(agent: &str, account: Option<&str>, accounts: &[AgentAccount]) -> Option<Self> {
        let selection = TranscriptStore::select(agent, account, || Ok(accounts.to_vec())).ok()?;
        let base = match &selection {
            TranscriptStore::Claude(dir) | TranscriptStore::Codex(dir) => dir
                .clone()
                .or_else(|| sessions::share::default_base(agent))?,
        };
        let _parents = guard_existing(&base)?;
        let root = selection.root()?;
        let identity = crate::account_status::profile_identity(agent, &base);
        let member = Member {
            account: account.map(str::to_owned),
            identity,
            base,
        };
        Some(Self {
            agent: agent.to_owned(),
            root,
            members: vec![member],
        })
    }

    fn codex(&self) -> bool {
        self.agent == "codex"
    }

    fn owner(&self, recorded: Option<&str>) -> Option<Option<String>> {
        if self.codex() {
            return (self.members.len() == 1).then(|| self.members[0].account.clone());
        }
        let login = recorded?;
        let mut matches = self.members.iter().filter(|m| {
            m.identity == crate::account_status::identity_for_login(&m.base, Some(login.to_owned()))
        });
        let one = matches.next()?;
        matches.next().is_none().then(|| one.account.clone())
    }

    fn directory(&self, folder: &str) -> PathBuf {
        if self.codex() {
            self.root.clone()
        } else {
            self.root.join(sessions::claude::encode_project_dir(folder))
        }
    }

    fn paths(&self, folder: &str) -> Result<Candidates, &'static str> {
        let directory = self.directory(folder);
        let mut paths = Candidates::new();
        if let Some(_guard) = guard_existing(&directory).ok_or("unavailable")? {
            let mut left = WALK_LIMIT;
            walk(
                &directory,
                if self.codex() { 3 } else { 0 },
                &mut left,
                &mut paths,
            )
            .ok_or(if left == 0 { "limit" } else { "unavailable" })?;
        }
        Ok(paths)
    }

    fn valid(&self, id: &str, path: &Path) -> bool {
        let Some(stem) = path.file_stem().and_then(|v| v.to_str()) else {
            return false;
        };
        if self.codex() {
            stem.starts_with("rollout-") && stem.ends_with(&format!("-{id}"))
        } else {
            stem == id
        }
    }

    /// One proof per permitted alias. A changed identity, replaced path or
    /// changed transcript invalidates the corresponding selection.
    fn tokens(&self, folder: &str, version: &str, digest: Option<&str>) -> Vec<String> {
        self.members
            .iter()
            .map(|m| {
                hash((
                    &self.agent,
                    &m.account,
                    &m.identity,
                    folder,
                    version,
                    digest,
                ))
            })
            .collect()
    }
}

fn stores(
    profiles: Vec<Profile>,
    accounts: &[AgentAccount],
    omitted: &mut Vec<Omission>,
) -> Vec<Store> {
    let mut groups = BTreeMap::<(String, PathBuf), Store>::new();
    let mut seen = HashSet::new();
    for Profile {
        agent_id,
        account_id,
    } in profiles
    {
        if !seen.insert((agent_id.clone(), account_id.clone())) {
            continue;
        }
        let Some(mut profile) = Store::resolve(&agent_id, account_id.as_deref(), accounts) else {
            omitted.push(Omission {
                reason: "unavailable",
                session_id: None,
            });
            continue;
        };
        let key = (agent_id, profile.root.clone());
        if let Some(existing) = groups.get_mut(&key) {
            existing.members.append(&mut profile.members);
        } else {
            groups.insert(key, profile);
        }
    }
    groups.into_values().collect()
}

fn candidates(stores: &[Store], folder: &str, omitted: &mut Vec<Omission>) -> Vec<Candidate> {
    let mut files = Vec::new();
    for (store, group) in stores.iter().enumerate() {
        let paths = match group.paths(folder) {
            Ok(paths) => paths,
            Err(reason) => {
                omitted.push(Omission {
                    reason,
                    session_id: None,
                });
                continue;
            }
        };
        if paths.len().saturating_add(files.len()) > WALK_LIMIT {
            omitted.push(Omission {
                reason: "limit",
                session_id: None,
            });
            continue;
        }
        for (id, value) in paths {
            let Some((time, path)) = value.filter(|(_, path)| group.valid(&id, path)) else {
                omitted.push(Omission {
                    reason: "unverified",
                    session_id: None,
                });
                continue;
            };
            let tie = hash((&group.agent, &path));
            files.push(Candidate {
                store,
                id,
                path,
                time,
                tie,
            });
        }
    }
    files.sort_unstable_by(|a, b| (b.time, &b.tie).cmp(&(a.time, &a.tie)));
    files
}

fn verify_limit(remote: bool) -> Budget {
    // The full desktop check runs only for the chosen file. Never turn
    // the larger local recovery allowance into a Remote preview allowance.
    let file = if remote { FILE_LIMIT } else { 512 << 20 };
    Budget {
        file,
        sessions: file * 2,
        probes: file * 2,
    }
}

pub(crate) enum Proof<'a> {
    Revision(&'a str),
    Preview(&'a str),
    Copy(&'a str),
    Transfer(&'a str, Option<&'a str>),
}

pub(crate) fn check(
    accounts: &[AgentAccount],
    folder: &str,
    agent: &str,
    id: &str,
    request: Request<'_>,
    proof: Proof<'_>,
    remote: bool,
) -> Option<Response> {
    if !sessions::is_uuid(id) {
        return None;
    }
    let _folder = guard(Path::new(folder))?;
    let store = Store::resolve(agent, request.account, accounts)?;
    let (_, path) = store.paths(folder).ok()?.remove(id)??;
    if !store.valid(id, &path)
        || (!store.codex() && sessions::share::locate(&store.root, id, false).ok()?? != path)
    {
        return None;
    }
    let preview = matches!(proof, Proof::Preview(_)).then_some(request);
    let result = verify(
        &path,
        id,
        folder,
        store.codex(),
        &mut verify_limit(remote),
        preview,
        &mut Skip::Unknown,
    )?;
    let valid = match proof {
        Proof::Copy(digest) => digest == result.history_id,
        Proof::Revision(revision) | Proof::Preview(revision) | Proof::Transfer(revision, _) => {
            let (kind, tokens) = revision.split_once(':')?;
            let digest = match kind {
                "full" => Some(result.history_id.as_str()),
                "desktop" if !remote => None,
                _ => return None,
            };
            let expected = store.tokens(folder, &result.version, digest);
            tokens.split('.').any(|token| expected[0] == token)
        }
    };
    if !valid {
        return None;
    }
    if let Proof::Transfer(_, account) = proof {
        return check(
            accounts,
            folder,
            agent,
            id,
            Request {
                account,
                ..Default::default()
            },
            Proof::Copy(&result.history_id),
            remote,
        );
    }
    Some(result.view)
}

/// Only filename snapshots survive a page. Consume the cursor once,
/// re-resolve registry membership each time and never hold a lock over IO.
struct Remaining {
    scope: String,
    created: Instant,
    files: VecDeque<Candidate>,
}

static CONTINUATIONS: LazyLock<Mutex<HashMap<String, Remaining>>> = LazyLock::new(Default::default);
const LIFETIME: Duration = Duration::from_secs(120);

fn page(
    folder: &str,
    stores: &[Store],
    cursor: Option<&str>,
    mut out: PageResult,
) -> Option<PageResult> {
    let _folder = guard(Path::new(folder))?;
    let scope = hash((
        folder,
        stores
            .iter()
            .map(|s| {
                (
                    &s.agent,
                    &s.root,
                    s.members
                        .iter()
                        .map(|m| (&m.account, &m.identity))
                        .collect::<Vec<_>>(),
                )
            })
            .collect::<Vec<_>>(),
    ));
    let mut files = if let Some(cursor) = cursor {
        let saved = CONTINUATIONS.lock().ok()?.remove(cursor)?;
        if saved.scope != scope || saved.created.elapsed() >= LIFETIME {
            return None;
        }
        out.omitted.clear();
        saved.files
    } else {
        VecDeque::from(candidates(stores, folder, &mut out.omitted))
    };
    let mut budget = verify_limit(true);
    let mut names = HashMap::new();
    let mut checked = 0;
    let mut examined = 0;
    while !files.is_empty() {
        // Stop BEFORE the next candidate so a byte boundary never drops it.
        if examined >= CANDIDATES
            || checked >= SESSIONS
            || out.sessions.len() >= ROWS
            || budget.sessions < FILE_LIMIT
            || budget.probes < FILE_LIMIT
        {
            let cursor = uuid::Uuid::new_v4().to_string();
            let mut registry = CONTINUATIONS.lock().ok()?;
            registry.retain(|_, r| r.created.elapsed() < LIFETIME);
            if registry.len() >= 4 {
                let oldest = registry.iter().min_by_key(|(_, r)| r.created)?.0.clone();
                registry.remove(&oldest);
            }
            registry.insert(
                cursor.clone(),
                Remaining {
                    scope,
                    created: Instant::now(),
                    files,
                },
            );
            out.cursor = Some(cursor);
            break;
        }
        let item = files.pop_front()?;
        examined += 1;
        let store = &stores[item.store];
        let mut skip = Skip::Unknown;
        let result = verify(
            &item.path,
            &item.id,
            folder,
            store.codex(),
            &mut budget,
            None,
            &mut skip,
        );
        if skip != Skip::Unrelated {
            checked += 1;
        }
        let Some(result) = result else {
            let reason = match skip {
                Skip::Unrelated => continue,
                Skip::Unknown => "unavailable",
                Skip::Unverified => "unverified",
                Skip::Oversized => "oversized",
            };
            out.omitted.push(Omission {
                reason,
                session_id: (skip != Skip::Unknown).then_some(item.id),
            });
            continue;
        };
        let title = if store.codex() {
            names
                .entry(item.store)
                .or_insert_with(|| codex_index(&store.root))
                .remove(&item.id)
        } else {
            None
        };
        out.sessions.push(Entry {
            agent_id: store.agent.clone(),
            session_id: item.id,
            title: title.unwrap_or(result.title),
            updated_at_ms: item.time,
            account_ids: store.members.iter().map(|m| m.account.clone()).collect(),
            owner_account_id: store.owner(result.owner.as_deref()),
            revision: format!(
                "full:{}",
                store
                    .tokens(folder, &result.version, Some(&result.history_id))
                    .join(".")
            ),
            history_id: result.history_id,
        });
    }
    Some(out)
}

pub(crate) fn list(
    folder: &str,
    profiles: Vec<Profile>,
    cursor: Option<&str>,
    accounts: &[AgentAccount],
) -> Option<PageResult> {
    if profiles.is_empty() || profiles.len() > 128 {
        return None;
    }
    let mut out = PageResult::default();
    let groups = stores(profiles, accounts, &mut out.omitted);
    page(folder, &groups, cursor, out)
}
