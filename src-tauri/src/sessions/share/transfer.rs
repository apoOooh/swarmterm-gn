//! Single-session transfer. Share-mode enrollment has a different merge
//! policy. A switch may only carry the exact source conversation.
use super::{backup_root, shared_root, stamp, SHARE_LOCK};
use crate::remote_catalog::{guard, guard_existing, open_plain, same_folder, walk, Candidates};
use crate::sessions::{claude::encode_project_dir, is_uuid};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

mod rollback;

const UNSAFE: &str = "The session store cannot be safely read";
const CONFLICT: &str =
    "The destination already contains a different conversation or companion file";
const INVALID: &str = "Cannot verify the conversation and working folder";
const CHANGED: &str = "The conversation changed while it was being copied";

/// Only the exact junctions managed by share mode are allowed. The actual
/// paths are guarded before any read, creation or publication.
fn root(base: &Path, sub: &str, shared: Option<&Path>) -> Result<PathBuf, String> {
    let path = base.join(sub);
    let Some(_base) = guard_existing(base).ok_or(UNSAFE)? else {
        return Ok(path);
    };
    if fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink()) {
        let expected = shared.ok_or(UNSAFE)?.join(sub);
        let _dir = guard(&expected).ok_or(UNSAFE)?;
        let target = fs::read_link(path).map_err(|_| UNSAFE)?;
        if target != expected && fs::canonicalize(&expected).ok().as_ref() != Some(&target) {
            return Err(UNSAFE.into());
        }
        Ok(expected)
    } else {
        Ok(path)
    }
}

/// A missing store or transcript is distinct from an unreadable one. A
/// duplicate anywhere in this profile can make --resume pick the wrong file.
pub(crate) fn locate(dir: &Path, id: &str, codex: bool) -> Result<Option<PathBuf>, String> {
    let Some(_guard) = guard_existing(dir).ok_or(UNSAFE)? else {
        return Ok(None);
    };
    if codex {
        let mut files = Candidates::new();
        let mut remaining = 32_768;
        walk(dir, 3, &mut remaining, &mut files).ok_or(UNSAFE)?;
        return match files.remove(&id.to_ascii_lowercase()) {
            None => Ok(None),
            Some(Some((_, path))) => Ok(Some(path)),
            Some(None) => Err(CONFLICT.into()),
        };
    }
    let mut found = None;
    for (index, entry) in fs::read_dir(dir).map_err(|_| UNSAFE)?.enumerate() {
        if index >= 32_768 {
            return Err(UNSAFE.into());
        }
        let entry = entry.map_err(|_| UNSAFE)?;
        let kind = entry.file_type().map_err(|_| UNSAFE)?;
        if kind.is_symlink() {
            return Err(UNSAFE.into());
        }
        if !kind.is_dir() {
            continue;
        }
        let _project = open_plain(&entry.path(), true).ok_or(UNSAFE)?;
        let path = entry.path().join(format!("{id}.jsonl"));
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Ok(meta) if meta.is_file() => {
                if found.replace(path).is_some() {
                    return Err(CONFLICT.into());
                }
            }
            _ => return Err(UNSAFE.into()),
        }
    }
    Ok(found)
}

