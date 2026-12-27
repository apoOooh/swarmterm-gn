//! All processes serialize decisions through one short exclusive open.
//! The queue file contains metadata only. No command is ever loaded from disk.
use crate::{
    cli::Request,
    legacy::{self, Legacy, LegacyRow, SlotGuards},
    process, records,
    reducer::{self, Admission, Change},
    topology::{cpus, mask, Pool},
    Control, Entry, Policy, PoolReport, Snapshot, State,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tempfile::NamedTempFile;

#[path = "completion.rs"]
mod completion;
pub use completion::{completion, Completion};
#[path = "scheduler.rs"]
mod scheduler;
pub use scheduler::{schedule, GrantChange, SchedulePreview};
const VERSION: u32 = 1;
const TICK: Duration = Duration::from_secs(3);
const BUSY: &str = "task queue busy";
const MAX_BYTES: u64 = 4 * 1024 * 1024;
const SAMPLE_MAX_AGE_MS: u64 = 10_000;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Ticket {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scheduling: Option<scheduler::Intent>,
    row: Entry,
    birth: u64,
    seen_ms: u64,
    action: Option<Control>,
    #[serde(default)]
    queued_ticks: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileState {
    version: u32,
    entries: Vec<Ticket>,
}

struct Queue {
    dir: PathBuf,
    legacy: Option<Legacy>,
    id: String,
}

#[derive(Debug)]
enum TransactionError {
    Busy,
    Invalid,
    Publish(String),
    Other(String),
}
impl From<String> for TransactionError {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}
impl From<TransactionError> for String {
    fn from(error: TransactionError) -> Self {
        match error {
            TransactionError::Busy => BUSY.into(),
            TransactionError::Invalid => ObservationError::Invalid.to_string(),
            TransactionError::Publish(message) | TransactionError::Other(message) => message,
        }
    }
}

fn io_err(e: io::Error) -> String {
    format!("task queue: {e}")
}
fn path_error(action: &str, path: &Path, e: io::Error) -> String {
    let guidance = if e.kind() == io::ErrorKind::PermissionDenied {
        " Check Tasks before retrying. If permitted, request one-time approval for this exact command only."
    } else {
        ""
    };
    format!(
        "cannot {action} {}: {e}.{guidance}",
        crate::display(&path.to_string_lossy())
    )
}

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn location() -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if let Some(value) = std::env::var_os("SWARMTERM_TASK_TEST_DIR") {
        let path = PathBuf::from(value);
        if !path.is_absolute() {
            return Err("task test directory must be absolute".into());
        }
        return Ok(path);
    }
    Ok(dirs::data_local_dir()
        .ok_or("no local app data directory")?
        .join(env!("SWARMTERM_APP_IDENTIFIER"))
        .join("tasks"))
}

pub(crate) fn reject_link(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_attributes() & 0x400 != 0 => {
            Err("task state cannot be a reparse point".into())
        }
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(path_error("inspect task path", path, e)),
    }
}

impl Queue {
    fn locate() -> Result<Self, String> {
        let dir = location()?;
        let id = format!(
            "{:x}",
            Sha256::digest(dir.to_string_lossy().to_lowercase().as_bytes())
        );
        Ok(Self {
            legacy: legacy::open(&dir)?,
            dir,
            id,
        })
    }

