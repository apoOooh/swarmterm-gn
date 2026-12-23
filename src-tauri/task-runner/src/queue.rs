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
        // Check before creating anything. A sandbox using another account
        // must never silently set up a private competing queue.
        if let Some(expected) = std::env::var_os("SWARMTERM_TASK_QUEUE_ID") {
            if expected != OsStr::new(&id) {
                return Err(
                    "Swarmterm task queue identity mismatch, check shell permissions".into(),
                );
            }
        }
        Ok(Self { dir, id })
    }

    fn transaction<T>(
        &self,
        timeout: Duration,
        body: impl FnOnce(&mut Vec<Ticket>) -> Result<T, String>,
    ) -> Result<T, String> {
        let deadline = Instant::now() + timeout;
        for p in self.dir.ancestors() {
            reject_link(p)?;
        }
        fs::create_dir_all(&self.dir)
            .map_err(|e| path_error("create task directory", &self.dir, e))?;
        let lock = self.dir.join("heavy-pool.lock");
        reject_link(&lock)?;
        let _guard = loop {
            match OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&lock)
            {
                Ok(f) => break f,
                Err(e) if e.raw_os_error() == Some(32) => {
                    if Instant::now() >= deadline {
                        return Err(BUSY.into());
                    }
                    thread::sleep(Duration::from_millis(20));
                }
                Err(e) => return Err(path_error("lock task queue", &lock, e)),
            }
        };
        let pool = self.dir.join("heavy-pool.json");
        reject_link(&pool)?;
        let mut state: FileState = match fs::File::open(&pool) {
            Ok(f) => {
                let mut data = Vec::new();
                f.take(MAX_BYTES + 1)
                    .read_to_end(&mut data)
                    .map_err(|e| path_error("read task queue", &pool, e))?;
                if data.len() as u64 > MAX_BYTES {
                    return Err("task state too large".into());
                }
                serde_json::from_slice(&data).map_err(|_| "invalid task state")?
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => FileState {
                version: VERSION,
                entries: vec![],
            },
            Err(e) => return Err(path_error("open task queue", &pool, e)),
        };
        if state.version != VERSION || state.entries.len() > 1024 {
            return Err("incompatible task state".into());
        }
        for t in &mut state.entries {
            if t.row.id != format!("{}-{}", t.row.pid, t.birth) {
                return Err("invalid task identity".into());
            }
            t.row.cwd = crate::display(&t.row.cwd);
            let marker = self.dir.join(format!("heavy-cancel-{}", t.row.id));
            reject_link(&marker)?;
            if marker
                .try_exists()
                .map_err(|e| path_error("read control marker", &marker, e))?
            {
                let mut data = [0u8; 1];
                fs::File::open(&marker)
                    .and_then(|mut f| f.read_exact(&mut data))
                    .map_err(io_err)?;
                t.action = Some(match data[0] {
                    b'c' => Control::Cancel,
                    b'a' => Control::Abort,
                    _ => return Err("invalid control marker".into()),
                });
            }
        }
        let ts = now();
        state.entries.retain(|t| {
            process::alive(t.row.pid, t.birth)
                .unwrap_or_else(|| ts.saturating_sub(t.seen_ms) < 120_000)
        });
        order(&mut state.entries);
        let value = body(&mut state.entries)?;
        order(&mut state.entries);
        let bytes = serde_json::to_vec(&state).map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MAX_BYTES || state.entries.len() > 1024 {
            return Err("task queue full".into());
        }
        let mut temp = NamedTempFile::new_in(&self.dir)
            .map_err(|e| path_error("stage task queue in", &self.dir, e))?;
        temp.write_all(&bytes).map_err(io_err)?;
        temp.as_file().sync_all().map_err(io_err)?;
        temp.persist(&pool)
            .map_err(|e| path_error("publish task queue", &pool, e.error))?;
        Ok(value)
    }

    fn rows(&self) -> Result<Vec<Entry>, String> {
        self.transaction(Duration::from_secs(5), |rows| {
            Ok(rows.iter().map(|t| t.row.clone()).collect())
        })
    }
}

use std::ffi::OsStr;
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
    let entries = queue.rows()?;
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

