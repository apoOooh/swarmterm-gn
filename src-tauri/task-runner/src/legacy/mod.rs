//! Explicit coexistence with the workspace heavy v1 script. Never discover a
//! queue from a ledger or an inherited override. A missing binding means
//! native mode, a broken binding is a hard error, never a fallback.
mod history;
mod identity;
mod slots;
#[cfg(test)]
mod tests;
mod wire;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
pub(crate) use slots::SlotGuards;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
pub(crate) use wire::LegacyRow;

const SOURCE: &str = "2fd162ced4363d7ad45fce67a697544d52bf428eeb5949e48ed99232cd3ea1f3";
const SETTINGS: &str = "workspace-v1.json";
const LEGACY: &str = "incompatible workspace v1 state; pause all writers and verify the binding";
const DRAIN: &str = "drain the workspace queue and old slots before switching modes";
const LIMIT: u64 = 4 * 1024 * 1024;
const PORTABLE: &str = "portable heavy state cannot be shared; drain it and switch queues";
const LAYOUT: &str =
    "workspace v1 requires exactly P2-P7 and E18-E31, 8/16 caps and reserved CPUs 0-3,16-17";
const WAIT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    pub version: u8,
    pub directory: PathBuf,
    pub script: PathBuf,
    pub digest: String,
    pub owner: String,
    pub volume: u32,
    pub file_id: String,
    pub reserved_mask: String,
    pub topology: String,
    pub confirmed: bool,
}

fn io_error(e: io::Error) -> String {
    format!("workspace v1: {e}")
}
fn reject_links(path: &Path) -> Result<(), String> {
    for part in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        match fs::symlink_metadata(part) {
            Ok(m) if m.file_attributes() & 0x400 != 0 => {
                return Err("workspace v1 cannot follow links".into())
            }
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(io_error(e)),
        }
    }
    Ok(())
}
fn read(path: &Path, limit: u64) -> Result<Option<Vec<u8>>, String> {
    reject_links(path)?;
    let f = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_error(e)),
    };
    let mut data = Vec::new();
    f.take(limit + 1).read_to_end(&mut data).map_err(io_error)?;
    if data.len() as u64 > limit {
        return Err(LEGACY.into());
    }
    Ok(Some(data))
}
fn publish(path: &Path, value: &impl Serialize) -> Result<(), String> {
    reject_links(path)?;
    let bytes = serde_json::to_vec(value).map_err(|_| LEGACY)?;
    if bytes.len() as u64 > LIMIT {
        return Err(LEGACY.into());
    }
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().ok_or(LEGACY)?).map_err(io_error)?;
    file.write_all(&bytes).map_err(io_error)?;
    file.as_file().sync_all().map_err(io_error)?;
    for n in 0..6 {
        match file.persist(path) {
            Ok(_) => return Ok(()),
            Err(err) if n < 5 && matches!(err.error.raw_os_error(), Some(5 | 32 | 33)) => {
                file = err.file;
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(err) => return Err(io_error(err.error)),
        }
    }
    unreachable!()
}

fn portable(
    directory: &Path,
    default: &Path,
    override_path: Option<PathBuf>,
) -> Result<(), String> {
    let same = |p: &Path| {
        p.to_string_lossy()
            .eq_ignore_ascii_case(&directory.to_string_lossy())
    };
    if same(default)
        || directory
            .join("config.json")
            .try_exists()
            .map_err(io_error)?
    {
        return Err(PORTABLE.into());
    }
    for cfg in [Some(default.join("config.json")), override_path]
        .into_iter()
        .flatten()
    {
        identity::local(&cfg).map_err(|_| PORTABLE)?;
        let Some(data) = read(&cfg, 65536)? else {
            continue;
        };
        let config: serde_json::Value = serde_json::from_slice(&data).map_err(|_| PORTABLE)?;
        let object = config.as_object().ok_or(PORTABLE)?;
        for (_, v) in object
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case("stateDir"))
        {
            if v.is_null() {
                continue;
            }
            let path = Path::new(v.as_str().ok_or(PORTABLE)?);
            if path.as_os_str().is_empty() {
                continue;
            }
            identity::local(path).map_err(|_| PORTABLE)?;
            if same(path)
                || path.try_exists().map_err(io_error)? && same(&identity::canonical(path)?)
            {
                return Err(PORTABLE.into());
            }
        }
    }
    Ok(())
}

