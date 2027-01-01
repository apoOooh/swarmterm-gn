//! Account pool wrap-up notice (SWA-113): when a pooled Claude pane's
//! account nears its limit, the agent is told ONCE to finish up and write
//! handoff files before the session moves to another account (SWA-114).
//!
//! Two delivery paths race for one armed slot per pane, and the first wins:
//! - **hook**: the pane's next main-session `PostToolUse` (the `--hook` CLI
//!   sends `tool_session`, `/hook` calls `take_for_hook`) answers
//!   `{"wrapUp":{"dir"}}`, and the CLI hands the agent the fixed text as
//!   `additionalContext` — the agent reads it while it is still working.
//! - **prompt**: the renderer, once the pane is idle, calls
//!   `pool_wrapup_claim` and pastes the returned text as a prompt.
//!
//! Both remove the slot, so the notice arrives exactly once. Rust builds the
//! folder (`app_local_data_dir()/handoffs/<session>`) and the text; the
//! renderer never sends a path, and the CLI re-validates the dir before it
//! prints anything.
//!
//! Lock rule: `wrap_up` is never held together with `terminals`. Callers copy
//! what they need out of `terminals`, release it, then lock `wrap_up`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// The notice, fixed English (user decision 2026-12-11). `{dir}` is the
/// pane's handoff folder; nothing from the pane or the network is ever put in.
pub const WRAP_UP_INSTRUCTION: &str = "Swarmterm: this account is close to its usage limit. The session moves to another account once you are idle. Start no new large work. Let running subagents finish, or stop them at a safe point. Write handoff files into `{dir}`: one per unfinished task or subagent, each with the task, current state and next steps (replace older files there). Then end your turn.";

/// The notice for one handoff folder.
pub fn instruction(dir: &str) -> String {
    WRAP_UP_INSTRUCTION.replace("{dir}", dir)
}

/// Folder name under the app's local data dir.
pub const HANDOFFS: &str = "handoffs";

/// Handoff folders older than this are removed (PRIVACY.md).
pub const KEEP_FOR: Duration = Duration::from_secs(14 * 24 * 60 * 60);

/// Longest cycle key accepted from the renderer (`cycleKeyFor` output).
const MAX_CYCLE_KEY: usize = 256;

/// Near a known reset, let the account recover instead of interrupting it.
const RESET_GUARD_MS: u64 = 20 * 60_000;

/// One armed notice: bound to the pty generation and session it was armed
/// for, so a respawn or a new conversation never receives a stale notice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Slot {
    pub pool: crate::account_pools::AccountPool,
    pub source: Option<String>,
    pub spawn_id: String,
    pub session_id: String,
    pub cycle_key: String,
    pub dir: String,
}

impl Slot {
    pub fn current(&self, app: &tauri::AppHandle) -> bool {
        crate::account_pools::wrapup_current(app, &self.pool, &self.source)
            && self.unexpired(crate::warroom::now_ms())
    }

    /// Threshold cycle keys encode the source and either an epoch-second
    /// reset or the observation time for a window without a known reset.
    fn unexpired(&self, now: u64) -> bool {
        let mut parts = self.cycle_key.split('|');
        if parts.next() != Some(self.source.as_deref().unwrap_or("")) {
            return false;
        }
        let duration = match parts.next() {
            Some("five-hour") => 5 * 3_600_000,
            Some("seven-day") => 7 * 86_400_000,
            _ => return false,
        };
        let Some(value) = parts.next() else {
            return false;
        };
        if parts.next().is_some() {
            return false;
        }
        if let Some(start) = value.strip_prefix("none:") {
            start
                .parse::<u64>()
                .is_ok_and(|at| at <= now && now < at.saturating_add(duration))
        } else {
            value
                .parse::<u64>()
                .is_ok_and(|at| at.saturating_mul(1000) > now.saturating_add(RESET_GUARD_MS))
        }
    }
}

