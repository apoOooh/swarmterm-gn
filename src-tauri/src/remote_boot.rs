//! Remote before sign-in, opt-in: the supervisor a Windows service starts with
//! the limited rights of the owner (`remote_boot/life.rs`). No WebView, tray,
//! new pairing or local listener. The interactive app announces itself before
//! host discovery, and the supervisor gives up its lease before the app can
//! open a second gateway connection.
//!
//! With nobody at the PC the phone is the only way in. So whatever is broken
//! here may reduce what the worker offers, never keep it from connecting.
mod check;
mod copy;
mod desktop;
mod life;
// The embedded setup script contains the Standard service contract.
// Exclude its bytes entirely from Corp, even when code is not optimized.
#[cfg(not(feature = "corp"))]
pub(crate) mod manage;

pub(crate) use copy::{follow, pairing, save_if_allowed};
pub use desktop::relaunch;
pub(crate) use desktop::{attend, pulse, report};

use crate::host_client::launch;
use crate::{accounts, policy, sessions, terminal_env};
use life::Life;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const CONFIG: &str = "remote-boot.json";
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

/// Whether the owner switched the feature on.
fn configured_now(dir: &Path) -> bool {
    matches!(dir.join(CONFIG).try_exists(), Ok(true))
}

/// Also true right after it was switched off, while a supervisor still ends.
pub(crate) fn configured(dir: &Path) -> io::Result<bool> {
    Ok(dir.join(CONFIG).try_exists()? || (dir.join(RUNNING).try_exists()? && claim(dir).is_err()))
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
        discover: impl FnOnce(&[(String, String)]) -> Result<Panes, &'static str>,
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
    if list.len() > MAX_PANES + MAX_FRESH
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
    discover: impl FnOnce(&[(String, String)]) -> Result<Panes, &'static str>,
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
    let running = discover(&reported)?;
    if running
        .iter()
        .any(|(id, spawn)| !valid_key(id) || !valid_key(spawn))
    {
        return Err("host-invalid".into());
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
    if accepted.is_some() && configured_now(dir) {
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

/// Where set-up found the programs. A path that is gone is looked for again.
#[derive(Deserialize, Default)]
struct Config {
    node: Option<PathBuf>,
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
/// Sessions the phone may start before sign-in (`remote/boot/fresh.mjs`).
const MAX_FRESH: usize = 16;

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

fn executable(path: &Path, name: &str) -> bool {
    path.is_absolute()
        && path.is_file()
        && path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case(name))
}
/// The configured program, else one of the same name in the PATH of this PC
/// and its owner: an update may have moved it, and nobody is there to repeat
/// the set-up.
fn program(configured: Option<&Path>, name: &str, path: &str) -> Option<PathBuf> {
    configured
        .filter(|file| executable(file, name))
        .map(Path::to_owned)
        .or_else(|| {
            std::env::split_paths(path)
                .map(|dir| dir.join(name))
                .find(|file| executable(file, name))
        })
}

/// Everything a launch is resolved from.
struct Launcher<'a> {
    codex: Option<PathBuf>,
    claude: Option<PathBuf>,
    profiles: &'a [accounts::AgentAccount],
    inherited: &'a terminal_env::EnvPlan,
    home: &'a Path,
    /// Whether this Codex knows `--no-daemon`.
    probe: &'a dyn Fn(&Path) -> Option<bool>,
    usage_mod: &'a dyn Fn(&Path) -> Option<PathBuf>,
}
struct Launch<'a> {
    shell: &'a Path,
    env: terminal_env::EnvPlan,
    /// The folder with the agent's own login and sessions, if one is named.
    profile: Option<String>,
    account: Option<&'a accounts::AgentAccount>,
    isolate: bool,
    mode: &'static [&'static str],
}
impl Launcher<'_> {
    fn launch(
        &self,
        agent: &str,
        account: Option<&str>,
        mode: Option<&str>,
    ) -> Result<Launch<'_>, Skip> {
        let codex = agent == "codex";
        let (shell, key) = if codex {
            (&self.codex, "CODEX_HOME")
        } else {
            (&self.claude, "CLAUDE_CONFIG_DIR")
        };
        let shell = shell.as_deref().ok_or("CLI not set up or missing")?;
        let mode = mode_args(agent, mode).ok_or("unknown launch mode")?;
        let account = match account {
            Some(id) => Some(
                self.profiles
                    .iter()
                    .find(|a| a.id == *id && a.agent_id == agent)
                    .ok_or("account missing")?,
            ),
            None => None,
        };
        // The same environment a desktop pane gets. The worker adds the
        // session secret and the MCP address, which exist only once it runs.
        let mut env = crate::pty::pane_environment(self.inherited.clone(), account);
        crate::pty::complete_environment(
            &mut env,
            Some(agent),
            account.map(|a| Path::new(&a.config_dir)),
            self.home,
        );
        // It reports to the address the worker adds, so it starts working
        // once the desktop answers there.
        if !codex {
            if let Some(folder) = (self.usage_mod)(shell) {
                crate::claude_mod::apply(&mut env, &folder);
            }
        }
        // Only this agent's profile pointer belongs to the launch identity: a
        // changed PATH must not disown a surviving session.
        let profile = env.get(key).map(str::to_owned);
        if profile
            .as_deref()
            .is_some_and(|d| !Path::new(d).is_absolute())
        {
            return Err("profile folder not absolute");
        }
        let isolate = codex && {
            let (isolate, warn) = crate::hook::codex::spawn_isolation((self.probe)(shell));
            if warn {
                eprintln!("[codex] boot isolation undecided, starting without --no-daemon");
            }
            isolate
        };
        Ok(Launch {
            shell,
            env,
            profile,
            account,
            isolate,
            mode,
        })
    }

    /// A saved session, resumed.
    fn resume(&self, p: Saved) -> Result<Value, Skip> {
        let launch = self.launch(
            &p.agent_id,
            p.account_id.as_deref(),
            p.launch_mode.as_deref(),
        )?;
        let mut args = Vec::new();
        if launch.isolate {
            args.push("--no-daemon");
        }
        args.push(if p.agent_id == "codex" {
            "resume"
        } else {
            "--resume"
        });
        args.push(&p.session_id);
        // Neither CLI restores the mode of a resumed session by itself.
        args.extend(launch.mode);
        Ok(json!({
            "workspaceId":p.workspace_id,"workspaceName":p.workspace_name,"name":p.name,
            "terminalId":p.terminal_id,"sessionId":p.session_id,"agentId":p.agent_id,
            "cwd":p.cwd,"shell":launch.shell,"args":args,"env":launch.env.into_map(),
            "profile":launch.profile,"cols":100,"rows":35,
            "meta":{"agentId":p.agent_id,"accountId":p.account_id,
                "claudeConfigDir":launch.account.map(|a| &a.config_dir),"worktreeMode":false}
        }))
    }

    /// Whether the folder holds a login. Without one the CLI still starts and
    /// asks for it, so this only decides which one is tried first.
    fn signed_in(&self, agent: &str, profile: Option<&str>) -> bool {
        let folder = if agent == "codex" {
            ".codex"
        } else {
            ".claude"
        };
        let dir = profile.map_or_else(|| self.home.join(folder), PathBuf::from);
        crate::account_status::credential_status(agent, &dir).state
            == crate::account_status::LoginState::Connected
    }

    /// Every new session the phone may start: each installed CLI with its
    /// default profile and each account, always in the agent's default mode.
    fn offers(&self, policy: &policy::AdminPolicy) -> Vec<Value> {
        let mut offers = Vec::new();
        for agent in ["claude-code", "codex"] {
            let accounts = self.profiles.iter().filter(|a| a.agent_id == agent);
            let accounts = accounts.map(|a| Some(a.id.as_str())).take(MAX_PROFILES);
            for account in std::iter::once(None).chain(accounts) {
                let Ok(launch) = self.launch(agent, account, None) else {
                    continue;
                };
                if policy.check_launch_line(&launch.mode.join(" ")).is_err() {
                    continue;
                }
                let mut args = launch.mode.to_vec();
                if launch.isolate {
                    args.insert(0, "--no-daemon");
                }
                offers.push(json!({
                    "agentId":agent,"accountId":account,
                    "label":launch.account.map(|a| &a.name),
                    "login":self.signed_in(agent, launch.profile.as_deref()),
                    "shell":launch.shell,"args":args,"env":launch.env.into_map(),
                    "profile":launch.profile,
                    "meta":{"agentId":agent,"accountId":account,
                        "claudeConfigDir":launch.account.map(|a| &a.config_dir),"worktreeMode":false}
                }));
            }
        }
        offers
    }
}
/// As many as the phone's dialog lists per agent.
const MAX_PROFILES: usize = 32;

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
    /// The service wants this process to end.
    Stopped,
    /// Switched off by its owner or an administrator. Not a failure.
    Off(String),
}

