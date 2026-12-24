//! An opt-in per-user boot task. No WebView, tray, new pairing or local listener.
//! The interactive app announces itself before host discovery. The task yields
//! its worker lease before the app can start a second gateway connection.
use crate::host_client::launch;
use crate::{accounts, policy, remote, sessions, terminal_env};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const CONFIG: &str = "remote-boot.json";
const SNAPSHOT: &str = "remote-boot.bin";
const ID: &str = "com.apooooh.swarmterm.gn";

fn lease(dir: &Path, name: &str) -> io::Result<Option<File>> {
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join(name))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}

const DRAIN: &str = "boot-drained.json";
const ACTIVE: &str = "boot-worker.lock";
const READY: &str = "boot-ready.lock";
const INTENT: &str = "boot-desktop.lock";
const OWNER: &str = "boot-owner.lock";
/// Written when the user quits an adopted desktop: the worker then stays off
/// until the next boot. A crash or a sign-out leaves none, so it returns.
const QUIT: &str = "boot-quit";

/// Windows' own count of its starts, if it keeps one.
fn boot_id() -> Option<u32> {
    use policy::registry::{read, Hive};
    let key =
        r"SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters";
    match read(Hive::LocalMachine, key).get("BootId") {
        Some(policy::RegValue::Dword(id)) => Some(*id),
        _ => None,
    }
}

/// Content of QUIT: the start it belongs to and how long that had lasted.
/// Neither depends on the clock, which may be corrected after a start.
fn this_start() -> (u32, u64) {
    use windows_sys::Win32::System::SystemInformation::GetTickCount64;
    // SAFETY: no arguments, cannot fail.
    (boot_id().unwrap_or(0), unsafe { GetTickCount64() })
}
fn same_start(written: &str, (id, uptime): (u32, u64)) -> bool {
    let Some((then, lasted)) = written.split_once(' ') else {
        return false;
    };
    // The count alone is not enough: Windows may keep none or not advance it.
    // Then one Quit would keep the worker off for good.
    then.parse() == Ok(id) && lasted.parse().is_ok_and(|lasted: u64| uptime >= lasted)
}

/// Whether the user chose Quit since Windows started. The supervisor may
/// have been waiting for its next attempt during the desktop's whole life,
/// or may start only after it. A file from an earlier start is removed: this
/// one will soon have lasted as long.
fn quit_requested(dir: &Path) -> bool {
    let file = dir.join(QUIT);
    let Ok(text) = fs::read_to_string(&file) else {
        return false;
    };
    let quit = same_start(&text, this_start());
    if !quit {
        let _ = fs::remove_file(file);
    }
    quit
}

/// Written by the installer, the upgrade and the disable script. The
/// supervisor ends cleanly and removes it.
const STOP: &str = "remote-boot.stop";
/// Cannot be deleted while a supervisor runs, which is how a script tells
/// "still stopping" from "none here". A leftover after a power loss can.
const RUNNING: &str = "remote-boot.running";

fn claim(dir: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .open(dir.join(RUNNING))
}

pub(crate) fn configured(dir: &Path) -> io::Result<bool> {
    Ok(dir.join(CONFIG).try_exists()?
        || (dir.join(OWNER).try_exists()? && lease(dir, OWNER)?.is_none()))
}

/// Progress of the takeover, kept across the renderer's retries.
#[derive(Default)]
struct Takeover {
    leased: bool,
    verified: bool,
    /// Panes were handed to the renderer. From then on only `accept` ends
    /// the takeover, also when none of them is left.
    named: bool,
}
type Panes = Vec<(String, String)>;
#[derive(Default)]
pub(crate) struct Handoff {
    takeover: std::sync::Mutex<Takeover>,
    /// A worker's panes wait for this desktop. Only then may the watchdog
    /// end the process to give them back.
    pending: AtomicBool,
    accepted: std::sync::Mutex<Option<Instant>>,
}
impl Handoff {
    /// First step, repeatable: take the leases once (`start` keeps them and
    /// starts the host services and the watchdog), then name the panes that
    /// have to be attached. None: nothing to take over.
    fn begin(
        &self,
        dir: &Path,
        start: impl FnOnce(Option<DesktopLease>),
        discover: impl FnOnce(&[(String, String)]) -> Option<Panes>,
    ) -> Result<Option<Panes>, String> {
        let mut takeover = self.takeover.lock().map_err(|_| "Startup failed")?;
        if !takeover.leased {
            // None: disabled since this process started, so nothing to take over.
            let acquired = desktop(dir).map_err(|_| "Desktop lease unavailable")?;
            let _ = fs::remove_file(dir.join(QUIT));
            takeover.leased = true;
            // The renderer's time starts only now. Waiting for the worker
            // above can take a minute and must not count against it.
            self.pending.store(true, Ordering::SeqCst);
            start(acquired);
        }
        let draining = lease(dir, ACTIVE)
            .map_err(|_| "Worker state unavailable")?
            .is_none();
        let expected = expected_panes(dir, draining, discover)?;
        takeover.verified = true;
        takeover.named |= expected.is_some();
        if !takeover.named {
            self.pending.store(false, Ordering::SeqCst);
        }
        Ok(expected)
    }

    /// Last step: the sessions belong to this desktop. `force` accepts
    /// without a verified list, but only after `settle` made sure that no
    /// session keeps running out of sight.
    fn accept(
        &self,
        dir: &Path,
        force: bool,
        settle: impl FnOnce() -> Result<(), String>,
    ) -> Result<Accepted, String> {
        let takeover = self.takeover.lock().map_err(|_| "Startup failed")?;
        if !takeover.leased || !(takeover.verified || force) {
            return Err("Desktop not ready".into());
        }
        if force {
            settle()?;
        }
        let ack = wait_lease(dir, READY, Duration::from_secs(3)).map_err(|_| "Ack failed")?;
        retire_drain(dir)?;
        *self.accepted.lock().map_err(|_| "Startup failed")? = Some(Instant::now());
        self.pending.store(false, Ordering::SeqCst);
        Ok(Accepted { _ack: ack })
    }

    /// Whether the watchdog has to end this process. Waits for a step that
    /// is under way: a choice made in time must not be cut off halfway.
    fn abandoned(&self) -> bool {
        let _step = self.takeover.lock();
        self.pending.load(Ordering::SeqCst)
    }