/// Armed notices per terminal id (`AppState.wrap_up`). Memory only.
#[derive(Debug, Default)]
pub struct WrapUps {
    slots: HashMap<String, Slot>,
    pending: HashMap<String, uuid::Uuid>,
}

impl WrapUps {
    /// Folder preparation runs on a worker. Cancellation must invalidate
    /// its result as well as an already visible slot.
    pub fn begin_arm(&mut self, terminal_id: &str) -> uuid::Uuid {
        let token = uuid::Uuid::new_v4();
        self.slots.remove(terminal_id);
        self.pending.insert(terminal_id.to_owned(), token);
        token
    }

    pub fn finish_arm(
        &mut self,
        terminal_id: &str,
        token: uuid::Uuid,
        slot: Slot,
    ) -> Result<(), String> {
        if self.pending.get(terminal_id) != Some(&token) {
            return Err("Wrap-up cancelled".into());
        }
        self.pending.remove(terminal_id);
        // Folder preparation may have taken us into the reset guard.
        if !slot.unexpired(crate::warroom::now_ms()) {
            return Err("Wrap-up cycle is no longer current".into());
        }
        self.arm(terminal_id, slot);
        Ok(())
    }

    /// Arms (or re-arms) the pane's notice; a newer arm replaces an older one.
    pub fn arm(&mut self, terminal_id: &str, slot: Slot) {
        self.slots.insert(terminal_id.to_owned(), slot);
    }

    /// Hook path: the slot, if it was armed for this generation and session.
    /// Taking it removes it, so the prompt path finds nothing afterwards.
    pub fn take_for_hook(
        &mut self,
        terminal_id: &str,
        spawn_id: &str,
        session_id: &str,
    ) -> Option<Slot> {
        let slot = self.slots.get(terminal_id)?;
        if slot.spawn_id != spawn_id || slot.session_id != session_id {
            return None;
        }
        self.slots.remove(terminal_id)
    }

    /// Prompt path: the pending notice, if the slot is still there for this
    /// generation and cycle. `None` = the hook already delivered it (or the
    /// pane moved on): the renderer then writes nothing.
    pub fn claim(
        &mut self,
        terminal_id: &str,
        spawn_id: &str,
        session_id: &str,
        cycle_key: &str,
    ) -> Option<Slot> {
        let slot = self.slots.get(terminal_id)?;
        if slot.spawn_id != spawn_id || slot.session_id != session_id || slot.cycle_key != cycle_key
        {
            return None;
        }
        self.slots.remove(terminal_id)
    }

    /// Renderer gave up (pane left the pool, cycle cancelled), or the PTY
    /// died (`kill_terminal` and `read_loop`, like the War Room auto-leave).
    /// Idempotent.
    pub fn forget(&mut self, terminal_id: &str) {
        self.pending.remove(terminal_id);
        self.slots.remove(terminal_id);
    }

    /// Sessions whose folder must survive the cleanup.
    pub fn armed_sessions(&self) -> HashSet<String> {
        self.slots.values().map(|s| s.session_id.clone()).collect()
    }
}

/// Whether a renderer-sent cycle key is plausible (bounded, printable).
pub fn valid_cycle_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= MAX_CYCLE_KEY && !key.chars().any(char::is_control)
}

/// Payload of the `pool:wrapup` event (camelCase, lockstep with
/// `src/tauri/pool.ts::PoolWrapupEvent`).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolWrapupEvent {
    pub terminal_id: String,
    pub spawn_id: String,
    pub session_id: String,
    pub cycle_key: String,
    pub via: &'static str,
    pub at_ms: u64,
}

/// Answer of `pool_wrapup_arm`.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArmResult {
    pub handoff_dir: String,
}

/// The live spawn id a hook's `tool_session` belongs to, if it names the
/// pane's current generation and the pane runs Claude Code. `live` is the
/// pane's `(spawn_id, agent_id)` copied out of `terminals`.
pub fn tool_session_spawn(
    ts: &crate::hook::SessionMetadata,
    live: Option<(&str, Option<&str>)>,
) -> Option<String> {
    let (spawn_id, agent_id) = live?;
    (ts.agent_id == "claude-code" && ts.matches(spawn_id, agent_id)).then(|| spawn_id.to_owned())
}

