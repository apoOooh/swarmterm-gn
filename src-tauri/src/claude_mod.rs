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
//! folder renamed into place, so a half-written mod is never loaded.
//!
//! Gating (`plan_spawn`): Claude Code panes only; Claude Code >= 2.1.350
//! (`hook::claude_version`); only while the MCP server is bound (the admin
//! lock `DisableMcp` leaves no `SWARMTERM_MCP_URL`, and the mod would have
//! nowhere to report) and never while `DisableAccountPool` / the Corp edition
//! locks pools, like the endpoint poll. A value the user already set in
//! `CLAUDE_CODE_PLUGIN_DIRS` is kept; ours is appended.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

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

pub fn supported(version: Option<(u32, u32, u32)>) -> bool {
    version.is_some_and(|v| v >= USAGE_MOD_SINCE)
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

/// Write the mod under `root` (once), returning its folder. Older folders
/// are removed best effort (one in use by a running pane may stay).
pub fn install(root: &Path) -> std::io::Result<PathBuf> {
    let name = folder_name();
    let target = root.join(&name);
    if complete(&target) {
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
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            let other = entry.file_name();
            let other = other.to_string_lossy();
            // Only finished mod folders of other builds; another instance's
            // temp folder or anything else in here is left alone.
            if other != name && is_mod_folder(&other) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
    Ok(target)
}

/// The installed mod folder for this app run; `None` when it could not be
/// written (logged; the next pane start tries again).
pub fn folder(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    static DIR: Mutex<Option<PathBuf>> = Mutex::new(None);
    let mut dir = DIR.lock().unwrap_or_else(|e| e.into_inner());
    if dir.is_none() {
        let root = app.path().app_local_data_dir().ok()?.join("claude-mod");
        *dir = install(&root)
            .map_err(|e| eprintln!("[claude-mod] not installed: {e}"))
            .ok();
    }
    dir.clone()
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
    fn install_writes_once_and_replaces_old_versions() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("0.0.1-deadbeef")).unwrap();
        std::fs::create_dir_all(root.path().join(".0.0.2-cafebabe.tmp-1")).unwrap();
        let dir = install(root.path()).unwrap();
        assert_eq!(dir.file_name().unwrap().to_string_lossy(), folder_name());
        for (rel, body) in FILES {
            assert_eq!(std::fs::read_to_string(dir.join(rel)).unwrap(), body);
        }
        assert!(!root.path().join("0.0.1-deadbeef").exists());
        // Second call: no rewrite, same folder, no temp left behind.
        assert_eq!(install(root.path()).unwrap(), dir);
        let names: Vec<_> = std::fs::read_dir(root.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        // Another instance's temp folder stays.
        assert_eq!(names.len(), 2);
    }
}