/// `active` tells a desktop that this worker's report is current. Drop it on
/// acceptance: held any longer, a desktop reopened right after closing would
/// wait for a report nobody writes.
fn wait_for_desktop(dir: &Path, life: &Life, active: Option<File>) -> Result<End, String> {
    // The desktop holds the connection, so the PC's own settings decide.
    life::keep_awake(false);
    let end = watch_desktop(dir, life, active);
    life::keep_awake(true);
    end
}
fn watch_desktop(dir: &Path, life: &Life, mut active: Option<File>) -> Result<End, String> {
    let mut accepted = false;
    loop {
        life.beat();
        if life.ending() {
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
    life: &Life,
) -> Result<Vec<u8>, String> {
    let end = Instant::now() + Duration::from_secs(60);
    loop {
        life.beat();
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

/// What this start of the worker works with. Read anew for every start, and
/// shared with the check, so both see the same.
struct Setup {
    policy: policy::AdminPolicy,
    environment: terminal_env::EnvPolicy,
    config: Config,
    /// PATH of this PC and its owner as of now.
    path: String,
    profiles: Vec<accounts::AgentAccount>,
    home: PathBuf,
    /// Reported to the phone and in STATUS.
    notes: Vec<&'static str>,
}
impl Setup {
    /// An error means that it is switched off, see `End::Off`.
    fn read(dir: &Path, roaming: &Path) -> Result<Self, String> {
        let policy = policy::load();
        policy.check(policy::Lock::RemoteControl)?;
        if !crate::host_client::settings::load(&roaming.join("terminal-host.json")).enabled {
            return Err("Host disabled".into());
        }
        let mut notes = Vec::new();
        let config = fs::read(dir.join(CONFIG)).map_err(|_| "Not set up")?;
        let config = serde_json::from_slice(&config).unwrap_or_else(|_| {
            notes.push("Set-up file damaged");
            Config::default()
        });
        let profiles = accounts::read(&roaming.join("agent-accounts.json")).unwrap_or_else(|_| {
            notes.push("Account list unreadable, default accounts only");
            Vec::new()
        });
        let environment = policy.apply_env(
            terminal_env::load_persisted(&roaming.join("env-policy.json")).unwrap_or_default(),
        );
        let path = crate::runtime_path::refreshed(&std::env::var("PATH").unwrap_or_default());
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("C:\\"));
        Ok(Self {
            policy,
            environment,
            config,
            path,
            profiles,
            home,
            notes,
        })
    }
    fn node(&self) -> Option<PathBuf> {
        program(self.config.node.as_deref(), "node.exe", &self.path)
    }

    /// `use_it` gets a launcher that asks each CLI at most once.
    fn launcher<T>(&self, dir: &Path, use_it: impl FnOnce(&Launcher) -> T) -> T {
        let inherited = self.environment.inherited();
        let isolation = std::cell::OnceCell::new();
        let usage_mod = std::cell::OnceCell::new();
        use_it(&Launcher {
            codex: program(self.config.codex.as_deref(), "codex.exe", &self.path),
            claude: program(self.config.claude.as_deref(), "claude.exe", &self.path),
            profiles: &self.profiles,
            inherited: &inherited,
            home: &self.home,
            probe: &|binary| {
                *isolation.get_or_init(|| {
                    crate::hook::codex::supported_for_binary(binary, &self.environment)
                })
            },
            usage_mod: &|binary| {
                usage_mod
                    .get_or_init(|| {
                        crate::claude_mod::wanted(
                            Some("claude-code"),
                            !self.policy.disable_mcp,
                            self.policy.is_locked(policy::Lock::AccountPool),
                            crate::hook::claude_version::version_of(binary, &self.environment),
                        )
                        .then(|| crate::claude_mod::install(&dir.join("claude-mod")).ok())
                        .flatten()
                    })
                    .clone()
            },
        })
    }

    /// The saved sessions this version may reopen, and why not the others.
    fn sessions(
        &self,
        launcher: &Launcher,
        copy: &mut copy::Copy,
        life: &Life,
    ) -> (Vec<Value>, Vec<Skip>) {
        let list = copy.panes.take();
        // An empty list may be missing altogether.
        let (rows, invalid) = if list.is_null() {
            Default::default()
        } else {
            checked(list).unwrap_or_else(|_| (Vec::new(), 1))
        };
        let mut skips: Vec<Skip> =
            vec!["duplicate, invalid or above the limit"; invalid + copy.skipped];
        let panes = rows
            .into_iter()
            .filter_map(|p| {
                life.beat();
                permitted(&p, &self.policy)
                    .and_then(|()| launcher.resume(p))
                    .map_err(|why| skips.push(why))
                    .ok()
            })
            .collect();
        (panes, skips)
    }
}

const DESKTOP_BUSY: &str = "Desktop sessions still running, saved sessions wait for them";
const HOSTS_UNCLEAR: &str = "Several earlier sessions still running, saved ones wait for them";

/// The terminal host to use, and why saved sessions have to wait.
///
/// A desktop that crashed or was quit with "Keep running" leaves its sessions
/// in its own host. Resuming them here would run them twice. A worker's host
/// of an earlier version is used further: it speaks the same protocol, and
/// its sessions stay reachable.
fn choose_host(
    own: launch::HostDir,
    running: io::Result<Vec<PathBuf>>,
) -> (launch::HostDir, Option<&'static str>) {
    let Ok(running) = running else {
        return (own, Some(DESKTOP_BUSY));
    };
    let (mut boot, desktop): (Vec<_>, Vec<_>) = running
        .into_iter()
        .partition(|dir| launch::is_boot_dir(dir));
    let started = |dir: &PathBuf| {
        fs::metadata(dir.join(launch::ENDPOINT_FILE))
            .and_then(|m| m.modified())
            .ok()
    };
    boot.sort_by_key(|dir| (*dir == own.data_dir, started(dir)));
    let wait = if !desktop.is_empty() {
        Some(DESKTOP_BUSY)
    } else if boot.len() > 1 {
        Some(HOSTS_UNCLEAR)
    } else {
        None
    };
    match boot.pop() {
        Some(dir) if dir != own.data_dir => (launch::HostDir::found(dir), wait),
        _ => (own, wait),
    }
}
/// Missing or unreadable installation files must not prevent the phone
/// from seeing the outage. Never hand the worker an unverified copy.
fn prepare_host(dir: &Path, bin: &Path) -> (Option<launch::HostDir>, Option<&'static str>) {
    const UNAVAILABLE: &str = "The terminal host could not be prepared";
    let Ok(own) = launch::locate_boot(dir, env!("CARGO_PKG_VERSION"), &bin.join(launch::HOST_EXE))
    else {
        return (None, Some(UNAVAILABLE));
    };
    let (host, waiting) = choose_host(own, launch::running(dir, Path::new("")));
    if launch::install(&host).is_err() {
        return (None, Some(UNAVAILABLE));
    }
    (Some(host), waiting)
}

/// How often a worker without the saved sessions looks whether it may have
/// them, in turns of the supervisor.
const RECHECK_TICKS: u32 = 60;

fn run(dir: &Path, roaming: &Path, bin: &Path, life: &Life) -> Result<End, String> {
    let Some(owner) = lease(dir, OWNER).map_err(|_| "Boot lease failed")? else {
        if matches!(lease(dir, INTENT), Ok(None)) {
            return wait_for_desktop(dir, life, None);
        }
        return Err("Boot lease busy".into());
    };
    if lease(dir, INTENT)
        .map_err(|_| "Desktop lease failed")?
        .is_none()
    {
        drop(owner);
        return wait_for_desktop(dir, life, None);
    }
    let setup = match Setup::read(dir, roaming) {
        Ok(setup) => setup,
        Err(why) => return Ok(End::Off(why)),
    };
    let node = setup.node().ok_or("Node.js not found")?;
    let mut copy = copy::read(dir)?;
    let (host, waiting) = prepare_host(dir, bin);
    let (panes, offers, mut notes) = setup.launcher(dir, |launcher| {
        life.beat();
        let offers = if host.is_some() {
            launcher.offers(&setup.policy)
        } else {
            Vec::new()
        };
        let (panes, skips) = if waiting.is_some() {
            Default::default()
        } else {
            setup.sessions(launcher, &mut copy, life)
        };
        let note = skipped_note(panes.len() + skips.len(), &skips);
        (panes, offers, vec![note])
    });
    life.beat();
    notes.extend(waiting.map(str::to_owned));
    notes.extend(setup.notes.iter().map(|note| (*note).to_owned()));
    notes.retain(|note| !note.is_empty());
    // A nonempty worker lease requires a fresh, successful drain. Publish
    // an invalid record first, while still holding the exclusive owner.
    fs::write(dir.join(DRAIN), []).map_err(|_| "Cannot reset handoff")?;
    let active = wait_lease(dir, ACTIVE, Duration::from_secs(1)).map_err(|_| "Worker busy")?;
    let (mut child, mut input, lines) = start_node(&setup.environment, &node, bin)?;
    let payload = json!({"device":copy.device,"dataDir":dir,"hostDir":host.as_ref().map(|h| &h.data_dir),
        "version":env!("CARGO_PKG_VERSION"),"mcp":!setup.policy.disable_mcp,
        "note":notes.join(". "),"panes":panes,"launches":offers,"home":setup.home});
    if writeln!(input, "{payload}").is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return Err("Worker pipe failed".into());
    }
    let mut pulse = Pulse::default();
    let mut turns = 0u32;
    loop {
        life.beat();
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
        turns = turns.wrapping_add(1);
        let recheck = turns.is_multiple_of(RECHECK_TICKS);
        // A restored binary can hash to a different directory. Ask the
        // supervisor to reload the entire snapshot via the normal drain.
        let reload = recheck && waiting.is_some() && {
            let (next, wait) = prepare_host(dir, bin);
            next.is_some() && (host.is_none() || wait.is_none())
        };
        let intent = lease(dir, INTENT).map(|probe| probe.is_none());
        // Switched off, or the pairing was removed. Only a certain answer
        // may cut the connection.
        let valid = ![CONFIG, copy::FILE]
            .iter()
            .any(|file| matches!(dir.join(file).try_exists(), Ok(false)));
        if matches!(intent, Ok(true)) || !valid || reload || life.ending() {
            // Closing stdin suspends Remote immediately. A clean worker
            // exit alone is insufficient: require its settled generations.
            drop(input);
            // Without one the empty record stays, and the desktop reads the
            // host's own list.
            let result = clean_drain(&mut child, lines, life).and_then(|list| {
                fs::write(dir.join(DRAIN), list).map_err(|_| "Cannot publish drain".to_owned())
            });
            if let Err(reason) = &result {
                status(dir, reason);
            }
            drop(owner);
            if life.ending() {
                return Ok(End::Stopped);
            }
            if matches!(intent, Ok(true)) || matches!(lease(dir, INTENT), Ok(None)) {
                return wait_for_desktop(dir, life, Some(active));
            }
            if reload {
                return Ok(End::Resume);
            }
            return Err("Switched off or no longer paired".into());
        }
        std::thread::sleep(TICK);
    }
}

type Lines = std::sync::mpsc::Receiver<Vec<u8>>;
/// The worker program with its input and what it prints.
fn start_node(
    environment: &terminal_env::EnvPolicy,
    node: &Path,
    bin: &Path,
) -> Result<(std::process::Child, std::process::ChildStdin, Lines), String> {
    let mut child = terminal_env::command_with(environment, node)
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
    let (Some(input), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        return Err("Worker pipe unavailable".into());
    };
    let (writer, lines) = std::sync::mpsc::channel();
    std::thread::spawn(move || read_lines(stdout, &writer));
    Ok((child, input, lines))
}

/// Folders of this Windows account: local data, roaming data, program.
fn folders() -> Option<(PathBuf, PathBuf, PathBuf)> {
    let bin = std::env::current_exe().ok()?.parent()?.to_owned();
    Some((
        dirs::data_local_dir()?.join(ID),
        dirs::config_dir()?.join(ID),
        bin,
    ))
}

/// `--remote-boot` and `--remote-boot-check`, started by the service.
pub fn main(checking: bool) -> i32 {
    if !life::supported() {
        return life::UNSUPPORTED;
    }
    let Some((dir, roaming, bin)) = folders().filter(|_| session_zero()) else {
        return life::FAILED;
    };
    let life = std::sync::Arc::new(Life::default());
    life.watch(io::stdin());
    if checking {
        return check::main(&dir, &roaming, &bin, &life);
    }
    if life::elevated() {
        status(&dir, "refused: started with administrator rights");
        return life::FAILED;
    }
    // Held by an earlier one that still hands over or hangs. It ends by
    // itself, and the service tries again.
    let Ok(running) = claim(&dir) else {
        return life::FAILED;
    };
    life::keep_awake(true);
    let code = supervise(&dir, &life, || run(&dir, &roaming, &bin, &life));
    drop(running);
    let _ = fs::remove_file(dir.join(RUNNING));
    code
}

/// A revoked pairing is asked again: a gateway started with the wrong
/// database must not lock the owner out until the next visit to the PC.
const ASK_AGAIN: u64 = 15 * 60;

/// Never gives up. Every attempt reads policy, set-up and pairing anew.
fn supervise(dir: &Path, life: &Life, mut attempt: impl FnMut() -> Result<End, String>) -> i32 {
    let mut seconds = 1;
    loop {
        let began = Instant::now();
        let ended = if life.ending() {
            Ok(End::Stopped)
        } else if quit_requested(dir) {
            Ok(End::Quit)
        } else {
            attempt()
        };
        if began.elapsed() >= Duration::from_secs(300) {
            seconds = 1;
        }
        match ended {
            Ok(End::Stopped) => {
                status(dir, "stopped");
                return life::FINISHED;
            }
            Ok(End::Quit) => {
                status(dir, "off until the next restart");
                return life::FINISHED;
            }
            Ok(End::Resume) => {
                seconds = 1;
                continue;
            }
            Ok(End::Revoked) => {
                status(dir, "revoked");
                // A desktop may pair again meanwhile.
                life.pause_unless(ASK_AGAIN, || matches!(lease(dir, INTENT), Ok(None)));
                continue;
            }
            Ok(End::Off(reason)) => {
                status(dir, &format!("off: {reason}"));
                // Nothing to stay awake for.
                life::keep_awake(false);
                life.pause_unless(30, || false);
                life::keep_awake(true);
                continue;
            }
            Err(reason) => status(dir, &format!("unavailable: {reason}")),
        }
        life.pause_unless(seconds, || false);
        seconds = (seconds * 2).min(30);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    pub(super) fn pane() -> Value {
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
        assert_eq!(
            expected_panes(dir, true, discover),
            Err("host-generation".into())
        );
        assert_eq!(expected_panes(dir, false, discover).unwrap(), both);
        // One of them ended while the desktop started.
        fs::write(
            dir.join(DRAIN),
            r#"[{"terminalId":"first","spawnId":"a"},{"terminalId":"ended","spawnId":"e"}]"#,
        )
        .unwrap();
        let left = |_: &[(String, String)]| Ok(first().unwrap());
        assert_eq!(expected_panes(dir, true, left).unwrap(), first());
        assert_eq!(expected_panes(dir, true, discover).unwrap(), both);
        retire_drain(dir).unwrap();
        assert_eq!(expected_panes(dir, false, discover).unwrap(), None);
    }

    #[test]
    fn a_desktop_without_a_worker_does_not_depend_on_host_discovery() {
        let dir = tempfile::tempdir().unwrap();
        for draining in [false, true] {
            let expected = expected_panes(dir.path(), draining, |_| Err("host-hidden"));
            assert_eq!(expected, Ok(None));
        }
        fs::write(dir.path().join(DRAIN), []).unwrap();
        assert_eq!(
            expected_panes(dir.path(), false, |_| Err("host-hidden")),
            Err("host-hidden".into())
        );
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
        let supervisor =
            std::thread::spawn(move || wait_for_desktop(&root, &Life::default(), Some(active)));
        // The report is only current until the desktop accepted it.
        let released = wait_lease(dir, ACTIVE, Duration::from_secs(5)).unwrap();
        drop(released);
        drop(first);
        let second = desktop(dir).unwrap().unwrap();
        let draining = lease(dir, ACTIVE).unwrap().is_none();
        assert_eq!(
            expected_panes(dir, draining, |_| Err("host-hidden")),
            Ok(None)
        );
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
            let supervisor =
                std::thread::spawn(move || wait_for_desktop(&root, &Life::default(), None));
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
        let failed = handoff.begin(dir, |leases| kept = leases, |_| Err("host-hidden"));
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
        let found = handoff.begin(dir, |_| unreachable!(), |_| Ok(pane.clone()));
        assert_eq!(found, Ok(Some(pane)));
        assert!(handoff.abandoned());
        // All of them ended meanwhile: still nothing was accepted.
        fs::write(dir.join(DRAIN), []).unwrap();
        let found = handoff.begin(dir, |_| unreachable!(), |_| Ok(Vec::new()));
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
        assert!(handoff
            .begin(dir, |l| kept = l, |_| Err("host-hidden"))
            .is_err());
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
        assert_eq!(
            handoff.begin(dir, |l| kept = l, |_| Err("host-hidden")),
            Ok(None)
        );
        assert!(!handoff.abandoned());
    }

    #[test]
    fn quit_counts_until_windows_restarts_also_for_a_supervisor_that_was_pausing() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        assert!(!quit_requested(dir));
        let mut attempts = 0;
        let code = supervise(dir, &Life::default(), || {
            attempts += 1;
            // As if the desktop had come, taken over and quit in the pause.
            fs::write(dir.join(QUIT), format!("{} 0", this_start().0)).unwrap();
            Err("Boot lease busy".into())
        });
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
        assert!(handoff
            .begin(dir, |l| kept = l, |_| Err("host-hidden"))
            .is_err());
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
        assert!(handoff
            .begin(dir, |l| kept = l, |_| Err("host-hidden"))
            .is_err());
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
    fn supervision_never_gives_up_and_ends_only_when_asked() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let read = || fs::read_to_string(dir.join(STATUS)).unwrap();
        let life = Life::default();
        let mut turn = 0;
        let code = supervise(dir, &life, || {
            turn += 1;
            match turn {
                1 => Err("Not paired".into()),
                2 => {
                    assert_eq!(read(), "unavailable: Not paired");
                    Ok(End::Resume)
                }
                3 => {
                    life.end();
                    Err("Worker stopped".into())
                }
                _ => unreachable!("the service wants it to end"),
            }
        });
        assert_eq!((code, turn), (life::FINISHED, 3));
        assert_eq!(read(), "stopped");
        // Quit on the desktop counts until Windows starts again.
        let code = supervise(dir, &Life::default(), || Ok(End::Quit));
        assert_eq!(code, life::FINISHED);
        assert_eq!(read(), "off until the next restart");
        // Revoked is asked again, at once if a desktop started meanwhile.
        let gui = lease(dir, INTENT).unwrap().unwrap();
        let mut turn = 0;
        supervise(dir, &Life::default(), || {
            turn += 1;
            Ok(if turn == 1 { End::Revoked } else { End::Quit })
        });
        assert_eq!(turn, 2);
        drop(gui);
    }

    #[test]
    fn boot_host_missing_or_unreadable_does_not_prevent_link_startup() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let source = dir.join(launch::HOST_EXE);
        let prepare = || prepare_host(dir, dir).0;
        assert!(prepare().is_none());
        fs::create_dir(&source).unwrap();
        assert!(prepare().is_none());
        fs::remove_dir(&source).unwrap();
        fs::write(&source, "stand-in").unwrap();
        assert_eq!(fs::read(prepare().unwrap().exe).unwrap(), b"stand-in");
    }

    #[test]
    fn boot_login_requires_readable_credentials_in_the_launch_profile() {
        let d = tempfile::tempdir().unwrap();
        let profile = d.path().to_str();
        let inherited = terminal_env::EnvPlan::default();
        let launcher = launcher(d.path(), &[], &inherited, d.path());
        let file = d.path().join(".credentials.json");
        for raw in [
            "",
            "broken",
            "{}",
            r#"{"claudeAiOauth":{"accessToken":"fake","expiresAt":1}}"#,
        ] {
            fs::write(&file, raw).unwrap();
            assert!(!launcher.signed_in("claude-code", profile));
        }
        fs::write(&file, r#"{"claudeAiOauth":{"refreshToken":"fixture"}}"#).unwrap();
        assert!(launcher.signed_in("claude-code", profile));
        assert!(!launcher.signed_in("claude-code", None));
        assert!(!launcher.signed_in("codex", profile));
    }

    #[test]
    fn saved_sessions_wait_while_another_host_may_hold_them() {
        let d = tempfile::tempdir().unwrap();
        let hosts = d.path().join(launch::HOSTS_DIR);
        let dir = |name: &str| {
            let dir = hosts.join(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join(launch::ENDPOINT_FILE), "").unwrap();
            dir
        };
        let (own, old, desktop) = (dir("2-b-boot"), dir("1-a-boot"), dir("1-a"));
        let choose = |running: Vec<&PathBuf>| {
            let (host, wait) = choose_host(
                launch::HostDir::found(own.clone()),
                Ok(running.into_iter().cloned().collect()),
            );
            (host.data_dir, wait)
        };
        assert_eq!(choose(vec![]), (own.clone(), None));
        assert_eq!(choose(vec![&own]), (own.clone(), None));
        // After an upgrade the sessions still live in the earlier host.
        assert_eq!(choose(vec![&old]), (old.clone(), None));
        assert_eq!(choose(vec![&desktop]), (own.clone(), Some(DESKTOP_BUSY)));
        assert_eq!(
            choose(vec![&desktop, &old]),
            (old.clone(), Some(DESKTOP_BUSY))
        );
        assert_eq!(choose(vec![&own, &old]), (own.clone(), Some(HOSTS_UNCLEAR)));
        let unknown = choose_host(
            launch::HostDir::found(own.clone()),
            Err(io::ErrorKind::Other.into()),
        );
        assert_eq!(unknown.1, Some(DESKTOP_BUSY));
    }

    #[test]
    fn a_moved_program_is_found_again_but_never_another_one() {
        let d = tempfile::tempdir().unwrap();
        let (a, b) = (d.path().join("a"), d.path().join("b"));
        for dir in [&a, &b] {
            fs::create_dir(dir).unwrap();
            fs::write(dir.join("node.exe"), "").unwrap();
        }
        fs::write(b.join("node.cmd"), "").unwrap();
        let path = std::env::join_paths([Path::new("relative"), &b]).unwrap();
        let path = path.to_str().unwrap();
        let find =
            |configured: Option<PathBuf>, path| program(configured.as_deref(), "node.exe", path);
        assert_eq!(
            find(Some(a.join("node.exe")), path),
            Some(a.join("node.exe"))
        );
        for gone in [
            None,
            Some(d.path().join("node.exe")),
            Some(b.join("node.cmd")),
        ] {
            assert_eq!(find(gone, path), Some(b.join("node.exe")));
        }
        assert_eq!(find(None, ""), None);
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
        // Switched off, but the supervisor has not ended yet.
        let task_alive = claim(dir.path()).unwrap();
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
        drop(task_alive);
        let gui = thread.join().unwrap();
        assert!(lease(dir.path(), "boot-owner.lock").unwrap().is_none());
        drop(gui);
        assert!(lease(dir.path(), "boot-owner.lock").unwrap().is_some());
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
        let supervisor =
            std::thread::spawn(move || wait_for_desktop(&root, &Life::default(), None));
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
        let supervisor =
            std::thread::spawn(move || wait_for_desktop(&root, &Life::default(), None));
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

    /// A launcher whose CLIs lie in `dir`.
    fn launcher<'a>(
        dir: &Path,
        profiles: &'a [accounts::AgentAccount],
        inherited: &'a terminal_env::EnvPlan,
        home: &'a Path,
    ) -> Launcher<'a> {
        let cli = |name: &str| {
            let file = dir.join(name);
            fs::write(&file, "fake").unwrap();
            Some(file)
        };
        Launcher {
            codex: cli("codex.exe"),
            claude: cli("claude.exe"),
            profiles,
            inherited,
            home,
            probe: &|_| Some(true),
            usage_mod: &|_| None,
        }
    }
    fn account(id: &str, agent: &str, dir: &Path) -> accounts::AgentAccount {
        accounts::AgentAccount {
            id: id.into(),
            name: id.into(),
            agent_id: agent.into(),
            config_dir: dir.to_str().unwrap().into(),
        }
    }

    #[test]
    fn resolves_only_direct_resumes_and_preserves_profile() {
        let d = tempfile::tempdir().unwrap();
        let profiles = [account("primary", "claude-code", d.path())];
        let inherited = terminal_env::EnvPlan::default();
        let cli = d.path().join("claude.exe");
        let usage = d.path().join("usage");
        let usage_mod = |binary: &Path| {
            assert_eq!(binary, cli);
            Some(usage.clone())
        };
        let launcher = Launcher {
            probe: &|_| unreachable!(),
            usage_mod: &usage_mod,
            ..launcher(d.path(), &profiles, &inherited, d.path())
        };
        let mut p: Saved = serde_json::from_value(pane()).unwrap();
        p.agent_id = "claude-code".into();
        p.account_id = Some("primary".into());
        p.launch_mode = Some("bypass".into());
        let plan = launcher.resume(p).unwrap();
        assert_eq!(plan["env"]["CLAUDE_CODE_PLUGIN_DIRS"], json!(usage));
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
        assert_eq!(launcher.resume(p), Err("account missing"));
    }

    #[test]
    fn the_phone_is_offered_every_cli_and_account_but_no_dangerous_mode() {
        let d = tempfile::tempdir().unwrap();
        let login = d.path().join("work");
        fs::create_dir(&login).unwrap();
        fs::write(login.join("auth.json"), r#"{"OPENAI_API_KEY":"fixture"}"#).unwrap();
        let profiles = [
            account("work", "codex", &login),
            account("home", "claude-code", d.path()),
        ];
        let inherited = terminal_env::EnvPlan::default();
        let mut launcher = launcher(d.path(), &profiles, &inherited, d.path());
        let offers = launcher.offers(&policy::AdminPolicy::default());
        let row = |o: &Value| {
            let text = |key: &str| o[key].as_str().unwrap_or("-").to_owned();
            (text("agentId"), text("accountId"), o["login"] == true)
        };
        let named =
            |agent: &str, account: &str, login| (agent.to_owned(), account.to_owned(), login);
        assert_eq!(
            offers.iter().map(row).collect::<Vec<_>>(),
            [
                named("claude-code", "-", false),
                named("claude-code", "home", false),
                named("codex", "-", false),
                named("codex", "work", true),
            ]
        );
        assert_eq!(offers[0]["args"], json!(["--permission-mode", "default"]));
        assert_eq!(
            offers[3]["args"],
            json!(["--no-daemon", "-s", "workspace-write", "-a", "on-request"])
        );
        assert_eq!(offers[3]["env"]["CODEX_HOME"], json!(login));
        assert_eq!(offers[3]["meta"]["claudeConfigDir"], json!(login));
        launcher.codex = None;
        assert_eq!(launcher.offers(&policy::AdminPolicy::default()).len(), 2);
    }

    #[test]
    fn boot_profile_matches_the_agent_and_never_falls_back_from_a_missing_profile() {
        let d = tempfile::tempdir().unwrap();
        let custom = d.path().join("custom");
        fs::create_dir(&custom).unwrap();
        for (agent, key, secret) in [
            ("codex", "CODEX_HOME", "OPENAI_API_KEY"),
            ("claude-code", "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY"),
        ] {
            let mut env = terminal_env::EnvPlan::default();
            env.set(&key.to_lowercase(), d.path().to_str().unwrap());
            env.set(secret, "fake");
            let profiles = [account("custom", agent, &custom)];
            let plan = |id: Option<&str>, env: &terminal_env::EnvPlan| {
                let mut p: Saved = serde_json::from_value(pane()).unwrap();
                p.agent_id = agent.into();
                p.account_id = id.map(str::to_owned);
                launcher(d.path(), &profiles, env, d.path()).resume(p)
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
            let delayed = launcher(d.path(), &[], &env, d.path())
                .resume(delayed)
                .unwrap();
            assert_eq!(delayed["cwd"], json!(d.path().join("offline")));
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
        let env = terminal_env::EnvPlan::default();
        for verdict in [Some(true), Some(false), None] {
            let probe = |binary: &Path| {
                assert_eq!(binary, cli);
                verdict
            };
            let launcher = Launcher {
                probe: &probe,
                usage_mod: &|_| unreachable!("Codex has no usage mod"),
                ..launcher(d.path(), &[], &env, d.path())
            };
            let plan = launcher
                .resume(serde_json::from_value(pane()).unwrap())
                .unwrap();
            let mut expected = json!([
                "resume",
                pane()["sessionId"],
                "-s",
                "workspace-write",
                "-a",
                "on-request"
            ]);
            if verdict == Some(true) {
                expected
                    .as_array_mut()
                    .unwrap()
                    .insert(0, json!("--no-daemon"));
            }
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
        crate::remote::credential(dir.to_owned(), Some(fake.to_string())).unwrap();
        let mut item = pane();
        item["agentId"] = json!("claude-code");
        item["accountId"] = json!(account_id);
        save_if_allowed(dir, json!([item]), true).unwrap();
        // The pairing of the desktop is not needed any more.
        fs::remove_file(dir.join("remote-control.bin")).unwrap();
        fs::write(dir.join(launch::HOST_EXE), "not executed").unwrap();
        fs::write(
            dir.join("swarmterm-boot.mjs"),
            r#"
            import {writeFileSync} from 'node:fs'
            let raw = ''
            process.stdin.on('data', chunk => {
                raw += chunk
                if(!raw.endsWith(String.fromCharCode(10))) return
                const data = JSON.parse(raw)
                const args = data.panes[0]?.args[0] ?? '--resume'
                if(data.device.secret !== 'c'.repeat(64) || args !== '--resume' ||
                    !data.launches.some(l => l.profile === data.dataDir) || !data.home ||
                    !data.hostDir.endsWith('-boot') || process.argv.length !== 2)
                    process.exit(2)
                writeFileSync('ready', String(data.panes.length))
                setInterval(() => console.log('alive'), 100).unref()
            })
            process.stdin.once('end',()=>setTimeout(()=>{
              writeFileSync('closed', 'ok')
              console.log('drained []')
            }, 300))
            setTimeout(()=>process.exit(3),30000).unref()
        "#,
        )
        .unwrap();
        let life = std::sync::Arc::new(Life::default());
        let launch = |sessions: &str| {
            for mark in ["closed", "ready"] {
                let _ = fs::remove_file(dir.join(mark));
            }
            let (root, life) = (dir.to_owned(), life.clone());
            let t = std::thread::spawn(move || run(&root, &root, &root, &life));
            for _ in 0..200 {
                if dir.join("ready").exists() || t.is_finished() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            assert_eq!(fs::read_to_string(dir.join("ready")).unwrap(), sessions);
            t
        };
        // Switched off, or the pairing removed.
        for name in [CONFIG, copy::FILE] {
            let worker = launch("1");
            let backup = dir.join("backup");
            fs::rename(dir.join(name), &backup).unwrap();
            assert!(worker.join().unwrap().is_err());
            assert!(dir.join("closed").exists());
            assert!(!matches!(run(dir, dir, dir, &life), Ok(End::Resume)));
            fs::rename(&backup, dir.join(name)).unwrap();
        }
        // A damaged list or account file costs the saved sessions, never the
        // connection.
        let accounts = dir.join("agent-accounts.json");
        let kept = fs::read(&accounts).unwrap();
        fs::write(&accounts, "damaged").unwrap();
        std::env::set_var("CLAUDE_CONFIG_DIR", dir);
        let t = launch("0");
        std::env::remove_var("CLAUDE_CONFIG_DIR");
        fs::write(&accounts, kept).unwrap();
        let gui = desktop(dir).unwrap().unwrap();
        drop(gui);
        assert!(t.join().unwrap().is_err());
        let t = launch("1");
        let desktop = desktop(dir).unwrap().unwrap();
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
        let t = launch("1");
        life.end();
        assert_eq!(t.join().unwrap(), Ok(End::Stopped));
        assert!(dir.join("closed").exists());
    }
}
