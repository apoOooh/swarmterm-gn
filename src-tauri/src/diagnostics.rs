//! Settings → Diagnostics (SWA-85): the opt-in for local UI-hang dumps.
//! Stored in `<app data>\diagnostics.json`; the stall log line needs no
//! setting (it holds only time and duration). The admin policy
//! `DisableHangDumps` (and the Corp edition) wins over the saved value.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiagnosticsSettings {
    /// Write a minidump when the window hangs (off by default).
    pub hang_dumps: bool,
}

/// What the renderer shows: the saved choice, whether it is in effect, and
/// where the files go (for "Open folder").
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsView {
    pub hang_dumps: bool,
    pub locked: bool,
    pub folder: Option<String>,
}

pub fn load(path: &Path) -> DiagnosticsSettings {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save(path: &Path, s: &DiagnosticsSettings) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())
}

/// Effective value: a lock forces dumps off whatever was saved.
pub fn effective(saved: &DiagnosticsSettings, locked: bool) -> bool {
    saved.hang_dumps && !locked
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("diagnostics.json"))
}

fn locked(app: &AppHandle) -> bool {
    app.state::<crate::pty::AppState>()
        .admin_policy
        .check(crate::policy::Lock::HangDumps)
        .is_err()
}

fn view(app: &AppHandle, saved: &DiagnosticsSettings) -> DiagnosticsView {
    let locked = locked(app);
    DiagnosticsView {
        hang_dumps: effective(saved, locked),
        locked,
        folder: app
            .path()
            .app_local_data_dir()
            .ok()
            .map(|d| d.join("diagnostics").to_string_lossy().into_owned()),
    }
}

/// Called once in `setup`, before the watchdog starts.
pub fn init(app: &AppHandle) {
    let saved = settings_path(app).map(|p| load(&p)).unwrap_or_default();
    crate::ui_watchdog::set_dumps_enabled(effective(&saved, locked(app)));
    crate::ui_watchdog::start(app);
}

#[tauri::command]
pub async fn diagnostics_get(app: AppHandle) -> Result<DiagnosticsView, String> {
    let path = settings_path(&app)?;
    let saved = tauri::async_runtime::spawn_blocking(move || load(&path))
        .await
        .map_err(|e| e.to_string())?;
    Ok(view(&app, &saved))
}

#[tauri::command]
pub async fn diagnostics_set(app: AppHandle, hang_dumps: bool) -> Result<DiagnosticsView, String> {
    if hang_dumps {
        app.state::<crate::pty::AppState>()
            .admin_policy
            .check(crate::policy::Lock::HangDumps)?;
    }
    let path = settings_path(&app)?;
    let saved = DiagnosticsSettings { hang_dumps };
    let to_save = saved.clone();
    tauri::async_runtime::spawn_blocking(move || save(&path, &to_save))
        .await
        .map_err(|e| e.to_string())??;
    crate::ui_watchdog::set_dumps_enabled(effective(&saved, locked(&app)));
    Ok(view(&app, &saved))
}

/// Appends `text` to `dir/name`, first moving a file past `cap` bytes to
/// `dir/old_name` (one old file kept). The one small-log writer of the
/// diagnostics folder: the UI stall log and the renderer's trails.
pub fn append_capped(dir: &Path, name: &str, old_name: &str, cap: u64, text: &str) {
    use std::io::Write;
    let _ = std::fs::create_dir_all(dir);
    let path = dir.join(name);
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > cap) {
        let _ = std::fs::rename(&path, dir.join(old_name));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = f.write_all(text.as_bytes());
    }
}

/// The renderer's trails (`pool-rotation.log`, `remote-connection.log`,
/// `remote-input.log`), rotated like the stall log.
pub const TRAIL_CAP: u64 = 256 * 1024;
/// Longest accepted line; the renderer sends short JSON (`lib/pool-log`,
/// `remote/log`, `remote/input-log`).
pub const TRAIL_LINE_MAX: usize = 512;

