//! Swarmterm's usage mod for Claude Code panes (SWA-123, user decision
//! 2026-12-17).
//!
//! Claude Code 2.1.350 loads mods from the folders in `CLAUDE_CODE_PLUGIN_DIRS`.
//! Swarmterm ships one (`resources/claude-mod`): on every rate-limit movement
//! it sends the session's five-hour and seven-day windows to the pane's own
//! loopback `GET /status` (`rl5/rl5r/rl7/rl7r`, the status line's query), so
//! pools and the usage display get live numbers even with a custom status
//! line. The endpoint poll (`account_status.rs`) is left for pooled accounts
//! without a running pane.
//!
//! The source is embedded in the binary and written once per app version and
//! content to `app_local_data_dir()/claude-mod/<version>-<hash>/`, via a temp
//! folder renamed into place, so a half-written mod is never loaded. The
//! install runs at app startup on a background thread (`start`), never on the
//! pane spawn path: `folder()` only reads the ready path. A Claude pane spawn
//! waits for the first install attempt at most `STARTUP_WAIT`
//! (`await_startup`, so restored panes get the mod) and never once it
//! finished or failed; a pane started before it is ready (later retries take
//! up to ~5.5 min) or after it failed runs without the mod for its whole
//! life (it is not added later); the endpoint poll's stale-sample rule
//! covers that pane's usage. The Claude Code version gets no wait of its
//! own: a pane with a launch command first runs `setup::ensure_for_agent`
//! in `plan_spawn`, which waits for the boot-time ensure (and its version
//! probe) on `CLAUDE_ENSURE`; a pane without one starts no `claude` anyway. A failed
//! install is retried a bounded number of times (`INSTALL_RETRIES`, growing
//! pauses), each failure logged once, then given up until the next app start.
//!
//! Other builds' folders are removed only when unused for `STALE_AFTER`: each
//! running app touches its folder's `USED_MARKER` at start and daily, so a
//! concurrently running other version keeps its mod. A folder of a build
//! from before the marker has only its install time to go by, so it goes 14
//! days after install even if that build still runs. On Windows a folder in
//! use cannot be removed; that failure is ignored and retried next start.
//!
//! Gating (`plan_spawn`, `wanted`): Claude Code panes only; Claude Code >=
//! 2.1.350 from the settled version cache (`hook::claude_version::
//! cached_version`, no probe on the spawn path, only a PATH lookup and a
//! stat); only while the MCP server is bound (the admin
//! lock `DisableMcp` leaves no `SWARMTERM_MCP_URL`, and the mod would have
//! nowhere to report) and never while `DisableAccountPool` / the Corp edition
//! locks pools, like the endpoint poll. A value the user already set in
//! `CLAUDE_CODE_PLUGIN_DIRS` is kept; ours is appended.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

/// First Claude Code version whose mods have `session.measure` rate limits
/// and load from `CLAUDE_CODE_PLUGIN_DIRS`.
pub const USAGE_MOD_SINCE: (u32, u32, u32) = (2, 1, 350);

pub const ENV_NAME: &str = "CLAUDE_CODE_PLUGIN_DIRS";

/// The mod's files, relative path → content.
const FILES: [(&str, &str); 3] = [
    (
        ".claude-plugin/plugin.json",
        include_str!("../../resources/claude-mod/.claude-plugin/plugin.json"),
    ),
    (
        "hooks/hooks.json",
        include_str!("../../resources/claude-mod/hooks/hooks.json"),
    ),
    (
        "hooks/register.ts",
        include_str!("../../resources/claude-mod/hooks/register.ts"),
    ),
];

/// Marker file inside a mod folder whose mtime says when an app last used it.
const USED_MARKER: &str = ".last-used";

/// Another build's folder unused this long is removed. Far above the daily
/// touch, so a running other version never loses its mod.
pub const STALE_AFTER: Duration = Duration::from_secs(14 * 24 * 3600);

