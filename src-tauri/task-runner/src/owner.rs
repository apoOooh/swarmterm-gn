//! Only the owning console process can execute a command or change its job.
use super::*;
use crate::mcp_job::{McpOutcome, Session};
use std::os::windows::io::OwnedHandle;

#[derive(Default)]
struct Guards {
    files: BTreeMap<u8, fs::File>,
    slots: SlotGuards,
}
impl Guards {
    fn acquire(&mut self, queue: &Queue, bits: usize) -> Result<bool, String> {
        let held = self.files.keys().fold(0, |m, k| m | (1usize << k));
        let Some(files) = queue.claim(bits & !held)? else {
            return Ok(false);
        };
        if let Some(l) = &queue.legacy {
            let needed = bits & !self.slots.covered();
            if needed != 0 {
                self.slots.merge(l.hold(needed)?);
            }
        }
        self.files.extend(files);
        Ok(true)
    }
    fn retain(&mut self, bits: usize) {
        self.files.retain(|cpu, _| bits & (1usize << cpu) != 0);
        self.slots.retain(bits);
    }
}

// A stalled parent pipe must not delay the owner or its watchdog. Queue
// only bounded diagnostics. History is the authoritative event stream.
struct Reporter(std::sync::mpsc::SyncSender<String>, String);
impl Reporter {
    fn new(preview: String, quiet: bool) -> Self {
        let (tx, rx) = std::sync::mpsc::sync_channel::<String>(16);
        if quiet {
            return Self(tx, String::new());
        }
        let _ = thread::Builder::new()
            .name("task-messages".into())
            .spawn(move || {
                for message in rx {
                    let _ = writeln!(
                        std::io::stderr(),
                        "swarmterm-task: {}",
                        crate::display(&message)
                    );
                }
            });
        Self(tx, preview)
    }
    fn say(&self, message: String) {
        let _ = self.0.try_send(message);
    }
    fn event(&self, queue: &Queue, row: &Entry, name: &str, code: Option<i32>, previous: &[u8]) {
        let summary=format!("{name} pid {} {:?}, CPUs {:?} -> {:?}, {}/{} cores, {} threads, estimate {:.2} GiB, {:?}{}",
      row.pid,row.kind,previous,row.cpus,row.physical_cores,row.demand,row.threads,row.estimate_gb,row.priority,
      code.map(|c|format!(", exit {c}")).unwrap_or_default());
        self.say(summary);
        let mut history = row.clone();
        history.label.clone_from(&self.1);
        let row = &history;
        if let Some(l) = &queue.legacy {
            let _ = l.event(row, name, code, previous);
        } else {
            let _ = records::append(&queue.dir, row, name, code, previous);
        }
    }
}

fn ticks() -> u64 {
    let ticks = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
        / 100;
    621355968000000000 + (ticks as u64)
}

fn cleanup_files(dir: &Path) {
    let Ok(files) = fs::read_dir(dir) else { return };
    for item in files.take(2048).flatten() {
        let name = item.file_name();
        let Some(name) = name.to_str() else { continue };
        let age = if name.starts_with("heavy-write-") && name.ends_with(".tmp") {
            60
        } else if name.strip_prefix("heavy-ack-").is_some_and(|id| {
            id.split_once('-')
                .is_some_and(|(p, b)| p.parse::<u32>().is_ok() && b.parse::<u64>().is_ok())
        }) {
            600
        } else {
            continue;
        };
        if item.metadata().is_ok_and(|m| {
            m.is_file()
                && m.file_attributes() & 0x400 == 0
                && m.modified()
                    .ok()
                    .and_then(|v| v.elapsed().ok())
                    .is_some_and(|d| d >= Duration::from_secs(age))
        }) {
            let _ = fs::remove_file(item.path());
        }
    }
}

struct Owner<'a> {
    cpu_ms: Option<u64>,
    queue: &'a Queue,
    pool: Pool,
    row: Entry,
    birth: u64,
    queued_ticks: u64,
    start_revision: Option<u64>,
    guards: Guards,
    report: Reporter,
    learned: Option<f64>,
    total: Option<u64>,
}