/// `<unix ms> <line>\n`, one line whatever the input: newlines become
/// spaces and the line is cut at `TRAIL_LINE_MAX` bytes (char boundary).
pub fn trail_line(unix_ms: u64, line: &str) -> String {
    let mut clean: String = line
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if clean.len() > TRAIL_LINE_MAX {
        let mut end = TRAIL_LINE_MAX;
        while !clean.is_char_boundary(end) {
            end -= 1;
        }
        clean.truncate(end);
    }
    format!("{unix_ms} {clean}\n")
}

/// Appends one capped, time-stamped renderer line to a small log in the
/// diagnostics folder.
async fn append_trail(
    app: AppHandle,
    name: &'static str,
    old_name: &'static str,
    line: String,
) -> Result<(), String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("diagnostics");
    let unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    let text = trail_line(unix, &line);
    tauri::async_runtime::spawn_blocking(move || {
        append_capped(&dir, name, old_name, TRAIL_CAP, &text)
    })
    .await
    .map_err(|e| e.to_string())
}

/// Renderer → `diagnostics/pool-rotation.log` (release builds too): queued,
/// held (changes), switched, dropped, failed, bound reached.
#[tauri::command]
pub async fn diagnostics_pool_log(app: AppHandle, line: String) -> Result<(), String> {
    append_trail(app, "pool-rotation.log", "pool-rotation.old.log", line).await
}

/// Renderer → `diagnostics/remote-input.log`: why a phone's input was refused
/// (`src/remote/input-log.ts`). Reason codes and flags, never text.
#[tauri::command]
pub async fn diagnostics_remote_input_log(app: AppHandle, line: String) -> Result<(), String> {
    append_trail(app, "remote-input.log", "remote-input.old.log", line).await
}

/// Renderer → `diagnostics/remote-connection.log` (release builds too): why
/// the remote connection closed or restarted, and slow phone requests.
#[tauri::command]
pub async fn diagnostics_remote_log(app: AppHandle, line: String) -> Result<(), String> {
    append_trail(
        app,
        "remote-connection.log",
        "remote-connection.old.log",
        line,
    )
    .await
}

/// Testlab only (debug builds): blocks the UI thread for `ms` so the
/// watchdog's log line and dump can be checked end to end. Synchronous on
/// purpose; release builds refuse it without sleeping.
#[tauri::command]
pub fn debug_ui_stall(ms: u64) -> Result<(), String> {
    if !cfg!(debug_assertions) {
        return Err("debug builds only".into());
    }
    std::thread::sleep(std::time::Duration::from_millis(ms.min(15_000)));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trail_line_is_one_capped_line() {
        assert_eq!(trail_line(5, "a\nb\r"), "5 a b \n");
        let long = "é".repeat(400);
        let line = trail_line(1, &long);
        assert!(line.len() <= TRAIL_LINE_MAX + 4);
        assert!(line.ends_with('\n'));
    }

    #[test]
    fn append_capped_rotates_past_cap() {
        let dir = std::env::temp_dir().join(format!("st-diag-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        append_capped(&dir, "x.log", "x.old.log", 4, "12345");
        append_capped(&dir, "x.log", "x.old.log", 4, "ab");
        assert_eq!(
            std::fs::read_to_string(dir.join("x.old.log")).unwrap(),
            "12345"
        );
        assert_eq!(std::fs::read_to_string(dir.join("x.log")).unwrap(), "ab");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_or_broken_file_means_off() {
        let dir = std::env::temp_dir().join(format!("swa85-diag-{}", std::process::id()));
        let path = dir.join("diagnostics.json");
        assert_eq!(load(&path), DiagnosticsSettings::default());
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, "{not json").unwrap();
        assert!(!load(&path).hang_dumps);
        save(&path, &DiagnosticsSettings { hang_dumps: true }).unwrap();
        assert!(load(&path).hang_dumps);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_lock_forces_dumps_off() {
        let on = DiagnosticsSettings { hang_dumps: true };
        assert!(effective(&on, false));
        assert!(!effective(&on, true));
        assert!(!effective(&DiagnosticsSettings::default(), false));
    }
}