#[cfg(windows)]
fn is_reparse(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
}
#[cfg(not(windows))]
fn is_reparse(_: &std::fs::Metadata) -> bool {
    false
}

/// A link or junction: never followed, never deleted through.
fn is_link(meta: &std::fs::Metadata) -> bool {
    meta.file_type().is_symlink() || is_reparse(meta)
}

/// `<root>/<session>`, created if missing, after the folder rules: the root
/// and the folder are plain directories (no reparse point an agent could
/// point elsewhere), no ancestor of the root is inside a git checkout (the
/// agent must not write handoffs into a repository), and the canonical
/// folder sits directly below the canonical root. Returns the folder as
/// built from `root` (not the `\\?\` canonical form the agent would see).
pub fn prepare_dir(root: &Path, session_id: &str) -> Result<PathBuf, String> {
    if !crate::sessions::is_uuid(session_id) {
        return Err("invalid session id".into());
    }
    if !root.is_absolute() {
        return Err("handoff root is not absolute".into());
    }
    if let Some(repo) = root.ancestors().find(|a| a.join(".git").exists()) {
        return Err(format!(
            "handoff root is inside a git checkout ({})",
            crate::files::path::display(repo)
        ));
    }
    std::fs::create_dir_all(root).map_err(|e| format!("handoff root: {e}"))?;
    let meta = std::fs::symlink_metadata(root).map_err(|e| format!("handoff root: {e}"))?;
    if is_link(&meta) || !meta.is_dir() {
        return Err("handoff root is a link or not a folder".into());
    }
    let dir = root.join(session_id);
    match std::fs::symlink_metadata(&dir) {
        Ok(meta) if is_link(&meta) || !meta.is_dir() => {
            return Err("handoff folder is a link or not a folder".into())
        }
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(&dir).map_err(|e| format!("handoff folder: {e}"))?;
        }
        Err(e) => return Err(format!("handoff folder: {e}")),
    }
    let canon_root = std::fs::canonicalize(root).map_err(|e| format!("handoff root: {e}"))?;
    let canon_dir = std::fs::canonicalize(&dir).map_err(|e| format!("handoff folder: {e}"))?;
    if canon_dir.parent() != Some(canon_root.as_path()) {
        return Err("handoff folder resolves outside its root".into());
    }
    // SWA-119: a reused folder keeps its old time otherwise, and the age
    // rule in `cleanup` (another pane's arm, boot) could remove it after its
    // slot was delivered or before boot sees it armed. Best effort: a folder
    // whose time cannot be set only loses that protection.
    let _ = set_dir_mtime(&dir, SystemTime::now());
    Ok(dir)
}

/// A notice requests files but does not prove they exist. Never direct
/// the next agent into a missing, mixed-age, empty or redirected folder.
pub fn current_handoffs(root: &Path, session: &str, notice_ms: u64) -> Option<String> {
    if !crate::sessions::is_uuid(session) {
        return None;
    }
    let dir = root.join(session);
    let _guard = crate::remote_catalog::guard(&dir)?;
    let notice = SystemTime::UNIX_EPOCH.checked_add(Duration::from_millis(notice_ms))?;
    let now = SystemTime::now();
    if now.duration_since(notice).ok()? > KEEP_FOR {
        return None;
    }
    let mut any = false;
    for entry in std::fs::read_dir(&dir).ok()? {
        let file = crate::remote_catalog::open_plain(&entry.ok()?.path(), false)?;
        let meta = file.metadata().ok()?;
        let modified = meta.modified().ok()?;
        if meta.len() == 0 || modified <= notice || modified > now {
            return None;
        }
        any = true;
    }
    let display = crate::files::path::display(&dir);
    deliverable_dir(&display, session).ok()?;
    any.then_some(display)
}