/// A slug alone is lossy (a-b and a_b collide). Check actual record metadata
/// as well, including every Claude turn's identity. Bound a malformed line.
/// One Claude turn in the folder is the proof, wherever it is in the file: the
/// agent changes directory as it works, and a copied or compacted conversation
/// begins with whatever directory it was in by then.
/// `false` = a Claude file without a single turn (settings rows only): there is
/// no conversation to carry, the same as no file.
fn verify(mut file: &File, codex: bool, id: &str, cwd: &str) -> Result<bool, String> {
    file.rewind().map_err(|_| UNSAFE)?;
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let (mut seen, mut home) = (false, false);
    let (mut settings, mut odd) = (false, false);
    let mut alias = None;
    loop {
        line.clear();
        let n = (&mut reader)
            .take(16 << 20)
            .read_line(&mut line)
            .map_err(|_| INVALID)?;
        if n == 0 {
            break;
        }
        if n == 16 << 20 {
            return Err(INVALID.into());
        }
        let row: serde_json::Value = serde_json::from_str(&line).map_err(|_| INVALID)?;
        if codex {
            if row["type"] != "session_meta"
                || row["payload"]["id"] != id
                || !same_folder(&row["payload"]["cwd"], cwd, &mut alias)
            {
                return Err(INVALID.into());
            }
            return Ok(true);
        }
        if matches!(row["type"].as_str(), Some("assistant" | "user")) {
            if row["sessionId"] != id || row["isSidechain"] == true {
                return Err(INVALID.into());
            }
            seen = true;
            home = home || same_folder(&row["cwd"], cwd, &mut alias);
        } else if row["type"].is_string() {
            settings = true;
        } else {
            odd = true;
        }
    }
    // Rows without a type are tolerated next to a conversation, never as
    // evidence that there is none.
    if codex || seen != home || (!seen && (odd || !settings)) {
        return Err(INVALID.into());
    }
    Ok(seen)
}

fn same_prefix(mut short: File, mut long: &File, mut len: u64) -> Result<bool, String> {
    long.rewind().map_err(|_| CHANGED)?;
    let (mut a, mut b) = ([0; 8192], [0; 8192]);
    while len > 0 {
        let n = len.min(a.len() as u64) as usize;
        short.read_exact(&mut a[..n]).map_err(|_| CHANGED)?;
        long.read_exact(&mut b[..n]).map_err(|_| CHANGED)?;
        if a[..n] != b[..n] {
            return Ok(false);
        }
        len -= n as u64;
    }
    Ok(true)
}

struct Staged {
    temp: File,
    src: PathBuf,
    dst: PathBuf,
    bytes: u64,
    prior: Option<u64>,
}

fn prior(dst: &Path, src: &File, len: u64) -> Result<Option<u64>, String> {
    match fs::symlink_metadata(dst) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Ok(meta)
            if meta.is_file()
                && meta.len() <= len
                && same_prefix(open_plain(dst, false).ok_or(UNSAFE)?, src, meta.len())? =>
        {
            Ok(Some(meta.len()))
        }
        _ => Err(CONFLICT.into()),
    }
}

fn stage(src: &Path, dst: &Path, transcript: bool) -> Result<Staged, String> {
    let _source_dir = guard(src.parent().ok_or(UNSAFE)?).ok_or(UNSAFE)?;
    let mut input = open_plain(src, false).ok_or(UNSAFE)?;
    let len = input.metadata().map_err(|_| UNSAFE)?.len();
    let parent = dst.parent().ok_or(UNSAFE)?;
    let _dirs = guard_existing(parent).ok_or(UNSAFE)?;
    let old = prior(dst, &input, len)?;
    // Companion files are immutable by name. A transcript alone can
    // extend an earlier copy. Never replace a different fork based on mtime.
    if old.is_some_and(|n| n != len) && !transcript {
        return Err(CONFLICT.into());
    }
    // Keep an independent snapshot even for identical files. Either copy
    // could be edited in place while the user confirms the transfer.
    // Nothing goes into the destination profile before final approval,
    // including the session directory name. The OS reclaims this private
    // handle on process exit even if the application crashes mid-copy.
    let mut temp = tempfile::tempfile().map_err(|e| e.to_string())?;
    input.rewind().map_err(|_| CHANGED)?;
    let bytes = io::copy(&mut input, &mut temp).map_err(|e| e.to_string())?;
    if bytes != len {
        return Err(CHANGED.into());
    }
    Ok(Staged {
        temp,
        src: src.to_owned(),
        dst: dst.to_owned(),
        bytes,
        prior: old,
    })
}

// Relative names and types, including empty directories. File contents
// are pinned by the private snapshots above.
type Manifest = BTreeMap<PathBuf, bool>;