    fn data(&self) -> &Path {
        self.legacy.as_ref().map_or(&self.dir, Legacy::dir)
    }
    fn lock(&self, deadline: Instant) -> Result<(fs::File, Option<fs::File>), TransactionError> {
        let native = self.native_lock(deadline)?;
        if legacy::open(&self.dir)?.as_ref().map(Legacy::dir)
            != self.legacy.as_ref().map(Legacy::dir)
        {
            return Err(TransactionError::Other(
                "task queue mode changed, check -Status".into(),
            ));
        }
        let external = self
            .legacy
            .as_ref()
            .map(|l| l.lock(deadline.saturating_duration_since(Instant::now())))
            .transpose()
            .map_err(|e| {
                if e == "workspace v1 queue busy" {
                    TransactionError::Busy
                } else {
                    TransactionError::Other(e)
                }
            })?;
        Ok((native, external))
    }
    fn native_lock(&self, deadline: Instant) -> Result<fs::File, TransactionError> {
        for p in self.dir.ancestors() {
            reject_link(p)?;
        }
        fs::create_dir_all(&self.dir)
            .map_err(|e| path_error("create task directory", &self.dir, e))?;
        let lock = self.dir.join("heavy-pool.lock");
        reject_link(&lock)?;
        loop {
            if Instant::now() >= deadline {
                return Err(TransactionError::Busy);
            }
            match OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&lock)
            {
                Ok(f) => return Ok(f),
                Err(e) if e.raw_os_error() == Some(32) => {
                    thread::sleep(
                        Duration::from_millis(20)
                            .min(deadline.saturating_duration_since(Instant::now())),
                    );
                }
                Err(e) => return Err(path_error("lock task queue", &lock, e).into()),
            }
        }
    }

    // Committed files are published by atomic rename. Readers never need
    // the writer lock, a marker or a writable queue.
    fn committed(&self) -> Result<FileState, ObservationError> {
        use ObservationError::{Invalid, Unavailable};
        if let Some(l) = &self.legacy {
            let mut entries: Vec<Ticket> = l
                .load()
                .map_err(|_| Unavailable)?
                .into_iter()
                .map(|r| Ticket {
                    scheduling: None,
                    queued_ticks: r.queued_ticks(),
                    row: r.row,
                    birth: r.birth,
                    seen_ms: r.seen_ms,
                    action: r.action,
                })
                .collect();
            order(&mut entries);
            return Ok(FileState {
                version: VERSION,
                entries,
            });
        }
        let path = self.dir.join("heavy-pool.json");
        for ancestor in path.ancestors() {
            reject_link(ancestor).map_err(|_| Unavailable)?;
        }
        let mut data = Vec::new();
        fs::File::open(path)
            .map_err(ObservationError::io)?
            .take(MAX_BYTES + 1)
            .read_to_end(&mut data)
            .map_err(ObservationError::io)?;
        if data.len() as u64 > MAX_BYTES {
            return Err(Invalid);
        }
        // A newer producer can add required fields. Check its version
        // before decoding the body so a downgrade never quarantines it.
        #[derive(Deserialize)]
        struct Version {
            version: u32,
        }
        if serde_json::from_slice::<Version>(&data).is_ok_and(|v| !matches!(v.version, VERSION | 2))
        {
            return Err(Unavailable);
        }
        let mut state: FileState = serde_json::from_slice(&data).map_err(|_| Invalid)?;
        if !matches!(state.version, VERSION | 2) {
            return Err(Unavailable);
        }
        if state.entries.len() > 1024 {
            return Err(Invalid);
        }
        let mut ids = std::collections::BTreeSet::new();
        let mut used = 0;
        let ts = now();
        for t in &mut state.entries {
            let r = &mut t.row;
            let bits = mask(&r.cpus).map_err(|_| Invalid)?;
            if r.pid == 0
                || t.birth == 0
                || !(r.id == format!("{}-{}", r.pid, t.birth)
                    || (state.version == 2
                        && r.id == format!("{}-{}-2", r.pid, t.birth)
                        && r.predecessor == Some(format!("{}-{}", r.pid, t.birth))))
                || !ids.insert(r.pid)
                || !(1..=120).contains(&r.max_run_minutes)
                || used & bits != 0
                || r.threads > 64
                || match r.state {
                    State::Waiting => bits != 0 || r.started_ms.is_some() || r.threads != 0,
                    State::Running => bits == 0 || r.started_ms.is_none() || r.threads == 0,
                }
            {
                return Err(Invalid);
            }
            used |= bits;
            r.cwd = crate::display(&r.cwd);
            r.label = crate::display(&r.label).chars().take(80).collect();
            r.wait_reason = r.wait_reason.take().filter(|s| {
                matches!(
                    s.as_str(),
                    "queue" | "pcores" | "cores" | "recovery" | "starting"
                )
            });
            r.pending = t.action;
            if r.state != State::Running
                || !r
                    .private_bytes
                    .is_some_and(|b| (1..=9_007_199_254_740_991).contains(&b))
                || !r
                    .private_sampled_ms
                    .is_some_and(|time| time <= ts && ts - time <= SAMPLE_MAX_AGE_MS)
            {
                r.private_bytes = None;
                r.private_sampled_ms = None;
            }
        }
        order(&mut state.entries);
        Ok(state)
    }

    fn live(&self) -> Result<FileState, TransactionError> {
        let mut state = match self.committed() {
            Ok(state) => state,
            Err(ObservationError::Missing) => FileState {
                version: VERSION,
                entries: vec![],
            },
            Err(ObservationError::Busy) => return Err(TransactionError::Busy),
            Err(ObservationError::Invalid) => return Err(TransactionError::Invalid),
            Err(e) => return Err(e.to_string().into()),
        };
        let ts = now();
        state
            .entries
            .retain(|t| process::alive(t.row.pid, t.birth).unwrap_or_else(|| fresh(t, ts)));
        Ok(state)
    }

    fn marker(&self, id: &str) -> PathBuf {
        self.legacy.as_ref().map_or_else(
            || self.dir.join(format!("heavy-cancel-{id}")),
            |l| l.marker(id),
        )
    }

    // Keep an independent registration through admission. A newcomer
    // seeing a missing ledger must wait for every pre-existing waiter to
    // re-publish its original order, even after a hard owner termination.
    fn register_waiter(&self, pid: u32, birth: u64) -> Result<fs::File, String> {
        let dir = self.dir.join("waiters");
        reject_link(&dir)?;
        fs::create_dir_all(&dir).map_err(|e| path_error("create waiter directory", &dir, e))?;
        // v1 ticket IDs contain enqueue ticks. A registration always uses
        // the process creation FILETIME so it survives a lost v1 ledger
        // and can still be checked for PID reuse without reading tickets.
        let marker = dir.join(format!("{pid}-{birth}"));
        const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x04000000;
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .share_mode(0)
            .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
            .open(&marker)
            .map_err(|e| path_error("register waiting task", &marker, e))
    }

    fn waiters_present(&self, tickets: &[Ticket]) -> Result<bool, String> {
        let dir = self.dir.join("waiters");
        reject_link(&dir)?;
        let ids = tickets
            .iter()
            .map(|t| (t.row.pid, t.birth))
            .collect::<std::collections::BTreeSet<_>>();
        for (index, item) in fs::read_dir(dir).map_err(io_err)?.enumerate() {
            if index >= 4096 {
                return Err("too many waiter directory entries".into());
            }
            let item = item.map_err(io_err)?;
            let name = item.file_name();
            let Some(id) = name.to_str() else { continue };
            let Some((pid, birth)) = id.split_once('-') else {
                continue;
            };
            let (Ok(pid), Ok(birth)) = (pid.parse::<u32>(), birth.parse::<u64>()) else {
                continue;
            };
            if pid == 0
                || birth == 0
                || ids.contains(&(pid, birth))
                || id != format!("{pid}-{birth}")
                || !item.file_type().map_err(io_err)?.is_file()
            {
                continue;
            }
            // A live waiter holds its marker with exclusive sharing. Ignore
            // stray files, PID reuse and stale, unlocked registrations.
            if let Err(e) = fs::File::open(item.path()) {
                if e.raw_os_error() == Some(32) && process::alive(pid, birth) != Some(false) {
                    return Ok(false);
                }
                if !matches!(e.raw_os_error(), Some(2 | 3 | 32)) {
                    return Err(path_error("check waiter registration", &item.path(), e));
                }
            }
        }
        Ok(true)
    }

    fn ack(&self, id: &str) -> PathBuf {
        self.legacy
            .as_ref()
            .map_or_else(|| self.dir.join(format!("heavy-ack-{id}")), |l| l.ack(id))
    }
    fn action(&self, id: &str) -> Result<Option<Control>, String> {
        let path = self.marker(id);
        reject_link(&path)?;
        let f = match fs::File::open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(path_error("read control marker", &path, e)),
        };
        let mut data = String::new();
        f.take(65).read_to_string(&mut data).map_err(io_err)?;
        if data.len() > 64 {
            return Err("oversized control marker".into());
        }
        match data.trim() {
            "cancel" => Ok(Some(Control::Cancel)),
            "abort" => Ok(Some(Control::Abort)),
            _ => Err("invalid control marker".into()),
        }
    }

    // Hold independent kernel leases until the task tree has drained.
    // Even deleting or rolling back the whole ledger cannot free these CPUs.
    fn claim(&self, bits: usize) -> Result<Option<BTreeMap<u8, fs::File>>, String> {
        let mut guards = BTreeMap::new();
        for cpu in cpus(bits) {
            let path = self.dir.join(format!("heavy-cpu-{cpu}.lock"));
            reject_link(&path)?;
            match OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .share_mode(0)
                .open(&path)
            {
                Ok(f) => {
                    guards.insert(cpu, f);
                }
                Err(e) if e.raw_os_error() == Some(32) => return Ok(None),
                Err(e) => return Err(path_error("reserve CPU", &path, e)),
            }
        }
        Ok(Some(guards))
    }

    fn transaction<T>(
        &self,
        timeout: Duration,
        body: impl FnOnce(&mut Vec<Ticket>) -> Result<T, String>,
    ) -> Result<T, TransactionError> {
        let _guard = self.lock(Instant::now() + timeout)?;
        let mut state = self.recover()?;
        let value = body(&mut state.entries)?;
        self.save(&mut state)?;
        Ok(value)
    }

    fn save(&self, state: &mut FileState) -> Result<(), TransactionError> {
        order(&mut state.entries);
        if state.entries.len() > 1024 {
            return Err(TransactionError::Other("task queue full".into()));
        }
        if let Some(l) = &self.legacy {
            let rows: Vec<_> = state
                .entries
                .iter()
                .map(|t| {
                    LegacyRow::new(t.row.clone(), t.birth, t.seen_ms, t.action)
                        .with_queued_ticks(t.queued_ticks)
                })
                .collect();
            return l.save(&rows).map_err(TransactionError::Publish);
        }
        // Older runners reject an unsupported version before parsing or recovering it.
        state.version = if state.entries.iter().any(|t| {
            t.scheduling.is_some()
                || t.row.predecessor.is_some()
                || t.row.min_cores > 0
                || t.row.restartable
        }) {
            2
        } else {
            VERSION
        };
        let bytes = serde_json::to_vec(state).map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(TransactionError::Other("task queue full".into()));
        }
        publish(&self.dir, "heavy-pool.json", &bytes).map_err(TransactionError::Publish)
    }
    fn blocked(&self, entries: &[Ticket]) -> Result<usize, String> {
        let Some(l) = &self.legacy else { return Ok(0) };
        let occupied = entries
            .iter()
            .try_fold(0usize, |acc, t| mask(&t.row.cpus).map(|m| acc | m))?;
        l.blocked(occupied)
    }

    fn recovering(&self) -> Result<bool, String> {
        if let Some(l) = &self.legacy {
            return l.reset_held();
        }
        let reset = self.dir.join("heavy-pool.reset");
        reject_link(&reset)?;
        match reset.metadata() {
            Ok(m) => Ok(m.modified().map_err(io_err)?.elapsed().unwrap_or_default()
                < Duration::from_secs(10)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(io_err(e)),
        }
    }

    // Only the writer holding the lock may quarantine malformed native
    // state. Leave future versions, busy files and external queues intact.
    fn recover(&self) -> Result<FileState, TransactionError> {
        match self.live() {
            Err(TransactionError::Invalid) if self.legacy.is_none() => {
                publish(&self.dir, "heavy-pool.reset", b"hold")?;
                let file = self.dir.join("heavy-pool.json");
                let bad = self.dir.join(format!(
                    "heavy-pool.invalid-{}-{}",
                    now(),
                    std::process::id()
                ));
                reject_link(&bad)?;
                fs::rename(&file, bad).map_err(io_err)?;
                Ok(FileState {
                    version: VERSION,
                    entries: vec![],
                })
            }
            other => other,
        }
    }
}

