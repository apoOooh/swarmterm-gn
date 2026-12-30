//! Roll back only new companion files if a later commit fails. Keep an
//! open identity witness and a private copy of the exact published bytes.
use super::{guard, same_prefix, Staged, CONFLICT, UNSAFE};
use std::fs::File;

struct Created {
    staged: Staged,
    witness: File,
}

#[cfg(windows)]
fn same_file(a: &File, b: &File) -> Option<()> {
    use crate::remote::pages::file_id;
    (file_id(a)? == file_id(b)?).then_some(())
}

#[cfg(unix)]
fn same_file(a: &File, b: &File) -> Option<()> {
    use std::os::unix::fs::MetadataExt;
    let (a, b) = (a.metadata().ok()?, b.metadata().ok()?);
    ((a.dev(), a.ino()) == (b.dev(), b.ino())).then_some(())
}

impl Created {
    fn publish(mut staged: Staged) -> Result<Self, String> {
        if staged.prior.is_some() {
            return Err(CONFLICT.into());
        }
        let (temp, _dirs) = staged.prepare()?;
        // A read-only witness permits a rollback handle that excludes
        // writers. Keeping it open prevents file ID reuse after replacement.
        let witness = File::open(temp.path()).map_err(|_| UNSAFE)?;
        same_file(temp.as_file(), &witness).ok_or(UNSAFE)?;
        temp.persist_noclobber(&staged.dst)
            .map_err(|e| e.to_string())?;
        Ok(Self { staged, witness })
    }

    fn unchanged(&self, current: &File) -> Option<()> {
        same_file(&self.witness, current)?;
        let meta = current.metadata().ok()?;
        if !meta.is_file() || meta.len() != self.staged.bytes {
            return None;
        }
        same_prefix(current.try_clone().ok()?, &self.staged.temp, meta.len())
            .ok()?
            .then_some(())
    }

    #[cfg(windows)]
    fn undo(self) -> Option<()> {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            FileDispositionInfo, SetFileInformationByHandle, DELETE, FILE_DISPOSITION_INFO,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_SHARE_READ,
        };
        let _dir = guard(self.staged.dst.parent()?)?;
        // No writes or renames may overlap the identity and byte checks.
        // Set the disposition on that exact handle, never by reopening a
        // path after the checks.
        let file = File::options()
            .access_mode(FILE_GENERIC_READ | DELETE)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&self.staged.dst)
            .ok()?;
        self.unchanged(&file)?;
        let disposition = FILE_DISPOSITION_INFO { DeleteFile: 1 };
        // SAFETY: file owns the live handle with DELETE access. The buffer
        // and length match the requested FileDispositionInfo class.
        let result = unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfo,
                std::ptr::from_ref(&disposition).cast(),
                size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        };
        (result != 0).then_some(())
    }

    #[cfg(unix)]
    fn undo(self) -> Option<()> {
        let path = &self.staged.dst;
        let _dir = guard(path.parent()?)?;
        let file = crate::remote_catalog::open_plain(path, false)?;
        self.unchanged(&file)?;
        same_file(&file, &crate::remote_catalog::open_plain(path, false)?)?;
        std::fs::remove_file(path).ok()
    }
}

pub(super) fn publish(
    files: impl IntoIterator<Item = Staged>,
    transcript: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let mut created = Vec::new();
    let result = files
        .into_iter()
        .try_for_each(|file| {
            if file.prior != Some(file.bytes) {
                created.push(Created::publish(file)?);
            }
            Ok(())
        })
        .and_then(|()| transcript());
    if let Err(error) = result {
        let mut incomplete = false;
        for file in created.into_iter().rev() {
            incomplete |= file.undo().is_none();
        }
        if incomplete {
            return Err(format!(
                "{error}. Some new companion files could not be safely removed."
            ));
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::share::transfer::stage;
    use std::fs;

    #[test]
    fn rollback_preserves_edits_and_replacements_and_continues_after_either() {
        let root = tempfile::tempdir().unwrap();
        let path = |name| root.path().join(name);
        let source = path("source");
        fs::write(&source, "original").unwrap();
        let files =
            ["clean", "edited", "replaced"].map(|name| stage(&source, &path(name), false).unwrap());
        let error = publish(files, || {
            fs::write(path("edited"), "modified").unwrap();
            fs::remove_file(path("replaced")).unwrap();
            fs::write(path("replaced"), "original").unwrap();
            Err("simulated transcript failure".into())
        })
        .unwrap_err();
        assert!(error.contains("could not be safely removed"));
        assert!(!path("clean").exists());
        assert_eq!(fs::read_to_string(path("edited")).unwrap(), "modified");
        assert_eq!(fs::read_to_string(path("replaced")).unwrap(), "original");
    }

    #[test]
    fn failure_to_publish_a_later_companion_also_undoes_the_first() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        let first = root.path().join("first");
        let second = root.path().join("second");
        fs::write(&source, "original").unwrap();
        let files = [&first, &second].map(|dst| stage(&source, dst, false).unwrap());
        fs::write(&second, "unrelated").unwrap();
        assert!(publish(files, || panic!("cannot publish transcript")).is_err());
        assert!(!first.exists());
        assert_eq!(fs::read_to_string(second).unwrap(), "unrelated");
    }
}