fn manifest(root: &Path) -> Result<Manifest, String> {
    fn visit(root: &Path, dir: &Path, out: &mut Manifest) -> Result<(), String> {
        let _dir = guard(dir).ok_or(UNSAFE)?;
        out.insert(dir.strip_prefix(root).map_err(|_| UNSAFE)?.to_owned(), true);
        for entry in fs::read_dir(dir).map_err(|_| UNSAFE)? {
            let entry = entry.map_err(|_| UNSAFE)?;
            let path = entry.path();
            let kind = entry.file_type().map_err(|_| UNSAFE)?;
            if kind.is_dir() {
                visit(root, &path, out)?;
            } else if kind.is_file() {
                out.insert(
                    path.strip_prefix(root).map_err(|_| UNSAFE)?.to_owned(),
                    false,
                );
            } else {
                return Err(UNSAFE.into());
            }
        }
        Ok(())
    }
    let mut out = Manifest::new();
    if let Some(_dir) = guard_existing(root).ok_or(UNSAFE)? {
        visit(root, root, &mut out)?;
    }
    Ok(out)
}

struct Companions {
    source: PathBuf,
    target: PathBuf,
    original: Manifest,
    existing: Manifest,
    files: Vec<Staged>,
}

impl Companions {
    fn stage(source: PathBuf, target: PathBuf) -> Result<Self, String> {
        let original = manifest(&source)?;
        let existing = manifest(&target)?;
        if existing
            .iter()
            .any(|(path, dir)| original.get(path) != Some(dir))
        {
            return Err(CONFLICT.into());
        }
        let mut files = Vec::new();
        for (path, dir) in &original {
            if !dir {
                files.push(stage(&source.join(path), &target.join(path), false)?);
            }
        }
        Ok(Self {
            source,
            target,
            original,
            existing,
            files,
        })
    }

    fn revalidate(&self) -> Result<(), String> {
        if manifest(&self.source)? != self.original || manifest(&self.target)? != self.existing {
            return Err(CHANGED.into());
        }
        self.files.iter().try_for_each(Staged::revalidate)
    }
}

impl Staged {
    fn revalidate(&self) -> Result<(), String> {
        let _src = guard(self.src.parent().ok_or(UNSAFE)?).ok_or(UNSAFE)?;
        let _dst = guard_existing(self.dst.parent().ok_or(UNSAFE)?).ok_or(UNSAFE)?;
        let source = open_plain(&self.src, false).ok_or(UNSAFE)?;
        if source.metadata().map_err(|_| CHANGED)?.len() != self.bytes
            || !same_prefix(source, &self.temp, self.bytes)?
        {
            return Err(CHANGED.into());
        }
        if prior(&self.dst, &self.temp, self.bytes)? != self.prior {
            return Err(CONFLICT.into());
        }
        Ok(())
    }

    fn prepare(&mut self) -> Result<(NamedTempFile, Vec<File>), String> {
        let parent = self.dst.parent().ok_or(UNSAFE)?;
        let mut dirs = guard_existing(parent).ok_or(UNSAFE)?;
        if dirs.is_none() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            dirs = guard(parent);
        }
        let dirs = dirs.ok_or(UNSAFE)?;
        // A fresh file on the destination volume preserves atomic rename
        // even on profiles stored on another drive.
        let mut out = NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        self.temp.rewind().map_err(|_| CHANGED)?;
        if io::copy(&mut self.temp, &mut out).map_err(|e| e.to_string())? != self.bytes
            || prior(&self.dst, &self.temp, self.bytes)? != self.prior
        {
            return Err(CONFLICT.into());
        }
        Ok((out, dirs))
    }

    fn publish_transcript(mut self, codex: bool) -> Result<(), String> {
        if self.prior == Some(self.bytes) {
            return Ok(());
        }
        let (out, _dirs) = self.prepare()?;
        let publish = || {
            if self.prior.is_none() {
                out.persist_noclobber(&self.dst)
            } else {
                out.persist(&self.dst)
            }
            .map(|_| ())
            .map_err(|e| e.to_string())
        };
        if codex {
            crate::account_status::publish_copied_rollout(&self.dst, self.bytes, publish)
        } else {
            publish()
        }
    }
}

