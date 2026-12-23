use crate::{
    accounts, mcp::toggle, policy::Lock, pty::AppState, task_install, terminal_env::EnvPlan,
};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, LazyLock, Mutex, Weak,
};
use tauri::{AppHandle, Manager};

/// Host-owned metadata. Explicit Default matters because a missing or
/// malformed account identity must never pick up the default profile's opt-in.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Record {
    version: u8,
    pub(super) agent: String,
    profile: Profile,
    digest: String,
    queue: String,
    variables_set: bool,
}

#[derive(Clone, Serialize, Deserialize)]
enum Profile {
    Default,
    Account(String),
}

impl Record {
    fn account(&self) -> Option<&str> {
        match &self.profile {
            Profile::Default => None,
            Profile::Account(id) => Some(id),
        }
    }

    fn valid(&self, agent: &str, queue: &str) -> bool {
        self.version == 1
            && self.agent == agent
            && known(agent)
            && self.variables_set
            && self.queue == queue
            && self.digest.len() == 64
            && self.digest.bytes().all(|b| b.is_ascii_hexdigit())
            && self
                .account()
                .is_none_or(|id| !id.is_empty() && id != "default")
    }
}

fn known(agent: &str) -> bool {
    crate::agents::AGENTS.iter().any(|(id, _)| *id == agent)
}

/// One event-driven watch per staged version, released with its last pane.
/// Watch the root too so renaming the version directory invalidates it.
struct Health {
    path: PathBuf,
    ready: Arc<AtomicBool>,
    _watch: RecommendedWatcher,
}

fn intact(path: &Path, digest: &str) -> bool {
    path.ancestors()
        .take(3)
        .all(|p| task_install::check_path(p).is_ok())
        && task_install::digest(path).is_ok_and(|computed| computed == digest)
}

fn watch(path: PathBuf, digest: &str) -> Option<Arc<Health>> {
    static WATCHES: LazyLock<Mutex<HashMap<PathBuf, Weak<Health>>>> =
        LazyLock::new(Default::default);
    let mut watches = WATCHES.lock().ok()?;
    watches.retain(|_, v| v.strong_count() > 0);
    if let Some(health) = watches.get(&path).and_then(Weak::upgrade) {
        let ok = intact(&path, digest);
        health.ready.store(ok, Ordering::Release);
        return ok.then_some(health);
    }
    let root = path.parent()?.parent()?;
    let ready = Arc::new(AtomicBool::new(false));
    let flag = ready.clone();
    let target = path.clone();
    let expected = digest.to_owned();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else {
            flag.store(false, Ordering::Release);
            return;
        };
        if !event.kind.is_access()
            && (event.need_rescan() || event.paths.iter().any(|p| target.starts_with(p)))
        {
            flag.store(false, Ordering::Release);
            flag.store(intact(&target, &expected), Ordering::Release);
        }
    })
    .ok()?;
    watcher.watch(root, RecursiveMode::Recursive).ok()?;
    if !intact(&path, digest) {
        return None;
    }
    ready.store(true, Ordering::Release);
    let health = Arc::new(Health {
        path: path.clone(),
        ready,
        _watch: watcher,
    });
    watches.insert(path, Arc::downgrade(&health));
    Some(health)
}

#[derive(Clone)]
pub(crate) struct Pane {
    pub(crate) record: Record,
    health: Arc<Health>,
}

impl Pane {
    pub(super) fn owner(
        &self,
        id: &str,
        generation: String,
        cwd: PathBuf,
    ) -> crate::task_api::Owner {
        crate::task_api::Owner {
            pane: id.to_owned(),
            generation,
            agent: self.record.agent.clone(),
            cwd,
            runner: self.health.path.clone(),
            queue: self.record.queue.clone(),
        }
    }

    pub(super) fn matches(&self, owner: &crate::task_api::Owner) -> bool {
        self.record.agent == owner.agent
            && self.record.queue == owner.queue
            && self.health.path == owner.runner
    }

    pub(super) fn verified(&self, app: &AppHandle) -> bool {
        self.record
            .account()
            .is_none_or(|id| accounts::resolve(app, id, Some(&self.record.agent)).is_ok())
            && swarmterm_task::queue_id().is_ok_and(|id| id == self.record.queue)
            && intact(&self.health.path, &self.record.digest)
    }
    pub(super) fn enabled(&self, state: &AppState) -> bool {
        self.health.ready.load(Ordering::Acquire)
            && !state.admin_policy.is_locked(Lock::Mcp)
            && toggle::is_enabled(&self.record.agent, self.record.account())
    }
}

