//! Fixed, local rendezvous with the upgrade supervisor. No paths, commands,
//! session IDs or permissions are supplied by the requester.
use std::{fs, path::Path, time::Duration};
use tauri::Manager;

fn pending(dir: &Path, version: &str) -> Option<String> {
    let path = dir.join("workspace-upgrade.request");
    let info = path.symlink_metadata().ok()?;
    if !info.is_file()
        || info.len() > 128
        || info.modified().ok()?.elapsed().ok()? > Duration::from_secs(300)
    {
        return None;
    }
    let body = fs::read_to_string(path).ok()?;
    let (target, nonce) = body.split_once(' ')?;
    (target == version && nonce.len() == 32 && nonce.bytes().all(|c| c.is_ascii_hexdigit()))
        .then(|| nonce.to_owned())
}

#[tauri::command]
pub async fn deployment_request(app: tauri::AppHandle) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        pending(
            &app.path().app_local_data_dir().ok()?,
            &app.package_info().version.to_string(),
        )
    })
    .await
    .ok()
    .flatten()
}

#[tauri::command]
pub async fn deployment_restored(
    app: tauri::AppHandle,
    nonce: String,
    workspaces: u32,
    panes: u32,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Write;
        let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
        if pending(&dir, &app.package_info().version.to_string()).as_deref() != Some(&nonce) {
            return Err("Workspace restore request expired".into());
        }
        // Never truncate an existing path. The supervisor reads only this run's receipt.
        let mut file = fs::File::create_new(dir.join(format!("workspace-upgrade-{nonce}.ready")))
            .map_err(|e| e.to_string())?;
        write!(file, "{workspaces} {panes}").map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_fresh_request_for_this_build_is_valid() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("workspace-upgrade.request");
        assert_eq!(pending(dir.path(), "1"), None);
        let id = "a".repeat(32);
        for bad in [format!("2 {id}"), "1 ../other".into(), "1 ".repeat(100)] {
            fs::write(&file, bad).unwrap();
            assert_eq!(pending(dir.path(), "1"), None);
        }
        fs::write(&file, format!("1 {id}")).unwrap();
        assert_eq!(pending(dir.path(), "1"), Some(id));
        let old = std::time::SystemTime::now() - Duration::from_secs(360);
        fs::File::options()
            .write(true)
            .open(file)
            .unwrap()
            .set_modified(old)
            .unwrap();
        assert_eq!(pending(dir.path(), "1"), None);
    }
}