pub(crate) struct Legacy {
    native: PathBuf,
    binding: Binding,
    _pin: File,
}
fn stored(native: &Path) -> Result<Option<Binding>, String> {
    read(&native.join(SETTINGS), 65536)?
        .map(|b| serde_json::from_slice(&b).map_err(|_| LEGACY.into()))
        .transpose()
}

impl Legacy {
    fn pin_directory(native: &Path, directory: &Path) -> Result<File, String> {
        let installed = || {
            Ok::<_, String>((
                dirs::data_local_dir().ok_or(PORTABLE)?,
                std::env::var_os("HEAVY_CONFIG")
                    .filter(|p| !p.is_empty())
                    .map(PathBuf::from),
            ))
        };
        #[cfg(not(test))]
        let (local, config) = installed()?;
        #[cfg(test)]
        let (local, config) = if tests::REFERENCE.get().is_some() {
            (native.to_owned(), None)
        } else {
            installed()?
        };
        portable(directory, &local.join("heavy"), config)?;
        let root = native.to_string_lossy().to_lowercase();
        let other = directory.to_string_lossy().to_lowercase();
        if Path::new(&root).starts_with(&other) || Path::new(&other).starts_with(&root) {
            return Err("choose a separate workspace directory".into());
        }
        identity::pin(directory)
    }

    fn verify(
        native: &Path,
        directory: &Path,
        script: &Path,
        confirmed: bool,
    ) -> Result<Self, String> {
        if !confirmed {
            return Err("confirm all writers are paused and use exactly workspace heavy v1, including overrides".into());
        }
        let directory = identity::canonical(directory)?;
        let script = identity::canonical(script)?;
        let pin = Self::pin_directory(native, &directory)?;
        let (volume, file_id, owner) = identity::identify(&pin)?;
        let data = read(&script, 1024 * 1024)?.ok_or("workspace script missing")?;
        let digest = format!("{:x}", Sha256::digest(data));
        if digest != SOURCE {
            return Err(
                "unrecognized heavy.ps1 digest; leave the existing wrapper in control".into(),
            );
        }
        #[cfg(not(test))]
        let reference = crate::topology::reference_layout();
        #[cfg(test)]
        let reference = tests::REFERENCE
            .get()
            .unwrap_or_else(crate::topology::reference_layout);
        if !reference {
            return Err(LAYOUT.into());
        }
        let binding = Binding {
            version: 1,
            directory,
            script,
            digest,
            owner,
            volume,
            file_id,
            confirmed,
            reserved_mask: "0x0003000F".into(),
            topology: "P2-P7:E18-E31:8:16".into(),
        };
        Ok(Self {
            native: native.to_owned(),
            binding,
            _pin: pin,
        })
    }
    pub fn dir(&self) -> &Path {
        &self.binding.directory
    }
    pub fn marker(&self, id: &str) -> PathBuf {
        self.control_path("cancel", id)
    }
    pub fn ack(&self, id: &str) -> PathBuf {
        self.control_path("ack", id)
    }
    fn control_path(&self, kind: &str, id: &str) -> PathBuf {
        if !wire::valid_id(id) {
            return self.dir().to_owned();
        }
        self.dir().join(format!("heavy-{kind}-{id}"))
    }
    fn exclusive(&self, timeout: Duration) -> Result<File, String> {
        let file = self.dir().join("heavy-pool.lock");
        reject_links(&file)?;
        let until = Instant::now() + timeout;
        loop {
            match OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&file)
            {
                Ok(f) => return Ok(f),
                Err(e) if matches!(e.raw_os_error(), Some(32 | 33)) => {
                    if Instant::now() >= until {
                        return Err("workspace v1 queue busy".into());
                    }
                    std::thread::sleep(
                        Duration::from_millis(20)
                            .min(until.saturating_duration_since(Instant::now())),
                    )
                }
                Err(e) => return Err(io_error(e)),
            }
        }
    }
    pub fn lock(&self, timeout: Duration) -> Result<File, String> {
        if stored(&self.native)?.as_ref() != Some(&self.binding) {
            return Err(LEGACY.into());
        }
        let lock = self.exclusive(timeout)?;
        if open(&self.native)?.is_none_or(|current| current.binding != self.binding) {
            return Err(LEGACY.into());
        }
        Ok(lock)
    }
    pub fn reset_held(&self) -> Result<bool, String> {
        let path = self.dir().join("heavy-pool.reset");
        reject_links(&path)?;
        match fs::metadata(path) {
            Ok(file) => Ok(file
                .modified()
                .map_err(io_error)?
                .elapsed()
                .unwrap_or_default()
                < Duration::from_secs(10)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(io_error(e)),
        }
    }
    fn drained(&self) -> Result<(), String> {
        if !self.load()?.is_empty() || self.reset_held()? || self.blocked(0)? != 0 {
            return Err(DRAIN.into());
        }
        Ok(())
    }
}