fn fresh(t: &Ticket, ts: u64) -> bool {
    ts.abs_diff(t.seen_ms) < 120_000
        && t.row.started_ms.map_or_else(
            || ts.saturating_sub(t.row.queued_ms) < 365 * 60_000,
            |start| ts.saturating_sub(start) < (u64::from(t.row.max_run_minutes) + 5) * 60_000,
        )
}

pub(crate) fn publish(dir: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    let path = dir.join(name);
    reject_link(&path)?;
    let mut temp = tempfile::Builder::new()
        .prefix("heavy-write-")
        .suffix(".tmp")
        .tempfile_in(dir)
        .map_err(|e| path_error("stage task queue in", dir, e))?;
    temp.write_all(bytes).map_err(io_err)?;
    temp.as_file().sync_all().map_err(io_err)?;
    for attempt in 0..=3 {
        match temp.persist(&path) {
            Ok(_) => return Ok(()),
            Err(e) if attempt < 3 && matches!(e.error.raw_os_error(), Some(5 | 32 | 33)) => {
                temp = e.file;
                thread::sleep(Duration::from_millis(5));
            }
            Err(e) => return Err(path_error("publish task queue", &path, e.error)),
        }
    }
    unreachable!()
}

// Only the invoking CLI inherits a pane's expected identity. A newly
// launched desktop may use a different installation and profile.
pub(crate) fn check_console_identity() -> Result<(), String> {
    if let Some(expected) = std::env::var_os("SWARMTERM_TASK_QUEUE_ID") {
        if expected != std::ffi::OsStr::new(&queue_id()?) {
            return Err("Swarmterm task queue identity mismatch, check shell permissions".into());
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObservationError {
    Missing,
    Busy,
    Invalid,
    Unavailable,
}
impl ObservationError {
    fn io(err: io::Error) -> Self {
        match err.raw_os_error() {
            Some(2 | 3) => Self::Missing,
            Some(32 | 33) => Self::Busy,
            _ => Self::Unavailable,
        }
    }
}
impl std::fmt::Display for ObservationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Missing => "task queue uninitialized",
            Self::Busy => BUSY,
            Self::Invalid => "invalid task state",
            Self::Unavailable => "task queue unavailable, check access",
        })
    }
}

