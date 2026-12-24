//! Pin each pane to a verified copy outside the replaceable install directory.
use crate::terminal_env::EnvPlan;
use sha2::{Digest, Sha256};
use std::io;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

static STAGING_FAILED: AtomicBool = AtomicBool::new(false);

pub fn staging_failed() -> bool {
    STAGING_FAILED.load(Ordering::Acquire)
}

pub(crate) const EXE: &str = "swarmterm-task.exe";

pub(crate) fn digest(path: &Path) -> io::Result<String> {
    let mut sha = Sha256::new();
    io::copy(&mut std::fs::File::open(path)?, &mut sha)?;
    Ok(format!("{:x}", sha.finalize()))
}

pub(crate) fn check_path(path: &Path) -> io::Result<()> {
    match path.symlink_metadata() {
        Ok(m) if m.file_attributes() & 0x400 != 0 => {
            Err(io::Error::other("runner path is a reparse point"))
        }
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

fn install(source: &Path, local: &Path) -> io::Result<PathBuf> {
    check_path(source)?;
    check_path(local)?;
    check_path(&local.join("task-binaries"))?;
    let hash = digest(source)?;
    let dir = local.join("task-binaries").join(&hash);
    let dest = dir.join(EXE);
    check_path(&dir)?;
    check_path(&dest)?;
    let intact = || digest(&dest).is_ok_and(|value| value == hash);
    if !intact() {
        std::fs::create_dir_all(&dir)?;
        check_path(&local.join("task-binaries"))?;
        check_path(&dir)?;
        let mut part = tempfile::NamedTempFile::new_in(&dir)?;
        io::copy(&mut std::fs::File::open(source)?, &mut part)?;
        if digest(part.path())? != hash {
            return Err(io::Error::other("runner changed during staging"));
        }
        // A concurrent pane may have won the race and started the file.
        if let Err(e) = part.persist(&dest) {
            if !intact() {
                return Err(e.error);
            }
        }
    }
    Ok(dest)
}

pub fn configure(env: &mut EnvPlan, local: Option<PathBuf>) -> Option<(PathBuf, String)> {
    env.remove("SWARMTERM_TASK_RUNNER");
    env.remove("SWARMTERM_TASK_QUEUE_ID");
    let ready = || -> Result<_, String> {
        let source = std::env::current_exe()
            .map_err(|_| "app path unavailable")?
            .with_file_name(EXE);
        let path = install(&source, &local.ok_or("local data unavailable")?)
            .map_err(|e| format!("staging failed ({:?})", e.kind()))?;
        Ok((
            path.to_str().ok_or("unsupported runner path")?.to_owned(),
            swarmterm_task::queue_id().map_err(|_| "queue unavailable")?,
        ))
    };
    let result = ready();
    STAGING_FAILED.store(result.is_err(), Ordering::Release);
    match result {
        Ok((exe, queue)) => {
            env.set("SWARMTERM_TASK_RUNNER", &exe);
            env.set("SWARMTERM_TASK_QUEUE_ID", &queue);
            #[cfg(debug_assertions)]
            if let Ok(dir) = std::env::var("SWARMTERM_TASK_TEST_DIR") {
                env.set("SWARMTERM_TASK_TEST_DIR", dir);
            }
            Some((PathBuf::from(exe), queue))
        }
        Err(reason) => {
            eprintln!("[tasks] {reason}. Check local data access or repair Swarmterm.");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repairs_staging_and_keeps_old_pane_path_alive() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let src = base.join(EXE);
        assert!(install(&src, base).is_err());
        std::fs::write(&src, b"one").unwrap();
        let first = install(&src, base).unwrap();
        std::fs::write(&first, b"corrupt").unwrap();
        assert_eq!(install(&src, base).unwrap(), first);
        std::fs::write(&src, b"two").unwrap();
        assert_ne!(install(&src, base).unwrap(), first);
        assert_eq!(std::fs::read(first).unwrap(), b"one");
    }
}