fn replace(tickets: &mut Vec<Ticket>, row: &Entry, birth: u64, queued_ticks: u64) {
    let mut current = Ticket {
        scheduling: None,
        row: row.clone(),
        birth,
        seen_ms: now(),
        action: row.pending,
        queued_ticks,
    };
    if let Some(t) = tickets.iter_mut().find(|t| t.row.id == row.id) {
        current.scheduling = t.scheduling.take();
        *t = current;
    } else {
        scheduler::append(tickets, &mut current);
        tickets.push(current);
    }
    order(tickets);
}
fn compatible(tickets: &[Ticket], row: &Entry) -> Result<(), String> {
    if tickets
        .iter()
        .any(|t| !t.row.topology.is_empty() && t.row.topology != row.topology)
    {
        return Err("active task topology differs, wait for the queue to drain before changing CPU affinity".into());
    }
    Ok(())
}

/// Both sets of guard files are held throughout. A grow must publish
/// before moving, other moves must complete before any release is visible.
/// Returning a failed rollback requires killing the job before unlocking.
fn move_grant(
    change: Change,
    old: usize,
    mut apply: impl FnMut(usize) -> Result<(), String>,
    mut persist: impl FnMut(bool) -> Result<(), String>,
) -> Result<(), (String, bool)> {
    let growth = matches!(change, Change::Grow(_));
    if growth {
        persist(true).map_err(|e| (e, false))?;
    }
    let moved = apply(change.bits()).and_then(|_| if growth { Ok(()) } else { persist(true) });
    if let Err(e) = moved {
        if apply(old).is_err() {
            return Err((e, true));
        }
        // A stale grow claim can only over-reserve. Retry at the next tick.
        if growth {
            let _ = persist(false);
        }
        return Err((e, false));
    }
    Ok(())
}

enum Heartbeat {
    Stable,
    Resized(Change, Vec<u8>),
    Fatal(String),
}