/// Read the last published owner reports without contacting processes.
/// Keep this local. Remote consumers must project only allowed fields.
pub fn observe() -> Result<Snapshot, ObservationError> {
    let queue = Queue::locate().map_err(|_| ObservationError::Unavailable)?;
    let state = queue.committed()?;
    let ts = now();
    Ok(Snapshot {
        version: VERSION,
        queue_id: queue.id,
        pool: None,
        entries: state
            .entries
            .into_iter()
            .filter(|t| fresh(t, ts))
            .map(|mut t| {
                t.row.label.clear();
                t.row.cwd.clear();
                t.row
            })
            .collect(),
    })
}
fn order(tickets: &mut [Ticket]) {
    tickets.sort_by_key(|t| {
        (
            t.row.state != State::Running,
            !t.row.urgent,
            t.scheduling
                .as_ref()
                .and_then(|i| i.rank)
                .unwrap_or(u64::MAX),
            if t.queued_ticks > 0 {
                t.queued_ticks
            } else {
                t.row
                    .queued_ms
                    .saturating_mul(10000)
                    .saturating_add(621355968000000000)
            },
            t.row.pid,
        )
    })
}

pub fn queue_id() -> Result<String, String> {
    Ok(Queue::locate()?.id)
}
pub fn snapshot() -> Result<Snapshot, String> {
    let queue = Queue::locate()?;
    let tickets = queue.live()?.entries;
    let blocked = queue.blocked(&tickets);
    let preview = policy().is_ok_and(|p| p.preview_commands);
    let previews = if preview {
        queue.legacy.as_ref().map(Legacy::previews).transpose()?
    } else {
        None
    };
    let entries: Vec<_> = tickets
        .into_iter()
        .map(|t| {
            let mut r = t.row;
            let title = if queue.legacy.is_none() {
                crate::capture::read(&r.id, false, false, None).and_then(|d| d.title)
            } else {
                None
            };
            if let Some(title) = title {
                r.label = title;
            } else if !preview {
                r.label.clear();
            } else if let Some(labels) = &previews {
                r.label = labels.get(&r.id).cloned().unwrap_or_default();
            } else {
                r.label = crate::display(&r.label).chars().take(80).collect();
            }
            r.pending = queue.action(&r.id).ok().flatten().or(t.action);
            r
        })
        .collect();
    let pool = match (crate::topology::detect(), blocked, queue.recovering()) {
        (Ok(p), Ok(blocked), Ok(reset)) => Some(p.report(&entries, blocked, reset)),
        _ => None,
    };
    Ok(Snapshot {
        version: VERSION,
        queue_id: queue.id,
        pool,
        entries,
    })
}