    /// How long panes nobody has claimed may still wait for the renderer's
    /// report. The time a takeover needed does not count, or a late "Start
    /// anyway" would leave none for opening the workspaces.
    pub(crate) fn keep_left(&self, began: Instant, limit: Duration) -> Duration {
        if self.pending.load(Ordering::SeqCst) {
            return limit;
        }
        let accepted = self.accepted.lock().ok().and_then(|at| *at);
        limit.saturating_sub(accepted.map_or(began, |at| at.max(began)).elapsed())
    }
}
struct DesktopLease {
    _intent: File,
    _owner: File,
}
fn wait_lease(dir: &Path, name: &str, budget: Duration) -> io::Result<File> {
    let end = Instant::now() + budget;
    loop {
        if let Some(lock) = lease(dir, name)? {
            return Ok(lock);
        }
        if Instant::now() >= end {
            return Err(io::ErrorKind::TimedOut.into());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn desktop(dir: &Path) -> io::Result<Option<DesktopLease>> {
    if !configured(dir)? {
        return Ok(None);
    }
    // A worker's probe holds intent for a moment. Do not lose startup on a collision.
    let intent = wait_lease(dir, INTENT, Duration::from_secs(3))?;
    let owner = wait_lease(dir, OWNER, Duration::from_secs(70))?;
    Ok(Some(DesktopLease {
        _intent: intent,
        _owner: owner,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Generation {
    terminal_id: String,
    spawn_id: String,
}
fn generations(bytes: &[u8]) -> Result<Vec<(String, String)>, String> {
    let list: Vec<Generation> = serde_json::from_slice(bytes).map_err(|_| "Drain reply missing")?;
    if list.len() > 64
        || list
            .iter()
            .any(|g| !valid_key(&g.terminal_id) || !valid_key(&g.spawn_id))
    {
        return Err("Invalid generations".into());
    }
    Ok(list
        .into_iter()
        .map(|g| (g.terminal_id, g.spawn_id))
        .collect())
}

// The supervisor writes DRAIN before starting a worker and leaves it in
// place during retry backoff. Its contents are authoritative only with the
// ACTIVE lease held. During a gap use only the host's live generation list.
// Retiring the marker after renderer acceptance prevents an ordinary reopen
// of previously adopted panes from requiring a new pre-login handoff.
fn retire_drain(dir: &Path) -> Result<(), String> {
    match fs::remove_file(dir.join(DRAIN)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Cannot retire worker handoff".into()),
    }
}

//
// No marker means no worker started since the last accepted desktop. Decide
// that before anything that can fail: an ordinary start, also one right after
// the last close, must not depend on the state of a terminal host.
// An empty marker means the worker ended without a report. Its pipe is gone,
// so the host's list is complete and authoritative.
fn expected_panes(
    dir: &Path,
    draining: bool,
    discover: impl FnOnce(&[(String, String)]) -> Option<Vec<(String, String)>>,
) -> Result<Option<Vec<(String, String)>>, String> {
    let report = match fs::read(dir.join(DRAIN)) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Worker state unavailable".into()),
    };
    let draining = draining && !report.is_empty();
    let reported = if draining {
        generations(&report)?
    } else {
        Vec::new()
    };
    // The host's list is what can be attached. A reported session that ended
    // since is not in it and must not block the takeover.
    let running = discover(&reported).ok_or("Terminal host discovery failed")?;
    if running
        .iter()
        .any(|(id, spawn)| !valid_key(id) || !valid_key(spawn))
    {
        return Err("Invalid discovered generation".into());
    }
    Ok((draining || !running.is_empty()).then_some(running))
}

struct Accepted {
    _ack: File,
}

/// The user chose Quit. Leave the worker off, but only if this desktop had
/// taken over: closing a failed takeover gives the sessions back.
pub(crate) fn quitting(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Ok(dir) = app.path().app_local_data_dir() {
        record_quit(&dir, app.try_state::<Accepted>().as_deref());
    }
}
fn record_quit(dir: &Path, accepted: Option<&Accepted>) {
    // Without CONFIG the feature was turned off while this desktop was open,
    // and Disable has already removed the state files.
    if accepted.is_some() && matches!(dir.join(CONFIG).try_exists(), Ok(true)) {
        let (id, uptime) = this_start();
        // In one step: a supervisor that reads half of it would remove it.
        let tmp = dir.join("boot-quit.tmp");
        let _ = fs::write(&tmp, format!("{id} {uptime}"))
            .and_then(|()| fs::rename(tmp, dir.join(QUIT)));
    }
}

// The WebView's entry point calls this only after all imports succeed. Until
// then even a stalled WebView cannot disturb a running worker. A failed
// mount exits without accepting the handoff so the supervisor retries.
// Every step can be repeated: the renderer retries, and its recovery screen
// lets the user try again or accept without a verified handoff (`force`).
pub(crate) fn ready(
    app: &tauri::AppHandle,
    complete: bool,
    force: bool,
) -> Result<Option<Vec<(String, String)>>, String> {
    use tauri::Manager;
    let handoff = app.try_state::<Handoff>().ok_or("Unexpected takeover")?;
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "No local profile")?;
    if app.try_state::<Accepted>().is_some() {
        return Ok(None);
    }
    let hub = app.state::<crate::host_client::HostHub>();
    if complete {
        app.manage(handoff.accept(&dir, force, || hub.end_hidden_workers(app))?);
        return Ok(None);
    }
    handoff.begin(
        &dir,
        |acquired| {
            if let Some(acquired) = acquired {
                app.manage(acquired);
            }
            let watch = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(WATCHDOG);
                if watch.try_state::<Handoff>().is_some_and(|h| h.abandoned()) {
                    std::process::exit(1);
                }
            });
            crate::start_host_services(app);
        },
        |expected| hub.adopted_worker_panes(app, expected),
    )
}
/// The dialogs announce it as "about two minutes" (`boot-recovery.ts`).
const WATCHDOG: Duration = Duration::from_secs(110);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    node: PathBuf,
    codex: Option<PathBuf>,
    claude: Option<PathBuf>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Saved {
    terminal_id: String,
    workspace_id: String,
    workspace_name: String,
    name: String,
    agent_id: String,
    session_id: String,
    cwd: PathBuf,
    account_id: Option<String>,
    /// An id from `LAUNCH_MODES`, never arguments.
    launch_mode: Option<String>,
}

/// The arguments a launch mode stands for. Mirrors `launchModes` in
/// `src/lib/templates.ts` (a test compares them). The first mode of an agent
/// is its default.
const LAUNCH_MODES: [(&str, &str, &[&str]); 8] = [
    ("claude-code", "default", &["--permission-mode", "default"]),
    (
        "claude-code",
        "acceptEdits",
        &["--permission-mode", "acceptEdits"],
    ),
    ("claude-code", "plan", &["--permission-mode", "plan"]),
    ("claude-code", "auto", &["--permission-mode", "auto"]),
    ("claude-code", "bypass", &["--dangerously-skip-permissions"]),
    (
        "codex",
        "auto",
        &["-s", "workspace-write", "-a", "on-request"],
    ),
    ("codex", "safe", &["-s", "read-only", "-a", "on-request"]),
    (
        "codex",
        "yolo",
        &["--dangerously-bypass-approvals-and-sandbox"],
    ),
];

/// None for a mode this version does not know: the session is then left out,
/// because any other mode could allow more than the user chose.
fn mode_args(agent: &str, mode: Option<&str>) -> Option<&'static [&'static str]> {
    LAUNCH_MODES
        .iter()
        .find(|(a, id, _)| *a == agent && mode.is_none_or(|m| m == *id))
        .map(|(_, _, args)| *args)
}

/// Why a saved session is not reopened. Shown in STATUS, so without names,
/// paths or command lines.
type Skip = &'static str;

/// The same refusal a desktop pane gets for a mode the administrator locked.
fn permitted(p: &Saved, policy: &policy::AdminPolicy) -> Result<(), Skip> {
    let args = mode_args(&p.agent_id, p.launch_mode.as_deref()).ok_or("unknown launch mode")?;
    policy
        .check_launch_line(&args.join(" "))
        .map_err(|_| "launch mode blocked by policy")
}

fn valid_key(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 80
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
fn valid(p: &Saved) -> bool {
    valid_key(&p.terminal_id)
        && valid_key(&p.workspace_id)
        && sessions::is_uuid(&p.session_id)
        && matches!(p.agent_id.as_str(), "codex" | "claude-code")
        && p.cwd.is_absolute()
        && p.name.len() <= 1024
        && p.workspace_name.len() <= 1024
}
const MAX_PANES: usize = 64;

/// The rows a worker may open and how many it may not. One bad row must not
/// keep all other sessions offline: an invalid one, a second pane with the
/// same session, or more than the limit is left out.
fn checked(raw: Value) -> Result<(Vec<Saved>, usize), String> {
    let rows: Vec<Value> = serde_json::from_value(raw).map_err(|_| "Invalid saved panes")?;
    let total = rows.len();
    let mut seen = std::collections::HashSet::new();
    let mut panes = Vec::new();
    for p in rows
        .into_iter()
        .filter_map(|row| serde_json::from_value::<Saved>(row).ok())
    {
        let id = (String::new(), p.terminal_id.clone());
        let session = (p.agent_id.clone(), p.session_id.to_ascii_lowercase());
        if panes.len() < MAX_PANES && valid(&p) && !seen.contains(&id) && !seen.contains(&session) {
            seen.extend([id, session]);
            panes.push(p);
        }
    }
    let skipped = total - panes.len();
    Ok((panes, skipped))
}

/// "Skipped 2 of 5: 1 account missing, 1 launch mode blocked by policy".
fn skipped_note(total: usize, skips: &[Skip]) -> String {
    if skips.is_empty() {
        return String::new();
    }
    let mut counts = std::collections::BTreeMap::new();
    for skip in skips {
        *counts.entry(*skip).or_insert(0) += 1;
    }
    let list: Vec<_> = counts.iter().map(|(why, n)| format!("{n} {why}")).collect();
    format!("Skipped {} of {total}: {}", skips.len(), list.join(", "))
}

// Never apply a previous pairing's list to a newly paired controller.
fn binding(dir: &Path) -> Result<String, String> {
    let bytes = fs::read(dir.join("remote-control.bin")).map_err(|_| "Pair Remote first")?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
const PENDING: &str = "remote-boot.pending";
const SNAPSHOT_LIMIT: usize = 65536;

fn load_snapshot(dir: &Path) -> Result<Vec<u8>, String> {
    if dir
        .join(PENDING)
        .try_exists()
        .map_err(|_| "Cannot check boot snapshot")?
    {
        return Err("Boot snapshot update incomplete".into());
    }
    let bytes = fs::read(dir.join(SNAPSHOT)).map_err(|_| "No snapshot")?;
    remote::protect(bytes, false)
}

#[cfg(test)]
fn save(dir: &Path, raw: Value) -> Result<(), String> {
    save_if_allowed(dir, raw, true)
}

pub(crate) fn save_if_allowed(dir: &Path, raw: Value, permitted: bool) -> Result<(), String> {
    static SAVE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = SAVE.lock().map_err(|_| "Snapshot writer unavailable")?;
    if !dir
        .join(CONFIG)
        .try_exists()
        .map_err(|_| "Cannot inspect boot config")?
    {
        return Ok(());
    }
    // Preserve the last ciphertext for recovery but never boot from a stale
    // authorization after a failed update (including a failed unpin).
    let pending = dir.join(PENDING);
    File::create(&pending)
        .and_then(|f| f.sync_all())
        .map_err(|_| "Cannot suspend boot snapshot")?;
    if !permitted {
        return Err("Remote control disabled".into());
    }
    let snapshot = dir.join(SNAPSHOT);
    let (panes, skipped) = checked(raw)?;
    if panes.is_empty() {
        match fs::remove_file(&snapshot) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(_) => return Err("Cannot clear boot snapshot".into()),
        }
    } else {
        let data =
            json!({"binding": binding(dir)?, "panes": panes, "skipped": skipped}).to_string();
        if data.len() > SNAPSHOT_LIMIT {
            return Err("Snapshot too large".into());
        }
        let sealed = remote::protect(data.into_bytes(), true)?;
        if sealed.len() > SNAPSHOT_LIMIT {
            return Err("Protected snapshot too large".into());
        }
        let tmp = dir.join("remote-boot.tmp");
        File::create(&tmp)
            .and_then(|mut file| {
                file.write_all(&sealed)?;
                file.sync_all()
            })
            .and_then(|_| fs::rename(tmp, snapshot))
            .map_err(|_| "Cannot save boot snapshot")?;
    }
    fs::remove_file(pending).map_err(|_| "Cannot activate boot snapshot".into())
}

fn executable(path: &Path, name: &str) -> bool {
    path.is_absolute()
        && path.is_file()
        && path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case(name))
}
fn resolve(
    p: Saved,
    config: &Config,
    profiles: &[accounts::AgentAccount],
    inherited: &terminal_env::EnvPlan,
    home: &Path,
    probe: impl FnOnce(&Path) -> Option<bool>,
    usage_mod: impl FnOnce(&Path) -> Option<PathBuf>,
) -> Result<Value, Skip> {
    let (shell, name, key) = if p.agent_id == "codex" {
        (config.codex.as_deref(), "codex.exe", "CODEX_HOME")
    } else {
        (config.claude.as_deref(), "claude.exe", "CLAUDE_CONFIG_DIR")
    };
    let shell = shell
        .filter(|path| executable(path, name))
        .ok_or("CLI not set up or missing")?;
    let mode = mode_args(&p.agent_id, p.launch_mode.as_deref()).ok_or("unknown launch mode")?;
    let account = match &p.account_id {
        Some(id) => Some(
            profiles
                .iter()
                .find(|a| a.id == *id && a.agent_id == p.agent_id)
                .ok_or("account missing")?,
        ),
        None => None,
    };
    let profile = account.map(|a| &a.config_dir);
    // The same environment a desktop pane gets. The worker adds the session
    // secret and the MCP address, which exist only once it runs.
    let mut env = crate::pty::pane_environment(inherited.clone(), account);
    crate::pty::complete_environment(
        &mut env,
        Some(&p.agent_id),
        account.map(|a| Path::new(&a.config_dir)),
        home,
    );
    // It reports to the address the worker adds, so it starts working once
    // the desktop answers there.
    if p.agent_id == "claude-code" {
        if let Some(folder) = usage_mod(shell) {
            crate::claude_mod::apply(&mut env, &folder);
        }
    }
    // Only this agent's profile pointer belongs to the launch identity: a
    // changed PATH must not disown a surviving session.
    let pointer = env.get(key).map(str::to_owned);
    if pointer
        .as_deref()
        .is_some_and(|d| !Path::new(d).is_absolute())
    {
        return Err("profile folder not absolute");
    }
    let mut args = if p.agent_id == "codex" {
        let (isolate, warn) = crate::hook::codex::spawn_isolation(probe(shell));
        if warn {
            eprintln!("[codex] boot isolation undecided, starting without --no-daemon");
        }
        if isolate {
            vec!["--no-daemon", "resume", p.session_id.as_str()]
        } else {
            vec!["resume", p.session_id.as_str()]
        }
    } else {
        vec!["--resume", p.session_id.as_str()]
    };
    // Neither CLI restores the mode of a resumed session by itself.
    args.extend(mode);
    Ok(json!({
        "workspaceId":p.workspace_id,"workspaceName":p.workspace_name,"name":p.name,
        "terminalId":p.terminal_id,"sessionId":p.session_id,"agentId":p.agent_id,
        "cwd":p.cwd,"shell":shell,"args":args,"env":env.into_map(),"profile":pointer,"cols":100,"rows":35,
        "meta":{"agentId":p.agent_id,"accountId":p.account_id,"claudeConfigDir":profile,"worktreeMode":false}
    }))
}

const STATUS: &str = "remote-boot.status";
fn status(dir: &Path, state: &str) {
    // Deliberately omit gateway data, workspace names, command lines and credentials.
    let _ = fs::write(dir.join(STATUS), state);
}
/// The worker's own last word says more than its exit code.
fn worker_ended(dir: &Path) -> String {
    let last = fs::read_to_string(dir.join(STATUS)).unwrap_or_default();
    let last: String = last
        .lines()
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_graphic() || *c == ' ')
        .take(40)
        .collect();
    format!("Worker stopped ({last})")
}
fn session_zero() -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn ProcessIdToSessionId(pid: u32, session: *mut u32) -> i32;
    }
    let mut session = u32::MAX;
    // SAFETY: session points to a writable DWORD.
    unsafe { ProcessIdToSessionId(std::process::id(), &mut session) != 0 && session == 0 }
}