pub(crate) fn open(native: &Path) -> Result<Option<Legacy>, String> {
    let Some(binding) = stored(native)? else {
        return Ok(None);
    };
    let queue = Legacy::verify(
        native,
        &binding.directory,
        &binding.script,
        binding.confirmed,
    )?;
    if queue.binding != binding {
        return Err(LEGACY.into());
    }
    queue.load()?;
    Ok(Some(queue))
}
pub fn status() -> Result<Option<Binding>, String> {
    Ok(open(&crate::queue::location()?)?.map(|q| q.binding))
}

pub fn enroll(directory: &Path, script: &Path, confirmed: bool) -> Result<Binding, String> {
    crate::queue::with_idle_queue(|native| bind(native, directory, script, confirmed))
}
fn bind(
    native: &Path,
    directory: &Path,
    script: &Path,
    confirmed: bool,
) -> Result<Binding, String> {
    let proposed = Legacy::verify(native, directory, script, confirmed)?;
    if stored(native)?.is_some_and(|old| old.directory != proposed.binding.directory) {
        return Err("disable the existing drained binding first".into());
    }
    proposed.drained()?;
    let _lock = proposed.exclusive(WAIT)?;
    let current = Legacy::verify(native, directory, script, confirmed)?;
    if proposed.binding != current.binding {
        return Err(LEGACY.into());
    }
    proposed.drained()?;
    publish(&native.join(SETTINGS), &proposed.binding)?;
    Ok(proposed.binding)
}
pub fn disable() -> Result<(), String> {
    crate::queue::with_idle_queue(unbind)
}

// Only disconnecting may bypass the admission checks for CPU layout and
// the original script. Pin and recheck the same private directory under
// both locks. Never infer that a missing or replaced directory is empty.
fn unbind(native: &Path) -> Result<(), String> {
    let Some(binding) = stored(native)? else {
        return Ok(());
    };
    let pin = || -> Result<File, String> {
        if binding.version != 1
            || !binding.confirmed
            || identity::canonical(&binding.directory)? != binding.directory
        {
            return Err(LEGACY.into());
        }
        let pin = Legacy::pin_directory(native, &binding.directory)?;
        let (volume, file_id, owner) = identity::identify(&pin)?;
        if volume != binding.volume || file_id != binding.file_id || owner != binding.owner {
            return Err(LEGACY.into());
        }
        Ok(pin)
    };
    let queue = Legacy {
        native: native.to_owned(),
        binding: binding.clone(),
        _pin: pin()?,
    };
    queue.drained()?;
    let _guard = queue.exclusive(WAIT)?;
    let _verified = pin()?;
    if stored(native)?.as_ref() != Some(&binding) {
        return Err(LEGACY.into());
    }
    queue.drained()?;
    fs::remove_file(native.join(SETTINGS)).map_err(io_error)
}

fn command(label: &str, limit: usize) -> String {
    if label.is_empty() {
        "[Swarmterm task]".into()
    } else {
        crate::display(label).chars().take(limit).collect()
    }
}

fn now_ticks() -> u64 {
    wire::ticks(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
    )
}