impl Owner<'_> {
    fn wait_tick(
        &mut self,
        deadline: Instant,
    ) -> Result<Option<(Entry, Guards)>, TransactionError> {
        let queue = self.queue;
        let remaining = deadline.saturating_duration_since(Instant::now());
        queue.transaction(remaining.min(Duration::from_secs(1)), |tickets| {
            if Instant::now() >= deadline {
                return Ok(None);
            }
            let row = &mut self.row;
            // A partial/unreadable marker may still become a cancellation.
            // Keep the waiter registered until it is readable or removed.
            let request = queue.action(&row.id);
            row.pending = match &request {
                Ok(Some(Control::Cancel)) => Some(Control::Cancel),
                _ => None,
            };
            scheduler::sync(tickets, row);
            compatible(tickets, row)?;
            replace(tickets, row, self.birth, self.queued_ticks);
            if request != Ok(None) {
                return Ok(None);
            }
            // A shared old slot can cover multiple physical units. A new
            // owner may not assume another runner's guard on its behalf.
            let blocked = queue.blocked(&[])?;
            let hold = queue.recovering()?
                || !queue.waiters_present(tickets)?
                || tickets.iter().any(|t| t.row.requeue_pending);
            let rows: Vec<_> = tickets.iter().map(|t| &t.row).collect();
            let choice = reducer::admit(&self.pool, &rows, row, blocked, hold)?;
            let mut result = None;
            match choice {
                Admission::Wait(reason) => row.wait_reason = Some(reason.into()),
                Admission::Start {
                    bits,
                    demand,
                    threads,
                } => {
                    let mut guards = Guards::default();
                    if guards.acquire(queue, bits)? {
                        self.start_revision = scheduler::start_revision(tickets, &row.id);
                        let mut grant = row.clone();
                        grant.started_ms = Some(now());
                        grant.state = State::Running;
                        grant.wait_reason = queue.legacy.is_none().then(|| "starting".into());
                        grant.cpus = cpus(bits);
                        grant.physical_cores = self.pool.count(bits);
                        grant.demand = demand;
                        if grant.no_rebalance {
                            grant.manual_cores = None;
                        }
                        grant.threads = threads;
                        grant.estimate_gb =
                            records::estimate(self.learned, threads, grant.kind, self.total);
                        replace(tickets, &grant, self.birth, self.queued_ticks);
                        result = Some((grant, guards));
                    } else {
                        row.wait_reason = Some("recovery".into());
                    }
                }
            }
            if result.is_none() {
                replace(tickets, row, self.birth, self.queued_ticks);
            }
            Ok(result)
        })
    }

    fn heartbeat(&mut self, job: &process::Job, child: &OwnedHandle) -> Result<Heartbeat, String> {
        let queue = self.queue;
        job.tune_members();
        self.row.tuning_failures = job.tuning_failures();
        self.row.peak_bytes = job.peak().or(self.row.peak_bytes);
        let sampled = now();
        self.row.private_bytes = job.private_bytes();
        self.row.private_sampled_ms = self.row.private_bytes.map(|_| sampled);
        let _lock = queue.lock(Instant::now() + Duration::from_millis(200))?;
        let mut state = queue.recover()?;
        let row = &mut self.row;
        let tickets = &mut state.entries;
        scheduler::sync(tickets, row);
        if row.requeue_pending {
            return Ok(Heartbeat::Stable);
        }
        replace(tickets, row, self.birth, self.queued_ticks);
        scheduler::reconcile(tickets);
        let recovery = queue.recovering()? || !queue.waiters_present(tickets)?;
        let blocked = if let Some(legacy) = &queue.legacy {
            legacy.blocked(self.guards.slots.covered())?
        } else {
            0
        };
        let rows: Vec<_> = tickets.iter().map(|t| &t.row).collect();
        let next = if compatible(tickets, row).is_ok() {
            reducer::resize(&self.pool, &rows, row, blocked, recovery)?
        } else {
            None
        };
        let Some(change) = next else {
            queue.save(&mut state)?;
            return Ok(Heartbeat::Stable);
        };
        let old = mask(&row.cpus)?;
        let new = change.bits();
        if process::wait(child, Duration::ZERO)?.is_some() || !self.guards.acquire(queue, new)? {
            queue.save(&mut state)?;
            return Ok(Heartbeat::Stable);
        }
        let mut proposal = row.clone();
        proposal.cpus = cpus(new);
        proposal.physical_cores = self.pool.count(new);
        let result = move_grant(
            change,
            old,
            |bits| job.resize(child, bits),
            |use_new| {
                replace(
                    &mut state.entries,
                    if use_new { &proposal } else { row },
                    self.birth,
                    self.queued_ticks,
                );
                queue.save(&mut state).map_err(String::from)
            },
        );
        if let Err((e, fatal)) = result {
            if fatal {
                job.terminate();
                return Ok(Heartbeat::Fatal(format!(
                    "affinity rollback could not be verified, stopped the job: {e}"
                )));
            }
            self.guards.retain(old);
            return Err(e);
        }
        self.guards.retain(new);
        let previous = std::mem::replace(row, proposal);
        Ok(Heartbeat::Resized(change, previous.cpus))
    }
}
#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    Finished(i32),
    ExecutionFailed,
    TimedOut,
    Cancelled,
    Aborted,
    GaveUp,
}