/// How often a running app refreshes its folder's `USED_MARKER`.
const TOUCH_EVERY: Duration = Duration::from_secs(24 * 3600);

/// Install attempts after the first failure, with these pauses before each.
const INSTALL_RETRIES: [Duration; 3] = [
    Duration::from_secs(5),
    Duration::from_secs(30),
    Duration::from_secs(300),
];

pub fn supported(version: Option<(u32, u32, u32)>) -> bool {
    version.is_some_and(|v| v >= USAGE_MOD_SINCE)
}

/// Should a pane get the mod? Claude Code panes only, with the MCP server
/// bound (the mod reports to it), pools not locked, and a settled Claude
/// Code version >= `USAGE_MOD_SINCE` (unknown = no mod).
pub fn wanted(
    agent_id: Option<&str>,
    mcp_bound: bool,
    pools_locked: bool,
    version: Option<(u32, u32, u32)>,
) -> bool {
    agent_id == Some("claude-code") && mcp_bound && !pools_locked && supported(version)
}

/// Point `CLAUDE_CODE_PLUGIN_DIRS` in `env` at `dir` too (`plugin_dirs_value`).
pub fn apply(env: &mut crate::terminal_env::EnvPlan, dir: &Path) {
    let value = plugin_dirs_value(env.get(ENV_NAME), dir);
    env.set(ENV_NAME, value);
}

/// FNV-1a over the files, so a dev build with changed mod source (same app
/// version) still gets a fresh folder.
fn content_hash() -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for (path, body) in FILES {
        for b in path.bytes().chain([0]).chain(body.bytes()).chain([0]) {
            h ^= u32::from(b);
            h = h.wrapping_mul(0x0100_0193);
        }
    }
    h
}

fn folder_name() -> String {
    format!("{}-{:08x}", env!("CARGO_PKG_VERSION"), content_hash())
}

fn complete(dir: &Path) -> bool {
    FILES.iter().all(|(rel, _)| dir.join(rel).is_file())
}

/// `<version>-<8 hex>`, the shape `folder_name` makes.
fn is_mod_folder(name: &str) -> bool {
    name.rsplit_once('-').is_some_and(|(version, hash)| {
        !version.is_empty()
            && version.bytes().all(|b| b.is_ascii_digit() || b == b'.')
            && hash.len() == 8
            && hash.bytes().all(|b| b.is_ascii_hexdigit())
    })
}

/// Mark `dir` as used now (best effort).
fn touch(dir: &Path) {
    let _ = std::fs::write(dir.join(USED_MARKER), b"");
}

/// When an app last used `dir`: its marker's mtime, else the folder's.
fn last_used(dir: &Path) -> Option<SystemTime> {
    std::fs::metadata(dir.join(USED_MARKER))
        .or_else(|_| std::fs::metadata(dir))
        .and_then(|m| m.modified())
        .ok()
}