/// How a supervised run ended without an error.
#[derive(Debug, PartialEq)]
enum End {
    /// The gateway no longer knows this PC.
    Revoked,
    /// A desktop took over and was quit on purpose.
    Quit,
    /// A desktop took over and disappeared (crash, sign-out).
    Resume,
    /// `STOP` was requested.
    Stopped,
}

fn stop_requested(dir: &Path) -> bool {
    matches!(dir.join(STOP).try_exists(), Ok(true))
}

/// `active` tells a desktop that this worker's report is current. Drop it on
/// acceptance: held any longer, a desktop reopened right after closing would
/// wait for a report nobody writes.
fn wait_for_desktop(dir: &Path, mut active: Option<File>) -> Result<End, String> {
    let mut accepted = false;
    loop {
        if stop_requested(dir) {
            return Ok(End::Stopped);
        }
        // The desktop takes READY before removing DRAIN. A stalled or
        // failed removal must still roll back on watchdog termination.
        if matches!(dir.join(DRAIN).try_exists(), Ok(false))
            && matches!(lease(dir, READY), Ok(None))
        {
            accepted = true;
            drop(active.take());
        }
        if matches!(lease(dir, INTENT), Ok(Some(_))) {
            return if !accepted {
                Err("Desktop startup abandoned".into())
            } else if matches!(dir.join(QUIT).try_exists(), Ok(true)) {
                Ok(End::Quit)
            } else {
                Ok(End::Resume)
            };
        }
        // Keep the task job alive until the desktop releases its lease.
        std::thread::sleep(Duration::from_millis(if accepted { 1000 } else { 100 }));
    }
}

/// The worker prints `alive` every five seconds and `drained [...]` at the
/// end, one line each. Anything longer than a full report ends the reader.
const LINE_LIMIT: u64 = 32768;
fn read_lines(stdout: impl io::Read, lines: &std::sync::mpsc::Sender<Vec<u8>>) {
    use io::{BufRead, Read};
    let mut stdout = io::BufReader::new(stdout);
    loop {
        let mut line = Vec::new();
        match (&mut stdout)
            .take(LINE_LIMIT + 1)
            .read_until(b'\n', &mut line)
        {
            Ok(n) if n > 0 && n as u64 <= LINE_LIMIT => {
                if lines.send(line).is_err() {
                    return;
                }
            }
            _ => return,
        }
    }
}

/// Counts the supervisor's own turns, not time: a PC that slept must not
/// take the pause for a hung worker.
#[derive(Default)]
struct Pulse(u32);
const TICK: Duration = Duration::from_millis(500);
const SILENT_TICKS: u32 = 180;
impl Pulse {
    /// False once the worker has been silent for too long.
    fn beat(&mut self, heard: bool) -> bool {
        self.0 = if heard { 0 } else { self.0 + 1 };
        self.0 < SILENT_TICKS
    }
}