pub fn pool_report() -> Result<PoolReport, String> {
    let pool = crate::topology::detect()?;
    let queue = Queue::locate()?;
    let tickets = queue.live()?.entries;
    let blocked = queue.blocked(&tickets)?;
    let entries: Vec<_> = tickets.into_iter().map(|t| t.row).collect();
    Ok(pool.report(&entries, blocked, queue.recovering()?))
}

pub fn policy() -> Result<Policy, String> {
    let file = location()?.join("policy.json");
    for path in file.ancestors() {
        reject_link(path)?;
    }
    let mut bytes = Vec::new();
    match fs::File::open(&file) {
        Ok(f) => {
            f.take(16385).read_to_end(&mut bytes).map_err(io_err)?;
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Policy::default()),
        Err(e) => return Err(path_error("read task policy", &file, e)),
    }
    if bytes.len() > 16384 {
        return Err("task policy too large".into());
    }
    serde_json::from_slice(&bytes).map_err(|_| "invalid task policy, reset reservations".into())
}

pub(crate) fn with_idle_queue<T>(
    operation: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    let dir = location()?;
    let queue = Queue {
        dir,
        id: String::new(),
        legacy: None,
    };
    let _guard = queue.native_lock(Instant::now() + Duration::from_secs(5))?;
    let waiters = queue.dir.join("waiters");
    reject_link(&waiters)?;
    if !queue.live()?.entries.is_empty()
        || queue.recovering()?
        || (waiters.try_exists().map_err(io_err)? && !queue.waiters_present(&[])?)
    {
        return Err("finish all tasks before changing the queue".into());
    }
    // A missing ledger must not permit mode or topology changes under
    // running owners. Check existing guard files without creating new ones.
    for cpu in 0..64 {
        let path = queue.dir.join(format!("heavy-cpu-{cpu}.lock"));
        reject_link(&path)?;
        match fs::File::open(path) {
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err("task CPU still reserved".into()),
        }
    }
    operation(&queue.dir)
}