/// Sets a folder's own modification time. Windows opens directories only
/// with FILE_FLAG_BACKUP_SEMANTICS, and FILE_WRITE_ATTRIBUTES is all that
/// `set_modified` needs; the handle never follows a reparse point (the
/// caller already refused those).
#[cfg(windows)]
fn set_dir_mtime(dir: &Path, t: SystemTime) -> std::io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_WRITE_ATTRIBUTES: u32 = 0x0100;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    std::fs::OpenOptions::new()
        .access_mode(FILE_WRITE_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(dir)?
        .set_modified(t)
}

#[cfg(not(windows))]
fn set_dir_mtime(dir: &Path, t: SystemTime) -> std::io::Result<()> {
    std::fs::File::open(dir)?.set_modified(t)
}

/// Newest modification time of a folder and its direct entries (links
/// counted by their own time, never followed).
fn newest_mtime(dir: &Path, own: &std::fs::Metadata) -> Option<SystemTime> {
    let mut newest = own.modified().ok()?;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        if let Ok(t) = entry.metadata().and_then(|m| m.modified()) {
            newest = newest.max(t);
        }
    }
    Some(newest)
}

/// Removes handoff folders nobody needs any more: only UUID-named plain
/// folders directly under `root`, not armed, whose newest file is older than
/// `KEEP_FOR` at `now`. Links, junctions, other names and unreadable entries
/// are left alone. Returns how many were removed. Best effort, never fails.
pub fn cleanup(root: &Path, armed: &HashSet<String>, now: SystemTime) -> usize {
    let Ok(meta) = std::fs::symlink_metadata(root) else {
        return 0;
    };
    if is_link(&meta) || !meta.is_dir() {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !crate::sessions::is_uuid(name) || armed.contains(name) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if is_link(&meta) || !meta.is_dir() {
            continue;
        }
        let Some(newest) = newest_mtime(&path, &meta) else {
            continue;
        };
        if now.duration_since(newest).is_ok_and(|age| age > KEEP_FOR)
            // remove_dir_all does not follow links or junctions below it.
            && std::fs::remove_dir_all(&path).is_ok()
        {
            removed += 1;
        }
    }
    removed
}

/// SWA-119: sessions an arm is preparing right now, counted (two panes may
/// arm the same session). Two `pool_wrapup_arm` calls used to race: one
/// took its keep set (armed slots) before the other armed, so its cleanup
/// could delete the other's old-but-reused folder between prepare and arm.
/// Now every arm registers its session BEFORE the folder work and leaves
/// only AFTER the slot is armed; cleanup reads this set first and the armed
/// slots second, so a session is always in one of the two until its notice
/// is delivered. After that `prepare_dir`'s fresh folder time keeps it.
#[derive(Debug, Default)]
pub struct Preparing {
    sessions: std::sync::Mutex<HashMap<String, usize>>,
}

impl Preparing {
    pub fn begin(&self, session_id: &str) {
        *self
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entry(session_id.to_owned())
            .or_default() += 1;
    }

    pub fn end(&self, session_id: &str) {
        let mut map = self
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(n) = map.get_mut(session_id) {
            *n -= 1;
            if *n == 0 {
                map.remove(session_id);
            }
        }
    }

    pub fn snapshot(&self) -> HashSet<String> {
        self.sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .keys()
            .cloned()
            .collect()
    }
}

/// The process-wide set, plus the lock that serialises cleanup with folder
/// preparation. Lock order: `folder_lock` → `wrap_up` (the keep set reads the
/// armed slots under it); never `terminals`, and nothing takes `folder_lock`
/// while holding `wrap_up`.
pub fn preparing() -> &'static Preparing {
    static SET: std::sync::OnceLock<Preparing> = std::sync::OnceLock::new();
    SET.get_or_init(Preparing::default)
}

pub fn folder_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Leaves `preparing()` on every exit path of an arm, also an early `?`.
pub struct PrepareGuard(String);

impl PrepareGuard {
    pub fn new(session_id: &str) -> Self {
        preparing().begin(session_id);
        Self(session_id.to_owned())
    }
}

