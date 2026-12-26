//! Phone file operations. Only the live PTY supplies a root. Never interpret
//! the query, the upload name or file contents as a path.
use crate::files::path::{validate_name, within};
use crate::remote_catalog::{guard, open_plain};
use base64::{engine::general_purpose::STANDARD, Engine};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
    time::{Duration, Instant},
};

#[derive(serde::Serialize)]
pub struct FileMatch {
    path: String,
    directory: bool,
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT, including junctions
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

const UPLOAD_PREFIX: &str = "swarmterm-phone-";

// A second pane can be rooted at the temp directory, above it, or even
// inside storage left by an earlier controller. Exclude all three cases.
fn private_storage(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with(UPLOAD_PREFIX)
        || matches!(
            lower.as_str(),
            "swarmterm-paste" | "swarmterm-marked" | "swarmterm-clipboard"
        )
}

fn visible(name: &str) -> bool {
    let lower = name.to_lowercase();
    validate_name(name).is_ok()
        && !name.starts_with('.')
        && !private_storage(name)
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || " _-+().".contains(c))
        && !matches!(
            lower.as_str(),
            "node_modules"
                | "target"
                | "dist"
                | "build"
                | "vendor"
                | "coverage"
                | "venv"
                | "__pycache__"
        )
        && ![
            "credential",
            "secret",
            "password",
            "token",
            "private",
            "id_rsa",
            "id_ed25519",
        ]
        .iter()
        .any(|s| lower.contains(s))
        && !matches!(
            lower.rsplit('.').next(),
            Some("env" | "pem" | "key" | "pfx" | "p12" | "jks" | "kdbx" | "keystore")
        )
}

// Local rules only. Bound the total bytes parsed and fail closed on unreadable,
// oversized or linked ignore files. No global user configuration or Git process.
// Like Git, skip a pattern that does not parse. One typo must not hide a folder.
fn add_rules(dir: &Path, rules: &mut Vec<Gitignore>, budget: &mut u64) -> Result<(), ()> {
    let path = dir.join(".gitignore");
    let meta = match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        result => result.map_err(|_| ())?,
    };
    if linked(&meta) || !meta.is_file() || meta.len() > *budget {
        return Err(());
    }
    let mut text = String::new();
    open_plain(&path, false)
        .ok_or(())?
        .take(*budget + 1)
        .read_to_string(&mut text)
        .map_err(|_| ())?;
    *budget = budget.checked_sub(text.len() as u64).ok_or(())?;
    let mut builder = GitignoreBuilder::new(dir);
    for line in text.trim_start_matches('\u{feff}').lines() {
        let _ = builder.add_line(None, line);
    }
    rules.push(builder.build().map_err(|_| ())?);
    Ok(())
}

