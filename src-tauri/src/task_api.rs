//! App-lifetime MCP ledger. No command, cwd or executable path in agent responses.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::{Component, Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use swarmterm_task::{self as runner, Control, McpFrame, McpJob, McpOutcome};
use tauri::{AppHandle, Manager};

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Owner {
    pub pane: String,
    pub generation: String,
    pub agent: String,
    pub cwd: PathBuf,
    pub runner: PathBuf,
    pub queue: String,
}
const UNAVAILABLE: &str = "Task service unavailable";
const INVALID: &str = "Invalid task request";
const PENDING: &str = "awaitingApproval";
const TTL: Duration = Duration::from_secs(120);
struct Record {
    owner: Owner,
    id: String,
    request: String,
    hash: [u8; 32],
    created: Instant,
    submitted_ms: u64,
    job: Option<McpJob>,
    ticket: Option<String>,
    status: &'static str,
    exit: Option<i32>,
    controlling: bool,
    origin_valid: bool,
}
impl Record {
    fn active_for(&self, pane: &str, spawn: &str) -> bool {
        self.owner.pane == pane
            && self.owner.generation == spawn
            && matches!(self.status, "starting" | "registered")
    }
    fn done(&self) -> bool {
        !matches!(self.status, PENDING | "starting" | "registered")
    }
    fn finish(&mut self, status: &'static str, exit: Option<i32>) {
        self.status = status;
        self.job = None;
        self.exit = exit;
        self.ticket = None;
    }
    fn view(&self) -> Value {
        json!({"taskId":self.id,"status":self.status,"exitCode":self.exit,"controlPending":self.controlling})
    }
    fn review(&self) -> Option<Value> {
        let j = self.job.as_ref()?;
        Some(
            json!({"taskId":self.id,"pane":self.owner.pane,"agent":self.owner.agent,
            "title":j.title,"cwd":j.cwd,"command":j.command,"kind":j.kind,"maxRunMinutes":j.max_run_minutes,
            "waitMinutes":j.wait_minutes,"priority":j.priority,"urgent":j.urgent,
            "noRebalance":j.no_rebalance,"expiresInSeconds":TTL.saturating_sub(self.created.elapsed()).as_secs_f64()}),
        )
    }
}
static TASKS: Mutex<Vec<Record>> = Mutex::new(Vec::new());
fn ledger() -> Result<MutexGuard<'static, Vec<Record>>, String> {
    let mut list = TASKS.lock().map_err(|_| UNAVAILABLE)?;
    for item in list
        .iter_mut()
        .filter(|r| r.status == PENDING && r.created.elapsed() >= TTL)
    {
        item.finish("expired", None);
    }
    Ok(list)
}
fn cwd(base: &Path, rel: &str) -> Result<PathBuf, String> {
    if !base.is_absolute()
        || rel.contains(':')
        || !Path::new(rel)
            .components()
            .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Err(INVALID.into());
    }
    let path = base.join(rel);
    for p in path.ancestors() {
        crate::task_install::check_path(p).map_err(|_| INVALID)?;
    }
    let canon = dunce::canonicalize(&path).map_err(|_| INVALID)?;
    if !canon.is_dir()
        || !canon.starts_with(dunce::canonicalize(base).map_err(|_| INVALID)?)
        || !canon.to_str().is_some_and(runner::valid_mcp_command)
        || canon.to_string_lossy().starts_with('\\')
    {
        return Err(INVALID.into());
    }
    Ok(canon)
}
fn allowed(app: &AppHandle) -> bool {
    !app.state::<crate::pty::AppState>()
        .admin_policy
        .is_locked(crate::policy::Lock::RoutineCommands)
}
fn replay(
    list: &[Record],
    owner: &Owner,
    request: &str,
    hash: &[u8; 32],
) -> Option<Result<String, String>> {
    list.iter()
        .find(|r| &r.owner == owner && r.request == request)
        .map(|old| {
            if &old.hash == hash {
                Ok(old.view().to_string())
            } else {
                Err("Request ID already used".into())
            }
        })
}
fn check_limit(list: &[Record], owner: &Owner) -> Result<(), String> {
    if list.len() >= 4096
        || list.iter().filter(|r| !r.done()).count() >= 16
        || list
            .iter()
            .filter(|r| &r.owner == owner && !r.done())
            .count()
            >= 4
    {
        return Err("Task request limit reached".into());
    }

    Ok(())
}
fn submit(owner: Owner, body: Value) -> Result<String, String> {
    // Capture the submitting session before validation and any approval delay.
    let submitted_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| UNAVAILABLE)?
        .as_millis() as u64;
    let request = body["requestId"].as_str().ok_or(INVALID)?.to_owned();
    let hash: [u8; 32] = Sha256::digest(body.to_string().as_bytes()).into();
    if let Some(result) = replay(ledger()?.as_slice(), &owner, &request, &hash) {
        return result;
    }
    let path = cwd(&owner.cwd, body["cwd"].as_str().unwrap_or("."))?;
    let context = runner::mcp_context(&path).map_err(|_| UNAVAILABLE)?;
    let mut payload = body;
    let fields = payload.as_object_mut().ok_or(INVALID)?;
    fields.remove("requestId");
    fields.remove("memGB");
    fields.insert("queueId".into(), json!(owner.queue));
    fields.insert("contextId".into(), json!(context));
    fields.insert("version".into(), json!(1));
    fields.insert("cwd".into(), json!(path));
    let job: McpJob = serde_json::from_value(payload).map_err(|_| INVALID)?;
    if job
        .title
        .as_deref()
        .is_some_and(|s| !runner::capture::valid_title(s))
        || !runner::valid_mcp_command(&job.command)
    {
        return Err(INVALID.into());
    }
    let mut list = ledger()?;
    if let Some(result) = replay(&list, &owner, &request, &hash) {
        return result;
    }
    check_limit(&list, &owner)?;
    let row = Record {
        owner,
        request,
        hash,
        id: uuid::Uuid::new_v4().to_string(),
        created: Instant::now(),
        submitted_ms,
        job: Some(job),
        ticket: None,
        status: PENDING,
        exit: None,
        controlling: false,
        origin_valid: false,
    };
    let answer = row.view().to_string();
    list.push(row);
    drop(list);
    tauri::async_runtime::spawn(async {
        tokio::time::sleep(TTL).await;
        drop(ledger());
    });
    Ok(answer)
}
pub(crate) fn call(app: &AppHandle, owner: Owner, op: &str, body: Value) -> Result<String, String> {
    if op == "resources" {
        let mut sample = crate::task_metrics::windows::sample().map_err(|_| UNAVAILABLE)?;
        sample.as_object_mut().ok_or(UNAVAILABLE)?.retain(|k, _| {
            matches!(
                k.as_str(),
                "cpuPercent"
                    | "physicalTotalBytes"
                    | "physicalAvailableBytes"
                    | "capacity"
                    | "allocated"
                    | "running"
                    | "waiting"
                    | "sampledAtMs"
            )
        });
        return Ok(sample.to_string());
    }
    if op == "execute" {
        if !allowed(app) {
            return Err(UNAVAILABLE.into());
        }
        let answer = submit(owner, body)?;
        use tauri::Emitter;
        let _ = app.emit_to("main", "task-inbox-changed", ());
        return Ok(answer);
    }
    let id = body["taskId"].as_str().unwrap_or("");
    if matches!(op, "cancel" | "abort") {
        return control(&owner, id, op == "abort");
    }
    let mut rows = Vec::new();
    let limit = body["lines"].as_u64().unwrap_or(20).min(100) as usize;
    for r in ledger()?.iter().rev().filter(|r| r.owner == owner) {
        if match op {
            "status" => r.id == id,
            "history" => r.done(),
            "list" => !r.done(),
            _ => false,
        } {
            rows.push((r.view(), r.ticket.clone()));
            if rows.len() >= limit {
                break;
            }
        }
    }
    if rows.iter().any(|(_, t)| t.is_some()) {
        if let Ok(snapshot) = runner::snapshot() {
            for (row, key) in &mut rows {
                if let Some(e) = snapshot
                    .entries
                    .iter()
                    .find(|e| Some(&e.id) == key.as_ref())
                {
                    row["status"] = json!(e.state);
                    row["cores"] = json!(e.physical_cores);
                    row["peakBytes"] = json!(e.peak_bytes);
                    row["estimateGb"] = json!(e.estimate_gb);
                    row["privateBytes"] = json!(e.private_bytes);
                    row["controlPending"] =
                        json!(e.pending.is_some() || row["controlPending"] == true);
                }
            }
        }
    }
    if op == "status" {
        return rows
            .pop()
            .map(|(r, _)| r.to_string())
            .ok_or_else(|| "Unknown task".into());
    }
    Ok(Value::Array(rows.into_iter().map(|(r, _)| r).collect()).to_string())
}
fn control(owner: &Owner, id: &str, abort: bool) -> Result<String, String> {
    let ticket = {
        let mut list = ledger()?;
        let r = list
            .iter_mut()
            .find(|r| r.owner == *owner && r.id == id)
            .ok_or("Unknown task")?;
        if !abort && r.status == PENDING {
            r.finish("cancelled", None);
            return Ok(r.view().to_string());
        }
        let ticket = r.ticket.clone().ok_or("Task is not controllable")?;
        if r.controlling {
            return Err("Control pending".into());
        }
        r.controlling = true;
        ticket
    };
    let result = runner::control(
        &ticket,
        if abort {
            Control::Abort
        } else {
            Control::Cancel
        },
    );
    if let Some(r) = ledger()?.iter_mut().find(|r| r.id == id) {
        r.controlling = false;
    }
    result.map_err(|_| "Control not confirmed. Check task status.")?;
    Ok(json!({"taskId":id,"acknowledged":true}).to_string())
}