pub fn configure(mut policy: Policy) -> Result<PoolReport, String> {
    with_idle_queue(|dir| {
        if dir.join("workspace-v1.json").try_exists().map_err(io_err)? {
            return Err("disable workspace compatibility before changing task policy".into());
        }
        let pool = crate::topology::detect_with(&policy)?;
        let custom = policy.reserved_cpus.is_some()
            || policy.max_share.is_some()
            || policy.lone_share.is_some();
        policy.fingerprint = if custom {
            pool.fingerprint.clone()
        } else {
            String::new()
        };
        publish(
            dir,
            "policy.json",
            &serde_json::to_vec(&policy).map_err(|e| e.to_string())?,
        )?;
        Ok(pool.report(&[], 0, false))
    })
}

pub fn history(lines: usize) -> Result<Vec<String>, String> {
    if lines == 0 {
        return Err("history line count must be positive".into());
    }
    let queue = Queue::locate()?;
    let previews = policy()?.preview_commands;
    if let Some(l) = &queue.legacy {
        return l.history(lines, previews);
    }
    records::tail(&queue.dir, lines, previews)
}

fn valid_control(state: State, action: Control) -> bool {
    matches!(
        (state, action),
        (State::Waiting, Control::Cancel) | (State::Running, Control::Abort)
    )
}

#[derive(Debug)]
pub enum ControlError {
    Unknown,
    WrongState(State),
    Unconfirmed,
    Unavailable(String),
}
impl From<String> for ControlError {
    fn from(value: String) -> Self {
        Self::Unavailable(value)
    }
}
impl ControlError {
    pub fn exit(&self) -> i32 {
        match self {
            Self::Unknown => 2,
            Self::WrongState(_) => 3,
            Self::Unconfirmed => 4,
            Self::Unavailable(_) => 5,
        }
    }
}
impl std::fmt::Display for ControlError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Unknown => "unknown or finished task",
            Self::WrongState(State::Running) => "running task, use -Abort",
            Self::WrongState(State::Waiting) => "waiting task, use -Cancel",
            Self::Unconfirmed => "task control not confirmed within 20 seconds",
            Self::Unavailable(msg) => msg,
        })
    }
}