fn clean_drain(
    child: &mut std::process::Child,
    lines: std::sync::mpsc::Receiver<Vec<u8>>,
) -> Result<Vec<u8>, String> {
    let end = Instant::now() + Duration::from_secs(60);
    loop {
        if let Ok(Some(exit)) = child.try_wait() {
            if !exit.success() {
                return Err("Worker drain failed".into());
            }
            loop {
                let line = lines
                    .recv_timeout(Duration::from_secs(2))
                    .map_err(|_| "Missing drain")?;
                if let Some(reply) = line.strip_prefix(b"drained ") {
                    generations(reply)?;
                    return Ok(reply.to_vec());
                }
            }
        }
        if Instant::now() >= end {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Worker drain timed out".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn run(dir: &Path, roaming: &Path, bin: &Path) -> Result<End, String> {
    let policy = policy::load();
    policy.check(policy::Lock::RemoteControl)?;
    if !crate::host_client::settings::load(&roaming.join("terminal-host.json")).enabled {
        return Err("Host disabled".into());
    }
    let config_file = dir.join(CONFIG);
    let config: Config =
        serde_json::from_slice(&fs::read(&config_file).map_err(|_| "No boot config")?)
            .map_err(|_| "Invalid boot config")?;
    if !executable(&config.node, "node.exe") {
        return Err("Invalid Node runtime".into());
    }
    let Some(owner) = lease(dir, OWNER).map_err(|_| "Boot lease failed")? else {
        if matches!(lease(dir, INTENT), Ok(None)) {
            return wait_for_desktop(dir, None);
        }
        return Err("Boot lease busy".into());
    };
    if lease(dir, INTENT)
        .map_err(|_| "Desktop lease failed")?
        .is_none()
    {
        drop(owner);
        return wait_for_desktop(dir, None);
    }
    let host = launch::locate_boot(dir, env!("CARGO_PKG_VERSION"), &bin.join(launch::HOST_EXE))?;
    // A desktop that crashed or was quit with "Keep running" leaves its
    // sessions there. Resuming them here would run them twice.
    if launch::another_is_running(dir, &host.data_dir).map_err(|_| "Cannot list hosts")? {
        return Err("Desktop sessions still running".into());
    }
    let linked = binding(dir)?;
    let snapshot = load_snapshot(dir)?;
    let mut saved: Value = serde_json::from_slice(&snapshot).map_err(|_| "Invalid snapshot")?;
    if saved["binding"] != linked {
        return Err("Pairing changed".into());
    }
    let device: Value = serde_json::from_str(&remote::credential(dir.to_owned(), None)?)
        .map_err(|_| "Not paired")?;
    if !["id", "token", "secret"].iter().all(|k| {
        device[*k].as_str().is_some_and(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
    }) || binding(dir)? != linked
    {
        return Err("Not paired".into());
    }
    let profiles = accounts::read(&roaming.join("agent-accounts.json"))?;
    let environment = policy.apply_env(
        terminal_env::load_persisted(&roaming.join("env-policy.json")).unwrap_or_default(),
    );
    let inherited = environment.inherited();
    // One configured Codex binary per launch, even with 64 saved sessions.
    let isolation = std::cell::OnceCell::new();
    let usage_mod = std::cell::OnceCell::new();
    let home = dirs::home_dir().unwrap_or_default();
    let (rows, invalid) = checked(saved["panes"].take())?;
    let earlier = saved["skipped"].as_u64().unwrap_or(0) as usize;
    let mut skips: Vec<Skip> = vec!["duplicate, invalid or above the limit"; invalid + earlier];
    let total = rows.len() + skips.len();
    let panes: Vec<_> = rows
        .into_iter()
        .filter_map(|p| {
            permitted(&p, &policy)
                .and_then(|()| {
                    resolve(
                        p,
                        &config,
                        &profiles,
                        &inherited,
                        &home,
                        |binary| {
                            *isolation.get_or_init(|| {
                                crate::hook::codex::supported_for_binary(binary, &environment)
                            })
                        },
                        |binary| {
                            usage_mod
                                .get_or_init(|| {
                                    crate::claude_mod::wanted(
                                        Some("claude-code"),
                                        !policy.disable_mcp,
                                        policy.is_locked(policy::Lock::AccountPool),
                                        crate::hook::claude_version::version_of(binary),
                                    )
                                    .then(|| {
                                        crate::claude_mod::install(&dir.join("claude-mod")).ok()
                                    })
                                    .flatten()
                                })
                                .clone()
                        },
                    )
                })
                .map_err(|why| skips.push(why))
                .ok()
        })
        .collect();
    let note = skipped_note(total, &skips);
    if panes.is_empty() {
        return Err(format!("No eligible sessions. {note}").trim_end().into());
    }
    launch::install(&host)?;
    // A nonempty worker lease requires a fresh, successful drain. Publish
    // an invalid record first, while still holding the exclusive owner.
    fs::write(dir.join(DRAIN), []).map_err(|_| "Cannot reset handoff")?;
    let active = wait_lease(dir, ACTIVE, Duration::from_secs(1)).map_err(|_| "Worker busy")?;
    let mut child = terminal_env::command_with(&environment, &config.node)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_TLS_REJECT_UNAUTHORIZED")
        .current_dir(bin)
        .arg(bin.join("swarmterm-boot.mjs"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Worker failed")?;
    let stdout = child.stdout.take().ok_or("Worker output unavailable")?;
    let (writer, lines) = std::sync::mpsc::channel();
    std::thread::spawn(move || read_lines(stdout, &writer));
    let payload = json!({"device":device,"dataDir":dir,"hostDir":host.data_dir,
        "version":env!("CARGO_PKG_VERSION"),"mcp":!policy.disable_mcp,"note":note,"panes":panes});
    let mut input = child.stdin.take().ok_or("Worker pipe unavailable")?;
    if writeln!(input, "{payload}").is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return Err("Worker pipe failed".into());
    }
    let mut pulse = Pulse::default();
    loop {
        if let Some(exit) = child.try_wait().map_err(|_| "Worker wait failed")? {
            return if exit.success() {
                Ok(End::Revoked)
            } else {
                Err(worker_ended(dir))
            };
        }
        if !pulse.beat(lines.try_iter().count() > 0) {
            // The sessions live in the terminal host. The next worker
            // attaches to them.
            let _ = child.kill();
            let _ = child.wait();
            return Err("Worker not responding".into());
        }
        let intent = lease(dir, INTENT).map(|probe| probe.is_none());
        let stopping = stop_requested(dir);
        let valid = matches!(config_file.try_exists(), Ok(true))
            && matches!(dir.join(PENDING).try_exists(), Ok(false))
            && matches!(dir.join(SNAPSHOT).try_exists(), Ok(true))
            && binding(dir).as_ref() == Ok(&linked);
        if !matches!(intent, Ok(false)) || !valid || stopping {
            // Closing stdin suspends Remote immediately. A clean worker
            // exit alone is insufficient: require its settled generations.
            drop(input);
            // Without one the empty record stays, and the desktop reads the
            // host's own list.
            let result = clean_drain(&mut child, lines).and_then(|list| {
                fs::write(dir.join(DRAIN), list).map_err(|_| "Cannot publish drain".to_owned())
            });
            if let Err(reason) = &result {
                status(dir, reason);
            }
            drop(owner);
            if stopping {
                return Ok(End::Stopped);
            }
            if matches!(intent, Ok(true)) || matches!(lease(dir, INTENT), Ok(None)) {
                return wait_for_desktop(dir, Some(active));
            }
            return Err("Worker authorization or lease changed".into());
        }
        std::thread::sleep(TICK);
    }
}
pub fn main() -> i32 {
    if cfg!(feature = "corp") || !session_zero() {
        return 2;
    }
    let (Some(local), Some(roaming)) = (dirs::data_local_dir(), dirs::config_dir()) else {
        return 2;
    };
    let dir = local.join(ID);
    let Ok(exe) = std::env::current_exe() else {
        return 2;
    };
    let Some(bin) = exe.parent() else { return 2 };
    // A request from before this start was meant for an earlier process.
    let _ = fs::remove_file(dir.join(STOP));
    let Ok(running) = claim(&dir) else { return 1 };
    let code = supervise(
        &dir,
        || run(&dir, &roaming.join(ID), bin),
        std::thread::sleep,
    );
    drop(running);
    let _ = fs::remove_file(dir.join(RUNNING));
    code
}

/// A missing user drive, DPAPI profile or startup manifest may be
/// transient. Every attempt rechecks policy, pairing and snapshot.
fn supervise(
    dir: &Path,
    mut attempt: impl FnMut() -> Result<End, String>,
    mut pause: impl FnMut(Duration),
) -> i32 {
    let mut seconds = 1;
    let mut missing = 0;
    loop {
        let ended = if stop_requested(dir) {
            Ok(End::Stopped)
        } else if quit_requested(dir) {
            Ok(End::Quit)
        } else {
            attempt()
        };
        match ended {
            Ok(End::Stopped) => {
                status(dir, "stopped");
                let _ = fs::remove_file(dir.join(STOP));
                return 0;
            }
            Ok(End::Revoked) => {
                status(dir, "revoked");
                return 0;
            }
            Ok(End::Quit) => {
                status(dir, "off until the next restart");
                return 0;
            }
            Ok(End::Resume) => {
                seconds = 1;
                continue;
            }
            Err(reason) => status(dir, &format!("unavailable: {reason}")),
        }
        missing = if matches!(dir.join(CONFIG).try_exists(), Ok(false)) {
            missing + 1
        } else {
            0
        };
        if missing >= 10 {
            return 1;
        }
        for _ in 0..seconds * 2 {
            if stop_requested(dir) {
                break;
            }
            pause(TICK);
        }
        seconds = (seconds * 2).min(30);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pane() -> Value {
        json!({"workspaceId":"w","workspaceName":"demo","name":"agent","agentId":"codex",
            "terminalId":"term1","cwd":std::env::temp_dir(),"sessionId":"12345678-0000-0000-0000-123456789abc"})
    }
    #[test]
    fn rejects_commands_traversal_and_duplicate_sessions() {
        let kept = |raw| {
            let (panes, skipped) = checked(raw).unwrap();
            (panes.len(), skipped)
        };
        assert!(checked(json!("text")).is_err());
        assert_eq!(kept(json!([pane()])), (1, 0));
        // The same session in a second pane, or the same pane twice.
        for key in ["terminalId", "sessionId"] {
            let mut twin = pane();
            twin[key] = json!("87654321-0000-0000-0000-123456789abc");
            assert_eq!(kept(json!([pane(), twin])), (1, 1));
        }
        let many: Vec<_> = (0..70)
            .map(|n| {
                let mut row = pane();
                row["terminalId"] = json!(format!("term{n}"));
                row["sessionId"] = json!(format!("12345678-0000-0000-0000-{n:012}"));
                row
            })
            .collect();
        assert_eq!(kept(json!(many)), (64, 6));
        for (key, bad) in [
            ("agentId", "shell"),
            ("sessionId", "--help"),
            ("cwd", "../"),
            ("terminalId", "x/y"),
            ("args", "--yolo"),
            ("shell", "cmd.exe"),
        ] {
            let mut item = pane();
            item[key] = json!(bad);
            assert_eq!(kept(json!([item, pane()])), (1, 1), "{key}");
        }
    }
    #[test]
    fn scripts_can_tell_a_live_supervisor_from_a_leftover() {
        let tmp = tempfile::tempdir().unwrap();
        let running = claim(tmp.path()).unwrap();
        assert!(claim(tmp.path()).is_err());
        assert!(fs::remove_file(tmp.path().join(RUNNING)).is_err());
        drop(running);
        drop(claim(tmp.path()).unwrap());
        fs::remove_file(tmp.path().join(RUNNING)).unwrap();
    }
    #[test]
    fn backoff_and_incomplete_drain_include_surviving_worker_panes_until_acceptance() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let panes = crate::host_client::detached::Detached::from_list(&[
            json!({"terminalId":"first","spawnId":"a","meta":{"bootIdentity":"one"}}),
            json!({"terminalId":"second","spawnId":"b","meta":{"bootIdentity":"two"}}),
            json!({"terminalId":"normal","spawnId":"c","meta":{"agentId":"codex"}}),
        ]);
        let discovery = crate::host_client::Discovery::default();
        let discover =
            |expected: &[(String, String)]| discovery.verified(true, panes.list(), expected);
        let both = Some(vec![
            ("first".to_string(), "a".to_string()),
            ("second".to_string(), "b".to_string()),
        ]);
        let first = || Some(vec![("first".to_string(), "a".to_string())]);
        // An unexpected worker exit releases ACTIVE and leaves an invalid
        // drain. The desktop can still prove ownership via the host ledger.
        fs::write(dir.join(DRAIN), []).unwrap();
        assert_eq!(expected_panes(dir, false, discover).unwrap(), both);
        assert_eq!(expected_panes(dir, true, discover).unwrap(), both);
        fs::write(dir.join(DRAIN), "cut short").unwrap();
        assert!(expected_panes(dir, true, discover).is_err());
        fs::write(dir.join(DRAIN), "[]").unwrap();
        assert_eq!(expected_panes(dir, true, discover).unwrap(), both);
        fs::write(dir.join(DRAIN), r#"[{"terminalId":"first","spawnId":"a"}]"#).unwrap();
        assert_eq!(expected_panes(dir, true, discover).unwrap(), both);
        fs::write(dir.join(DRAIN), r#"[{"terminalId":"first","spawnId":"z"}]"#).unwrap();
        assert!(expected_panes(dir, true, discover).is_err());
        assert_eq!(expected_panes(dir, false, discover).unwrap(), both);
        // One of them ended while the desktop started.
        fs::write(
            dir.join(DRAIN),
            r#"[{"terminalId":"first","spawnId":"a"},{"terminalId":"ended","spawnId":"e"}]"#,
        )
        .unwrap();
        let left = |_: &[(String, String)]| first();
        assert_eq!(expected_panes(dir, true, left).unwrap(), first());
        assert_eq!(expected_panes(dir, true, discover).unwrap(), both);
        retire_drain(dir).unwrap();
        assert_eq!(expected_panes(dir, false, discover).unwrap(), None);
    }

    #[test]
    fn a_desktop_without_a_worker_does_not_depend_on_host_discovery() {
        let dir = tempfile::tempdir().unwrap();
        for draining in [false, true] {
            let expected = expected_panes(dir.path(), draining, |_| None);
            assert_eq!(expected, Ok(None));
        }
        fs::write(dir.path().join(DRAIN), []).unwrap();
        assert!(expected_panes(dir.path(), false, |_| None).is_err());
    }

    /// Accept like `ready` does and return what the desktop holds.
    fn accept(dir: &Path) -> (DesktopLease, File) {
        let gui = desktop(dir).unwrap().unwrap();
        let ack = lease(dir, READY).unwrap().unwrap();
        retire_drain(dir).unwrap();
        (gui, ack)
    }

    #[test]
    fn a_desktop_can_reopen_right_after_closing() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        fs::write(dir.join(CONFIG), "{}").unwrap();
        fs::write(dir.join(DRAIN), "[]").unwrap();
        let first = accept(dir);
        let active = lease(dir, ACTIVE).unwrap().unwrap();
        let root = dir.to_owned();
        let supervisor = std::thread::spawn(move || wait_for_desktop(&root, Some(active)));
        // The report is only current until the desktop accepted it.
        let released = wait_lease(dir, ACTIVE, Duration::from_secs(5)).unwrap();
        drop(released);
        drop(first);
        let second = desktop(dir).unwrap().unwrap();
        let draining = lease(dir, ACTIVE).unwrap().is_none();
        assert_eq!(expected_panes(dir, draining, |_| None), Ok(None));
        drop(second);
        assert_eq!(supervisor.join().unwrap(), Ok(End::Resume));
    }

    #[test]
    fn the_worker_returns_after_a_crash_but_not_after_quit() {
        for (quit, end) in [(false, End::Resume), (true, End::Quit)] {
            let d = tempfile::tempdir().unwrap();
            let dir = d.path();
            fs::write(dir.join(CONFIG), "{}").unwrap();
            let gui = accept(dir);
            let root = dir.to_owned();
            let supervisor = std::thread::spawn(move || wait_for_desktop(&root, None));
            std::thread::sleep(Duration::from_millis(300));
            if quit {
                fs::write(dir.join(QUIT), []).unwrap();
            }
            drop(gui);
            assert_eq!(supervisor.join().unwrap(), Ok(end));
        }
    }

    #[test]
    fn a_takeover_is_accepted_only_after_verification_or_a_settled_decision() {
        let settled = || -> Result<(), String> { panic!("only a forced start ends hosts") };
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        fs::write(dir.join(CONFIG), "{}").unwrap();
        fs::write(dir.join(DRAIN), []).unwrap();
        fs::write(dir.join(QUIT), []).unwrap();
        let handoff = Handoff::default();
        assert!(handoff.accept(dir, true, settled).is_err(), "no lease yet");
        assert!(!handoff.abandoned(), "nothing taken, nothing to give back");
        let mut kept = None;
        let failed = handoff.begin(dir, |leases| kept = leases, |_| None);
        assert!(failed.is_err() && kept.is_some());
        // The process now owns the sessions until it accepts or ends.
        assert!(handoff.abandoned() && !dir.join(QUIT).exists());
        record_quit(dir, None);
        assert!(
            !dir.join(QUIT).exists(),
            "closing a failed takeover is no Quit"
        );
        assert!(handoff.accept(dir, false, settled).is_err());
        // A host that cannot be ended keeps the worker's claim.
        assert!(handoff.accept(dir, true, || Err("alive".into())).is_err());
        assert!(handoff.abandoned() && dir.join(DRAIN).exists());
        // Trying again neither takes the leases nor starts anything twice.
        let pane = vec![("term1".to_string(), "gen".to_string())];
        let found = handoff.begin(dir, |_| unreachable!(), |_| Some(pane.clone()));
        assert_eq!(found, Ok(Some(pane)));
        assert!(handoff.abandoned());
        // All of them ended meanwhile: still nothing was accepted.
        fs::write(dir.join(DRAIN), []).unwrap();
        let found = handoff.begin(dir, |_| unreachable!(), |_| Some(Vec::new()));
        assert_eq!(found, Ok(None));
        assert!(handoff.abandoned());
        let accepted = handoff.accept(dir, false, settled).unwrap();
        assert!(!handoff.abandoned() && !dir.join(DRAIN).exists());
        record_quit(dir, Some(&accepted));
        assert!(quit_requested(dir) && !dir.join("boot-quit.tmp").exists());
        // Turned off while this desktop was open: leave nothing behind.
        fs::remove_file(dir.join(QUIT)).unwrap();
        fs::remove_file(dir.join(CONFIG)).unwrap();
        record_quit(dir, Some(&accepted));
        assert!(!dir.join(QUIT).exists());
    }

    #[test]
    fn a_forced_start_settles_first_and_an_ordinary_one_never_waits() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        fs::write(dir.join(CONFIG), "{}").unwrap();
        fs::write(dir.join(DRAIN), []).unwrap();
        let handoff = Handoff::default();
        let mut kept = None;
        assert!(handoff.begin(dir, |l| kept = l, |_| None).is_err());
        let mut ended = false;
        let settle = || {
            ended = true;
            assert!(dir.join(DRAIN).exists());
            Ok(())
        };
        handoff.accept(dir, true, settle).unwrap();
        assert!(ended && !handoff.abandoned());
        drop(kept.take());
        // No worker ran since: the watchdog has nothing to do.
        let handoff = Handoff::default();
        assert_eq!(handoff.begin(dir, |l| kept = l, |_| None), Ok(None));
        assert!(!handoff.abandoned());
    }

    #[test]
    fn quit_counts_until_windows_restarts_also_for_a_supervisor_that_was_pausing() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        assert!(!quit_requested(dir));
        let mut attempts = 0;
        let code = supervise(
            dir,
            || {
                attempts += 1;
                Err("Boot lease busy".into())
            },
            |_| fs::write(dir.join(QUIT), format!("{} 0", this_start().0)).unwrap(),
        );
        assert_eq!((code, attempts), (0, 1));
    }

    #[test]
    fn a_quit_from_an_earlier_start_is_stale_whatever_the_clock_says() {
        assert!(same_start("7 5000", (7, 5000)) && same_start("7 5000", (7, 90_000)));
        assert!(!same_start("6 5000", (7, 90_000)));
        // Windows keeps no count, or did not advance it: a new start is young.
        assert!(same_start("0 5000", (0, 5000)) && !same_start("0 5000", (0, 4000)));
        for damaged in ["", "7", "7 x", " 5000"] {
            assert!(!same_start(damaged, (7, 90_000)));
        }
        // Forgotten at once, before this start has lasted as long.
        let d = tempfile::tempdir().unwrap();
        let quit = d.path().join(QUIT);
        let (id, uptime) = this_start();
        fs::write(&quit, format!("{id} {}", uptime + 3_600_000)).unwrap();
        assert!(!quit_requested(d.path()) && !quit.exists());
    }

    #[test]
    fn unclaimed_panes_wait_from_the_acceptance_on_not_from_the_start() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        fs::write(dir.join(CONFIG), "{}").unwrap();
        fs::write(dir.join(DRAIN), []).unwrap();
        let limit = Duration::from_secs(120);
        let began = Instant::now().checked_sub(limit).unwrap();
        let handoff = Handoff::default();
        assert!(handoff.keep_left(began, limit).is_zero());
        let mut kept = None;
        assert!(handoff.begin(dir, |l| kept = l, |_| None).is_err());
        assert_eq!(handoff.keep_left(began, limit), limit);
        handoff.accept(dir, true, || Ok(())).unwrap();
        assert!(handoff.keep_left(began, limit) > limit / 2);
    }

    #[test]
    fn the_watchdog_waits_for_a_decision_that_is_being_carried_out() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        fs::write(dir.join(CONFIG), "{}").unwrap();
        fs::write(dir.join(DRAIN), []).unwrap();
        let handoff = Handoff::default();
        let mut kept = None;
        assert!(handoff.begin(dir, |l| kept = l, |_| None).is_err());
        std::thread::scope(|s| {
            let (tx, rx) = std::sync::mpsc::channel();
            let handoff = &handoff;
            s.spawn(move || {
                handoff.accept(dir, true, || {
                    tx.send(()).unwrap();
                    std::thread::sleep(Duration::from_millis(200));
                    Ok(())
                })
            });
            rx.recv().unwrap();
            assert!(!handoff.abandoned());
        });
    }

    #[test]
    fn launch_modes_match_the_desktop_and_obey_the_policy() {
        let source = include_str!("../../src/lib/templates.ts").replace("\r\n", "\n");
        let field = |line: &str, key: &str| {
            let rest = line.split_once(&format!("{key}: '"))?.1;
            Some(rest.split_once('\'')?.0.to_owned())
        };
        let mut desktop = Vec::new();
        for agent in ["claude-code", "codex"] {
            let template = source.split_once(&format!("    id: '{agent}',")).unwrap().1;
            let modes = template.split_once("launchModes: [").unwrap().1;
            for line in modes.split_once("\n    ]").unwrap().0.lines() {
                if let (Some(id), Some(args)) = (field(line, "id"), field(line, "args")) {
                    desktop.push((agent, id, args, line.contains("dangerous: true")));
                }
            }
        }
        let locked = policy::AdminPolicy {
            disable_bypass_modes: true,
            ..Default::default()
        };
        let free = policy::AdminPolicy::default();
        let worker: Vec<_> = LAUNCH_MODES
            .iter()
            .map(|(agent, id, args)| {
                let mut row = pane();
                row["agentId"] = json!(agent);
                row["launchMode"] = json!(id);
                let p: Saved = serde_json::from_value(row).unwrap();
                assert_eq!(permitted(&p, &free), Ok(()));
                let refused = permitted(&p, &locked).is_err();
                (*agent, id.to_string(), args.join(" "), refused)
            })
            .collect();
        assert_eq!(worker, desktop);
        assert_eq!(mode_args("codex", None), mode_args("codex", Some("auto")));
        for unknown in ["bypass", "", "--yolo"] {
            assert_eq!(mode_args("codex", Some(unknown)), None);
        }
    }

    #[test]
    fn sessions_left_out_are_counted_by_reason() {
        assert_eq!(skipped_note(3, &[]), "");
        assert_eq!(
            skipped_note(5, &["account missing", "b", "account missing"]),
            "Skipped 3 of 5: 2 account missing, 1 b"
        );
    }

    #[test]
    fn supervision_retries_reports_reasons_and_obeys_a_stop_request() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        fs::write(dir.join(CONFIG), "{}").unwrap();
        let read = || fs::read_to_string(dir.join(STATUS)).unwrap();
        let mut results = vec![
            Ok(End::Quit),
            Ok(End::Resume),
            Err("Not paired".to_string()),
            Err("Not paired".to_string()),
        ];
        let mut slept = Duration::ZERO;
        let code = supervise(
            dir,
            || results.pop().unwrap(),
            |time| {
                assert_eq!(read(), "unavailable: Not paired");
                slept += time;
            },
        );
        assert_eq!((code, slept), (0, Duration::from_secs(3)));
        assert_eq!(read(), "off until the next restart");
        // Requested during a pause: no further attempt, and the file is gone.
        let mut attempts = 0;
        let code = supervise(
            dir,
            || {
                attempts += 1;
                Err("Not paired".into())
            },
            |_| fs::write(dir.join(STOP), []).unwrap(),
        );
        assert_eq!((code, attempts), (0, 1));
        assert!(!dir.join(STOP).exists());
        assert_eq!(read(), "stopped");
        // Disabled without a request: give up in the end.
        fs::remove_file(dir.join(CONFIG)).unwrap();
        assert_eq!(supervise(dir, || Err("No boot config".into()), |_| ()), 1);
    }

    #[test]
    fn only_a_silent_worker_counts_as_hung() {
        let mut pulse = Pulse::default();
        for _ in 0..3 {
            assert!((1..SILENT_TICKS).all(|_| pulse.beat(false)));
            assert!(pulse.beat(true));
        }
        assert!((1..SILENT_TICKS).all(|_| pulse.beat(false)));
        assert!(!pulse.beat(false));
    }

    #[test]
    fn worker_lines_are_split_and_bounded() {
        let read = |bytes: &[u8]| {
            let (tx, rx) = std::sync::mpsc::channel();
            read_lines(bytes, &tx);
            drop(tx);
            rx.into_iter().collect::<Vec<_>>()
        };
        assert_eq!(read(b"alive\nalive\ndrained []\n").len(), 3);
        assert_eq!(read(&vec![b'x'; LINE_LIMIT as usize + 1]).len(), 0);
    }

    #[test]
    fn desktop_excludes_task_and_waits_for_release() {
        let dir = tempfile::tempdir().unwrap();
        assert!(desktop(dir.path()).unwrap().is_none());
        let task = lease(dir.path(), "boot-owner.lock").unwrap().unwrap();
        let other = dir.path().to_owned();
        let thread = std::thread::spawn(move || desktop(&other).unwrap().unwrap());
        for _ in 0..100 {
            if lease(dir.path(), "boot-desktop.lock").unwrap().is_none() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!thread.is_finished());
        drop(task);
        let gui = thread.join().unwrap();
        assert!(lease(dir.path(), "boot-owner.lock").unwrap().is_none());
        drop(gui);
        assert!(lease(dir.path(), "boot-owner.lock").unwrap().is_some());
    }
    #[test]
    fn encrypted_size_limit_does_not_publish_an_unreadable_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join(CONFIG), "{}").unwrap();
        fs::write(root.join("remote-control.bin"), "device").unwrap();
        let mut row = pane();
        let stored: Saved = serde_json::from_value(row.clone()).unwrap();
        let bytes = json!({"binding": binding(root).unwrap(), "panes":[stored], "skipped": 0})
            .to_string()
            .len();
        let mut cwd = row["cwd"].as_str().unwrap().to_string();
        cwd.push_str(&"x".repeat(SNAPSHOT_LIMIT - bytes));
        row["cwd"] = cwd.into();
        let error = save(root, json!([row])).unwrap_err();
        assert_eq!(error, "Protected snapshot too large");
        assert!(!root.join(SNAPSHOT).exists());
        assert!(root.join(PENDING).exists());
    }

    #[test]
    fn held_ready_during_failed_drain_retirement_cannot_accept_takeover() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        fs::write(dir.join(CONFIG), "{}").unwrap();
        fs::write(dir.join(DRAIN), "[]").unwrap();
        let gui = desktop(dir).unwrap().unwrap();
        let ack = lease(dir, READY).unwrap().unwrap();
        let root = dir.to_owned();
        let supervisor = std::thread::spawn(move || wait_for_desktop(&root, None));
        std::thread::sleep(Duration::from_millis(250));
        drop(ack);
        drop(gui);
        assert!(supervisor.join().unwrap().is_err());
    }

    #[test]
    fn failed_desktop_before_ready_rolls_back() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        fs::write(dir.join(CONFIG), "{}").unwrap();
        let gui = desktop(dir).unwrap().unwrap();
        assert!(lease(dir, OWNER).unwrap().is_none());
        let root = dir.to_owned();
        let supervisor = std::thread::spawn(move || wait_for_desktop(&root, None));
        std::thread::sleep(Duration::from_millis(100));
        assert!(!supervisor.is_finished());
        drop(gui);
        assert!(supervisor.join().unwrap().is_err());
        assert!(lease(dir, OWNER).unwrap().is_some());
        fs::remove_file(dir.join(CONFIG)).unwrap();
        assert!(!configured(dir).unwrap());
    }

    #[test]
    fn short_probe_cannot_cancel_early_login() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join(CONFIG), "{}").unwrap();
        let probe = lease(d.path(), INTENT).unwrap().unwrap();
        let root = d.path().to_owned();
        let takeover = std::thread::spawn(move || desktop(&root));
        std::thread::sleep(Duration::from_millis(100));
        assert!(!takeover.is_finished());
        drop(probe);
        assert!(takeover.join().unwrap().unwrap().is_some());
    }

    #[test]
    fn drain_requires_exact_generation_facts() {
        assert!(generations(b"").is_err());
        assert!(generations(br#"[{"terminalId":"id"}]"#).is_err());
        assert!(generations(br#"[{"terminalId":"../","spawnId":"gen"}]"#).is_err());
        assert_eq!(
            generations(br#"[{"terminalId":"item","spawnId":"gen"}]"#).unwrap(),
            vec![("item".to_owned(), "gen".to_owned())]
        );
    }

    #[test]
    fn snapshots_require_opt_in_and_expire_on_pairing_change() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        save(root, json!([pane()])).unwrap();
        assert!(!root.join(SNAPSHOT).exists());
        fs::write(root.join(CONFIG), "{}").unwrap();
        fs::write(root.join("remote-control.bin"), "fake-device").unwrap();
        save(root, json!([pane()])).unwrap();
        let sealed = fs::read(root.join(SNAPSHOT)).unwrap();
        assert!(save_if_allowed(root, json!([]), false).is_err());
        assert!(load_snapshot(root).is_err());
        assert_eq!(fs::read(root.join(SNAPSHOT)).unwrap(), sealed);
        assert!(save(root, json!("no list")).is_err());
        assert_eq!(fs::read(root.join(SNAPSHOT)).unwrap(), sealed);
        assert!(load_snapshot(root).is_err());
        fs::create_dir(root.join("remote-boot.tmp")).unwrap();
        assert!(save(root, json!([pane()])).is_err());
        assert_eq!(fs::read(root.join(SNAPSHOT)).unwrap(), sealed);
        assert!(load_snapshot(root).is_err());
        fs::remove_dir(root.join("remote-boot.tmp")).unwrap();
        save(root, json!([pane(), pane()])).unwrap();
        assert!(load_snapshot(root).is_ok());
        let stored: Value = serde_json::from_slice(
            &remote::protect(fs::read(root.join(SNAPSHOT)).unwrap(), false).unwrap(),
        )
        .unwrap();
        assert_eq!(stored["binding"], binding(root).unwrap());
        assert_eq!(stored["skipped"], 1);
        fs::write(root.join("remote-control.bin"), "different-device").unwrap();
        assert_ne!(stored["binding"], binding(root).unwrap());
        save(root, json!([])).unwrap();
        assert!(!root.join(SNAPSHOT).exists());
    }

    #[test]
    fn resolves_only_direct_resumes_and_preserves_profile() {
        let d = tempfile::tempdir().unwrap();
        let cli = d.path().join("claude.exe");
        fs::write(&cli, "fake").unwrap();
        let config = Config {
            node: d.path().join("node.exe"),
            claude: Some(cli),
            codex: None,
        };
        let profile = accounts::AgentAccount {
            id: "primary".into(),
            name: "Primary".into(),
            agent_id: "claude-code".into(),
            config_dir: d.path().to_str().unwrap().into(),
        };
        let mut p: Saved = serde_json::from_value(pane()).unwrap();
        p.agent_id = "claude-code".into();
        p.account_id = Some("primary".into());
        p.launch_mode = Some("bypass".into());
        let inherited = terminal_env::EnvPlan::default();
        let plan = resolve(
            p,
            &config,
            &[profile],
            &inherited,
            d.path(),
            |_| unreachable!(),
            |binary| {
                assert_eq!(Some(binary), config.claude.as_deref());
                Some(d.path().join("usage"))
            },
        )
        .unwrap();
        assert_eq!(
            plan["env"]["CLAUDE_CODE_PLUGIN_DIRS"],
            json!(d.path().join("usage"))
        );
        assert_eq!(
            plan["args"],
            json!([
                "--resume",
                pane()["sessionId"],
                "--dangerously-skip-permissions"
            ])
        );
        assert_eq!(plan["env"]["CLAUDE_CONFIG_DIR"], json!(d.path()));
        assert_eq!(plan["profile"], json!(d.path()));
        // Like a desktop pane, not a bare service environment.
        assert_eq!(plan["env"]["TERM"], "xterm-256color");
        assert_eq!(plan["env"]["COLORTERM"], "truecolor");
        assert!(plan["env"]["PATH"].is_string());
        let mut p: Saved = serde_json::from_value(pane()).unwrap();
        p.agent_id = "claude-code".into();
        p.account_id = Some("gone".into());
        assert!(resolve(
            p,
            &config,
            &[],
            &inherited,
            d.path(),
            |_| unreachable!(),
            |_| None
        )
        .is_err());
    }

    #[test]
    fn boot_profile_matches_the_agent_and_never_falls_back_from_a_missing_profile() {
        let d = tempfile::tempdir().unwrap();
        let custom = d.path().join("custom");
        fs::create_dir(&custom).unwrap();
        let config = Config {
            node: d.path().join("node.exe"),
            codex: Some(d.path().join("codex.exe")),
            claude: Some(d.path().join("claude.exe")),
        };
        fs::write(config.codex.as_ref().unwrap(), "fake").unwrap();
        fs::write(config.claude.as_ref().unwrap(), "fake").unwrap();
        for (agent, key, secret) in [
            ("codex", "CODEX_HOME", "OPENAI_API_KEY"),
            ("claude-code", "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY"),
        ] {
            let mut env = terminal_env::EnvPlan::default();
            env.set(&key.to_lowercase(), d.path().to_str().unwrap());
            env.set(secret, "fake");
            let account = accounts::AgentAccount {
                id: "custom".into(),
                name: "Custom".into(),
                agent_id: agent.into(),
                config_dir: custom.to_str().unwrap().into(),
            };
            let plan = |id: Option<&str>, env: &terminal_env::EnvPlan| {
                let mut p: Saved = serde_json::from_value(pane()).unwrap();
                p.agent_id = agent.into();
                p.account_id = id.map(str::to_owned);
                resolve(
                    p,
                    &config,
                    std::slice::from_ref(&account),
                    env,
                    d.path(),
                    |_| Some(true),
                    |_| None,
                )
            };
            let default = plan(None, &env).unwrap();
            // Windows names are case-insensitive, the inherited spelling stays.
            assert_eq!(default["env"][key.to_lowercase()], json!(d.path()));
            assert_eq!(default["profile"], json!(d.path()));
            assert_eq!(default["meta"].get("accountId"), Some(&Value::Null));
            assert!(default["meta"]["claudeConfigDir"].is_null());
            assert_eq!(plan(Some("missing"), &env), Err("account missing"));
            env.set(key, d.path().join("missing").to_str().unwrap());
            let pending = plan(None, &env).unwrap();
            assert_eq!(pending["profile"], json!(d.path().join("missing")));
            let mut delayed: Saved = serde_json::from_value(pane()).unwrap();
            delayed.cwd = d.path().join("offline");
            delayed.agent_id = agent.into();
            let mixed = [
                default,
                resolve(
                    delayed,
                    &config,
                    &[],
                    &env,
                    d.path(),
                    |_| Some(true),
                    |_| None,
                )
                .unwrap(),
            ];
            assert_eq!(mixed[1]["cwd"], json!(d.path().join("offline")));
            let named = plan(Some("custom"), &env).unwrap();
            assert_eq!(named["env"][key], json!(custom));
            assert_eq!(named["meta"]["accountId"], "custom");
            assert_eq!(named["meta"]["claudeConfigDir"], json!(custom));
            assert_eq!(named["profile"], json!(custom));
            // A key in the environment would override the account's own login.
            assert!(named["env"].get(secret).is_none());
        }
    }

    #[test]
    fn boot_probes_the_configured_codex_and_only_uses_supported_isolation() {
        let d = tempfile::tempdir().unwrap();
        let cli = d.path().join("codex.exe");
        fs::write(&cli, "fake").unwrap();
        let config = Config {
            node: d.path().join("node.exe"),
            codex: Some(cli.clone()),
            claude: None,
        };
        let env = terminal_env::EnvPlan::default();
        for verdict in [Some(true), Some(false), None] {
            let p = serde_json::from_value(pane()).unwrap();
            let plan = resolve(
                p,
                &config,
                &[],
                &env,
                d.path(),
                |binary| {
                    assert_eq!(binary, cli.as_path());
                    verdict
                },
                |_| unreachable!("Codex has no usage mod"),
            )
            .unwrap();
            let expected = if verdict == Some(true) {
                json!([
                    "--no-daemon",
                    "resume",
                    pane()["sessionId"],
                    "-s",
                    "workspace-write",
                    "-a",
                    "on-request"
                ])
            } else {
                json!([
                    "resume",
                    pane()["sessionId"],
                    "-s",
                    "workspace-write",
                    "-a",
                    "on-request"
                ])
            };
            assert_eq!(plan["args"], expected);
            assert_eq!(plan["profile"], Value::Null);
        }
    }
    #[test]
    #[ignore = "requires SW_BOOT_TEST_NODE pointing at Node 24+"]
    fn isolated_supervisor_handshake_and_desktop_handoff() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let node = PathBuf::from(std::env::var_os("SW_BOOT_TEST_NODE").unwrap());
        let claude = dir.join("claude.exe");
        fs::write(&claude, "not executed").unwrap();
        fs::write(
            dir.join(CONFIG),
            json!({"node":node,"claude":claude}).to_string(),
        )
        .unwrap();
        let account_id = uuid::Uuid::new_v4().to_string();
        fs::write(
            dir.join("agent-accounts.json"),
            json!([{"id":account_id,"name":"Fixture","agentId":"claude-code","configDir":dir}])
                .to_string(),
        )
        .unwrap();
        let fake = json!({"id":"a".repeat(64),"token":"b".repeat(64),"secret":"c".repeat(64)});
        remote::credential(dir.to_owned(), Some(fake.to_string())).unwrap();
        let mut item = pane();
        item["agentId"] = json!("claude-code");
        item["accountId"] = json!(account_id);
        save(dir, json!([item])).unwrap();
        fs::write(dir.join(launch::HOST_EXE), "not executed").unwrap();
        fs::write(dir.join("swarmterm-boot.mjs"),r#"
            import {writeFileSync} from 'node:fs'
            let raw = ''
            process.stdin.on('data', chunk => {
                raw += chunk
                if(!raw.endsWith(String.fromCharCode(10))) return
                const data = JSON.parse(raw)
                if(data.device.secret !== 'c'.repeat(64) || data.panes[0].args[0] !== '--resume' ||
                    data.panes[0].profile !== data.dataDir || !data.hostDir.endsWith('-boot') || process.argv.length !== 2)
                    process.exit(2)
                writeFileSync('ready', 'ok')
                setInterval(() => console.log('alive'), 100).unref()
            })
            process.stdin.once('end',()=>setTimeout(()=>{
              writeFileSync('closed', 'ok')
              console.log('drained []')
            }, 300))
            setTimeout(()=>process.exit(3),30000).unref()
        "#).unwrap();
        let launch = || {
            let root = dir.to_owned();
            let t = std::thread::spawn(move || run(&root, &root, &root));
            for _ in 0..200 {
                if dir.join("ready").exists() || t.is_finished() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            assert!(dir.join("ready").exists());
            t
        };
        let pair = dir.join("remote-control.bin");
        let backup = dir.join("original.bin");
        for changed in [false, true] {
            let worker = launch();
            fs::rename(&pair, &backup).unwrap();
            if changed {
                fs::write(&pair, "changed").unwrap();
            } else {
                fs::create_dir(&pair).unwrap();
            }
            assert!(worker.join().unwrap().is_err());
            assert!(dir.join("closed").exists());
            if changed {
                fs::remove_file(&pair).unwrap();
            } else {
                fs::remove_dir(&pair).unwrap();
            }
            assert!(run(dir, dir, dir).is_err());
            fs::rename(&backup, &pair).unwrap();
            fs::remove_file(dir.join("closed")).unwrap();
            fs::remove_file(dir.join("ready")).unwrap();
        }
        let t = launch();
        let desktop = desktop(dir).unwrap().unwrap();
        assert!(dir.join("ready").exists());
        assert!(dir.join("closed").exists());
        assert!(!t.is_finished());
        assert_eq!(
            generations(&fs::read(dir.join(DRAIN)).unwrap())
                .unwrap()
                .len(),
            0
        );
        let ack = lease(dir, READY).unwrap().unwrap();
        retire_drain(dir).unwrap();
        std::thread::sleep(Duration::from_millis(250));
        fs::write(dir.join(QUIT), []).unwrap();
        drop(desktop);
        assert_eq!(t.join().unwrap(), Ok(End::Quit));
        drop(ack);
        fs::remove_file(dir.join("closed")).unwrap();
        fs::remove_file(dir.join("ready")).unwrap();
        let t = launch();
        fs::write(dir.join(STOP), []).unwrap();
        assert_eq!(t.join().unwrap(), Ok(End::Stopped));
        assert!(dir.join("closed").exists());
    }
}