/// The closure re-reads both profiles and pool membership under the store
/// lock. Its guard lasts through publication, without locking during staging.
pub fn transfer<G>(
    agent_id: &str,
    id: &str,
    from: &Path,
    to: &Path,
    cwd: &str,
    authorize: impl FnOnce() -> Result<G, String>,
) -> Result<bool, String> {
    let staging = SHARE_LOCK.lock().map_err(|e| e.to_string())?;
    let settings = super::load();
    let shared = settings.claude.then(shared_root).transpose()?;
    transfer_at(agent_id, id, from, to, cwd, shared.as_deref(), || {
        // Profile enrollment holds STORE_LOCK before SHARE_LOCK. Never wait
        // for the UI or the account store while holding the share lock.
        drop(staging);
        let approved = authorize()?;
        let publishing = SHARE_LOCK.lock().map_err(|e| e.to_string())?;
        if super::load() != settings {
            return Err(CHANGED.into());
        }
        Ok((publishing, approved))
    })
}

pub(super) fn transfer_at<G>(
    agent_id: &str,
    id: &str,
    from: &Path,
    to: &Path,
    cwd: &str,
    shared: Option<&Path>,
    authorize: impl FnOnce() -> Result<G, String>,
) -> Result<bool, String> {
    if !is_uuid(id) || cwd.trim().is_empty() {
        return Err(INVALID.into());
    }
    let codex = match agent_id {
        "claude-code" => false,
        "codex" => true,
        _ => return Err("This agent's sessions cannot be transferred".into()),
    };
    let sub = if codex { "sessions" } else { "projects" };
    let from_root = root(from, sub, shared)?;
    let to_root = root(to, sub, shared)?;
    let Some(src) = locate(&from_root, id, codex)? else {
        return Ok(false);
    };
    let rel = src.strip_prefix(&from_root).map_err(|_| UNSAFE)?;
    if !codex && !rel.starts_with(encode_project_dir(cwd)) {
        return Err(INVALID.into());
    }
    let _source_dir = guard(src.parent().ok_or(UNSAFE)?).ok_or(UNSAFE)?;
    let dst = to_root.join(rel);
    if locate(&to_root, id, codex)?.is_some_and(|path| path != dst) {
        return Err(CONFLICT.into());
    }
    let transcript = stage(&src, &dst, true)?;
    if !verify(&transcript.temp, codex, id, cwd)? {
        return Ok(false);
    }
    let mut companions = Vec::new();
    let history = || -> Result<_, String> {
        Ok((
            root(from, "file-history", shared)?,
            root(to, "file-history", shared)?,
        ))
    };
    let history_roots = (!codex).then(history).transpose()?;
    if let Some((source, target)) = &history_roots {
        companions.push(Companions::stage(
            src.with_extension(""),
            dst.with_extension(""),
        )?);
        companions.push(Companions::stage(source.join(id), target.join(id))?);
    }
    let _approved = authorize()?;
    if root(from, sub, shared)? != from_root
        || root(to, sub, shared)? != to_root
        || (!codex).then(history).transpose()? != history_roots
        || locate(&from_root, id, codex)?.as_ref() != Some(&src)
    {
        return Err(CHANGED.into());
    }
    let _target_dir = guard_existing(dst.parent().ok_or(UNSAFE)?).ok_or(UNSAFE)?;
    if locate(&to_root, id, codex)?.is_some_and(|path| path != dst) {
        return Err(CONFLICT.into());
    }
    // Verify every tree before publishing the first file. A late conflict
    // in file-history must not disclose a partial set of project results.
    companions.iter().try_for_each(Companions::revalidate)?;
    transcript.revalidate()?;
    if transcript.prior.is_some_and(|n| n != transcript.bytes) {
        let backup = backup_root()
            .unwrap_or_else(|_| to.join("session-share-backups"))
            .join(stamp())
            .join(sub)
            .join(rel);
        let parent = backup.parent().ok_or(UNSAFE)?;
        guard_existing(parent).ok_or(UNSAFE)?;
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let _dir = guard(parent).ok_or(UNSAFE)?;
        fs::copy(&dst, &backup).map_err(|e| e.to_string())?;
    }
    rollback::publish(companions.into_iter().flat_map(|tree| tree.files), || {
        transcript.publish_transcript(codex)
    })?;
    Ok(true)
}