enum Target<'a> {
    Ticket(&'a str),
    Pid(u32),
}

struct PendingAck {
    ack: PathBuf,
    pid: u32,
    birth: u64,
}

impl PendingAck {
    fn poll(&self, action: Control) -> Result<bool, ControlError> {
        // Check the bound owner first. It publishes the acknowledgement
        // before exit, independently of any successful ledger cleanup.
        let ended = process::alive(self.pid, self.birth) == Some(false);
        reject_link(&self.ack)?;
        let expected = if action == Control::Cancel {
            "cancelled"
        } else {
            "aborted"
        };
        if fs::File::open(&self.ack)
            .and_then(|f| {
                let mut answer = String::new();
                f.take(32).read_to_string(&mut answer)?;
                Ok(answer.trim() == expected)
            })
            .unwrap_or(false)
        {
            let _ = fs::remove_file(&self.ack);
            return Ok(true);
        }
        if ended {
            return Err(ControlError::Unknown);
        }
        Ok(false)
    }
}

fn mark(
    queue: &Queue,
    tickets: &mut [Ticket],
    target: Target<'_>,
    action: Control,
    deadline: Instant,
) -> Result<PendingAck, ControlError> {
    let t = tickets
        .iter_mut()
        .find(|t| match target {
            Target::Ticket(id) => t.row.id == id,
            Target::Pid(pid) => t.row.pid == pid,
        })
        .ok_or(ControlError::Unknown)?;
    if t.row.requeue_pending {
        return Err(ControlError::Unavailable("requeue already pending".into()));
    }
    if !valid_control(t.row.state, action) {
        return Err(ControlError::WrongState(t.row.state));
    }
    let id = &t.row.id;
    // The atomic marker is the entire commit. A read-only ledger, or
    // another writer losing the ledger later, cannot undo this request.
    let existing = queue.action(id)?;
    if existing.is_some_and(|request| request != action) {
        return Err(ControlError::Unavailable(
            "conflicting control marker".into(),
        ));
    }
    if existing.is_none() {
        let mut temp = NamedTempFile::new_in(queue.data()).map_err(io_err)?;
        temp.write_all(if action == Control::Cancel {
            b"cancel"
        } else {
            b"abort"
        })
        .map_err(io_err)?;
        temp.as_file().sync_all().map_err(io_err)?;
        if Instant::now() >= deadline {
            return Err(ControlError::Unavailable(
                "control deadline elapsed before marking task".into(),
            ));
        }
        temp.persist_noclobber(queue.marker(id))
            .map_err(|e| io_err(e.error))?;
    }
    t.action = Some(action);
    Ok(PendingAck {
        ack: queue.ack(id),
        pid: t.row.pid,
        birth: t.birth,
    })
}

// Resolve all PIDs from a single live snapshot and mark every eligible owner
// before unlocking. No later PID lookup can accidentally target a replacement.
fn control_batch<'a>(
    targets: impl IntoIterator<Item = Target<'a>>,
    action: Control,
) -> Result<Vec<Result<(), ControlError>>, ControlError> {
    let deadline = Instant::now() + Duration::from_secs(20);
    let queue = Queue::locate()?;
    let mut results = Vec::new();
    let mut pending = Vec::new();
    {
        let _guard = queue
            .lock(deadline.min(Instant::now() + Duration::from_secs(5)))
            .map_err(String::from)?;
        let mut state = queue.live().map_err(String::from)?;
        for target in targets {
            let result = match mark(&queue, &mut state.entries, target, action, deadline) {
                Ok(owner) => {
                    pending.push((results.len(), owner));
                    Err(ControlError::Unconfirmed)
                }
                Err(error) => Err(error),
            };
            results.push(result);
        }
        if !pending.is_empty() {
            let _ = queue.save(&mut state);
        }
    }
    while !pending.is_empty() && Instant::now() < deadline {
        pending.retain(|(index, owner)| {
            if Instant::now() >= deadline {
                return true;
            }
            results[*index] = match owner.poll(action) {
                Ok(false) => return true,
                Ok(true) => Ok(()),
                Err(error) => Err(error),
            };
            false
        });
        if !pending.is_empty() {
            thread::sleep(
                Duration::from_millis(500).min(deadline.saturating_duration_since(Instant::now())),
            );
        }
    }
    Ok(results)
}

