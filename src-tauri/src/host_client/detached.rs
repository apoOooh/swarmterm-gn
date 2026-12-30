//! Host panes a restarted app has not taken over yet (SWA-56).
//!
//! The set is fixed at the boot connection: whatever the host holds then
//! survived the previous app instance. It is never recomputed as "host list
//! minus the app's map" — a same-id respawn removes the old generation from
//! the map before the host has processed its `kill`, and a recomputed set
//! would then offer that dying generation for attach instead of letting the
//! new `create` through. An entry only leaves when it is attached, closed
//! (keep/release/expiry) or reported gone by the host.
//!
//! Who decides what to close: the renderer, once it has loaded the saved
//! workspaces (`keep` = every pane id they reference). A pane no snapshot
//! knows can never be shown again. If the renderer never reports, `expire`
//! closes everything, so detached panes cannot keep the host from idling
//! out forever.
//!
//! Several hosts can hold detached panes (SWA-82: after an update the old
//! host keeps its panes, the new one takes new panes), so every entry
//! remembers the data dir of its host.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedPane {
    pub terminal_id: String,
    pub spawn_id: String,
    pub pid: Option<u32>,
    pub cwd: String,
    /// `create`'s meta: agentId, worktreeMode, repoRoot, claudeConfigDir.
    pub meta: Value,
    /// Data dir of the host that runs it (app side only).
    #[serde(skip)]
    pub host: PathBuf,
}

impl DetachedPane {
    /// Only the renderer copy goes through this projection. The original
    /// host metadata (including the session bearer) stays available to Rust
    /// when it attaches the surviving PTY.
    pub fn for_renderer(&mut self, profiles: &[crate::accounts::AgentAccount]) {
        let Some(meta) = self.meta.as_object_mut() else {
            return;
        };
        let agent = meta.get("agentId").and_then(Value::as_str);
        if matches!(agent, Some("claude-code" | "codex")) {
            // Older desktop hosts only carried the exact profile path.
            // An absent or ambiguous owner must remain unknown, never Default.
            let owner = match meta.get("claudeConfigDir") {
                Some(Value::String(dir)) => {
                    let mut matching = profiles
                        .iter()
                        .filter(|p| Some(p.agent_id.as_str()) == agent && p.config_dir == *dir);
                    matching
                        .next()
                        .filter(|_| matching.next().is_none())
                        .map(|p| Value::String(p.id.clone()))
                }
                Some(Value::Null) => Some(Value::Null),
                None => meta
                    .get("accountId")
                    .filter(|v| v.is_null() || v.is_string())
                    .cloned(),
                _ => None,
            };
            let stated = meta.remove("accountId");
            if let Some(owner) = owner.filter(|v| stated.as_ref().is_none_or(|s| s == v)) {
                meta.insert("accountId".into(), owner);
            }
        }
        meta.retain(|key, _| {
            matches!(
                key.as_str(),
                "agentId" | "accountId" | "sessionId" | "fresh"
            )
        });
        if let Some(fresh) = meta.get_mut("fresh").and_then(Value::as_object_mut) {
            fresh.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "workspaceId" | "workspaceName" | "name" | "sessionId"
                )
            });
        }
    }

    fn from_info(v: &Value, host: &Path) -> Option<Self> {
        Some(DetachedPane {
            terminal_id: v["terminalId"].as_str()?.to_string(),
            spawn_id: v["spawnId"].as_str()?.to_string(),
            pid: v["pid"].as_u64().map(|p| p as u32),
            cwd: v["cwd"].as_str().unwrap_or("").to_string(),
            meta: v["meta"].clone(),
            host: host.to_path_buf(),
        })
    }
}

#[derive(Default)]
pub struct Detached {
    panes: HashMap<String, DetachedPane>,
    settled: bool,
    /// Hosts whose list was taken. Of the others nobody knows what they run.
    listed: HashSet<PathBuf>,
    /// Generations to be closed. The host may be out of reach just then, and
    /// must not bring them back with its next list.
    closing: HashSet<(String, String)>,
    /// Taken, and the host has not answered the attach yet. Such a pane is
    /// in no other list, and a cleanup must not mistake it for an orphan.
    /// Pane id to the host's data dir.
    attaching: HashMap<String, PathBuf>,
}

impl Detached {
    /// From the boot connection's `list`.
    #[cfg(test)]
    pub fn from_list(list: &[Value]) -> Self {
        let mut d = Detached::default();
        d.add(list, Path::new("h"));
        d
    }

