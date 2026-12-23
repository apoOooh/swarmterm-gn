//! An opt-in per-user boot task. No WebView, tray, new pairing or local listener.
//! The interactive app announces itself before host discovery. The task yields
//! its worker lease before the app can start a second gateway connection.
use crate::{accounts, policy, remote, sessions, terminal_env};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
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

pub(crate) fn configured(dir: &Path) -> io::Result<bool> {
    Ok(dir.join(CONFIG).try_exists()?
        || (dir.join(OWNER).try_exists()? && lease(dir, OWNER)?.is_none()))
}

#[derive(Default)]
pub(crate) struct Handoff(std::sync::Mutex<bool>);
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

fn expected_panes(
    dir: &Path,
    draining: bool,
    discover: impl FnOnce(&[(String, String)]) -> Option<Vec<(String, String)>>,
) -> Result<Option<Vec<(String, String)>>, String> {
    let mut expected = if draining {
        generations(&fs::read(dir.join(DRAIN)).map_err(|_| "Worker did not drain")?)?
    } else {
        Vec::new()
    };
    let discovered = discover(&expected).ok_or("Terminal host discovery failed")?;
    if !draining
        && !dir
            .join(DRAIN)
            .try_exists()
            .map_err(|_| "Worker state unavailable")?
    {
        return Ok(None);
    }
    for pair in discovered {
        if !valid_key(&pair.0) || !valid_key(&pair.1) {
            return Err("Invalid discovered generation".into());
        }
        if !expected.contains(&pair) {
            expected.push(pair);
        }
    }
    Ok((draining || !expected.is_empty()).then_some(expected))
}

struct Accepted {
    _ack: File,
}

// The WebView's entry point calls this only after all imports succeed. Until
// then even a stalled WebView cannot disturb a running worker. A failed
// mount exits without accepting the handoff so the supervisor retries.
pub(crate) fn ready(
    app: &tauri::AppHandle,
    complete: bool,
) -> Result<Option<Vec<(String, String)>>, String> {
    use tauri::Manager;
    let handoff = app.try_state::<Handoff>().ok_or("Unexpected takeover")?;
    let mut started = handoff.0.lock().map_err(|_| "Startup failed")?;
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "No local profile")?;
    if app.try_state::<Accepted>().is_some() {
        return Ok(None);
    }
    if complete {
        if !*started {
            return Err("Desktop not ready".into());
        }
        let ack = wait_lease(&dir, READY, Duration::from_secs(3)).map_err(|_| "Ack failed")?;
        retire_drain(&dir)?;
        app.manage(Accepted { _ack: ack });
        return Ok(None);
    }
    if *started {
        return Err("Takeover already pending".into());
    }
    let watch = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(110));
        if watch.try_state::<Accepted>().is_none() {
            std::process::exit(1);
        }
    });
    let acquired = desktop(&dir)
        .map_err(|_| "Desktop lease unavailable")?
        .ok_or("Startup state changed")?;
    app.manage(acquired);
    let draining = lease(&dir, ACTIVE)
        .map_err(|_| "Worker state unavailable")?
        .is_none();
    crate::start_host_services(app);
    let hub = app.state::<crate::host_client::HostHub>();
    let expected = expected_panes(&dir, draining, |expected| hub.adopted_worker_panes(expected))?;
    *started = true;
    Ok(expected)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    node: PathBuf,
    codex: Option<PathBuf>,
    claude: Option<PathBuf>,
}