/// Remove other builds' finished mod folders unused for `max_age` (best
/// effort). Our own (`keep`), recently used ones, temp folders and anything
/// else in `root` stay.
fn cleanup(root: &Path, keep: &str, now: SystemTime, max_age: Duration) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let other = entry.file_name();
        let other = other.to_string_lossy();
        if other == keep || !is_mod_folder(&other) {
            continue;
        }
        let stale = last_used(&entry.path())
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age >= max_age);
        if stale {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Write the mod under `root` (once), returning its folder, and mark it
/// used. Other builds' folders unused for `STALE_AFTER` are removed.
pub fn install(root: &Path) -> std::io::Result<PathBuf> {
    let name = folder_name();
    let target = root.join(&name);
    if complete(&target) {
        touch(&target);
        cleanup(root, &name, SystemTime::now(), STALE_AFTER);
        return Ok(target);
    }
    std::fs::create_dir_all(root)?;
    let tmp = root.join(format!(".{name}.tmp-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    for (rel, body) in FILES {
        let path = tmp.join(rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, body)?;
    }
    if let Err(e) = std::fs::rename(&tmp, &target) {
        let _ = std::fs::remove_dir_all(&tmp);
        // Another instance won the race: theirs is identical.
        if !complete(&target) {
            return Err(e);
        }
    }
    touch(&target);
    cleanup(root, &name, SystemTime::now(), STALE_AFTER);
    Ok(target)
}

static READY: OnceLock<PathBuf> = OnceLock::new();

/// True from `start` until its first install attempt finished (ok or not).
static STARTING: AtomicBool = AtomicBool::new(false);

/// Longest a pane spawn waits for the startup install (`await_startup`).
pub const STARTUP_WAIT: Duration = Duration::from_millis(1500);

/// Block up to `bound` while the startup install's first attempt is still
/// running and the folder is not ready; returns at once otherwise. Called on
/// a blocking spawn worker only.
pub fn await_startup(bound: Duration) {
    wait_while(
        bound,
        || STARTING.load(Ordering::Acquire) && READY.get().is_none(),
        std::thread::sleep,
    );
}

/// Poll `pending` every 20 ms until false or `bound` passed (by the summed
/// pauses, so a test's fake `pause` controls time).
fn wait_while(bound: Duration, mut pending: impl FnMut() -> bool, mut pause: impl FnMut(Duration)) {
    const STEP: Duration = Duration::from_millis(20);
    let mut waited = Duration::ZERO;
    while waited < bound && pending() {
        let step = STEP.min(bound - waited);
        pause(step);
        waited += step;
    }
}

/// Install the mod on a background thread at app startup (not while pools
/// are locked: no pane would get it). Bounded retry, then keeps the folder's
/// `USED_MARKER` fresh for the app's lifetime.
pub fn start(app: &tauri::AppHandle, pools_locked: bool) {
    use tauri::Manager;
    if pools_locked {
        return;
    }
    let Ok(root) = app
        .path()
        .app_local_data_dir()
        .map(|d| d.join("claude-mod"))
    else {
        return;
    };
    STARTING.store(true, Ordering::Release);
    let spawned = std::thread::Builder::new()
        .name("claude-mod".into())
        .spawn(move || {
            let mut first = true;
            let found = install_with_retry(
                || {
                    let r = install(&root);
                    if let Ok(dir) = &r {
                        let _ = READY.set(dir.clone());
                    }
                    if std::mem::take(&mut first) {
                        STARTING.store(false, Ordering::Release);
                    }
                    r
                },
                std::thread::sleep,
            );
            let Some(dir) = found else {
                return;
            };
            loop {
                std::thread::sleep(TOUCH_EVERY);
                touch(&dir);
            }
        });
    if spawned.is_err() {
        STARTING.store(false, Ordering::Release);
    }
}

/// `attempt` once plus once per `INSTALL_RETRIES` pause; each failure logged
/// once. `None` when every attempt failed (no further tries this run).
fn install_with_retry(
    mut attempt: impl FnMut() -> std::io::Result<PathBuf>,
    mut pause: impl FnMut(Duration),
) -> Option<PathBuf> {
    let mut waits = INSTALL_RETRIES.iter();
    loop {
        match attempt() {
            Ok(dir) => return Some(dir),
            Err(e) => eprintln!("[claude-mod] not installed: {e}"),
        }
        let Some(wait) = waits.next() else {
            eprintln!("[claude-mod] giving up until the next app start");
            return None;
        };
        pause(*wait);
    }
}

/// The installed mod folder; `None` until the startup install finished (or
/// when it failed). No IO, no lock: safe on the pane spawn path.
pub fn folder() -> Option<PathBuf> {
    READY.get().cloned()
}

/// `CLAUDE_CODE_PLUGIN_DIRS` with `dir` appended to what the user set; the
/// existing value unchanged when it already names `dir` (or cannot be joined).
pub fn plugin_dirs_value(existing: Option<&str>, dir: &Path) -> String {
    let mut dirs: Vec<PathBuf> = existing
        .map(|v| {
            std::env::split_paths(v)
                .filter(|p| !p.as_os_str().is_empty())
                .collect()
        })
        .unwrap_or_default();
    if dirs.iter().any(|d| d == dir) {
        return existing.unwrap_or_default().to_string();
    }
    dirs.push(dir.to_path_buf());
    match std::env::join_paths(dirs) {
        Ok(v) => v.to_string_lossy().into_owned(),
        Err(_) => existing.unwrap_or_default().to_string(),
    }
}

#[cfg(test)]
mod tests {

    use super::*;

    #[test]
    fn startup_wait_is_bounded_and_ends_when_settled() {
        let mut waited = Duration::ZERO;
        super::wait_while(Duration::from_millis(1500), || true, |d| waited += d);
        assert_eq!(waited, Duration::from_millis(1500));
        let mut waited = Duration::ZERO;
        let mut polls = 0;
        super::wait_while(
            Duration::from_millis(1500),
            || {
                polls += 1;
                polls < 3
            },
            |d| waited += d,
        );
        assert_eq!(waited, Duration::from_millis(40));
        let mut waited = Duration::ZERO;
        super::wait_while(Duration::from_millis(1500), || false, |d| waited += d);
        assert_eq!(waited, Duration::ZERO);
    }

    #[test]
    fn version_gate_starts_at_2_1_350() {
        assert!(supported(Some(USAGE_MOD_SINCE)));
        assert!(supported(Some((2, 2, 0))));
        assert!(!supported(Some((2, 1, 349))));
        assert!(!supported(None));
    }

    #[test]
    fn every_module_hooks_json_names_is_shipped() {
        let hooks: serde_json::Value = serde_json::from_str(FILES[1].1).unwrap();
        for module in hooks["modules"].as_array().unwrap() {
            let rel = format!(
                "hooks/{}",
                module.as_str().unwrap().trim_start_matches("./")
            );
            assert!(FILES.iter().any(|(p, _)| *p == rel), "{rel} not in FILES");
        }
    }

    #[test]
    fn only_finished_mod_folders_count_as_ours() {
        assert!(is_mod_folder("1.2.3-deadbeef"));
        assert!(is_mod_folder("1.24.10-0123abcd"));
        assert!(!is_mod_folder(".1.2.3-deadbeef.tmp-12"));
        assert!(!is_mod_folder("notes"));
        assert!(!is_mod_folder("1.2.3-xyz"));
    }

    #[test]
    fn plugin_dirs_appends_to_the_users_value_once() {
        let dir = std::env::temp_dir().join("st-mod");
        let sep = if cfg!(windows) { ";" } else { ":" };
        assert_eq!(plugin_dirs_value(None, &dir), dir.to_string_lossy());
        assert_eq!(plugin_dirs_value(Some(""), &dir), dir.to_string_lossy());
        let mine = std::env::temp_dir().join("mine");
        let existing = mine.to_string_lossy().into_owned();
        let both = plugin_dirs_value(Some(&existing), &dir);
        assert_eq!(both, format!("{existing}{sep}{}", dir.to_string_lossy()));
        assert_eq!(plugin_dirs_value(Some(&both), &dir), both);
    }

    #[test]
    fn install_writes_once_and_keeps_recently_used_versions() {
        let root = tempfile::tempdir().unwrap();
        // Another build that is running now (fresh folder) keeps its mod.
        std::fs::create_dir_all(root.path().join("0.0.1-deadbeef")).unwrap();
        std::fs::create_dir_all(root.path().join(".0.0.2-cafebabe.tmp-1")).unwrap();
        let dir = install(root.path()).unwrap();
        assert_eq!(dir.file_name().unwrap().to_string_lossy(), folder_name());
        for (rel, body) in FILES {
            assert_eq!(std::fs::read_to_string(dir.join(rel)).unwrap(), body);
        }
        assert!(dir.join(USED_MARKER).is_file());
        assert!(root.path().join("0.0.1-deadbeef").exists());
        // Second call: no rewrite, same folder, no temp left behind.
        assert_eq!(install(root.path()).unwrap(), dir);
        let names: Vec<_> = std::fs::read_dir(root.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert_eq!(names.len(), 3);
    }

    /// Finding 3: only other builds' folders unused for `max_age` go.
    #[test]
    fn cleanup_removes_only_stale_other_mod_folders() {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("0.0.1-deadbeef");
        let used = root.path().join("0.0.2-cafebabe");
        let mine = root.path().join("0.0.3-01234567");
        for d in [&old, &used, &mine] {
            std::fs::create_dir_all(d).unwrap();
            touch(d);
        }
        let now = SystemTime::now();
        let long_ago = now - STALE_AFTER - Duration::from_secs(60);
        for d in [&old, &mine] {
            std::fs::File::options()
                .write(true)
                .open(d.join(USED_MARKER))
                .unwrap()
                .set_modified(long_ago)
                .unwrap();
        }
        cleanup(root.path(), "0.0.3-01234567", now, STALE_AFTER);
        assert!(!old.exists());
        assert!(used.exists());
        assert!(mine.exists());
    }

    /// Finding 2: a failing install is tried a bounded number of times.
    #[test]
    fn install_retry_is_bounded() {
        let mut calls = 0;
        let mut pauses = Vec::new();
        let got = install_with_retry(
            || {
                calls += 1;
                Err(std::io::Error::other("disk"))
            },
            |d| pauses.push(d),
        );
        assert_eq!(got, None);
        assert_eq!(calls, INSTALL_RETRIES.len() + 1);
        assert_eq!(pauses, INSTALL_RETRIES.to_vec());
        let mut n = 0;
        let ok = install_with_retry(
            || {
                n += 1;
                if n < 2 {
                    Err(std::io::Error::other("busy"))
                } else {
                    Ok(PathBuf::from("x"))
                }
            },
            |_| {},
        );
        assert_eq!(ok, Some(PathBuf::from("x")));
        assert_eq!(n, 2);
    }

    /// Finding 6: the spawn gate.
    #[test]
    fn mod_is_wanted_only_for_claude_with_mcp_unlocked_and_new_enough() {
        let v = Some(USAGE_MOD_SINCE);
        assert!(wanted(Some("claude-code"), true, false, v));
        assert!(!wanted(Some("codex"), true, false, v));
        assert!(!wanted(None, true, false, v));
        assert!(!wanted(Some("claude-code"), false, false, v));
        assert!(!wanted(Some("claude-code"), true, true, v));
        assert!(!wanted(Some("claude-code"), true, false, Some((2, 1, 349))));
        assert!(!wanted(Some("claude-code"), true, false, None));
    }

    /// Finding 6: the env merge keeps the user's value, case-insensitive on
    /// Windows, and does not duplicate.
    #[test]
    fn apply_merges_into_the_pane_env() {
        let dir = std::env::temp_dir().join("st-mod");
        let mine = std::env::temp_dir().join("mine");
        let mut env = crate::terminal_env::EnvPlan::from_vars([(
            ENV_NAME.to_string(),
            mine.to_string_lossy().into_owned(),
        )]);
        apply(&mut env, &dir);
        apply(&mut env, &dir);
        let want = std::env::join_paths([&mine, &dir]).unwrap();
        assert_eq!(env.get(ENV_NAME), Some(&*want.to_string_lossy()));
        let mut empty = crate::terminal_env::EnvPlan::default();
        apply(&mut empty, &dir);
        assert_eq!(empty.get(ENV_NAME), Some(&*dir.to_string_lossy()));
    }
}
