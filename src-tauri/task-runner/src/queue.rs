//! All processes serialize decisions through one short exclusive open.
//! The queue file contains metadata only. No command is ever loaded from disk.
use crate::{
    cli::Request,
    process,
    topology::{cpus, mask, Pool},
    Control, Entry, Snapshot, State,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tempfile::NamedTempFile;

const VERSION: u32 = 1;
const TICK: Duration = Duration::from_secs(3);
const BUSY: &str = "task queue busy";
const MAX_BYTES: u64 = 4 * 1024 * 1024;
const SAMPLE_MAX_AGE_MS: u64 = 10_000;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Ticket {
    row: Entry,
    birth: u64,
    seen_ms: u64,
    action: Option<Control>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileState {
    version: u32,
    entries: Vec<Ticket>,
}

struct Queue {
    dir: PathBuf,
    id: String,
}

#[derive(Debug)]
enum TransactionError {
    Busy,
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

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn location() -> Result<PathBuf, String> {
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

fn reject_link(path: &Path) -> Result<(), String> {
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
        Ok(Self { dir, id })
    }

    fn lock(&self, deadline: Instant) -> Result<fs::File, TransactionError> {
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
        let mut state: FileState = serde_json::from_slice(&data).map_err(|_| Invalid)?;
        if state.version != VERSION || state.entries.len() > 1024 {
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
                || r.id != format!("{}-{}", r.pid, t.birth)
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
            Err(e) => return Err(e.to_string().into()),
        };
        let ts = now();
        state.entries.retain(|t| {
            process::alive(t.row.pid, t.birth).unwrap_or_else(|| ts.abs_diff(t.seen_ms) < 120_000)
        });
        Ok(state)
    }

    fn marker(&self, id: &str) -> PathBuf {
        self.dir.join(format!("heavy-cancel-{id}"))
    }

    // Keep an independent registration through admission. A newcomer
    // seeing a missing ledger must wait for every pre-existing waiter to
    // re-publish its original order, even after a hard owner termination.
    fn register_waiter(&self, id: &str) -> Result<fs::File, String> {
        let dir = self.dir.join("waiters");
        reject_link(&dir)?;
        fs::create_dir_all(&dir).map_err(|e| path_error("create waiter directory", &dir, e))?;
        let marker = dir.join(id);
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
            .map(|t| t.row.id.as_str())
            .collect::<std::collections::BTreeSet<_>>();
        for (index, item) in fs::read_dir(dir).map_err(io_err)?.enumerate() {
            if index >= 4096 {
                return Err("too many waiter directory entries".into());
            }
            let item = item.map_err(io_err)?;
            let name = item.file_name();
            let Some(id) = name.to_str() else { continue };
            if ids.contains(id) {
                continue;
            }
            let Some((pid, birth)) = id.split_once('-') else {
                continue;
            };
            let (Ok(pid), Ok(birth)) = (pid.parse::<u32>(), birth.parse::<u64>()) else {
                continue;
            };
            if pid == 0
                || birth == 0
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

    fn action(&self, id: &str) -> Result<Option<Control>, String> {
        let path = self.marker(id);
        reject_link(&path)?;
        let mut f = match fs::File::open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(path_error("read control marker", &path, e)),
        };
        let mut data = [0; 1];
        f.read_exact(&mut data).map_err(io_err)?;
        match data[0] {
            b'c' => Ok(Some(Control::Cancel)),
            b'a' => Ok(Some(Control::Abort)),
            _ => Err("invalid control marker".into()),
        }
    }

    // Hold independent kernel leases until the task tree has drained.
    // Even deleting or rolling back the whole ledger cannot free these CPUs.
    fn claim(&self, row: &Entry) -> Result<Option<Vec<fs::File>>, String> {
        let mut guards = Vec::new();
        for cpu in &row.cpus {
            let path = self.dir.join(format!("heavy-cpu-{cpu}.lock"));
            reject_link(&path)?;
            match OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .share_mode(0)
                .open(&path)
            {
                Ok(f) => guards.push(f),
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
        let pool = self.dir.join("heavy-pool.json");
        let mut state = self.live()?;
        let value = body(&mut state.entries)?;
        order(&mut state.entries);
        let bytes = serde_json::to_vec(&state).map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MAX_BYTES || state.entries.len() > 1024 {
            return Err(TransactionError::Other("task queue full".into()));
        }
        let mut temp = NamedTempFile::new_in(&self.dir)
            .map_err(|e| path_error("stage task queue in", &self.dir, e))?;
        temp.write_all(&bytes).map_err(io_err)?;
        temp.as_file().sync_all().map_err(io_err)?;
        temp.persist(&pool).map_err(|e| {
            TransactionError::Publish(path_error("publish task queue", &pool, e.error))
        })?;
        Ok(value)
    }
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
        entries: state
            .entries
            .into_iter()
            .filter(|t| ts.abs_diff(t.seen_ms) < 120_000)
            .map(|t| t.row)
            .collect(),
    })
}
fn order(tickets: &mut [Ticket]) {
    tickets.sort_by_key(|t| {
        (
            t.row.state != State::Running,
            !t.row.urgent,
            t.row.queued_ms,
            t.row.pid,
        )
    })
}

pub fn queue_id() -> Result<String, String> {
    Ok(Queue::locate()?.id)
}
pub fn snapshot() -> Result<Snapshot, String> {
    let queue = Queue::locate()?;
    let entries = queue.live()?.entries.into_iter().map(|t| t.row).collect();
    Ok(Snapshot {
        version: VERSION,
        queue_id: queue.id,
        entries,
    })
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

pub fn control(id: &str, action: Control) -> Result<(), ControlError> {
    let queue = Queue::locate()?;
    let deadline = Instant::now() + Duration::from_secs(20);
    let (ack, pid, birth) = {
        let _guard = queue
            .lock(Instant::now() + Duration::from_secs(5))
            .map_err(String::from)?;
        let state = queue.live().map_err(String::from)?;
        let t = state
            .entries
            .iter()
            .find(|t| t.row.id == id)
            .ok_or(ControlError::Unknown)?;
        if !valid_control(t.row.state, action) {
            return Err(ControlError::WrongState(t.row.state));
        }
        // The atomic marker is the entire commit. A read-only ledger, or
        // another writer losing the ledger later, cannot undo this request.
        if queue.action(id)?.is_none() {
            let mut temp = NamedTempFile::new_in(&queue.dir).map_err(io_err)?;
            temp.write_all(if action == Control::Cancel {
                b"c"
            } else {
                b"a"
            })
            .map_err(io_err)?;
            temp.as_file().sync_all().map_err(io_err)?;
            if Instant::now() >= deadline {
                return Err(ControlError::Unconfirmed);
            }
            temp.persist_noclobber(queue.marker(id))
                .map_err(|e| io_err(e.error))?;
        }
        (
            queue.dir.join(format!("heavy-ack-{id}")),
            t.row.pid,
            t.birth,
        )
    };
    while Instant::now() < deadline {
        // Check the bound owner first. It publishes the acknowledgement
        // before exit, independently of any successful ledger cleanup.
        let ended = process::alive(pid, birth) == Some(false);
        reject_link(&ack)?;
        if ack.try_exists().map_err(io_err)? {
            let _ = fs::remove_file(&ack);
            return Ok(());
        }
        if ended {
            return Err(ControlError::Unknown);
        }
        thread::sleep(
            Duration::from_millis(200).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
    Err(ControlError::Unconfirmed)
}

pub(crate) fn control_pid(pid: u32, action: Control) -> Result<(), ControlError> {
    check_console_identity()?;
    let entry = snapshot()?
        .entries
        .into_iter()
        .find(|r| r.pid == pid)
        .ok_or(ControlError::Unknown)?;
    control(&entry.id, action)
}

fn admit(rows: &mut [Ticket], id: &str, pool: &Pool) -> Result<Option<Entry>, String> {
    let Some(head) = rows.iter().position(|t| t.row.state == State::Waiting) else {
        return Ok(None);
    };
    let row = &rows[head].row;
    if row.id != id || rows[head].action.is_some() {
        return Ok(None);
    }
    let mut used = 0;
    for t in &rows[..head] {
        let owned = pool.owned(&t.row)?;
        if used & owned != 0 {
            return Err("overlapping active grants".into());
        }
        used |= owned;
    }
    let eligible = pool.eligible(row.no_rebalance);
    let demand = pool.share(rows.len()).min(eligible.len());
    let picked: Vec<_> = eligible
        .iter()
        .filter(|u| used & u.mask == 0)
        .take(demand)
        .collect();
    if picked.is_empty() || (row.no_rebalance && picked.len() < demand) {
        return Ok(None);
    }
    let bits = picked.iter().fold(0, |m, u| m | u.mask);
    let row = &mut rows[head].row;
    row.cpus = cpus(bits);
    row.threads = pool.logical_threads(bits, row.no_rebalance);
    row.state = State::Running;
    row.started_ms = Some(now());
    Ok(Some(row.clone()))
}

#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    Finished(i32),
    TimedOut,
    Cancelled,
    Aborted,
    GaveUp,
}

impl Outcome {
    fn details(&self) -> (&'static str, i32) {
        match self {
            Self::Finished(code) => ("finished", *code),
            Self::TimedOut => ("timed-out", 98),
            Self::Cancelled => ("cancelled", 97),
            Self::Aborted => ("aborted", 96),
            Self::GaveUp => ("gave-up", 99),
        }
    }
}

// History is best effort. Never append command text or child output.
fn event(queue: &Queue, id: &str, name: &str, code: Option<i32>) -> Result<(), String> {
    let file = queue.dir.join("heavy-history.log");
    let old = queue.dir.join("heavy-history.1.log");
    let lock = queue.dir.join("heavy-history.lock");
    for path in [&file, &old, &lock] {
        reject_link(path)?;
    }
    let _guard = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .share_mode(0)
        .open(lock)
        .map_err(io_err)?;
    if file.metadata().is_ok_and(|m| m.len() >= 5 * 1024 * 1024) {
        fs::rename(&file, old).map_err(io_err)?;
    }
    let mut output = OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
        .map_err(io_err)?;
    let exit = code.map(|n| format!(" exit={n}")).unwrap_or_default();
    writeln!(output, "{} {name} id={id}{exit}", now()).map_err(io_err)
}

// A signalled child keeps its exit status unless the hard deadline has
// already elapsed. A late abort cannot turn a timeout into an acknowledgement.
fn verdict(
    expired: bool,
    status: Result<Option<i32>, String>,
    abort: bool,
) -> Option<Result<Outcome, String>> {
    if expired {
        return Some(Ok(Outcome::TimedOut));
    }
    match status {
        Ok(Some(code)) => Some(Ok(Outcome::Finished(code))),
        Err(e) => Some(Err(e)),
        Ok(None) if abort => Some(Ok(Outcome::Aborted)),
        Ok(None) => None,
    }
}

fn execute(queue: &Queue, request: &Request, row: &Entry) -> Result<Outcome, String> {
    let job = process::Job::new(row.priority, mask(&row.cpus)?)?;
    let child = job.spawn(request, row, &queue.dir.join("sccache"), |_pid| {
        // A debug-only rendezvous for killing the owner before resume.
        #[cfg(debug_assertions)]
        if std::env::var_os("SWARMTERM_TASK_TEST_DIR").is_some()
            && std::env::var_os("SWARMTERM_TASK_TEST_BARRIER").is_some()
        {
            let marker = queue.dir.join("suspended");
            if let Ok(mut file) = fs::File::create_new(marker) {
                let _ = write!(file, "{_pid}");
                drop(file);
                thread::sleep(Duration::from_secs(10));
            }
        }
    })?;
    let deadline = Instant::now() + Duration::from_secs(u64::from(row.max_run_minutes) * 60);
    thread::scope(|scope| {
        // Only this thread decides the outcome. Queue I/O runs separately so
        // a slow publisher cannot extend the child's execution deadline.
        let (stop, rx) = std::sync::mpsc::channel::<()>();
        let (abort, signal) = std::sync::mpsc::channel::<()>();
        let running = &job;
        scope.spawn(move || {
            let _ = event(queue, &row.id, "started", None);
            while rx.recv_timeout(TICK) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
                if queue.action(&row.id) == Ok(Some(Control::Abort)) {
                    let _ = abort.send(());
                    return;
                }
                // Restore a lost ticket while its independent CPU leases
                // remain held. Never take grants from edited disk records.
                let mut report = row.clone();
                let sampled = now();
                report.private_bytes = running.private_bytes();
                report.private_sampled_ms = report.private_bytes.map(|_| sampled);
                let _ = queue.transaction(Duration::from_millis(200), |tickets| {
                    let current = Ticket {
                        row: report,
                        birth: process::birth()?,
                        seen_ms: now(),
                        action: None,
                    };
                    if let Some(slot) = tickets.iter_mut().find(|t| t.row.id == row.id) {
                        *slot = current;
                    } else {
                        tickets.push(current);
                    }
                    Ok(())
                });
            }
        });
        let result = loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break Ok(Outcome::TimedOut);
            }
            let status = process::wait(&child, remaining.min(Duration::from_millis(100)));
            let abort = signal.try_recv().is_ok();
            if let Some(result) = verdict(Instant::now() >= deadline, status, abort) {
                break result;
            }
        };
        drop(stop);
        job.drain()?;
        result
    })
}

pub(crate) fn run(request: Request) -> Result<i32, String> {
    if std::env::var_os("SWARMTERM_TASK_ACTIVE").is_some() {
        return Err("cannot nest a task queue".into());
    }
    let queue = Queue::locate()?;
    let pool = crate::topology::detect()?;
    if pool.eligible(request.no_rebalance).is_empty() {
        return Err("no eligible CPU for the requested task".into());
    }
    let birth = process::birth()?;
    let pid = std::process::id();
    let id = format!("{pid}-{birth}");
    let start = now();
    let row = Entry {
        id: id.clone(),
        pid,
        kind: request.kind,
        state: State::Waiting,
        cwd: crate::display(&request.cwd.to_string_lossy()),
        max_run_minutes: request.max,
        queued_ms: start,
        started_ms: None,
        private_bytes: None,
        private_sampled_ms: None,
        cpus: vec![],
        threads: 0,
        priority: request.priority,
        urgent: request.urgent,
        no_rebalance: request.no_rebalance,
    };
    let deadline = Instant::now() + Duration::from_secs(u64::from(request.wait) * 60);
    let mut registration = Some(queue.transaction(Duration::from_secs(5), |entries| {
        entries.push(Ticket {
            row: row.clone(),
            birth,
            seen_ms: start,
            action: None,
        });
        queue.register_waiter(&id)
    })?);
    let _ = event(&queue, &id, "queued", None);
    let result = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break Ok(Outcome::GaveUp);
        }
        // Check before taking the writer lock, and again under it. A
        // durable cancel is independent of every later ledger replacement.
        if queue.action(&id) == Ok(Some(Control::Cancel)) {
            break Ok(Outcome::Cancelled);
        }
        let decision = queue.transaction(remaining.min(Duration::from_secs(1)), |tickets| {
            if Instant::now() >= deadline || queue.action(&id)?.is_some() {
                return Ok(None);
            }
            let mine = Ticket {
                row: row.clone(),
                birth,
                seen_ms: now(),
                action: None,
            };
            if let Some(slot) = tickets.iter_mut().find(|t| t.row.id == id) {
                *slot = mine;
            } else {
                tickets.push(mine);
            }
            order(tickets);
            if !queue.waiters_present(tickets)? {
                return Ok(None);
            }
            let Some(grant) = admit(tickets, &id, &pool)? else {
                return Ok(None);
            };
            match queue.claim(&grant)? {
                Some(guards) => Ok(Some((grant, guards))),
                None => {
                    tickets.iter_mut().find(|t| t.row.id == id).unwrap().row = row.clone();
                    Ok(None)
                }
            }
        });
        if Instant::now() >= deadline {
            break Ok(Outcome::GaveUp);
        }
        match decision {
            Ok(Some((grant, _guards))) => {
                drop(registration.take());
                break execute(&queue, &request, &grant);
            }
            Err(TransactionError::Other(e)) => {
                if queue.action(&id) == Ok(Some(Control::Cancel)) {
                    break Ok(Outcome::Cancelled);
                }
                break Err(e);
            }
            _ => thread::sleep(
                Duration::from_secs(2).min(deadline.saturating_duration_since(Instant::now())),
            ),
        }
    };
    let (name, code) = result
        .as_ref()
        .map(Outcome::details)
        .unwrap_or(("start-failed", 1));
    let _ = event(&queue, &id, name, Some(code));
    let cleanup = queue.transaction(Duration::from_secs(5), |tickets| {
        tickets.retain(|t| t.row.id != id);
        Ok(())
    });
    let _ = fs::remove_file(queue.marker(&id));
    if matches!(&result, Ok(Outcome::Cancelled | Outcome::Aborted)) {
        let _ = fs::File::create_new(queue.dir.join(format!("heavy-ack-{id}")));
    }
    if cleanup.is_err() {
        eprintln!("Task ended. Cleanup pending, check -Status before starting more work.");
    }
    result.map(|_| code)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn malformed_and_orphan_markers_cannot_block_recovery() {
        let temp = tempfile::tempdir().unwrap();
        let q = Queue {
            dir: temp.path().into(),
            id: String::new(),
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
        let owner = q.register_waiter(&id).unwrap();
        assert!(!q.waiters_present(&[]).unwrap());
        drop(owner);
        assert!(q.waiters_present(&[]).unwrap());
    }

    #[test]
    fn exactly_one_outcome_for_abort_exit_and_deadline() {
        assert_eq!(verdict(false, Ok(None), false), None);
        assert_eq!(verdict(false, Ok(None), true), Some(Ok(Outcome::Aborted)));
        assert_eq!(
            verdict(false, Ok(Some(7)), true),
            Some(Ok(Outcome::Finished(7)))
        );
        for status in [None, Some(7), Some(98)] {
            for abort in [false, true] {
                assert_eq!(
                    verdict(true, Ok(status), abort),
                    Some(Ok(Outcome::TimedOut))
                );
            }
        }
    }
}