#[derive(Deserialize)]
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
fn checked(raw: Value) -> Result<Vec<Saved>, String> {
    let panes: Vec<Saved> = serde_json::from_value(raw).map_err(|_| "Invalid saved panes")?;
    let mut ids = std::collections::HashSet::new();
    let mut sessions = std::collections::HashSet::new();
    if panes.len() > 64
        || !panes.iter().all(|p| {
            valid(p) && ids.insert(&p.terminal_id) && sessions.insert((&p.agent_id, &p.session_id))
        })
    {
        return Err("Invalid or duplicate boot panes".into());
    }
    Ok(panes)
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
    if checked(raw.clone())?.is_empty() {
        match fs::remove_file(&snapshot) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(_) => return Err("Cannot clear boot snapshot".into()),
        }
    } else {
        let data = json!({"binding": binding(dir)?, "panes": raw}).to_string();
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
    probe: impl FnOnce(&Path) -> Option<bool>,
) -> Option<Value> {
    let (shell, name, key) = if p.agent_id == "codex" {
        (config.codex.as_deref()?, "codex.exe", "CODEX_HOME")
    } else {
        (config.claude.as_deref()?, "claude.exe", "CLAUDE_CONFIG_DIR")
    };
    if !executable(shell, name) || !p.cwd.is_absolute() {
        return None;
    }
    let account = match &p.account_id {
        Some(id) => Some(
            profiles
                .iter()
                .find(|a| a.id == *id && a.agent_id == p.agent_id)?,
        ),
        None => None,
    };
    let profile = account.map(|a| &a.config_dir);
    // Keep only this agent's resolved pointer in the launch identity. The
    // worker filters its inherited CLI variables before applying this map.
    let mut env = terminal_env::EnvPlan::default();
    if let Some(dir) = inherited.get(key) {
        env.set(key, dir);
    }
    let env = crate::pty::pane_environment(env, account);
    if let Some(dir) = env.get(key) {
        if !Path::new(dir).is_absolute() {
            return None;
        }
    }
    let args = if p.agent_id == "codex" {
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
    Some(json!({
        "workspaceId":p.workspace_id,"workspaceName":p.workspace_name,"name":p.name,
        "terminalId":p.terminal_id,"sessionId":p.session_id,"agentId":p.agent_id,
        "cwd":p.cwd,"shell":shell,"args":args,"env":env.into_map(),"cols":100,"rows":35,
        "meta":{"agentId":p.agent_id,"accountId":p.account_id,"claudeConfigDir":profile,"worktreeMode":false}
    }))
}

fn status(dir: &Path, state: &str) {
    // Deliberately omit gateway data, workspace names, command lines and credentials.
    let _ = fs::write(dir.join("remote-boot.status"), state);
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

fn wait_for_desktop(dir: &Path) -> Result<(), String> {
    let mut accepted = false;
    loop {
        // The desktop takes READY before removing DRAIN. A stalled or
        // failed removal must still roll back on watchdog termination.
        if matches!(dir.join(DRAIN).try_exists(), Ok(false))
            && matches!(lease(dir, READY), Ok(None))
        {
            accepted = true;
        }
        if matches!(lease(dir, INTENT), Ok(Some(_))) {
            return if accepted {
                Ok(())
            } else {
                Err("Desktop startup abandoned".into())
            };
        }
        // Keep the task job alive until the desktop releases its lease.
        std::thread::sleep(Duration::from_millis(if accepted { 2000 } else { 100 }));
    }
}

fn clean_drain(
    child: &mut std::process::Child,
    reader: std::sync::mpsc::Receiver<Vec<u8>>,
) -> Result<Vec<u8>, String> {
    let end = Instant::now() + Duration::from_secs(60);
    loop {
        if let Ok(Some(exit)) = child.try_wait() {
            if !exit.success() {
                return Err("Worker drain failed".into());
            }
            let raw = reader
                .recv_timeout(Duration::from_secs(2))
                .map_err(|_| "Missing drain")?;
            let reply = raw.strip_prefix(b"drained ").ok_or("Malformed drain")?;
            generations(reply)?;
            return Ok(reply.to_vec());
        }
        if Instant::now() >= end {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Worker drain timed out".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn run(dir: &Path, roaming: &Path, bin: &Path) -> Result<(), String> {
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
            return wait_for_desktop(dir);
        }
        return Err("Boot lease busy".into());
    };
    if lease(dir, INTENT)
        .map_err(|_| "Desktop lease failed")?
        .is_none()
    {
        drop(owner);
        return wait_for_desktop(dir);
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
    let panes: Vec<_> = checked(saved["panes"].take())?
        .into_iter()
        .filter_map(|p| {
            resolve(p, &config, &profiles, &inherited, |binary| {
                *isolation
                    .get_or_init(|| crate::hook::codex::supported_for_binary(binary, &environment))
            })
        })
        .collect();
    if panes.is_empty() {
        return Err("No eligible sessions".into());
    }
    // A nonempty worker lease requires a fresh, successful drain. Publish
    // an invalid record first, while still holding the exclusive owner.
    fs::write(dir.join(DRAIN), []).map_err(|_| "Cannot reset handoff")?;
    let _active = wait_lease(dir, ACTIVE, Duration::from_secs(1)).map_err(|_| "Worker busy")?;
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
    let (writer, reader) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        use std::io::Read;
        let mut bytes = Vec::new();
        if stdout.take(32769).read_to_end(&mut bytes).is_ok() && bytes.len() <= 32768 {
            let _ = writer.send(bytes);
        }
    });
    let payload = json!({"device":device,"dataDir":dir,"hostExe":bin.join("swarmterm-host.exe"),
        "version":env!("CARGO_PKG_VERSION"),"panes":panes});
    let mut input = child.stdin.take().ok_or("Worker pipe unavailable")?;
    if writeln!(input, "{payload}").is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return Err("Worker pipe failed".into());
    }
    loop {
        if let Some(exit) = child.try_wait().map_err(|_| "Worker wait failed")? {
            return if exit.success() {
                Ok(())
            } else {
                Err("Worker stopped".into())
            };
        }
        let intent = lease(dir, INTENT).map(|probe| probe.is_none());
        let valid = matches!(config_file.try_exists(), Ok(true))
            && matches!(dir.join(PENDING).try_exists(), Ok(false))
            && matches!(dir.join(SNAPSHOT).try_exists(), Ok(true))
            && binding(dir).as_ref() == Ok(&linked);
        if !matches!(intent, Ok(false)) || !valid {
            // Closing stdin suspends Remote immediately. A clean worker
            // exit alone is insufficient: require its settled generations.
            drop(input);
            let result = clean_drain(&mut child, reader).and_then(|list| {
                fs::write(dir.join(DRAIN), list).map_err(|_| "Cannot publish drain".to_owned())
            });
            drop(owner);
            if matches!(intent, Ok(true)) || matches!(lease(dir, INTENT), Ok(None)) {
                let ready = wait_for_desktop(dir);
                return result.and(ready);
            }
            return Err("Worker authorization or lease changed".into());
        }
        std::thread::sleep(Duration::from_millis(500));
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
    // A missing user drive, DPAPI profile or startup manifest may be
    // transient. Every attempt rechecks policy, pairing and snapshot.
    let mut seconds = 1;
    let mut missing = 0;
    loop {
        if run(&dir, &roaming.join(ID), bin).is_ok() {
            return 0;
        }
        status(&dir, "unavailable");
        missing = if matches!(dir.join(CONFIG).try_exists(), Ok(false)) {
            missing + 1
        } else {
            0
        };
        if missing >= 10 {
            return 1;
        }
        std::thread::sleep(Duration::from_secs(seconds));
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
        assert!(checked(json!([pane()])).is_ok());
        assert!(checked(json!([pane(), pane()])).is_err());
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
            assert!(checked(json!([item])).is_err());
        }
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
        let discover = |expected: &[(String, String)]| discovery.verified(true, panes.list(), expected);
        let both = Some(vec![
            ("first".to_string(), "a".to_string()),
            ("second".to_string(), "b".to_string()),
        ]);
        // An unexpected worker exit releases ACTIVE and leaves an invalid
        // drain. The desktop can still prove ownership via the host ledger.
        fs::write(dir.join(DRAIN), []).unwrap();
        assert_eq!(expected_panes(dir, false, discover).unwrap(), both);
        assert!(expected_panes(dir, true, discover).is_err());
        fs::write(dir.join(DRAIN), "[]").unwrap();
        assert_eq!(expected_panes(dir, true, discover).unwrap(), both);
        fs::write(dir.join(DRAIN), r#"[{"terminalId":"first","spawnId":"a"}]"#).unwrap();
        assert_eq!(expected_panes(dir, true, discover).unwrap(), both);
        fs::write(dir.join(DRAIN), r#"[{"terminalId":"first","spawnId":"z"}]"#).unwrap();
        assert!(expected_panes(dir, true, discover).is_err());
        assert_eq!(expected_panes(dir, false, discover).unwrap(), both);
        retire_drain(dir).unwrap();
        assert_eq!(expected_panes(dir, false, discover).unwrap(), None);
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
        let bytes = json!({"binding": binding(root).unwrap(), "panes":[row]})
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
        let supervisor = std::thread::spawn(move || wait_for_desktop(&root));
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
        let supervisor = std::thread::spawn(move || wait_for_desktop(&root));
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
        assert!(save(root, json!([pane(), pane()])).is_err());
        assert_eq!(fs::read(root.join(SNAPSHOT)).unwrap(), sealed);
        assert!(load_snapshot(root).is_err());
        fs::create_dir(root.join("remote-boot.tmp")).unwrap();
        assert!(save(root, json!([pane()])).is_err());
        assert_eq!(fs::read(root.join(SNAPSHOT)).unwrap(), sealed);
        assert!(load_snapshot(root).is_err());
        fs::remove_dir(root.join("remote-boot.tmp")).unwrap();
        save(root, json!([pane()])).unwrap();
        assert!(load_snapshot(root).is_ok());
        let stored: Value =
            serde_json::from_slice(&remote::protect(sealed, false).unwrap()).unwrap();
        assert_eq!(stored["binding"], binding(root).unwrap());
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
        let inherited = terminal_env::EnvPlan::default();
        let plan = resolve(p, &config, &[profile], &inherited, |_| unreachable!()).unwrap();
        assert_eq!(plan["args"], json!(["--resume", pane()["sessionId"]]));
        assert_eq!(plan["env"]["CLAUDE_CONFIG_DIR"], json!(d.path()));
        let mut p: Saved = serde_json::from_value(pane()).unwrap();
        p.agent_id = "claude-code".into();
        p.account_id = Some("gone".into());
        assert!(resolve(p, &config, &[], &inherited, |_| unreachable!()).is_none());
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
        for (agent, key) in [
            ("codex", "CODEX_HOME"),
            ("claude-code", "CLAUDE_CONFIG_DIR"),
        ] {
            let mut env = terminal_env::EnvPlan::default();
            env.set(&key.to_lowercase(), d.path().to_str().unwrap());
            env.set("OPENAI_API_KEY", "fake");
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
                resolve(p, &config, std::slice::from_ref(&account), env, |_| {
                    Some(true)
                })
            };
            let default = plan(None, &env).unwrap();
            assert_eq!(default["env"][key], json!(d.path()));
            assert_eq!(default["env"].as_object().unwrap().len(), 1);
            assert_eq!(default["meta"].get("accountId"), Some(&Value::Null));
            assert!(default["meta"]["claudeConfigDir"].is_null());
            assert!(plan(Some("missing"), &env).is_none());
            env.set(key, d.path().join("missing").to_str().unwrap());
            let pending = plan(None, &env).unwrap();
            assert_eq!(pending["env"][key], json!(d.path().join("missing")));
            let mut delayed: Saved = serde_json::from_value(pane()).unwrap();
            delayed.cwd = d.path().join("offline");
            delayed.agent_id = agent.into();
            let mixed = [
                default,
                resolve(delayed, &config, &[], &env, |_| Some(true)).unwrap(),
            ];
            assert_eq!(mixed[1]["cwd"], json!(d.path().join("offline")));
            let named = plan(Some("custom"), &env).unwrap();
            assert_eq!(named["env"][key], json!(custom));
            assert_eq!(named["meta"]["accountId"], "custom");
            assert_eq!(named["meta"]["claudeConfigDir"], json!(custom));
            assert_eq!(named["env"].as_object().unwrap().len(), 1);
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
            let plan = resolve(p, &config, &[], &env, |binary| {
                assert_eq!(binary, cli.as_path());
                verdict
            })
            .unwrap();
            let expected = if verdict == Some(true) {
                json!(["--no-daemon", "resume", pane()["sessionId"]])
            } else {
                json!(["resume", pane()["sessionId"]])
            };
            assert_eq!(plan["args"], expected);
            assert_eq!(plan["env"], json!({}));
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
        fs::write(dir.join("swarmterm-boot.mjs"),r#"
            import {writeFileSync} from 'node:fs'
            let raw = ''
            process.stdin.on('data', chunk => {
                raw += chunk
                if(!raw.endsWith(String.fromCharCode(10))) return
                const data = JSON.parse(raw)
                if(data.device.secret !== 'c'.repeat(64) || data.panes[0].args[0] !== '--resume' ||
                    data.panes[0].env.CLAUDE_CONFIG_DIR !== data.dataDir || process.argv.length !== 2)
                    process.exit(2)
                writeFileSync('ready', 'ok')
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
        drop(desktop);
        t.join().unwrap().unwrap();
        drop(ack);
    }
}