pub fn control(id: &str, action: Control) -> Result<(), String> {
    let queue = Queue::locate()?;
    let ack = queue.transaction(Duration::from_secs(5), |tickets| {
        let t = tickets
            .iter_mut()
            .find(|t| t.row.id == id)
            .ok_or("unknown or finished task")?;
        if !valid_control(t.row.state, action) {
            return Err(match action {
                Control::Cancel => "running task, use -Abort",
                Control::Abort => "waiting task, use -Cancel",
            }
            .into());
        }
        // Publish first so that even a controller failure before the
        // snapshot commit cannot lose this request.
        let marker = queue.dir.join(format!("heavy-cancel-{}", t.row.id));
        if t.action.is_none() {
            let mut temp = NamedTempFile::new_in(&queue.dir).map_err(io_err)?;
            temp.write_all(if action == Control::Cancel {
                b"c"
            } else {
                b"a"
            })
            .map_err(io_err)?;
            temp.as_file().sync_all().map_err(io_err)?;
            temp.persist_noclobber(marker)
                .map_err(|e| io_err(e.error))?;
        }
        t.action = Some(action);
        Ok(queue
            .dir
            .join(format!("heavy-ack-{}-{}", t.row.pid, t.birth)))
    })?;
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut ended = None;
    while Instant::now() < deadline {
        reject_link(&ack)?;
        if ack.try_exists().map_err(io_err)? {
            let _ = fs::remove_file(&ack);
            return Ok(());
        }
        if matches!(queue.rows(),Ok(rows) if !rows.iter().any(|e|e.id==id)) {
            // An owner drops the claim before confirming. Allow the ack
            // publication to complete after seeing the empty snapshot.
            if ended.get_or_insert_with(Instant::now).elapsed() >= Duration::from_secs(2) {
                return Err("unknown or finished task".into());
            }
        }
        thread::sleep(Duration::from_millis(200));
    }
    Err("task control not confirmed within 20 seconds".into())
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

#[derive(Debug)]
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
    let result = thread::scope(|scope| {
        // Deadline enforcement cannot be held hostage by a busy filesystem.
        let (stop, rx) = std::sync::mpsc::channel::<()>();
        let watchdog = &job;
        scope.spawn(move || {
            if matches!(
                rx.recv_timeout(deadline.saturating_duration_since(Instant::now())),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            ) {
                watchdog.terminate();
            }
        });
        let _ = event(queue, &row.id, "started", None);
        let result = loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break Ok(Outcome::TimedOut);
            }
            match process::wait(&child, TICK.min(remaining)) {
                Ok(Some(_)) if Instant::now() >= deadline => break Ok(Outcome::TimedOut),
                Ok(Some(code)) => break Ok(Outcome::Finished(code)),
                Err(e) => break Err(e),
                Ok(None) => (),
            }
            if matches!(
                queue.transaction(Duration::from_millis(200), |tickets| {
                    let ticket = tickets
                        .iter_mut()
                        .find(|t| t.row.id == row.id)
                        .ok_or("lost task ticket")?;
                    ticket.seen_ms = now();
                    Ok(ticket.action)
                }),
                Ok(Some(Control::Abort))
            ) {
                break Ok(Outcome::Aborted);
            }
        };
        drop(stop);
        result
    });
    job.drain()?;
    result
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
        cpus: vec![],
        threads: 0,
        priority: request.priority,
        urgent: request.urgent,
        no_rebalance: request.no_rebalance,
    };
    queue.transaction(Duration::from_secs(5), |entries| {
        entries.push(Ticket {
            row,
            birth,
            seen_ms: start,
            action: None,
        });
        Ok(())
    })?;
    let deadline = Instant::now() + Duration::from_secs(u64::from(request.wait) * 60);
    let _ = event(&queue, &id, "queued", None);
    let result = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break Ok(Outcome::GaveUp);
        }
        match queue.transaction(remaining.min(Duration::from_secs(1)), |tickets| {
            let mine = tickets
                .iter_mut()
                .find(|t| t.row.id == id)
                .ok_or("missing task ticket")?;
            mine.seen_ms = now();
            let cancel = mine.action == Some(Control::Cancel);
            Ok((cancel, admit(tickets, &id, &pool)?))
        }) {
            Ok((true, _)) => break Ok(Outcome::Cancelled),
            Ok((false, Some(grant))) => break execute(&queue, &request, &grant),
            Err(e) if e != BUSY => break Err(e),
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
    if cleanup.is_ok() {
        let _ = fs::remove_file(queue.dir.join(format!("heavy-cancel-{id}")));
        if matches!(&result, Ok(Outcome::Cancelled | Outcome::Aborted)) {
            let _ = fs::File::create_new(queue.dir.join(format!("heavy-ack-{id}")));
        }
    } else {
        eprintln!("Task ended. Cleanup pending, check -Status before starting more work.");
    }
    result.map(|_| code)
}