    /// Take one host's boot `list`, in place of an earlier one. Returns what
    /// the caller closes on `host`: panes given up before, and ids another
    /// host already holds (they are unique per app instance, so a second copy
    /// can only be a leftover).
    pub fn add(&mut self, list: &[Value], host: &Path) -> Vec<String> {
        self.drop_host(host);
        self.listed.insert(host.to_path_buf());
        let mut dupes = Vec::new();
        for p in list.iter().filter_map(|v| DetachedPane::from_info(v, host)) {
            let given_up = (p.terminal_id.clone(), p.spawn_id.clone());
            if self.panes.contains_key(&p.terminal_id) || self.closing.contains(&given_up) {
                dupes.push(p.terminal_id);
            } else {
                self.panes.insert(p.terminal_id.clone(), p);
            }
        }
        dupes
    }

    /// The connection to this host is gone and will list its panes again.
    pub fn drop_host(&mut self, host: &Path) {
        self.panes.retain(|_, p| p.host != host);
    }

    /// Whether any detached pane runs on the host with this data dir.
    pub fn any_on(&self, host: &Path) -> bool {
        // A cut-off attach is tried again on the host's next connection.
        let waiting = self.panes.values().map(|p| &p.host);
        waiting.chain(self.attaching.values()).any(|h| h == host)
    }

    pub fn contains(&self, id: &str) -> bool {
        self.panes.contains_key(id)
    }

    pub fn list(&self) -> Vec<DetachedPane> {
        let mut out: Vec<_> = self.panes.values().cloned().collect();
        out.sort_by(|a, b| a.terminal_id.cmp(&b.terminal_id));
        out
    }

    /// Hand the pane to `create_terminal` for attach. Single use: a later
    /// create with the same id spawns a new generation.
    pub fn take(&mut self, id: &str) -> Option<DetachedPane> {
        self.panes.remove(id)
    }

    pub fn knows(&self, host: &Path) -> bool {
        self.listed.contains(host)
    }

    pub fn begin_attach(&mut self, id: &str, host: &Path) {
        self.attaching.insert(id.to_string(), host.to_owned());
    }

    /// Answered: shown by now, put back or gone.
    pub fn end_attach(&mut self, id: &str) {
        self.attaching.remove(id);
    }

    /// `list`, or nothing while a pane is being attached: it is in no list.
    pub fn list_at_rest(&self) -> Option<Vec<DetachedPane>> {
        self.attaching.is_empty().then(|| self.list())
    }

    /// Panes the app still wants: not opened yet or being attached.
    pub fn wanted(&self) -> HashSet<String> {
        let attaching = self.attaching.keys();
        self.panes.keys().chain(attaching).cloned().collect()
    }

    /// The connection broke before the attach was answered.
    pub fn put_back(&mut self, pane: DetachedPane) {
        self.panes.entry(pane.terminal_id.clone()).or_insert(pane);
    }

    /// The host of this pane, if it is still detached.
    pub fn host(&self, id: &str) -> Option<PathBuf> {
        self.panes.get(id).map(|p| p.host.clone())
    }

    /// The host reported this generation removed or exited.
    pub fn gone(&mut self, id: &str, spawn_id: &str) {
        if self.panes.get(id).is_some_and(|p| p.spawn_id == spawn_id) {
            self.panes.remove(id);
        }
    }

    /// The renderer's verdict: `ids` may still be opened. Returns the panes
    /// to close.
    pub fn keep(&mut self, ids: &HashSet<String>) -> Vec<DetachedPane> {
        self.settled = true;
        let close: Vec<String> = self
            .panes
            .keys()
            .filter(|id| !ids.contains(*id))
            .cloned()
            .collect();
        self.release(&close)
    }

    /// A saved workspace was forgotten: its panes can never be opened.
    pub fn release(&mut self, ids: &[String]) -> Vec<DetachedPane> {
        let close: Vec<_> = ids.iter().filter_map(|id| self.panes.remove(id)).collect();
        let keys = close
            .iter()
            .map(|p| (p.terminal_id.clone(), p.spawn_id.clone()));
        self.closing.extend(keys);
        close
    }