pub fn search(root: &Path, query: &str) -> Result<Vec<FileMatch>, String> {
    if query.len() > 512
        || !root.is_absolute()
        || root.parent().is_none()
        || root
            .iter()
            .any(|name| private_storage(&name.to_string_lossy()))
    {
        return Err("Invalid project search".into());
    }
    let query = query.to_lowercase();
    let mut matches = Vec::new();
    let mut dirs = std::collections::VecDeque::from([(root.to_owned(), Vec::new(), 0)]);
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut remaining = 12000;
    let mut rules_budget = 128 * 1024;
    while let Some((dir, mut rules, depth)) = dirs.pop_front() {
        if Instant::now() >= deadline || remaining == 0 {
            break;
        }
        let Some(_guard) = guard(&dir) else { continue };
        if add_rules(&dir, &mut rules, &mut rules_budget).is_err() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for result in entries {
            if remaining == 0 || Instant::now() >= deadline {
                break;
            }
            remaining -= 1;
            let Ok(entry) = result else { continue };
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if !visible(&name) {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            let directory = meta.is_dir();
            if linked(&meta) || !(directory || meta.is_file()) {
                continue;
            }
            if rules
                .iter()
                .rev()
                .map(|rule| rule.matched(&path, directory))
                .find(|m| !m.is_none())
                .is_some_and(|m| m.is_ignore())
            {
                continue;
            }
            let relative = path
                .strip_prefix(root)
                .map_err(|_| "Outside project")?
                .to_string_lossy()
                .replace('\\', "/");
            if relative.len() > 320 {
                continue;
            }
            if relative.to_lowercase().contains(&query) {
                matches.push(FileMatch {
                    path: relative,
                    directory,
                });
                if matches.len() == 40 {
                    break;
                }
            }
            if directory && depth < 12 {
                dirs.push_back((path, rules.clone(), depth + 1));
            }
        }
        if matches.len() == 40 {
            break;
        }
    }
    matches.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(matches)
}

#[derive(serde::Deserialize)]
pub struct Attachment {
    extension: String,
    chunks: Vec<String>,
}

const CHUNK: usize = 65536;
const MAX_CHUNKS: usize = 128;
fn write_file(
    root: &Path,
    temp: &Path,
    file: Attachment,
) -> Result<(tempfile::TempDir, String, u64, String), ()> {
    if !matches!(
        file.extension.as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "pdf" | "txt" | "md" | "csv" | "json" | "log"
    ) || file.chunks.is_empty()
        || file.chunks.len() > MAX_CHUNKS
        || within(root, temp)
    {
        return Err(());
    }
    let dir = tempfile::Builder::new()
        .prefix(UPLOAD_PREFIX)
        .rand_bytes(24)
        .tempdir_in(temp)
        .map_err(|_| ())?;
    let path = dir.path().join(format!("attachment.{}", file.extension));
    let mut hash = Sha256::new();
    let mut size = 0;
    let _guard = guard(dir.path()).ok_or(())?;
    let mut output = fs::File::create_new(&path).map_err(|_| ())?;
    for (index, chunk) in file.chunks.iter().enumerate() {
        if chunk.len() > 4 * CHUNK.div_ceil(3) {
            return Err(());
        }
        let data = STANDARD.decode(chunk).map_err(|_| ())?;
        if data.is_empty()
            || data.len() > CHUNK
            || (index + 1 < file.chunks.len() && data.len() != CHUNK)
        {
            return Err(());
        }
        size += data.len() as u64;
        hash.update(&data);
        output.write_all(&data).map_err(|_| ())?;
    }
    output.flush().map_err(|_| ())?;
    Ok((
        dir,
        path.to_str().ok_or(())?.to_owned(),
        size,
        format!("{:x}", hash.finalize()),
    ))
}

// Keep uploads in an app-owned location. The path in a transcript is never
// permission to read an arbitrary file. Only a recorded copy can be opened.
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct CopyInfo {
    pane: String,
    extension: String,
    hash: String,
    size: u64,
    closed: Option<u64>,
}

type Catalog = HashMap<String, CopyInfo>;
const GRACE: u64 = 3600;
const CAPACITY: u64 = 2 * 1024 * 1024 * 1024;
static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn store<T>(
    root: &Path,
    work: impl FnOnce(&mut Catalog) -> Result<T, String>,
) -> Result<T, String> {
    let _lock = LOCK.lock().map_err(|_| "Storage unavailable")?;
    fs::create_dir_all(root).map_err(|_| "Storage unavailable")?;
    let _guard = guard(root).ok_or("Storage unavailable")?;
    let path = root.join("index.json");
    let mut entries = match crate::remote_catalog::try_open_plain(&path, false) {
        Ok(Some(file)) => serde_json::from_reader(file).map_err(|_| "Invalid upload index")?,
        Ok(None) if !path.exists() => Catalog::new(),
        _ => return Err("Storage unavailable".into()),
    };
    work(&mut entries)
}

fn commit(root: &Path, entries: &Catalog) -> Result<(), String> {
    let mut temp = tempfile::NamedTempFile::new_in(root).map_err(|_| "Storage unavailable")?;
    serde_json::to_writer(&mut temp, entries).map_err(|_| "Storage unavailable")?;
    temp.as_file()
        .sync_all()
        .map_err(|_| "Storage unavailable")?;
    temp.persist(root.join("index.json"))
        .map_err(|_| "Storage unavailable")?;
    Ok(())
}

fn location(root: &Path, folder: &str, extension: &str) -> Option<PathBuf> {
    let token = folder.strip_prefix(UPLOAD_PREFIX)?;
    if token.len() != 24
        || !token.bytes().all(|b| b.is_ascii_alphanumeric())
        || !matches!(
            extension,
            "png" | "jpg" | "jpeg" | "webp" | "pdf" | "txt" | "md" | "csv" | "json" | "log"
        )
    {
        return None;
    }
    Some(root.join(folder).join(format!("attachment.{extension}")))
}

pub fn save(base: &Path, root: &Path, pane: String, file: Attachment) -> Result<String, String> {
    store(base, |entries| {
        if pane.is_empty() || pane.len() > 256 || entries.len() >= 8192 {
            return Err("attachment-limit".into());
        }
        let extension = file.extension.clone();
        let (dir, path, size, hash) =
            write_file(root, base, file).map_err(|_| "Attachment unavailable")?;
        let folder = dir
            .path()
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("Invalid folder")?;
        if location(base, folder, &extension).as_deref() != Some(Path::new(&path)) {
            return Err("Invalid attachment path".into());
        }
        if entries
            .values()
            .fold(size, |n, row| n.saturating_add(row.size))
            > CAPACITY
        {
            return Err("attachment-limit".into());
        }
        entries.insert(
            folder.into(),
            CopyInfo {
                pane,
                extension,
                size,
                hash,
                closed: None,
            },
        );
        commit(base, entries)?;
        let _ = dir.keep();
        Ok(path)
    })
}

// Only the desktop layout drives retention. Disconnect, CLI respawn and
// shutdown are not pane closures. An absent pane gets a full grace period.
pub fn collect(base: &Path, panes: HashSet<String>, now: u64) -> Result<(), String> {
    store(base, |entries| {
        let mut dirty = false;
        entries.retain(|folder, info| {
            if panes.contains(&info.pane) {
                dirty |= info.closed.take().is_some();
                return true;
            }
            let Some(closed) = info.closed else {
                info.closed = Some(now);
                dirty = true;
                return true;
            };
            if now.saturating_sub(closed) < GRACE {
                return true;
            }
            let Some(path) = location(base, folder, &info.extension) else {
                return true;
            };
            let dir = base.join(folder);
            match crate::remote_catalog::guard_existing(&dir) {
                Some(Some(_pin)) => {
                    // Delete only our own filename. Never recursively remove a directory.
                    if let Err(e) = fs::remove_file(path) {
                        if e.kind() != std::io::ErrorKind::NotFound {
                            return true;
                        }
                    }
                }
                Some(None) => (),
                None => return true,
            }
            let _ = fs::remove_dir(dir);
            dirty = true;
            false
        });
        if dirty {
            commit(base, entries)?;
        }
        Ok(())
    })
}

pub fn image(base: &Path, pane: &str, path: &Path) -> Result<Vec<u8>, String> {
    store(base, |entries| {
        let missing = "attachment-missing";
        let folder = path
            .parent()
            .and_then(Path::file_name)
            .and_then(|s| s.to_str())
            .ok_or(missing)?;
        let info = entries.get(folder).ok_or(missing)?;
        if info.pane != pane
            || location(base, folder, &info.extension).as_deref() != Some(path)
            || !matches!(info.extension.as_str(), "png" | "jpg" | "jpeg" | "webp")
        {
            return Err(missing.into());
        }
        let _pin = guard(path.parent().ok_or(missing)?).ok_or(missing)?;
        let file = open_plain(path, false).ok_or(missing)?;
        let mut data = Vec::new();
        file.take((CHUNK * MAX_CHUNKS + 1) as u64)
            .read_to_end(&mut data)
            .map_err(|_| missing)?;
        if data.len() as u64 != info.size || format!("{:x}", Sha256::digest(&data)) != info.hash {
            return Err("attachment-changed".into());
        }
        Ok(data)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phone_files_are_temporary_bounded_and_outside_the_project() {
        let project = tempfile::tempdir().unwrap();
        let temp = tempfile::tempdir().unwrap();
        let sample = |ext: &str, chunks| Attachment {
            extension: ext.into(),
            chunks,
        };
        let save = |f| write_file(project.path(), temp.path(), f);
        let (dir, path, ..) = save(sample("txt", vec!["YQ==".into()])).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"a");
        assert!(Path::new(&path).starts_with(temp.path()));
        drop(dir);
        assert!(!Path::new(&path).exists());
        assert!(save(sample("../x", vec!["YQ==".into()])).is_err());
        assert!(save(sample("png", vec!["YQ==".into(); 2])).is_err());
        assert!(save(sample("png", vec![STANDARD.encode(vec![0; CHUNK + 1])])).is_err());
        assert!(save(sample("png", vec!["YQ==".into(); MAX_CHUNKS + 1])).is_err());
        assert!(write_file(temp.path(), temp.path(), sample("txt", vec!["YQ==".into()])).is_err());
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);
    }

    #[test]
    fn phone_files_exclude_private_ignored_and_related_paths() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        fs::create_dir(root.join("src")).unwrap();
        for name in [
            "src/Main.rs",
            "credentials.json",
            "ignored.txt",
            "secret.key",
            ".hidden",
        ] {
            fs::write(root.join(name), "").unwrap();
        }
        fs::write(root.join(".gitignore"), "ignored.txt").unwrap();
        fs::write(root.join("src/.gitignore"), "*.bin").unwrap();
        fs::write(root.join("src/data.bin"), "").unwrap();
        #[cfg(windows)]
        junction::create(root.join("src"), root.join("alias")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("src"), root.join("alias")).unwrap();
        let all = search(root, "").unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().any(|m| m.directory && m.path == "src"));
        let filtered = search(root, "MAIN").unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].path, "src/Main.rs");
    }

    #[test]
    fn phone_files_follow_the_pane_and_survive_reopen() {
        let project = tempfile::tempdir().unwrap();
        let storage = tempfile::tempdir().unwrap();
        let base = storage.path();
        let upload = || {
            save(
                base,
                project.path(),
                "pane".into(),
                Attachment {
                    extension: "jpg".into(),
                    chunks: vec![STANDARD.encode(b"image")],
                },
            )
            .unwrap()
        };
        let path = PathBuf::from(upload());
        for _ in 0..33 {
            upload();
        }
        let live = || HashSet::from(["pane".to_string()]);
        collect(base, live(), 100000).unwrap();
        assert_eq!(image(base, "pane", &path).unwrap(), b"image");
        assert!(image(base, "other", &path).is_err());
        collect(base, HashSet::new(), 100001).unwrap();
        collect(base, HashSet::new(), 103600).unwrap();
        assert!(path.exists());
        collect(base, live(), 103601).unwrap();
        collect(base, HashSet::new(), 200000).unwrap();
        fs::write(&path, b"other").unwrap();
        assert_eq!(
            image(base, "pane", &path).unwrap_err(),
            "attachment-changed"
        );
        fs::write(path.with_file_name("unrelated"), b"keep").unwrap();
        collect(base, HashSet::new(), 203600).unwrap();
        assert!(!path.exists());
        assert!(path.with_file_name("unrelated").exists());
        assert!(location(base, "../escape", "jpg").is_none());
    }

    #[test]
    fn phone_files_skip_a_malformed_ignore_pattern_only() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        for name in ["kept.txt", "ignored.txt"] {
            fs::write(root.join(name), "").unwrap();
        }
        fs::write(root.join(".gitignore"), "a[z-\n{a,b\nignored.txt\n").unwrap();
        let names: Vec<_> = search(root, "")
            .unwrap()
            .into_iter()
            .map(|m| m.path)
            .collect();
        assert_eq!(names, ["kept.txt"]);
    }

    #[test]
    fn phone_files_hide_uploads_from_other_project_roots() {
        let project = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let temp = other.path().join("Temp");
        fs::create_dir(&temp).unwrap();
        let (upload, ..) = write_file(
            project.path(),
            &temp,
            Attachment {
                extension: "png".into(),
                chunks: vec!["YQ==".into()],
            },
        )
        .unwrap();
        for name in ["SwarmTerm-Paste", "swarmterm-marked", "swarmterm-clipboard"] {
            fs::create_dir(temp.join(name)).unwrap();
        }
        assert!(search(&temp, "").unwrap().is_empty());
        assert_eq!(search(other.path(), "").unwrap().len(), 1);
        assert!(search(upload.path(), "").is_err());
        let nested = upload.path().join("nested");
        fs::create_dir(&nested).unwrap();
        assert!(search(&nested, "").is_err());
    }
}