impl Drop for PrepareGuard {
    fn drop(&mut self) {
        preparing().end(&self.0);
    }
}

/// `app_local_data_dir()/handoffs`.
pub fn handoffs_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    app.path()
        .app_local_data_dir()
        .map(|d| d.join(HANDOFFS))
        .map_err(|e| e.to_string())
}

/// Boot cleanup, run on a blocking worker by `setup::boot`. An arm may run
/// while it is still going, so it keeps in-flight and armed sessions too.
pub fn cleanup_at_boot(app: &tauri::AppHandle) {
    if let Ok(root) = handoffs_root(app) {
        // Same lock and keep order as `pool_wrapup_arm`.
        let _fs = folder_lock();
        let mut keep = preparing().snapshot();
        use tauri::Manager;
        keep.extend(
            app.state::<crate::pty::AppState>()
                .wrap_up
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .armed_sessions(),
        );
        cleanup(&root, &keep, SystemTime::now());
    }
}

/// `/hook`: hands out the pane's armed slot for a main-session tool call of
/// its live Claude generation, and tells the renderer the notice went out.
/// Returns the folder for the CLI's answer.
pub fn take_for_hook(
    app: &tauri::AppHandle,
    terminal_id: &str,
    ts: &crate::hook::SessionMetadata,
) -> Option<String> {
    use tauri::{Emitter, Manager};
    let state = app.state::<crate::pty::AppState>();
    // Copy the generation out, release `terminals`, then lock `wrap_up`.
    let spawn_id = {
        let terminals = state
            .terminals
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let live = terminals
            .get(terminal_id)
            .map(|t| (t.spawn_id.as_str(), t.agent_id.as_deref()));
        tool_session_spawn(ts, live)
    }?;
    let slot = state
        .wrap_up
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take_for_hook(terminal_id, &spawn_id, &ts.session_id)?;
    if !slot.current(app) {
        return None;
    }
    let _ = app.emit(
        "pool:wrapup",
        &PoolWrapupEvent {
            terminal_id: terminal_id.to_owned(),
            spawn_id: slot.spawn_id,
            session_id: slot.session_id,
            cycle_key: slot.cycle_key,
            via: "hook",
            at_ms: crate::warroom::now_ms(),
        },
    );
    Some(slot.dir)
}

/// `DisableAccountPool` (built into Corp): the wrap-up notice and the
/// hard-limit event are pool features, refused at every point of action —
/// arm, claim and `/hook` — not only greyed out in the renderer.
pub fn pool_allowed(policy: &crate::policy::AdminPolicy) -> Result<(), String> {
    policy.check(crate::policy::Lock::AccountPool)
}