    /// No verdict in time: close everything still detached.
    pub fn expire(&mut self) -> Vec<DetachedPane> {
        if self.settled {
            return Vec::new();
        }
        self.settled = true;
        let all: Vec<String> = self.panes.keys().cloned().collect();
        self.release(&all)
    }
}

/// Panes a host still runs although this app neither waits to attach them
/// nor shows them. `shown` maps the app's panes to their generation. An id
/// shown with another generation was started again here, so the listed one
/// is a second run of the same session even while it is detached.
pub fn unseen(
    listed: &[Value],
    host: &Path,
    detached: &HashSet<String>,
    shown: &HashMap<String, String>,
) -> Vec<DetachedPane> {
    listed
        .iter()
        .filter_map(|v| DetachedPane::from_info(v, host))
        .filter(|p| match shown.get(&p.terminal_id) {
            Some(spawn) => *spawn != p.spawn_id,
            None => !detached.contains(&p.terminal_id),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn info(id: &str, spawn: &str) -> Value {
        json!({"terminalId": id, "spawnId": spawn, "pid": 7, "cwd": "C:\\w",
               "meta": {"agentId": "claude"}, "cols": 80, "rows": 24, "outputTotal": 0})
    }

    fn set(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    fn ids(panes: Vec<DetachedPane>) -> Vec<String> {
        let mut v: Vec<String> = panes.into_iter().map(|p| p.terminal_id).collect();
        v.sort();
        v
    }

    #[test]
    fn renderer_resolves_legacy_owner_and_only_gets_restore_metadata() {
        let mut row = info("a", "g");
        row["meta"] = json!({
            "agentId": "claude-code", "claudeConfigDir": "C:/profile",
            "sessionToken": "synthetic", "task": {"id": 1}, "fresh": {"name": "pane", "extra": true}
        });
        let mut store = Detached::from_list(&[row]);
        let mut pane = store.list().pop().unwrap();
        let a = crate::accounts::AgentAccount {
            id: "p".into(),
            agent_id: "claude-code".into(),
            config_dir: "C:/profile".into(),
            name: "test".into(),
        };
        pane.for_renderer(std::slice::from_ref(&a));
        assert_eq!(
            pane.meta,
            json!({"agentId": "claude-code", "accountId": "p", "fresh": {"name": "pane"}})
        );
        let mut unknown = store.list().pop().unwrap();
        unknown.for_renderer(&[]);
        assert!(unknown.meta.get("accountId").is_none());
        let mut conflict = store.list().pop().unwrap();
        conflict.meta["accountId"] = json!("other");
        conflict.for_renderer(&[a]);
        assert!(conflict.meta.get("accountId").is_none());
        let mut original = store.take("a").unwrap();
        assert_eq!(original.meta["sessionToken"], "synthetic");
        original.meta["claudeConfigDir"] = Value::Null;
        original.for_renderer(&[]);
        assert_eq!(original.meta.get("accountId"), Some(&Value::Null));
    }

    #[test]
    fn boot_list_becomes_the_detached_set() {
        let d = Detached::from_list(&[info("b", "g2"), info("a", "g1"), json!({"bad": 1})]);
        let l = d.list();
        assert_eq!(l.len(), 2);
        assert_eq!(l[0].terminal_id, "a");
        assert_eq!(l[0].meta["agentId"], "claude");
        assert_eq!(l[0].pid, Some(7));
    }

    #[test]
    fn take_is_single_use_so_a_respawn_creates_a_new_generation() {
        let mut d = Detached::from_list(&[info("a", "g1")]);
        assert_eq!(d.take("a").map(|p| p.spawn_id), Some("g1".into()));
        // Respawn of the attached pane (kill, then create with the same id):
        // the dying generation must not be offered again.
        assert!(d.take("a").is_none());
        assert!(!d.contains("a"));
    }

    #[test]
    fn a_new_list_replaces_the_old_one_but_never_revives_what_was_given_up() {
        let (host, other) = (Path::new("h"), Path::new("o"));
        let list = [info("a", "g1"), info("b", "g1"), info("c", "g1")];
        let mut d = Detached::default();
        assert!(!d.knows(host));
        assert!(d.add(&list, host).is_empty() && d.knows(host) && !d.knows(other));
        d.release(&["a".to_string()]);
        // Reconnected: still there, so it is closed now. The rest waits on.
        assert_eq!(d.add(&list[..2], host), ["a"]);
        assert_eq!(d.list().len(), 1);
        assert!(d.contains("b"));
        // Another generation of the id was not given up.
        assert!(d.add(&[info("a", "g2")], host).is_empty());
        assert!(d.contains("a") && !d.contains("b"));
    }

    #[test]
    fn a_pane_whose_attach_was_cut_off_waits_again() {
        let list = [info("a", "g1")];
        let mut d = Detached::from_list(&list);
        let pane = d.take("a").unwrap();
        d.begin_attach("a", Path::new("h"));
        // Another pane reconnects meanwhile and looks for orphans.
        let orphans =
            |d: &Detached| unseen(&list, Path::new("h"), &d.wanted(), &HashMap::new()).len();
        assert!(d.list_at_rest().is_none() && orphans(&d) == 0);
        assert!(d.any_on(Path::new("h")) && !d.any_on(Path::new("other")));
        d.put_back(pane.clone());
        d.end_attach("a");
        assert_eq!(d.list_at_rest(), Some(vec![pane.clone()]));
        assert_eq!(orphans(&d), 0);
        assert_eq!(d.take("a"), Some(pane.clone()));
        assert_eq!(orphans(&d), 1);
        // A newer list may already hold it.
        d.add(&[info("a", "g2")], Path::new("h"));
        d.put_back(pane);
        assert_eq!(d.take("a").unwrap().spawn_id, "g2");
    }

    #[test]
    fn a_pane_off_the_list_that_its_host_still_runs_is_found() {
        let listed = [
            info("waiting", "g1"),
            info("attached", "g1"),
            info("lost", "g1"),
            info("restarted", "g1"),
            info("restarted-and-listed-again", "g1"),
        ];
        let shown = [
            ("attached", "g1"),
            ("restarted", "g2"),
            ("restarted-and-listed-again", "g2"),
        ];
        let shown = shown.map(|(id, g)| (id.to_string(), g.to_string())).into();
        let detached = set(&["waiting", "restarted-and-listed-again"]);
        let found = unseen(&listed, Path::new("h"), &detached, &shown);
        let ids: Vec<_> = found.iter().map(|p| p.terminal_id.as_str()).collect();
        assert_eq!(ids, ["lost", "restarted", "restarted-and-listed-again"]);
        assert!(found.iter().all(|p| p.spawn_id == "g1"));
    }

    #[test]
    fn only_the_listed_generation_is_removed_when_gone() {
        let mut d = Detached::from_list(&[info("a", "g1")]);
        d.gone("a", "other");
        assert!(d.contains("a"));
        d.gone("a", "g1");
        assert!(!d.contains("a"));
    }

    #[test]
    fn keep_closes_what_no_snapshot_references() {
        let mut d = Detached::from_list(&[info("a", "g1"), info("b", "g2")]);
        assert_eq!(ids(d.keep(&set(&["a", "zzz"]))), vec!["b".to_string()]);
        assert!(d.contains("a"));
        // A verdict was given: the expiry no longer closes anything.
        assert!(d.expire().is_empty());
        assert!(d.contains("a"));
    }

    #[test]
    fn release_closes_a_forgotten_workspace_s_panes() {
        let mut d = Detached::from_list(&[info("a", "g1"), info("b", "g2")]);
        assert_eq!(
            ids(d.release(&["b".into(), "x".into()])),
            vec!["b".to_string()]
        );
        assert_eq!(d.list().len(), 1);
    }

    #[test]
    fn without_a_verdict_everything_expires() {
        let mut d = Detached::from_list(&[info("a", "g1"), info("b", "g2")]);
        assert_eq!(ids(d.expire()), vec!["a".to_string(), "b".to_string()]);
        assert!(d.list().is_empty());
    }

    #[test]
    fn panes_of_several_hosts_remember_their_host() {
        let mut d = Detached::default();
        assert!(d.add(&[info("a", "g1")], Path::new("old")).is_empty());
        // The same id on a second host is a leftover the caller closes.
        assert_eq!(
            d.add(&[info("b", "g2"), info("a", "g9")], Path::new("new")),
            vec!["a".to_string()]
        );
        assert_eq!(d.take("a").map(|p| p.host), Some(PathBuf::from("old")));
        assert!(d.any_on(Path::new("new")));
        assert!(!d.any_on(Path::new("old")));
        let closed = d.keep(&set(&[]));
        assert_eq!(closed[0].host, PathBuf::from("new"));
        assert!(!d.any_on(Path::new("new")));
    }
}