impl Outcome {
    fn details(&self) -> (&'static str, i32) {
        match self {
            Self::Finished(code) => ("finished", *code),
            Self::ExecutionFailed => ("execution-failed", 1),
            Self::TimedOut => ("timed-out", 98),
            Self::Cancelled => ("cancelled", 97),
            Self::Aborted => ("aborted", 96),
            Self::GaveUp => ("gave-up", 99),
        }
    }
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

fn execute(
    owner: &mut Owner<'_>,
    request: &Request,
    session: Option<&Session>,
    budget: Duration,
    caller: Option<&OwnedHandle>,
) -> Result<Outcome, String> {
    let queue = owner.queue;
    let row = &owner.row;
    let job = process::Job::new(row.priority, mask(&row.cpus)?)?;
    if let Some(session) = session {
        session.verify(&request.cwd)?;
    }
    if row.predecessor.is_some()
        && !caller.is_some_and(|c| matches!(process::wait(c, Duration::ZERO), Ok(None)))
    {
        return Err("Interrupted: original caller ended".into());
    }
    let successor = row.predecessor.is_some();
    let caller_live =
        || caller.is_some_and(|c| matches!(process::wait(c, Duration::ZERO), Ok(None)));
    let child = job.spawn(
        request,
        row,
        &queue.dir.join("sccache"),
        session.is_some(),
        |_pid| {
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
            if let Some(serial) = owner.start_revision {
                let _guard = queue.lock(Instant::now() + Duration::from_secs(2))?;
                let mut state = queue.live()?;
                scheduler::reconcile(&mut state.entries);
                if scheduler::start_revision(&state.entries, &row.id) != Some(serial) {
                    return Err("Reviewed start expired or lost a donor".into());
                }
            }
            if successor && !caller_live() {
                return Err("Interrupted before resume".into());
            }
            Ok(())
        },
    )?;
    // Only a successful ResumeThread acknowledges launch.
    owner.row.wait_reason = None;

    #[cfg(debug_assertions)]
    let budget = if std::env::var_os("SWARMTERM_TASK_TEST_DIR").is_some() {
        std::env::var("SWARMTERM_TASK_TEST_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.parse().ok())
            .map(Duration::from_millis)
            .unwrap_or(budget)
            .min(budget)
    } else {
        budget
    };
    let deadline = Instant::now() + budget;
    let result = thread::scope(|scope| {
        // Only this thread decides the outcome. Queue I/O runs separately so
        // a slow publisher cannot extend the child's execution deadline.
        let (stop, rx) = std::sync::mpsc::channel::<()>();
        let (abort, signal) = std::sync::mpsc::channel::<()>();
        let running = &job;
        let root = &child;
        let active = &mut *owner;
        let heartbeat = scope.spawn(move || {
            active
                .report
                .event(queue, &active.row, "started", None, &[]);
            let mut last_warning = None;
            loop {
                if queue.action(&active.row.id) == Ok(Some(Control::Abort)) {
                    let _ = abort.send(());
                    return Ok(());
                }
                match active.heartbeat(running, root) {
                    Ok(Heartbeat::Fatal(error)) => {
                        let _ = abort.send(());
                        return Err(error);
                    }
                    Ok(Heartbeat::Resized(change, before)) => {
                        let name = if matches!(change, Change::Promote(_)) {
                            "promoted"
                        } else {
                            "rebalanced"
                        };
                        active.report.event(queue, &active.row, name, None, &before);
                    }
                    Err(e) if last_warning.as_ref() != Some(&e) => {
                        active.report.say(format!("could not update task: {e}"));
                        last_warning = Some(e);
                    }
                    _ => {}
                }
                if active.row.requeue_pending {
                    if caller.is_some_and(|c| matches!(process::wait(c, Duration::ZERO), Ok(None)))
                    {
                        let _ = abort.send(());
                        return Ok(());
                    }
                    active.row.requeue_pending = false;
                    active.row.restartable = false;
                    let _ = queue.transaction(Duration::from_secs(1), |tickets| {
                        if let Some(t) = tickets.iter_mut().find(|t| t.row.id == active.row.id) {
                            t.row.requeue_pending = false;
                            t.row.restartable = false;
                        }
                        Ok(())
                    });
                }
                if rx.recv_timeout(TICK) != Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
                    return Ok(());
                }
            }
        });
        let result = loop {
            if successor && !caller_live() {
                break Err("Interrupted: original caller ended".into());
            }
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
        // A fatal rollback can make the child signal with our own kill
        // code before we receive the abort signal. Join the worker and
        // drain the tree before deciding whether this was a natural exit.
        let drained = job.drain();
        heartbeat
            .join()
            .map_err(|_| "task heartbeat failed".to_owned())??;
        drained?;
        result
    });
    owner.cpu_ms = job.cpu_ms();
    owner.row.peak_bytes = job.peak().or(owner.row.peak_bytes);
    owner.row.tuning_failures = job.tuning_failures();
    if owner.row.tuning_failures > 0 {
        owner.report.say(format!(
            "{} best-effort I/O or memory priority requests failed",
            owner.row.tuning_failures
        ));
    }
    Ok(result.unwrap_or_else(|error| {
        owner.report.say(error);
        Outcome::ExecutionFailed
    }))
}

pub(crate) fn run(request: Request) -> Result<i32, String> {
    submit(request, None).map(|result| result.details().1)
}

pub(crate) fn run_mcp(request: Request, session: &Session) -> Result<(McpOutcome, i32), String> {
    let outcome = submit(request, Some(session))?;
    let code = outcome.details().1;
    Ok((
        match outcome {
            Outcome::Finished(_) => McpOutcome::Finished,
            Outcome::ExecutionFailed => McpOutcome::ExecutionFailed,
            Outcome::Aborted => McpOutcome::Aborted,
            Outcome::Cancelled => McpOutcome::Cancelled,
            Outcome::TimedOut => McpOutcome::TimedOut,
            Outcome::GaveUp => McpOutcome::GaveUp,
        },
        code,
    ))
}

fn submit(request: Request, session: Option<&Session>) -> Result<Outcome, String> {
    if std::env::var_os("SWARMTERM_TASK_ACTIVE").is_some() {
        return Err("cannot nest a task queue".into());
    }
    let queue = Queue::locate()?;
    let birth = process::birth()?;
    let pid = std::process::id();
    if request.restartable
        && (session.is_some()
            || queue.legacy.is_some()
            || ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]
                .iter()
                .any(|k| std::env::var_os(k).is_some()))
    {
        return Err("Restart requires a local native console supervisor".into());
    }
    let caller = request.restartable.then(process::caller).transpose()?;
    let mut budget = Duration::from_secs(u64::from(request.max) * 60);
    let mut wait = Duration::from_secs(u64::from(request.wait) * 60);
    let mut predecessor: Option<String> = None;
    let mut reserved_rank = None;
    let mut successor_waiter = None;
    let mut urgent = request.urgent;
    loop {
        let queued_ticks = ticks();
        let id = if predecessor.is_some() {
            format!("{pid}-{birth}-2")
        } else if queue.legacy.is_some() {
            format!("{pid}-{queued_ticks}")
        } else {
            format!("{pid}-{birth}")
        };
        let deadline = Instant::now() + wait;
        let (pool, row, registration) = queue.transaction(Duration::from_secs(5), |entries| {
            if let Some(session) = session {
                session.verify(&request.cwd)?;
            }
            let policy = super::policy()?;
            let pool = crate::topology::detect_with(&policy)?;
            if pool.eligible(request.no_rebalance).is_empty() {
                return Err("no eligible CPU for the requested task".into());
            }
            let min_cores = request.min_cores.unwrap_or_default();
            if min_cores > 0
                && (request.no_rebalance
                    || queue.legacy.is_some()
                    || min_cores > pool.max.min(pool.lone))
            {
                return Err(
                    "Minimum cores require a dynamic native task within shared and solo caps"
                        .into(),
                );
            }
            if (min_cores > 0 || caller.is_some())
                && entries.iter().any(|t| t.row.scheduler_version != 1)
            {
                return Err("Drain older task owners first".into());
            }
            let row = Entry {
                min_cores,
                manual_cores: None,
                scheduler_version: u8::from(queue.legacy.is_none()),
                restartable: caller.is_some() && predecessor.is_none(),
                requeue_pending: false,
                predecessor: predecessor.clone(),
                id: id.clone(),
                pid,
                kind: request.kind,
                state: State::Waiting,
                cwd: crate::display(&request.cwd.to_string_lossy()),
                max_run_minutes: request.max,
                queued_ms: (queued_ticks - 621355968000000000) / 10000,
                started_ms: None,
                private_bytes: None,
                private_sampled_ms: None,
                cpus: vec![],
                threads: 0,
                priority: request.priority,
                urgent,
                no_rebalance: request.no_rebalance,
                demand: 0,
                physical_cores: 0,
                estimate_gb: 0.,
                peak_bytes: None,
                tuning_failures: 0,
                wait_reason: Some("queue".into()),
                pending: None,
                topology: pool.identity(),
                label: if let Some(title) = request
                    .title
                    .as_ref()
                    .filter(|s| crate::capture::safe_title(s))
                {
                    crate::display(title).chars().take(80).collect()
                } else if policy.preview_commands && session.is_none() {
                    crate::display(&request.run).chars().take(80).collect()
                } else {
                    String::new()
                },
            };
            compatible(entries, &row)?;
            replace(entries, &row, birth, queued_ticks);
            if let Some(rank) = reserved_rank {
                scheduler::insert_successor(entries, &id, rank, urgent);
            }
            if row.restartable {
                scheduler::record_wait(entries, &id, wait.as_secs());
            }
            let waiter = match successor_waiter.take() {
                Some(marker) => marker,
                None => queue.register_waiter(pid, birth)?,
            };
            Ok((pool, row, waiter))
        })?;
        if let Some(session) = session {
            if let Err(e) = session.register(&id) {
                drop(registration);
                let _ = queue.transaction(Duration::from_secs(1), |entries| {
                    entries.retain(|t| t.row.id != id);
                    Ok(())
                });
                return Err(e);
            }
        }
        if let Some(old) = predecessor.as_deref() {
            let _guard = queue.lock(Instant::now() + Duration::from_secs(5))?;
            if let Err(e) = completion::record(&queue, old, "requeued", 96, Some(id.clone())) {
                drop(_guard);
                let _ = queue.transaction(Duration::from_secs(1), |entries| {
                    entries.retain(|t| t.row.id != id);
                    Ok(())
                });
                return Err(e);
            }
        }
        let _capture = crate::capture::start(&request, &row.id);
        let learned = records::learned(queue.data(), &row);
        let total = crate::topology::memory().map(|m| m.0);
        let preview = if row.label.is_empty() || request.title.is_some() {
            String::new()
        } else {
            crate::display(&request.run).chars().take(100).collect()
        };
        let mut owner = Owner {
            cpu_ms: None,
            queue: &queue,
            pool,
            row,
            birth,
            queued_ticks,
            start_revision: None,
            guards: Guards::default(),
            report: Reporter::new(preview, session.is_some()),
            learned,
            total,
        };
        owner
            .report
            .say(format!("ticket {id}{}", _capture.receipt()));
        owner.report.event(&queue, &owner.row, "queued", None, &[]);
        if owner.pool.reserved.is_empty() {
            owner
                .report
                .say("No CPU reserved for desktop applications".into());
        }
        let mut next = Instant::now();
        let mut registration = Some(registration);
        let result = loop {
            if Instant::now() >= deadline {
                break Ok(Outcome::GaveUp);
            }
            if queue.action(&id) == Ok(Some(Control::Cancel)) {
                break Ok(Outcome::Cancelled);
            }
            if predecessor.is_some()
                && !caller
                    .as_ref()
                    .is_some_and(|c| matches!(process::wait(c, Duration::ZERO), Ok(None)))
            {
                break Err("Interrupted: original caller ended".into());
            }
            let decision = owner.wait_tick(deadline);
            if Instant::now() >= deadline {
                break Ok(Outcome::GaveUp);
            }
            match decision {
                Ok(Some((row, guards))) => {
                    drop(registration.take());
                    owner.row = row;
                    owner.guards = guards;
                    wait = deadline.saturating_duration_since(Instant::now());
                    let start = Instant::now();
                    let result = execute(&mut owner, &request, session, budget, caller.as_ref());
                    budget = budget.saturating_sub(start.elapsed());
                    break result;
                }
                Err(TransactionError::Other(e)) => {
                    if queue.action(&id) == Ok(Some(Control::Cancel)) {
                        break Ok(Outcome::Cancelled);
                    }
                    break Err(e);
                }
                _ => {}
            }
            if Instant::now() >= next {
                let mut reason = owner
                    .row
                    .wait_reason
                    .as_deref()
                    .unwrap_or("queue")
                    .to_owned();
                if let Ok(status) = crate::snapshot() {
                    if let Some(position) = status.entries.iter().position(|e| e.id == id) {
                        reason.push_str(&format!(
                            ", position {} of {}",
                            position + 1,
                            status.entries.len()
                        ));
                    }
                    if let Some(p) = status.pool {
                        reason.push_str(&format!(
                            ", {}/{} cores free, share {}",
                            p.free, p.total, p.share
                        ));
                    }
                }
                owner.report.say(format!("pid {pid} waiting for {reason}"));
                next = Instant::now() + Duration::from_secs(60);
            }
            thread::sleep(
                Duration::from_secs(2).min(deadline.saturating_duration_since(Instant::now())),
            );
        };
        drop(registration);
        let status = result
            .as_ref()
            .map(Outcome::details)
            .map_or(1, |(_, code)| code);
        let retained = crate::capture::retain(&id);
        let ended = now();
        let result = match _capture.finish(status, matches!(&result, Ok(Outcome::Finished(_)))) {
            Ok(()) => result,
            Err(error) => {
                owner.report.say(error.into());
                Ok(Outcome::ExecutionFailed)
            }
        };
        let (name, code) = result
            .as_ref()
            .map(Outcome::details)
            .unwrap_or(("start-failed", 1));
        owner
            .report
            .event(&queue, &owner.row, name, Some(code), &[]);

        let cleanup = queue.transaction(Duration::from_secs(5), |tickets| {
            let restarting = owner.row.requeue_pending && matches!(&result, Ok(Outcome::Aborted));
            if restarting {
                let t = tickets
                    .iter()
                    .find(|t| t.row.id == id)
                    .ok_or("Restart reservation missing")?;
                reserved_rank = Some(
                    t.scheduling
                        .as_ref()
                        .and_then(|i| i.rank)
                        .ok_or("Reserved position missing")?,
                );
                urgent = t.row.urgent;
                // Keep the existing admission barrier closed until the new
                // ticket has replaced the stopped owner and its claims.
                successor_waiter = Some(queue.register_waiter(pid, birth)?);
                completion::record(&queue, &id, "restart-interrupted", code, None)?;
            } else if let Err(e) = completion::record(&queue, &id, name, code, None) {
                owner.report.say(format!("Completion unavailable: {e}"));
            }
            if owner.row.wait_reason.is_none() {
                if let Some(t) = tickets.iter_mut().find(|t| t.row.id == id) {
                    t.row.wait_reason = None;
                }
                scheduler::reconcile(tickets);
            }
            if matches!(result, Ok(Outcome::Finished(_))) {
                let _ = records::learn(queue.data(), &owner.row);
            }
            tickets.retain(|t| t.row.id != id);
            scheduler::reconcile(tickets);
            Ok(())
        });
        drop(owner.guards);
        let marker = queue.marker(&id);
        if reject_link(&marker).is_ok() {
            let _ = fs::remove_file(marker);
        }
        if matches!(&result, Ok(Outcome::Cancelled | Outcome::Aborted)) {
            let ack = queue.ack(&id);
            if let Ok(mut f) = fs::File::create_new(ack) {
                let _ = write!(f, "{name}");
            }
        }
        if cleanup.is_err() {
            owner.report.say(
                "Task ended. Cleanup pending, check -Status before starting more work.".into(),
            );
        }
        if crate::archive::save(&owner.row, ended, owner.cpu_ms, name, code).is_err() {
            owner.report.say("Unable to save task history".into());
        }
        drop(retained);
        cleanup_files(&queue.dir);
        if owner.row.requeue_pending && matches!(&result, Ok(Outcome::Aborted)) {
            if cleanup.is_err()
                || predecessor.is_some()
                || budget.is_zero()
                || wait.is_zero()
                || !caller
                    .as_ref()
                    .is_some_and(|c| matches!(process::wait(c, Duration::ZERO), Ok(None)))
            {
                return Err("Original stopped, restart interrupted".into());
            }
            predecessor = Some(id);
            continue;
        }
        return result;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resize_order_and_failure_recovery() {
        use std::cell::RefCell;
        for change in [Change::Shrink(1), Change::Promote(12), Change::Grow(15)] {
            for fail_os in [false, true] {
                for fail_write in [false, true] {
                    let trace = RefCell::new(Vec::new());
                    let result = move_grant(
                        change,
                        3,
                        |mask| {
                            trace
                                .borrow_mut()
                                .push(if mask == 3 { "restore" } else { "apply" });
                            if fail_os && mask != 3 {
                                Err("os".into())
                            } else {
                                Ok(())
                            }
                        },
                        |new| {
                            trace
                                .borrow_mut()
                                .push(if new { "publish" } else { "undo" });
                            if fail_write {
                                Err("persist".into())
                            } else {
                                Ok(())
                            }
                        },
                    );
                    assert_eq!(result.is_err(), fail_os || fail_write);
                    let expected = match change {
                        Change::Grow(_) if fail_write => vec!["publish"],
                        Change::Grow(_) if fail_os => vec!["publish", "apply", "restore", "undo"],
                        Change::Grow(_) => vec!["publish", "apply"],
                        _ if fail_os => vec!["apply", "restore"],
                        _ if fail_write => vec!["apply", "publish", "restore"],
                        _ => vec!["apply", "publish"],
                    };
                    assert_eq!(trace.into_inner(), expected);
                }
            }
        }
        assert_eq!(
            move_grant(Change::Promote(12), 3, |_| Err("os".into()), |_| Ok(())),
            Err(("os".into(), true))
        );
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