#[tauri::command]
pub async fn task_requests(webview: tauri::Webview) -> Result<Vec<Value>, String> {
    if webview.label() != "main" {
        return Err(UNAVAILABLE.into());
    }
    Ok(ledger()?.iter().filter_map(Record::review).collect())
}
fn claim(
    list: &mut [Record],
    task_id: &str,
    approve: bool,
    lead_confirmed: bool,
) -> Result<Option<(Owner, McpJob)>, String> {
    let row = list
        .iter_mut()
        .find(|r| r.id == task_id && r.status == PENDING)
        .ok_or("Request expired")?;
    if !approve {
        row.finish("denied", None);
        return Ok(None);
    }
    if row
        .job
        .as_ref()
        .is_some_and(|j| j.urgent && !lead_confirmed)
    {
        return Err("Lead confirmation required".into());
    }
    let job = row.job.take().ok_or(UNAVAILABLE)?;
    row.status = "starting";
    Ok(Some((row.owner.clone(), job)))
}
/// Asks Windows, not Tauri: with preview webviews open `is_focused` answers
/// from a cache that can stay true after the window lost the focus.
fn is_foreground(webview: &tauri::Webview) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    // SAFETY: no arguments; a null result matches no window.
    let foreground = unsafe { GetForegroundWindow() };
    webview.window().hwnd().is_ok_and(|h| h.0 == foreground)
}
#[tauri::command]
pub async fn task_decide(
    webview: tauri::Webview,
    task_id: String,
    approve: bool,
    lead_confirmed: bool,
) -> Result<(), String> {
    if webview.label() != "main" || (approve && !is_foreground(&webview)) {
        return Err(UNAVAILABLE.into());
    }
    let Some((owner, job)) = claim(&mut ledger()?[..], &task_id, approve, lead_confirmed)? else {
        return Ok(());
    };
    let app = webview.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let limit =
            Duration::from_secs(120 + 60 * u64::from(job.max_run_minutes + job.wait_minutes));
        let result = tokio::time::timeout(limit, execute(app, owner, job, &task_id)).await;
        if let Ok(mut list) = ledger() {
            if let Some(r) = list.iter_mut().find(|r| r.id == task_id) {
                match result {
                    Ok(Ok((s, e))) => r.finish(s, e),
                    _ => r.finish("unknown", None),
                }
            }
        }
    });
    Ok(())
}
fn prepare(
    app: AppHandle,
    owner: &Owner,
    job: &McpJob,
) -> Option<(std::fs::File, tokio::process::Command)> {
    use std::{os::windows::fs::OpenOptionsExt, process::Stdio};
    // Keep the verified image open without write/delete sharing through creation.
    let pin = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&owner.runner)
        .ok()?;
    if !allowed(&app)
        || runner::mcp_context(&job.cwd).ok()? != job.context_id
        || !crate::task_guidance::valid_owner(&app, owner)
    {
        return None;
    }
    let mut cmd = tokio::process::Command::new(&owner.runner);
    cmd.arg("-McpJob")
        .env_clear()
        .current_dir(owner.runner.parent()?)
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut inherited = app
        .state::<crate::pty::AppState>()
        .env_policy_snapshot()
        .inherited();
    // Match pane and routine PATH handling after enforcing the environment policy.
    if let Some(path) = inherited.get("PATH").map(crate::runtime_path::for_children) {
        inherited.set("PATH", path);
    }
    for name in [
        "SWARMTERM_TASK_CAPTURE_OUTPUT",
        "SystemRoot",
        "WINDIR",
        "SystemDrive",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "TEMP",
        "TMP",
        "PATH",
        "PATHEXT",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PROGRAMDATA",
        "COMSPEC",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "__PSLockdownPolicy",
        "SCCACHE_DIR",
        "SCCACHE_CACHE_SIZE",
    ] {
        if let Some(value) = inherited.get(name) {
            cmd.env(name, value);
        }
    }
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("SWARMTERM_TASK_TEST_DIR") {
        cmd.env("SWARMTERM_TASK_TEST_DIR", dir);
    }
    Some((pin, cmd))
}
async fn execute(
    app: AppHandle,
    owner: Owner,
    job: McpJob,
    id: &str,
) -> Result<(&'static str, Option<i32>), ()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let wire = serde_json::to_vec(&job).map_err(|_| ())?;
    let queue = job.queue_id.clone();
    let app_check = app.clone();
    let owner_check = owner.clone();
    let prepared = tauri::async_runtime::spawn_blocking(move || prepare(app, &owner, &job))
        .await
        .map_err(|_| ())?;
    let Some((pin, mut cmd)) = prepared else {
        return Ok(("rejected", None));
    };
    let Ok(mut child) = cmd.spawn() else {
        return Ok(("start-failed", None));
    };
    drop(pin);
    let pid = child.id().ok_or(())?;
    let mut input = child.stdin.take().ok_or(())?;
    input.write_all(&wire).await.map_err(|_| ())?;
    drop(input);
    let mut output = child.stdout.take().ok_or(())?.take(1027);
    for index in 0..2 {
        let mut buf = Vec::new();
        loop {
            let b = output.read_u8().await.map_err(|_| ())?;
            if b == b'\n' {
                break;
            }
            if buf.len() >= 512 {
                return Err(());
            }
            buf.push(b);
        }
        match serde_json::from_slice::<McpFrame>(&buf).map_err(|_| ())? {
            McpFrame::Registered {
                version: 1,
                queue_id,
                id: ticket,
                pid: p,
            } if index == 0
                && p == pid
                && queue_id == queue
                && ticket.starts_with(&format!("{pid}-")) =>
            {
                // A stale registration still needs to drain the approved process,
                // but cannot establish a conversation binding.
                let current = crate::task_guidance::owner_live(&app_check, &owner_check);
                let mut list = ledger().map_err(|_| ())?;
                let row = list.iter_mut().find(|r| r.id == id).ok_or(())?;
                row.status = "registered";
                row.origin_valid = current;
                row.ticket = Some(ticket);
            }
            McpFrame::Complete {
                version: 1,
                outcome,
                exit_code,
            } if index == 1
                || matches!(outcome, McpOutcome::Rejected | McpOutcome::StartFailed) =>
            {
                if child.wait().await.map_err(|_| ())?.code() != Some(exit_code) {
                    return Err(());
                }
                let name = match outcome {
                    McpOutcome::ExecutionFailed => "execution-failed",
                    McpOutcome::Finished => "finished",
                    McpOutcome::Aborted => "aborted",
                    McpOutcome::Cancelled => "cancelled",
                    McpOutcome::TimedOut => "timed-out",
                    McpOutcome::GaveUp => "gave-up",
                    McpOutcome::StartFailed => "start-failed",
                    McpOutcome::Rejected => "rejected",
                };
                return Ok((name, Some(exit_code)));
            }
            _ => return Err(()),
        }
    }
    Err(())
}