/// Both backends use this plan. A plain shell has the utility as well, but
/// no selected agent and therefore no model-facing announcement.
pub(crate) fn prepare(
    app: &AppHandle,
    state: &AppState,
    env: &mut EnvPlan,
    agent: Option<&str>,
    account: Option<&accounts::AgentAccount>,
) -> Option<Pane> {
    let (path, queue) = task_install::configure(env, app.path().app_local_data_dir().ok())?;
    let agent = agent.filter(|a| known(a))?;
    let record = Record {
        version: 1,
        agent: agent.to_owned(),
        profile: account.map_or(Profile::Default, |a| Profile::Account(a.id.clone())),
        digest: path.parent()?.file_name()?.to_str()?.to_owned(),
        variables_set: env.get("SWARMTERM_TASK_RUNNER") == path.to_str()
            && env.get("SWARMTERM_TASK_QUEUE_ID") == Some(&queue),
        queue,
    };
    if !record.valid(agent, &record.queue) {
        return None;
    }
    let health = watch(path, &record.digest)?;
    let pane = Pane { record, health };
    announce(env, &pane.record.agent, pane.enabled(state));
    Some(pane)
}

/// Runs on create_terminal's blocking worker. Never trust a renderer snapshot,
/// an ambient variable, or a path supplied in host metadata.
pub(crate) fn restore(app: &AppHandle, meta: &serde_json::Value) -> Option<Pane> {
    let token = meta["sessionToken"].as_str()?;
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let record: Record = serde_json::from_value(meta.get("task")?.clone()).ok()?;
    if !record.valid(meta["agentId"].as_str()?, &swarmterm_task::queue_id().ok()?) {
        return None;
    }
    if let Some(id) = record.account() {
        accounts::resolve(app, id, Some(&record.agent)).ok()?;
    }
    let root = app.path().app_local_data_dir().ok()?;
    task_install::check_path(&root).ok()?;
    let path = root
        .join("task-binaries")
        .join(&record.digest)
        .join(task_install::EXE);
    let health = watch(path, &record.digest)?;
    Some(Pane { record, health })
}

fn announce(env: &mut EnvPlan, agent: &str, enabled: bool) {
    env.remove("SWARMTERM_TASK_HELP");
    if enabled && known(agent) {
        env.set("SWARMTERM_TASK_HELP", super::HINT);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn catalog_launch_capture_preserves_foreign_settings_and_suppresses_disabled_hints() {
        for (agent, _) in crate::agents::AGENTS
            .iter()
            .chain([("shell", ""), ("unknown", "")].iter())
        {
            for enabled in [false, true] {
                let mut env = EnvPlan::default();
                env.set("SWARMTERM_TASK_HELP", "stale");
                env.set("OPENCODE_CONFIG_CONTENT", "user-owned");
                env.set("SWARMTERM_TASK_RUNNER", "verified");
                announce(&mut env, agent, enabled);
                assert_eq!(
                    env.get("SWARMTERM_TASK_HELP"),
                    (enabled && known(agent)).then_some(super::super::HINT)
                );
                assert_eq!(env.get("OPENCODE_CONFIG_CONTENT"), Some("user-owned"));
                assert_eq!(env.get("SWARMTERM_TASK_RUNNER"), Some("verified"));
            }
        }
    }

    #[test]
    fn reattach_requires_explicit_profile_identity_and_matching_version() {
        let mut r = Record {
            version: 1,
            agent: "codex".into(),
            profile: Profile::Default,
            digest: "a".repeat(64),
            queue: "queue".into(),
            variables_set: true,
        };
        assert!(r.valid("codex", "queue"));
        assert!(!r.valid("claude-code", "queue"));
        assert!(!r.valid("codex", "other"));
        let mut missing = serde_json::to_value(&r).unwrap();
        missing.as_object_mut().unwrap().remove("profile");
        assert!(serde_json::from_value::<Record>(missing).is_err());
        r.profile = Profile::Account("private".into());
        assert_eq!(r.account(), Some("private"));
        r.variables_set = false;
        assert!(!r.valid("codex", "queue"));
        r.variables_set = true;
        r.version = 2;
        assert!(!r.valid("codex", "queue"));
        r.version = 1;
        r.digest = "../".repeat(21) + "a";
        assert!(!r.valid("codex", "queue"));
    }

    #[test]
    fn watch_invalidates_all_panes_after_deletion_or_damage_and_rechecks_after_repair() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("version");
        std::fs::create_dir(&sub).unwrap();
        let path = sub.join(task_install::EXE);
        std::fs::write(&path, "original").unwrap();
        let hash = task_install::digest(&path).unwrap();
        let first = watch(path.clone(), &hash).unwrap();
        let second = watch(path.clone(), &hash).unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        let wait = |expected| {
            let deadline = Instant::now() + Duration::from_secs(5);
            while first.ready.load(Ordering::Acquire) != expected {
                assert!(Instant::now() < deadline, "watch did not refresh");
                std::thread::sleep(Duration::from_millis(25));
            }
        };
        std::fs::write(&path, "changed!").unwrap();
        wait(false);
        assert!(watch(path.clone(), &hash).is_none());
        std::fs::write(&path, "original").unwrap();
        wait(true);
        std::fs::remove_file(&path).unwrap();
        wait(false);
    }
}