/// The dir `pool_wrapup_arm` built must pass the very check the hook CLI
/// runs before it prints the notice (`hook::valid_wrap_up_dir`). Otherwise
/// the hook path would take the slot and then print nothing — the notice
/// lost although it was "delivered". Refusing to arm leaves the renderer on
/// its no-notice fallback instead.
pub fn deliverable_dir(dir: &str, session_id: &str) -> Result<(), String> {
    if crate::hook::valid_wrap_up_dir(dir, session_id) {
        Ok(())
    } else {
        Err("the handoff folder path cannot be handed to the agent".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const S1: &str = "11111111-2222-4333-8444-555555555555";
    const S2: &str = "22222222-2222-4333-8444-555555555555";

    fn slot(spawn: &str, session: &str, cycle: &str) -> Slot {
        Slot {
            pool: crate::account_pools::AccountPool {
                id: "p".into(),
                name: "test".into(),
                provider: "claude-code".into(),
                members: vec![None, Some("other".into())],
                threshold: 90,
                weekly_threshold: 95,
                when_exhausted: "resume".into(),
            },
            source: None,
            spawn_id: spawn.into(),
            session_id: session.into(),
            cycle_key: cycle.into(),
            dir: format!(r"C:\data\handoffs\{session}"),
        }
    }

    #[test]
    fn pool_wrapup_hook_rejects_stale_threshold_cycles() {
        let now = 2_000_000_000;
        for window in ["five-hour", "seven-day"] {
            assert!(slot("g", S1, &format!("|{window}|2001201")).unexpired(now));
            assert!(!slot("g", S1, &format!("|{window}|2001200")).unexpired(now));
            assert!(!slot("g", S1, &format!("|{window}|2000001")).unexpired(now));
        }
        assert!(!slot("g", S1, "|five-hour|2000000").unexpired(now));
        assert!(!slot("g", S1, "other|five-hour|2001201").unexpired(now));
        assert!(slot("g", S1, "|seven-day|none:1999000000").unexpired(now));
        assert!(!slot("g", S1, "|seven-day|none:1000000000").unexpired(now));
    }

    #[test]
    fn pool_wrapup_respects_the_account_pool_lock() {
        assert!(pool_allowed(&crate::policy::AdminPolicy::default()).is_ok());
        let locked = crate::policy::AdminPolicy {
            disable_account_pool: true,
            ..Default::default()
        };
        assert!(pool_allowed(&locked).is_err());
    }

    #[test]
    fn pool_wrapup_arms_only_what_the_hook_would_print() {
        assert!(deliverable_dir(
            &format!(r"C:\Users\O'Neil\AppData\Local\app\handoffs\{S1}"),
            S1
        )
        .is_ok());
        assert!(deliverable_dir(&format!(r"C:\Users\a`b\handoffs\{S1}"), S1).is_err());
        assert!(deliverable_dir(&format!(r"\\?\C:\data\handoffs\{S1}"), S1).is_err());
        assert!(deliverable_dir(&format!(r"C:\data\handoffs\{S2}"), S1).is_err());
    }

    #[test]
    #[cfg(windows)]
    fn pool_wrapup_current_files_must_all_be_new_plain_and_nonempty() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join(HANDOFFS);
        let folder = prepare_dir(&root, S1).unwrap();
        let now = crate::warroom::now_ms();
        let check = || current_handoffs(&root, S1, now - 60_000);
        assert_eq!(check(), None);
        let path = folder.join("note");
        std::fs::write(&path, "completed step").unwrap();
        assert!(check().is_some());
        assert_eq!(current_handoffs(&root, S1, now + 60_000), None);
        let old = folder.join("old");
        std::fs::write(&old, "").unwrap();
        assert_eq!(check(), None);
        std::fs::write(&old, "previous handoff").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(120))
            .unwrap();
        assert_eq!(check(), None);
    }

    #[test]
    fn pool_wrapup_cancellation_revokes_pending_and_replaced_arms() {
        let mut w = WrapUps::default();
        let old = w.begin_arm("t");
        w.forget("t");
        assert!(w.finish_arm("t", old, slot("g1", S1, "c")).is_err());
        let replaced = w.begin_arm("t");
        let current = w.begin_arm("t");
        assert!(w.finish_arm("t", replaced, slot("g1", S1, "c")).is_err());
        assert_eq!(w.take_for_hook("t", "g1", S1), None);
        let reset = crate::warroom::now_ms() / 1000;
        let imminent = format!("|five-hour|{}", reset + 60);
        assert!(w
            .finish_arm("t", current, slot("g1", S2, &imminent))
            .is_err());
        assert_eq!(w.take_for_hook("t", "g1", S2), None);
        let fresh = format!("|five-hour|{}", reset + 3600);
        let current = w.begin_arm("t");
        w.finish_arm("t", current, slot("g1", S2, &fresh)).unwrap();
        assert!(w.take_for_hook("t", "g1", S2).is_some());
    }

    #[test]
    fn pool_wrapup_slot_is_taken_once_by_the_hook() {
        let mut w = WrapUps::default();
        w.arm("t", slot("g1", S1, "c"));
        let got = w.take_for_hook("t", "g1", S1).unwrap();
        assert_eq!(got.dir, format!(r"C:\data\handoffs\{S1}"));
        assert_eq!(w.take_for_hook("t", "g1", S1), None);
        // The prompt path loses the race: nothing to paste.
        assert_eq!(w.claim("t", "g1", S1, "c"), None);
    }

    #[test]
    fn pool_wrapup_claim_wins_the_race_and_carries_the_full_text() {
        let mut w = WrapUps::default();
        w.arm("t", slot("g1", S1, "c"));
        let text = instruction(&w.claim("t", "g1", S1, "c").unwrap().dir);
        assert!(text.starts_with("Swarmterm: this account is close to its usage limit."));
        assert!(text.contains(&format!(r"`C:\data\handoffs\{S1}`")));
        assert!(!text.contains("{dir}"));
        assert_eq!(w.claim("t", "g1", S1, "c"), None);
        assert_eq!(w.take_for_hook("t", "g1", S1), None);
    }

    #[test]
    fn pool_wrapup_wrong_spawn_session_or_cycle_keeps_the_slot() {
        let mut w = WrapUps::default();
        w.arm("t", slot("g1", S1, "c"));
        assert_eq!(w.take_for_hook("t", "g2", S1), None);
        assert_eq!(w.take_for_hook("t", "g1", S2), None);
        assert_eq!(w.take_for_hook("other", "g1", S1), None);
        assert_eq!(w.claim("t", "g2", S1, "c"), None);
        assert_eq!(w.claim("t", "g1", S2, "c"), None);
        assert_eq!(w.claim("t", "g1", S1, "other-cycle"), None);
        assert!(w.take_for_hook("t", "g1", S1).is_some());
    }

    #[test]
    fn pool_wrapup_slot_is_dropped_on_kill() {
        let mut w = WrapUps::default();
        w.arm("t", slot("g1", S1, "c"));
        w.forget("t");
        w.forget("t"); // idempotent, kill_terminal and read_loop both run it
        assert_eq!(w.take_for_hook("t", "g1", S1), None);
        assert!(w.armed_sessions().is_empty());
    }

    #[test]
    fn pool_wrapup_cycle_keys_are_bounded() {
        assert!(valid_cycle_key("acc|five-hour|1765400000"));
        assert!(valid_cycle_key("|seven-day|none"));
        assert!(!valid_cycle_key(""));
        assert!(!valid_cycle_key("a\nb"));
        assert!(!valid_cycle_key(&"x".repeat(MAX_CYCLE_KEY + 1)));
    }

    #[test]
    fn pool_wrapup_tool_session_needs_the_live_claude_generation() {
        let ts = crate::hook::SessionMetadata {
            agent_id: "claude-code".into(),
            session_id: S1.into(),
            spawn_id: "g1".into(),
        };
        assert_eq!(
            tool_session_spawn(&ts, Some(("g1", Some("claude-code")))),
            Some("g1".into())
        );
        assert_eq!(
            tool_session_spawn(&ts, Some(("g2", Some("claude-code")))),
            None
        );
        assert_eq!(tool_session_spawn(&ts, Some(("g1", Some("codex")))), None);
        assert_eq!(tool_session_spawn(&ts, None), None);
        let codex = crate::hook::SessionMetadata {
            agent_id: "codex".into(),
            ..ts
        };
        assert_eq!(
            tool_session_spawn(&codex, Some(("g1", Some("codex")))),
            None
        );
    }

    #[test]
    fn pool_wrapup_prepare_dir_creates_the_session_folder() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path().join(HANDOFFS);
        let dir = prepare_dir(&root, S1).unwrap();
        assert_eq!(dir, root.join(S1));
        assert!(dir.is_dir());
        // Re-arming the same session reuses the folder.
        assert_eq!(prepare_dir(&root, S1).unwrap(), dir);
        assert!(prepare_dir(&root, "../escape").is_err());
        assert!(prepare_dir(Path::new("relative"), S1).is_err());
    }

    #[test]
    fn pool_wrapup_prepare_dir_refuses_a_git_ancestor() {
        let t = tempfile::tempdir().unwrap();
        std::fs::create_dir(t.path().join(".git")).unwrap();
        let root = t.path().join("data").join(HANDOFFS);
        assert!(prepare_dir(&root, S1).unwrap_err().contains("git"));
        assert!(!root.exists());
    }

    #[cfg(windows)]
    fn junction(link: &Path, target: &Path) {
        let ok = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "mklink /J");
    }

    #[cfg(windows)]
    #[test]
    fn pool_wrapup_prepare_dir_refuses_reparse_points() {
        let t = tempfile::tempdir().unwrap();
        let elsewhere = t.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        // The root itself is a junction.
        let root = t.path().join(HANDOFFS);
        junction(&root, &elsewhere);
        assert!(prepare_dir(&root, S1).is_err());
        std::fs::remove_dir(&root).unwrap();
        // The session folder is a junction.
        std::fs::create_dir(&root).unwrap();
        junction(&root.join(S1), &elsewhere);
        assert!(prepare_dir(&root, S1).is_err());
        std::fs::remove_dir(root.join(S1)).unwrap();
    }

    #[test]
    fn pool_wrapup_prepare_dir_refreshes_a_reused_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("handoffs");
        let dir = prepare_dir(&root, S1).unwrap();
        std::fs::write(dir.join("old.md"), "x").unwrap();
        let old = SystemTime::now() - Duration::from_secs(30 * 24 * 3600);
        std::fs::File::options()
            .write(true)
            .open(dir.join("old.md"))
            .unwrap()
            .set_modified(old)
            .unwrap();
        set_dir_mtime(&dir, old).unwrap();
        // Old and unarmed: the age rule would take it now.
        // Reused by a new arm: its fresh time keeps it.
        prepare_dir(&root, S1).unwrap();
        assert_eq!(cleanup(&root, &HashSet::new(), SystemTime::now()), 0);
        assert!(dir.exists());
    }

    #[test]
    fn pool_wrapup_preparing_counts_each_arm_of_a_session() {
        let p = Preparing::default();
        p.begin(S1);
        p.begin(S1);
        p.begin(S2);
        p.end(S1);
        assert_eq!(p.snapshot(), [S1.to_owned(), S2.to_owned()].into());
        p.end(S1);
        p.end(S2);
        // An unmatched end is harmless.
        p.end(S2);
        assert!(p.snapshot().is_empty());
    }

    #[test]
    fn pool_wrapup_cleanup_keeps_young_armed_and_foreign_folders() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path().join(HANDOFFS);
        std::fs::create_dir(&root).unwrap();
        for name in [S1, S2, "notes"] {
            std::fs::create_dir(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("task.md"), "x").unwrap();
        }
        let now = SystemTime::now();
        // Young: nothing goes.
        assert_eq!(cleanup(&root, &HashSet::new(), now), 0);
        // Fifteen days later: the old UUID folder goes, the armed one and
        // the non-UUID one stay.
        let later = now + Duration::from_secs(15 * 24 * 60 * 60);
        let armed: HashSet<String> = [S2.to_owned()].into();
        assert_eq!(cleanup(&root, &armed, later), 1);
        assert!(!root.join(S1).exists());
        assert!(root.join(S2).exists());
        assert!(root.join("notes").exists());
        // Missing root: nothing to do.
        assert_eq!(
            cleanup(&t.path().join("missing"), &HashSet::new(), later),
            0
        );
    }

    #[cfg(windows)]
    #[test]
    fn pool_wrapup_cleanup_skips_linked_folders() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path().join(HANDOFFS);
        let target = t.path().join("target");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("keep.md"), "x").unwrap();
        junction(&root.join(S1), &target);
        let later = SystemTime::now() + Duration::from_secs(15 * 24 * 60 * 60);
        assert_eq!(cleanup(&root, &HashSet::new(), later), 0);
        assert!(target.join("keep.md").exists());
        std::fs::remove_dir(root.join(S1)).unwrap();
    }
}