/// Approved MCP tasks are launched by the app, outside the CLI process tree.
pub(crate) fn active_for_pane(pane: &str, spawn: &str) -> Option<Vec<String>> {
    Some(
        ledger()
            .ok()?
            .iter()
            .filter(|r| r.active_for(pane, spawn))
            .map(|r| r.id.clone())
            .collect(),
    )
}

pub(crate) fn registered_owners(
    queue: &str,
) -> std::collections::HashMap<String, (String, String, u64)> {
    let Ok(rows) = ledger() else {
        return Default::default();
    };
    rows.iter()
        .filter(|r| r.origin_valid && r.owner.queue == queue && r.status == "registered")
        .filter_map(|r| {
            Some((
                r.ticket.clone()?,
                (
                    r.owner.pane.clone(),
                    r.owner.generation.clone(),
                    r.submitted_ms,
                ),
            ))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pending() -> Record {
        Record {
            id: "one".into(),
            request: "request".into(),
            hash: [7; 32],
            owner: Owner {
                pane: "p".into(),
                generation: "g".into(),
                agent: "codex".into(),
                cwd: ".".into(),
                runner: "test".into(),
                queue: "q".into(),
            },
            created: Instant::now(),
            submitted_ms: 123,
            status: PENDING,
            exit: None,
            ticket: None,
            controlling: false,
            origin_valid: false,
            job: Some(McpJob {
                title: None,
                version: 1,
                queue_id: "q".into(),
                context_id: "c".into(),
                command: "secret".into(),
                kind: runner::Kind::Test,
                priority: runner::Priority::Idle,
                urgent: true,
                no_rebalance: false,
                cwd: ".".into(),
                max_run_minutes: 1,
                wait_minutes: 1,
            }),
        }
    }
    #[test]
    fn background_tasks_only_include_launched_work_in_the_same_pane_generation() {
        let mut job = pending();
        assert!(!job.active_for("p", "g"));
        for state in ["starting", "registered"] {
            job.status = state;
            assert!(job.active_for("p", "g"));
            assert!(!job.active_for("other", "g"));
            assert!(!job.active_for("p", "old"));
        }
        job.finish("completed", Some(0));
        assert!(!job.active_for("p", "g"));
    }

    #[test]
    fn exact_decision_once() {
        let mut rows = [pending()];
        assert!(claim(&mut rows, "two", true, true).is_err());
        assert!(claim(&mut rows, "one", true, false).is_err());
        assert!(claim(&mut rows, "one", true, true).unwrap().is_some());
        assert!(claim(&mut rows, "one", true, true).is_err());
        assert!(claim(&mut rows, "one", false, false).is_err());
        assert!(rows[0].review().is_none());
    }
    #[test]
    fn denied_decision_cannot_be_replayed() {
        let mut rows = [pending()];
        assert!(claim(&mut rows, "one", false, false).unwrap().is_none());
        assert!(claim(&mut rows, "one", true, true).is_err());
        assert_eq!(rows[0].status, "denied");
        assert!(rows[0].job.is_none());
    }
    #[test]
    fn request_bound_to_payload_and_generation() {
        let rows = [pending()];
        let mut owner = rows[0].owner.clone();
        let reply = replay(&rows, &owner, "request", &[7; 32]).unwrap().unwrap();
        assert!(!reply.contains("secret"));
        assert!(replay(&rows, &owner, "request", &[0; 32]).unwrap().is_err());
        owner.generation = "other".into();
        assert!(replay(&rows, &owner, "request", &[7; 32]).is_none());
    }
    #[test]
    fn bounded_owners_and_pending_capacity() {
        let mut rows: Vec<_> = (0..4).map(|_| pending()).collect();
        let mut owner = rows[0].owner.clone();
        assert!(check_limit(&rows, &owner).is_err());
        owner.pane = "another".into();
        assert!(check_limit(&rows, &owner).is_ok());
        rows.extend((0..12).map(|_| pending()));
        assert!(check_limit(&rows, &owner).is_err());
        rows[1].finish("unknown", None);
        assert!(check_limit(&rows, &owner).is_ok());
    }
    #[test]
    fn expiry_and_ownership_block_control() {
        let mut r = pending();
        let mut live = pending();
        live.id = "live".into();
        let mut other = live.owner.clone();
        other.pane = "other".into();
        ledger().unwrap().push(live);
        assert!(control(&other, "live", false).is_err());
        assert_eq!(ledger().unwrap()[0].status, PENDING);
        ledger().unwrap().clear();
        r.created -= TTL;
        let mut other = r.owner.clone();
        other.generation = "other".into();
        ledger().unwrap().push(r);
        assert!(control(&other, "one", false).is_err());
        let mut list = ledger().unwrap();
        assert_eq!(list[0].status, "expired");
        assert!(list[0].job.is_none());
        assert!(claim(&mut list, "one", true, true).is_err());
        list.clear();
    }
}
