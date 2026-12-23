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

pub(crate) struct DesktopLease {
    _intent: File,
    _owner: File,
}

pub(crate) fn desktop(dir: &Path) -> io::Result<Option<DesktopLease>> {
    if !dir.join(CONFIG).exists() && !dir.join("boot-owner.lock").exists() {
        return Ok(None);
    }
    let intent = lease(dir, "boot-desktop.lock")?.ok_or(io::ErrorKind::AlreadyExists)?;
    let end = Instant::now() + Duration::from_secs(15);
    loop {
        if let Some(owner) = lease(dir, "boot-owner.lock")? {
            return Ok(Some(DesktopLease {
                _intent: intent,
                _owner: owner,
            }));
        }
        if Instant::now() >= end {
            return Err(io::ErrorKind::TimedOut.into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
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
pub(crate) fn save(dir: &Path, raw: Value) -> Result<(), String> {
    if !dir.join(CONFIG).is_file() {
        return Ok(());
    }
    let snapshot = dir.join(SNAPSHOT);
    if snapshot
        .try_exists()
        .map_err(|_| "Cannot inspect boot snapshot")?
    {
        fs::remove_file(&snapshot).map_err(|_| "Cannot invalidate boot snapshot")?;
    }
    if checked(raw.clone())?.is_empty() {
        return Ok(());
    }
    let data = json!({"binding": binding(dir)?, "panes": raw}).to_string();
    if data.len() > 512 * 1024 {
        return Err("Snapshot too large".into());
    }
    let tmp = dir.join("remote-boot.tmp");
    fs::write(&tmp, remote::protect(data.into_bytes(), true)?)
        .and_then(|_| fs::rename(tmp, snapshot))
        .map_err(|_| "Cannot save boot snapshot".into())
}

fn executable(path: &Path, name: &str) -> bool {
    path.is_absolute()
        && path.is_file()
        && path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case(name))
}
fn resolve(p: Saved, config: &Config, profiles: &[accounts::AgentAccount]) -> Option<Value> {
    let (shell, args) = if p.agent_id == "codex" {
        (
            config.codex.as_ref()?.as_path(),
            vec!["resume", p.session_id.as_str()],
        )
    } else {
        (
            config.claude.as_ref()?.as_path(),
            vec!["--resume", p.session_id.as_str()],
        )
    };
    if !executable(
        shell,
        if p.agent_id == "codex" {
            "codex.exe"
        } else {
            "claude.exe"
        },
    ) || !p.cwd.is_dir()
    {
        return None;
    }
    let mut env = terminal_env::EnvPlan::default();
    let mut profile = None;
    if let Some(id) = &p.account_id {
        let account = profiles
            .iter()
            .find(|a| a.id == *id && a.agent_id == p.agent_id)?;
        if !Path::new(&account.config_dir).is_dir() {
            return None;
        }
        accounts::apply_environment(&mut env, account);
        profile = Some(&account.config_dir);
    }
    Some(json!({
        "workspaceId":p.workspace_id,"workspaceName":p.workspace_name,"name":p.name,
        "terminalId":p.terminal_id,"sessionId":p.session_id,"agentId":p.agent_id,
        "cwd":p.cwd,"shell":shell,"args":args,"env":env.into_map(),"cols":100,"rows":35,
        "meta":{"agentId":p.agent_id,"claudeConfigDir":profile,"worktreeMode":false}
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
    let Some(owner) = lease(dir, "boot-owner.lock").map_err(|_| "Boot lease failed")? else {
        return Ok(());
    };
    if lease(dir, "boot-desktop.lock")
        .map_err(|_| "Desktop lease failed")?
        .is_none()
    {
        return Ok(());
    }
    let linked = binding(dir)?;
    let snapshot = fs::read(dir.join(SNAPSHOT)).map_err(|_| "No snapshot")?;
    let mut saved: Value = serde_json::from_slice(&remote::protect(snapshot, false)?)
        .map_err(|_| "Invalid snapshot")?;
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
    let panes: Vec<_> = checked(saved["panes"].take())?
        .into_iter()
        .filter_map(|p| resolve(p, &config, &profiles))
        .collect();
    if panes.is_empty() {
        return Err("No eligible sessions".into());
    }
    let environment = policy.apply_env(
        terminal_env::load_persisted(&roaming.join("env-policy.json")).unwrap_or_default(),
    );
    let mut child = terminal_env::command_with(&environment, &config.node)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_TLS_REJECT_UNAUTHORIZED")
        .current_dir(bin)
        .arg(bin.join("swarmterm-boot.mjs"))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Worker failed")?;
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
        if !matches!(lease(dir, "boot-desktop.lock"), Ok(Some(_)))
            || !config_file.exists()
            || binding(dir).as_ref() != Ok(&linked)
        {
            drop(input);
            for _ in 0..50 {
                if child.try_wait().ok().flatten().is_some() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
            status(dir, "stopped");
            // Do not tear down the task job while a desktop is adopting
            // the hosted PTYs. Release ownership first, then wait without
            // a pipe or network client. Never retake the desktop's link.
            drop(owner);
            while config_file.exists() && matches!(lease(dir, "boot-desktop.lock"), Ok(None)) {
                std::thread::sleep(Duration::from_secs(2));
            }
            return Ok(());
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
    match run(&dir, &roaming.join(ID), bin) {
        Ok(()) => 0,
        Err(_) => {
            status(&dir, "unavailable");
            1
        }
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
    fn snapshots_require_opt_in_and_expire_on_pairing_change() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        save(root, json!([pane()])).unwrap();
        assert!(!root.join(SNAPSHOT).exists());
        fs::write(root.join(CONFIG), "{}").unwrap();
        fs::write(root.join("remote-control.bin"), "fake-device").unwrap();
        save(root, json!([pane()])).unwrap();
        let sealed = fs::read(root.join(SNAPSHOT)).unwrap();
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
        let plan = resolve(p, &config, &[profile]).unwrap();
        assert_eq!(plan["args"], json!(["--resume", pane()["sessionId"]]));
        assert_eq!(plan["env"]["CLAUDE_CONFIG_DIR"], json!(d.path()));
        let mut p: Saved = serde_json::from_value(pane()).unwrap();
        p.agent_id = "claude-code".into();
        p.account_id = Some("gone".into());
        assert!(resolve(p, &config, &[]).is_none());
    }
    #[test]
    #[ignore = "requires SW_BOOT_TEST_NODE pointing at Node 24+"]
    fn isolated_supervisor_handshake_and_desktop_handoff() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let node = PathBuf::from(std::env::var_os("SW_BOOT_TEST_NODE").unwrap());
        let codex = dir.join("codex.exe");
        fs::write(&codex, "not executed").unwrap();
        fs::write(
            dir.join(CONFIG),
            json!({"node":node,"codex":codex}).to_string(),
        )
        .unwrap();
        let fake = json!({"id":"a".repeat(64),"token":"b".repeat(64),"secret":"c".repeat(64)});
        remote::credential(dir.to_owned(), Some(fake.to_string())).unwrap();
        save(dir, json!([pane()])).unwrap();
        fs::write(dir.join("swarmterm-boot.mjs"),r#"
            import {writeFileSync} from 'node:fs'
            let raw = ''
            process.stdin.on('data', chunk => {
                raw += chunk
                if(!raw.endsWith(String.fromCharCode(10))) return
                const data = JSON.parse(raw)
                if(data.device.secret !== 'c'.repeat(64) || data.panes[0].args[0] !== 'resume' || process.argv.length !== 2)
                    process.exit(2)
                writeFileSync('ready', 'ok')
            })
            process.stdin.once('end',()=>writeFileSync('closed', 'ok'))
            setTimeout(()=>process.exit(3),30000).unref()
        "#).unwrap();
        let root = dir.to_owned();
        let t = std::thread::spawn(move || run(&root, &root, &root));
        for _ in 0..200 {
            if dir.join("ready").exists() || t.is_finished() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let desktop = desktop(dir).unwrap().unwrap();
        assert!(dir.join("ready").exists());
        assert!(dir.join("closed").exists());
        assert!(!t.is_finished());
        drop(desktop);
        t.join().unwrap().unwrap();
    }
}