pub fn control(id: &str, action: Control) -> Result<(), ControlError> {
    control_batch([Target::Ticket(id)], action)?
        .pop()
        .ok_or(ControlError::Unknown)?
}

pub(crate) fn control_pids(
    pids: &[u32],
    action: Control,
) -> Result<Vec<Result<(), ControlError>>, ControlError> {
    check_console_identity()?;
    control_batch(pids.iter().copied().map(Target::Pid), action)
}

#[path = "owner.rs"]
mod owner;
pub(crate) use owner::{run, run_mcp};

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn markers_must_contain_one_complete_bounded_control() {
        let temp = tempfile::tempdir().unwrap();
        let q = Queue {
            dir: temp.path().into(),
            legacy: None,
            id: String::new(),
        };
        let id = "1-1";
        assert_eq!(q.action(id), Ok(None));
        for token in [
            "",
            "c",
            "a",
            "aborted",
            "cancelled",
            "cancel\0",
            "abort\ncancel",
            "cancel junk",
            &format!("abort{}", " ".repeat(60)),
        ] {
            fs::write(q.marker(id), token).unwrap();
            assert!(q.action(id).is_err(), "{token:?}");
        }
        for (token, action) in [("cancel\r\n", Control::Cancel), (" abort ", Control::Abort)] {
            fs::write(q.marker(id), token).unwrap();
            assert_eq!(q.action(id), Ok(Some(action)));
        }
    }

    #[test]
    fn v1_waiter_gates_admission_until_its_enqueued_ticket_returns() {
        let temp = tempfile::tempdir().unwrap();
        let q = Queue {
            dir: temp.path().into(),
            legacy: None,
            id: String::new(),
        };
        let pid = std::process::id();
        let birth = process::birth().unwrap();
        let queued_ms = now();
        let queued_ticks = 621355968000000000 + queued_ms * 10000 + 7;
        let row: Entry = serde_json::from_value(serde_json::json!({
            "id":format!("{pid}-{queued_ticks}"), "pid":pid, "kind":"build",
            "state":"waiting", "cwd":"C:\\work", "maxRunMinutes":1,
            "queuedMs":queued_ms, "cpus":[], "threads":0, "priority":"Idle",
            "urgent":false, "noRebalance":false
        }))
        .unwrap();
        let ticket = Ticket {
            scheduling: None,
            row,
            birth,
            seen_ms: queued_ms,
            action: None,
            queued_ticks,
        };
        let registration = q.register_waiter(pid, birth).unwrap();
        assert!(q.waiters_present(std::slice::from_ref(&ticket)).unwrap());
        assert!(!q.waiters_present(&[]).unwrap());
        assert!(q.waiters_present(&[ticket]).unwrap());
        drop(registration);
        assert!(q.waiters_present(&[]).unwrap());
    }

    #[test]
    fn malformed_and_orphan_markers_cannot_block_recovery() {
        let temp = tempfile::tempdir().unwrap();
        let q = Queue {
            dir: temp.path().into(),
            id: String::new(),
            legacy: None,
        };
        let dir = q.dir.join("waiters");
        fs::create_dir(&dir).unwrap();
        let pid = std::process::id();
        let id = format!("{pid}-{}", process::birth().unwrap());
        for name in [
            "noise",
            "0-0",
            "1-2-bad",
            "4294967295-1",
            &format!("{pid}-1"),
            &id,
        ] {
            fs::write(dir.join(name), b"").unwrap();
        }
        assert!(q.waiters_present(&[]).unwrap());
        fs::remove_file(dir.join(&id)).unwrap();
        let owner = q.register_waiter(pid, process::birth().unwrap()).unwrap();
        assert!(!q.waiters_present(&[]).unwrap());
        drop(owner);
        assert!(q.waiters_present(&[]).unwrap());
    }
}
