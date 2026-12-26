//! Codex session capture. User hooks remain additive and require Codex's
//! normal `/hooks` trust flow; never write trust records or bypass trust.
use super::install::{merge_events, merge_events_timed, HooksWrite};
use std::{
    fs,
    io::Read,
    path::Path,
    process::Stdio,
    sync::{Condvar, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use toml_edit::{value, ArrayOfTables, DocumentMut, Item, Table};

/// Session capture plus (SWA-71) the turn edges. Codex ignores event names it
/// does not know, so an older CLI simply never fires `Interrupt`. New events
/// need one `/hooks` review by the user; existing trust is untouched.
pub const EVENTS: [&str; 4] = ["SessionStart", "UserPromptSubmit", "Stop", "Interrupt"];

/// Codex clamps the `Interrupt` hook to 3 s and warns on every start when
/// asked for more.
fn timeout_for(event: &str) -> u64 {
    if event == "Interrupt" {
        3
    } else {
        5
    }
}

/// Probe cache. A definite answer is kept for the process; a timed-out probe
/// (cold disk, AV scan) is retried, but no more often than `RETRY_AFTER`.
#[derive(Clone, Copy, Debug, PartialEq)]
enum ProbeState<T> {
    Unknown,
    Probing,
    Known(T),
    TimedOut(Instant),
}

const RETRY_AFTER: Duration = Duration::from_secs(60);

/// How long a caller waits for a probe another thread is running (the probe
/// itself gives up after 3 s).
const PROBE_WAIT: Duration = Duration::from_millis(3_500);

/// `codex --help` deadline for the cached, UI-facing checks.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// A Codex pane spawn (SWA-102) runs on a blocking worker and must not start
/// without `--no-daemon` just because the machine is busy: it probes with a
/// longer deadline, waits as long for a running probe, and ignores the
/// `RETRY_AFTER` throttle (that throttle exists for Settings/agent listing,
/// not for a pane that would otherwise die at the shared daemon socket).
const SPAWN_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
/// Note: a spawn that waited out `SPAWN_WAIT` for another caller's probe and
/// then found it timed out probes once more itself, so the worst case is
/// about `SPAWN_WAIT + SPAWN_PROBE_TIMEOUT` (only on a machine where
/// `codex --help` hangs; the pane then starts unisolated and warns).
const SPAWN_WAIT: Duration = Duration::from_millis(10_500);

/// What `codex --help` advertises (SWA-105). The two flags are separate
/// features: `--no-daemon` keeps a pane off the shared daemon socket and is
/// all a spawn needs, while hook install also needs
/// `--dangerously-bypass-hook-trust`. One shared gate used to start a Codex
/// that knew only `--no-daemon` without isolation.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Caps {
    no_daemon: bool,
    hook_trust: bool,
}

impl Caps {
    /// Hook install and Settings' "session hooks" need both flags.
    fn hooks(self) -> bool {
        self.no_daemon && self.hook_trust
    }

    /// A pane spawn needs only `--no-daemon`.
    fn spawn(self) -> bool {
        self.no_daemon
    }
}

static STATE: Mutex<ProbeState<Caps>> = Mutex::new(ProbeState::Unknown);
static DONE: Condvar = Condvar::new();

/// Whether the installed Codex supports hook isolation. Warmed off-thread at
/// startup (`setup::boot`), so pane spawns normally hit the cache. The lock is never
/// held across the probe: a caller arriving while another probe runs waits up
/// to `PROBE_WAIT` for its answer (then `false`); within `RETRY_AFTER` of a
/// timeout it gets `false` without probing again.
pub fn supported() -> bool {
    probe_supported().unwrap_or(false)
}

/// `supported`, but `None` while undecided (probe timed out or still running
/// after `PROBE_WAIT`): Settings must not tell the user to update a Codex
/// that merely started slowly.
pub fn probe_supported() -> Option<bool> {
    supported_with(&STATE, &DONE, PROBE_WAIT, true, Instant::now, || {
        probe(PROBE_TIMEOUT)
    })
    .map(Caps::hooks)
}

/// For a Codex pane spawn only (blocking worker, never the UI thread): `None`
/// means still undecided after `SPAWN_WAIT` / `SPAWN_PROBE_TIMEOUT`. Only
/// `--no-daemon` counts here (SWA-105), not the hook-trust flag.
pub fn supported_for_spawn() -> Option<bool> {
    supported_with(&STATE, &DONE, SPAWN_WAIT, false, Instant::now, || {
        probe(SPAWN_PROBE_TIMEOUT)
    })
    .map(Caps::spawn)
}

fn supported_with<T: Copy>(
    state: &Mutex<ProbeState<T>>,
    done: &Condvar,
    wait: Duration,
    honor_retry_after: bool,
    now: impl Fn() -> Instant,
    probe: impl FnOnce() -> Option<T>,
) -> Option<T> {
    {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*s, ProbeState::Probing) {
            // A probe is running (normally the startup warm-up): wait for its
            // answer, bounded, so a pane spawned during startup still gets
            // hook isolation. The lock is released while waiting.
            s = done
                .wait_timeout_while(s, wait, |st| matches!(st, ProbeState::Probing))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        match *s {
            ProbeState::Known(known) => return Some(known),
            ProbeState::Probing => return None,
            ProbeState::TimedOut(at)
                if honor_retry_after && now().saturating_duration_since(at) < RETRY_AFTER =>
            {
                return None
            }
            ProbeState::Unknown | ProbeState::TimedOut(_) => *s = ProbeState::Probing,
        }
    }
    // A panicking probe must not leave the state stuck at `Probing`.
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(probe)).unwrap_or(None);
    let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
    *s = match result {
        Some(known) => ProbeState::Known(known),
        None => ProbeState::TimedOut(now()),
    };
    done.notify_all();
    result
}

/// Why a probe stayed undecided; logged, never shown with paths or output.
#[derive(Debug, PartialEq)]
enum Undecided {
    NoBinary,
    Io,
    Spawn,
    Exit,
    Timeout,
}

/// `None` = undecided; retried (Settings after `RETRY_AFTER`, a pane spawn
/// at once). Only a help text that was read in full and lacks a flag is a
/// definite "no" — every other failure is transient (SWA-102: a nonzero exit
/// or a busy temp dir under load used to pin `false` for the whole process,
/// and every Codex pane then started without `--no-daemon`).
fn probe(timeout: Duration) -> Option<Caps> {
    let started = Instant::now();
    let outcome = probe_help(timeout);
    let verdict = classify(&outcome);
    eprintln!(
        "[codex] isolation probe: {} after {} ms",
        match &outcome {
            Err(why) => format!("undecided ({why:?})"),
            Ok(_) => verdict.map_or_else(
                || "unsupported".to_string(),
                |caps| {
                    format!(
                        "no-daemon={} hook-trust={}",
                        caps.no_daemon, caps.hook_trust
                    )
                }
            ),
        },
        started.elapsed().as_millis()
    );
    verdict
}

fn classify(outcome: &Result<String, Undecided>) -> Option<Caps> {
    match outcome {
        Ok(help) => Some(Caps {
            no_daemon: help.contains("--no-daemon"),
            hook_trust: help.contains("--dangerously-bypass-hook-trust"),
        }),
        Err(_) => None,
    }
}

/// Longest environment variable `cmd.exe` handles; `codex.cmd` (npm shim)
/// runs in it and silently misses `node` behind a longer PATH (SWA-108).
const CMD_VAR_LIMIT: usize = 8191;

/// PATH for the probe (SWA-108). Normally the app's inherited PATH in its
/// own order (a process-local node from nvm or a venv keeps working), minus
/// Cargo build folders (only a dev app has them), plus the binary's folder
/// and the registry login PATH — the source `find_agent_binary` searches.
/// Only when that is still over cmd.exe's limit (a dev app's was ~16k
/// chars, every probe ended undecided) it shrinks to binary folder + login
/// PATH, which is what a fresh login would run the shim with.
fn probe_path(login: &str, inherited: &str, binary: &std::path::Path) -> String {
    let dir: Vec<String> = binary
        .parent()
        .map(|d| d.to_string_lossy().into_owned())
        .into_iter()
        .collect();
    let base = crate::runtime_path::without_build_dirs(inherited);
    let full = crate::runtime_path::append_missing(
        &crate::runtime_path::append_missing(&base, &dir),
        &[login.to_string()],
    );
    if full.len() <= CMD_VAR_LIMIT {
        return full;
    }
    let first = dir.first().cloned().unwrap_or_default();
    crate::runtime_path::append_missing(&first, &[login.to_string()])
}

/// What a failed probe's stderr says, as a fixed class. Only the class is
/// logged, never stderr text: it can carry secrets (`KEY=...`), paths or
/// user names in any shape, and no text filter catches all of them.
#[derive(Debug, PartialEq)]
enum StderrClass {
    Empty,
    /// cmd.exe could not find a program (`node` behind a cut PATH).
    NotRecognized,
    Other,
}

fn classify_stderr(stderr: &str) -> StderrClass {
    if stderr.trim().is_empty() {
        return StderrClass::Empty;
    }
    let lower = stderr.to_lowercase();
    if lower.contains("is not recognized") || lower.contains("ist entweder falsch geschrieben") {
        StderrClass::NotRecognized
    } else {
        StderrClass::Other
    }
}

/// The log line for a failed probe: exit code, stderr length, class.
fn exit_log_line(code: Option<i32>, stderr: &[u8], stderr_len: u64) -> String {
    let class = match classify_stderr(&String::from_utf8_lossy(stderr)) {
        StderrClass::Empty => "empty",
        StderrClass::NotRecognized => "not-recognized",
        StderrClass::Other => "other",
    };
    format!("[codex] isolation probe: exit {code:?}, stderr {stderr_len} bytes, class {class}")
}

fn probe_help(timeout: Duration) -> Result<String, Undecided> {
    let binary = crate::agents::find_agent_binary("codex").ok_or(Undecided::NoBinary)?;
    probe_binary(&binary, timeout, &crate::terminal_env::child_policy())
}

/// Boot runs the configured executable directly. It can differ from the
/// desktop PATH binary, so never read or seed the desktop probe cache here.
#[cfg(windows)]
pub(crate) fn supported_for_binary(
    binary: &Path,
    policy: &crate::terminal_env::EnvPolicy,
) -> Option<bool> {
    classify(&probe_binary(binary, SPAWN_PROBE_TIMEOUT, policy)).map(Caps::spawn)
}

fn probe_binary(
    binary: &Path,
    timeout: Duration,
    policy: &crate::terminal_env::EnvPolicy,
) -> Result<String, Undecided> {
    let mut output = tempfile::tempfile().map_err(|_| Undecided::Io)?;
    let stdout = output.try_clone().map_err(|_| Undecided::Io)?;
    let mut errors = tempfile::tempfile().map_err(|_| Undecided::Io)?;
    let stderr = errors.try_clone().map_err(|_| Undecided::Io)?;
    let path = probe_path(
        &crate::runtime_path::login(),
        &std::env::var("PATH").unwrap_or_default(),
        binary,
    );
    let mut command = crate::terminal_env::command_with(policy, binary);
    command
        .arg("--help")
        .env("PATH", path)
        .stdin(Stdio::null())
        .stderr(stderr)
        .stdout(stdout);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().map_err(|_| Undecided::Spawn)?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(status)) => {
                // Logged, so the next undecided says why (SWA-108: it took a
                // measurement to see cmd.exe failing to find `node`).
                use std::io::{Seek, SeekFrom};
                let mut bytes = Vec::new();
                if errors.seek(SeekFrom::Start(0)).is_ok() {
                    let _ = (&mut errors).take(4 * 1024).read_to_end(&mut bytes);
                }
                let len = errors.metadata().map(|m| m.len()).unwrap_or(0);
                eprintln!("{}", exit_log_line(status.code(), &bytes, len));
                return Err(Undecided::Exit);
            }
            Err(_) => return Err(Undecided::Exit),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(Undecided::Timeout);
            }
        }
    }
    use std::io::{Seek, SeekFrom};
    output.seek(SeekFrom::Start(0)).map_err(|_| Undecided::Io)?;
    let mut help = String::new();
    output
        .take(64 * 1024)
        .read_to_string(&mut help)
        .map_err(|_| Undecided::Io)?;
    Ok(help)
}

/// Spawn verdict → (add `--no-daemon`, warn the user). Undecided starts
/// without the flag so a Codex too old for it still runs (user decision
/// 2026-11-16), but is reported instead of failing silently.
pub fn spawn_isolation(verdict: Option<bool>) -> (bool, bool) {
    match verdict {
        Some(supported) => (supported, false),
        None => (false, true),
    }
}

/// Byte length up to the end of the leading program token (leading blanks
/// included) when it is Codex looked up on PATH: `codex` or
/// `codex.exe`/`.cmd`, any case (SWA-105). Only PATH names count,
/// because the capability probe runs the PATH Codex (`find_agent_binary`):
/// a pane started by an explicit path may be another build that rejects
/// `--no-daemon`, and a quoted path is not even a command in PowerShell.
/// Paths, wrappers (`npx codex`) and panes without the `codex` agent id are
/// left alone (user guide, Known limits).
fn codex_program_len(command: &str) -> Option<usize> {
    let lead = command.len() - command.trim_start().len();
    let rest = &command[lead..];
    let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
    let name = rest[..end].to_ascii_lowercase();
    ["", ".exe", ".cmd"]
        .iter()
        .any(|ext| name.strip_suffix(ext) == Some("codex"))
        .then_some(lead + end)
}

pub fn isolated_command(command: &str, agent: Option<&str>, supported: bool) -> String {
    if supported && agent == Some("codex") {
        if let Some(len) = codex_program_len(command) {
            let (program, tail) = command.split_at(len);
            if !tail.split_whitespace().any(|arg| arg == "--no-daemon") {
                return format!("{program} --no-daemon{tail}");
            }
        }
    }
    command.into()
}

/// Pin the pane's Codex to THIS app's MCP server via `-c` overrides. Only
/// for a `config.toml` without our stdio entry (`mcp::config::codex_needs_url_pin`): a legacy HTTP entry holds one URL, which a second
/// Swarmterm (the dev build next to the installed one) rewrote with its own
/// port — every pane of the other app then talked to a server that did not
/// know its bearer. The stdio proxy reads the pane's own address instead,
/// and Codex refuses `url` on a stdio server. The URL is our own loopback string; anything outside
/// a plain URL charset is refused rather than quoted into a shell line.
pub fn with_mcp_url(command: &str, agent: Option<&str>, url: Option<&str>) -> String {
    let safe = |u: &str| {
        u.starts_with("http://127.0.0.1:")
            && u.chars()
                .all(|c| c.is_ascii_alphanumeric() || ":/.".contains(c))
    };
    match (agent, url) {
        (Some("codex"), Some(url)) if safe(url) => {
            match codex_program_len(command).map(|len| command.split_at(len)) {
                Some((program, tail)) => format!(
                    "{program} -c mcp_servers.swarmterm.url={url} \
                 -c mcp_servers.swarmterm.bearer_token_env_var=SWARMTERM_SESSION{tail}"
                ),
                _ => command.into(),
            }
        }
        _ => command.into(),
    }
}

fn is_ours(command: &str) -> bool {
    let c = command.trim().to_ascii_lowercase();
    c.contains("swarmterm") && c.trim_end_matches('"').ends_with("--codex-session-hook")
}

pub fn format_command(exe: &str, windows: bool) -> String {
    if windows {
        // Codex on Windows already runs hook commands through PowerShell, so
        // the call operator is enough; a nested powershell.exe doubled the
        // startup cost and pushed cold starts past the 5 s hook timeout.
        let path = exe.replace('\\', "/").replace('\'', "''");
        format!("& '{path}' --codex-session-hook")
    } else {
        format!("\"{exe}\" --codex-session-hook")
    }
}

pub fn merge_json(existing: Option<&str>, command: &str) -> Result<HooksWrite, String> {
    let entry = serde_json::json!({ "type": "command", "command": command });
    merge_events_timed(existing, Some(&entry), &EVENTS, is_ours, timeout_for)
}

/// Edit the existing representation in place, preserving comments and foreign
/// groups. Mixed groups belong to the user, including copied Swarmterm hooks.
pub fn merge_toml(existing: &str, command: &str) -> Result<Option<String>, String> {
    let mut doc = existing.parse::<DocumentMut>().map_err(|e| e.to_string())?;
    let hooks = doc
        .get_mut("hooks")
        .and_then(Item::as_table_mut)
        .ok_or("hooks is not a TOML table")?;
    let mut changed = false;
    for event in EVENTS {
        if !hooks.contains_key(event) {
            hooks.insert(event, Item::ArrayOfTables(ArrayOfTables::new()));
        }
        let groups = hooks
            .get_mut(event)
            .and_then(Item::as_array_of_tables_mut)
            .ok_or("hook event is not an array of tables")?;
        let ours = |g: &Table| {
            g.get("hooks")
                .and_then(Item::as_array_of_tables)
                .is_some_and(|hs| {
                    !hs.is_empty()
                        && hs
                            .iter()
                            .all(|h| h.get("command").and_then(Item::as_str).is_some_and(is_ours))
                })
        };
        if groups.iter().filter(|g| ours(g)).count() == 1
            && groups.iter().filter(|g| ours(g)).all(|g| {
                let hs = g["hooks"].as_array_of_tables().unwrap();
                hs.len() == 1
                    && hs.get(0).unwrap().get("command").and_then(Item::as_str) == Some(command)
                    && hs.get(0).unwrap().get("timeout").and_then(Item::as_integer)
                        == Some(timeout_for(event) as i64)
            })
        {
            continue;
        }
        groups.retain(|g| !ours(g));
        let mut handler = Table::new();
        handler["type"] = value("command");
        handler["command"] = value(command);
        handler["timeout"] = value(timeout_for(event) as i64);
        let mut handlers = ArrayOfTables::new();
        handlers.push(handler);
        let mut group = Table::new();
        group["hooks"] = Item::ArrayOfTables(handlers);
        groups.push(group);
        changed = true;
    }
    Ok(changed.then(|| doc.to_string()))
}

pub fn install(home: &Path, command: &str) -> Result<(), String> {
    let config_path = home.join("config.toml");
    let json_path = home.join("hooks.json");
    let config = match fs::read_to_string(&config_path) {
        Ok(s) => Some(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    let inline = if let Some(s) = &config {
        s.parse::<DocumentMut>()
            .map_err(|e| e.to_string())?
            .contains_key("hooks")
    } else {
        false
    };
    let (path, contents) = if inline {
        let Some(next) = merge_toml(config.as_deref().unwrap(), command)? else {
            return remove_ours_from_json(&json_path);
        };
        (config_path.clone(), next)
    } else {
        let existing = match fs::read_to_string(&json_path) {
            Ok(s) => Some(s),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.to_string()),
        };
        let HooksWrite::Write(next) = merge_json(existing.as_deref(), command)? else {
            return Ok(());
        };
        (json_path.clone(), next)
    };
    // Codex reads both representations, so an entry left behind in the other
    // one (written before `config.toml` gained a [hooks] table) fires twice.
    if path == config_path {
        remove_ours_from_json(&json_path)?;
    }
    fs::create_dir_all(home).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("swarmterm-hooks.tmp");
    fs::write(&tmp, contents).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

pub fn has_ours(home: &Path) -> bool {
    ["config.toml", "hooks.json"].iter().any(|f| {
        fs::read_to_string(home.join(f)).is_ok_and(|s| {
            s.lines().any(|l| {
                let l = l.to_ascii_lowercase();
                l.contains("swarmterm") && l.contains("--codex-session-hook")
            })
        })
    })
}

/// Does `config.toml` or `hooks.json` already carry exactly `command`?
pub(crate) fn has_command(home: &Path, command: &str) -> bool {
    ["config.toml", "hooks.json"]
        .iter()
        .any(|f| fs::read_to_string(home.join(f)).is_ok_and(|s| s.contains(command)))
}

fn remove_ours_from_json(json_path: &Path) -> Result<(), String> {
    let existing = match fs::read_to_string(json_path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    let HooksWrite::Write(next) = merge_events(Some(&existing), None, &EVENTS, is_ours)? else {
        return Ok(());
    };
    let tmp = json_path.with_extension("swarmterm-hooks.tmp");
    fs::write(&tmp, next).map_err(|e| e.to_string())?;
    fs::rename(&tmp, json_path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

/// What `register` did; `setup::ensure_codex` records it.
#[derive(Debug, PartialEq, Eq)]
pub enum Registered {
    Written,
    /// No hook isolation in this Codex.
    Unsupported,
    /// The probe did not answer in time; retried by a later call.
    Undecided,
    /// Dev build next to an existing entry of ours.
    Deferred,
}

pub fn register(app: &AppHandle) -> Result<Registered, String> {
    match probe_supported() {
        Some(true) => {}
        Some(false) => return Ok(Registered::Unsupported),
        None => return Ok(Registered::Undecided),
    }
    let home = std::env::var("CODEX_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| app.path().home_dir().ok().map(|p| p.join(".codex")));
    let home = home.ok_or("cannot resolve the Codex home directory")?;
    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    // A dev build next to the installed app would swap the exe path on every
    // boot, and Codex re-asks for hook trust each time the command changes.
    // The hook only reads env, so the installed app's entry serves dev panes.
    let command = format_command(&exe.to_string_lossy(), cfg!(windows));
    // Our own earlier write (same exe, e.g. "Check again") is not deferred.
    if cfg!(debug_assertions) && has_ours(&home) && !has_command(&home, &command) {
        return Ok(Registered::Deferred);
    }
    install(&home, &command).map(|()| Registered::Written)
}

#[cfg(test)]
mod tests {
    use super::*;
    const OURS: &str = "\"C:/Swarmterm/swarmterm.exe\" --codex-session-hook";

    #[test]
    fn probe_timeout_is_not_cached_but_retry_is_throttled() {
        let state = Mutex::new(ProbeState::Unknown);
        let t0 = Instant::now();
        let calls = std::cell::Cell::new(0);
        let probe = |r: Option<bool>| {
            let calls = &calls;
            move || {
                calls.set(calls.get() + 1);
                r
            }
        };
        assert_eq!(
            supported_with(
                &state,
                &Condvar::new(),
                Duration::ZERO,
                true,
                || t0,
                probe(None)
            ),
            None
        );
        assert_eq!(*state.lock().unwrap(), ProbeState::TimedOut(t0));
        // Within the retry interval: no new probe.
        assert_eq!(
            supported_with(
                &state,
                &Condvar::new(),
                Duration::ZERO,
                true,
                || t0 + Duration::from_secs(30),
                probe(Some(true))
            ),
            None
        );
        assert_eq!(calls.get(), 1);
        // After it: probe again, and a definite answer is cached.
        assert_eq!(
            supported_with(
                &state,
                &Condvar::new(),
                Duration::ZERO,
                true,
                || t0 + RETRY_AFTER,
                probe(Some(true))
            ),
            Some(true)
        );
        assert_eq!(calls.get(), 2);
        assert_eq!(
            supported_with(
                &state,
                &Condvar::new(),
                Duration::ZERO,
                true,
                || t0 + RETRY_AFTER * 10,
                probe(Some(false))
            ),
            Some(true)
        );
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn caller_waits_for_a_running_probe() {
        let shared = std::sync::Arc::new((Mutex::new(ProbeState::Probing), Condvar::new()));
        let prober = shared.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            *prober.0.lock().unwrap() = ProbeState::Known(true);
            prober.1.notify_all();
        });
        let got = supported_with(
            &shared.0,
            &shared.1,
            Duration::from_secs(3),
            true,
            Instant::now,
            || panic!("must not probe while another probe runs"),
        );
        t.join().unwrap();
        assert_eq!(got, Some(true));
    }

    #[test]
    fn wait_for_a_running_probe_is_bounded() {
        let state = Mutex::new(ProbeState::<bool>::Probing);
        let start = Instant::now();
        let got = supported_with(
            &state,
            &Condvar::new(),
            Duration::from_millis(30),
            true,
            Instant::now,
            || panic!("must not probe"),
        );
        assert_eq!(got, None);
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn panicking_probe_does_not_leave_state_probing() {
        let state = Mutex::new(ProbeState::<bool>::Unknown);
        let got = supported_with(
            &state,
            &Condvar::new(),
            Duration::from_millis(30),
            true,
            Instant::now,
            || panic!("probe blew up"),
        );
        assert_eq!(got, None);
        assert!(matches!(*state.lock().unwrap(), ProbeState::TimedOut(_)));
    }
    /// SWA-102: only a fully read help text decides; every failure retries.
    #[test]
    fn only_a_read_help_text_is_a_definite_answer() {
        let caps = |no_daemon, hook_trust| {
            Some(Caps {
                no_daemon,
                hook_trust,
            })
        };
        let both = "--no-daemon --dangerously-bypass-hook-trust".to_string();
        assert_eq!(classify(&Ok(both)), caps(true, true));
        assert_eq!(classify(&Ok("--no-daemon".into())), caps(true, false));
        assert_eq!(
            classify(&Ok("--dangerously-bypass-hook-trust".into())),
            caps(false, true)
        );
        assert_eq!(classify(&Ok("--help".into())), caps(false, false));
        for why in [
            Undecided::NoBinary,
            Undecided::Io,
            Undecided::Spawn,
            Undecided::Exit,
            Undecided::Timeout,
        ] {
            assert_eq!(classify(&Err(why)), None);
        }
    }

    /// SWA-102: a pane spawn right after a timed-out probe probes again
    /// instead of starting Codex without `--no-daemon` for `RETRY_AFTER`.
    #[test]
    fn spawn_ignores_the_retry_throttle_and_caches_the_answer() {
        let state = Mutex::new(ProbeState::Unknown);
        let t0 = Instant::now();
        let cv = Condvar::new();
        assert_eq!(
            supported_with(&state, &cv, Duration::ZERO, true, || t0, || None),
            None
        );
        // Settings within the throttle: no new probe.
        assert_eq!(
            supported_with(
                &state,
                &cv,
                Duration::ZERO,
                true,
                || t0,
                || panic!("throttled")
            ),
            None
        );
        // A spawn at the same instant probes and its answer sticks.
        assert_eq!(
            supported_with(&state, &cv, Duration::ZERO, false, || t0, || Some(true)),
            Some(true)
        );
        assert_eq!(
            supported_with(
                &state,
                &cv,
                Duration::ZERO,
                true,
                || t0,
                || panic!("cached")
            ),
            Some(true)
        );
    }

    /// SWA-102 user decision (2026-11-16): still undecided after the spawn
    /// deadline = start without the flag, but warn; never claim support.
    #[test]
    fn undecided_spawn_starts_unisolated_and_warns() {
        assert_eq!(spawn_isolation(None), (false, true));
        assert_eq!(spawn_isolation(Some(true)), (true, false));
        assert_eq!(spawn_isolation(Some(false)), (false, false));
    }

    #[test]
    /// SWA-105: the spawn gate needs only `--no-daemon`; hooks need both.
    fn spawn_and_hooks_read_their_own_capability() {
        for (no_daemon, hook_trust) in [(true, true), (true, false), (false, true), (false, false)]
        {
            let caps = Caps {
                no_daemon,
                hook_trust,
            };
            assert_eq!(caps.hooks(), no_daemon && hook_trust);
            // Not `hooks()`: a Codex without the hook-trust flag must still
            // start isolated.
            assert_eq!(caps.spawn(), no_daemon);
        }
    }

    /// SWA-105: Windows extensions and leading blanks still name the PATH
    /// Codex; an explicit path is another binary than the probed one.
    #[test]
    fn isolates_only_path_lookup_codex() {
        let iso = |c: &str| isolated_command(c, Some("codex"), true);
        assert_eq!(iso("codex.exe resume x"), "codex.exe --no-daemon resume x");
        assert_eq!(iso("CODEX.CMD"), "CODEX.CMD --no-daemon");
        assert_eq!(iso("  codex resume x"), "  codex --no-daemon resume x");
        assert_eq!(iso("codex.exe --no-daemon"), "codex.exe --no-daemon");
        // Not recognised: paths, quotes, wrappers, look-alikes, no agent id.
        for line in [
            r"C:\tools\codex.exe resume x",
            r#""C:\Program Files\Codex\codex.exe" resume x"#,
            r#"& "C:\x\codex.exe""#,
            "/usr/bin/codex",
            "npx codex",
            "codex-helper.exe",
            r#""codex"x"#,
        ] {
            assert_eq!(iso(line), line);
        }
        assert_eq!(isolated_command("codex.exe", None, true), "codex.exe");
        // The MCP pin reads the same program token.
        let url = Some("http://127.0.0.1:1/mcp");
        assert!(with_mcp_url("codex.exe resume x", Some("codex"), url)
            .starts_with("codex.exe -c mcp_servers.swarmterm.url="));
        assert!(with_mcp_url("codex.exe resume x", Some("codex"), url).ends_with(" resume x"));
        assert_eq!(
            with_mcp_url(r"C:\x\codex.exe", Some("codex"), url),
            r"C:\x\codex.exe"
        );
    }

    #[test]
    fn isolates_supported_codex_without_changing_other_commands() {
        assert_eq!(
            isolated_command("codex resume abc", Some("codex"), true),
            "codex --no-daemon resume abc"
        );
        assert_eq!(
            isolated_command("codex --no-daemon", Some("codex"), true),
            "codex --no-daemon"
        );
        assert_eq!(isolated_command("codex", Some("codex"), false), "codex");
        assert_eq!(
            isolated_command("codex-helper", Some("codex"), true),
            "codex-helper"
        );
        assert_eq!(
            isolated_command("claude", Some("claude-code"), true),
            "claude"
        );
    }
    #[test]
    fn pins_codex_to_this_apps_mcp_url() {
        let url = Some("http://127.0.0.1:56330/mcp");
        assert_eq!(
            with_mcp_url("codex --no-daemon resume abc", Some("codex"), url),
            "codex -c mcp_servers.swarmterm.url=http://127.0.0.1:56330/mcp \
             -c mcp_servers.swarmterm.bearer_token_env_var=SWARMTERM_SESSION --no-daemon resume abc"
        );
        assert_eq!(with_mcp_url("codex", Some("codex"), None), "codex");
        assert_eq!(with_mcp_url("claude", Some("claude-code"), url), "claude");
        assert_eq!(
            with_mcp_url("codex-helper", Some("codex"), url),
            "codex-helper"
        );
        // Never splice anything shell-active into the typed line.
        assert_eq!(
            with_mcp_url("codex", Some("codex"), Some("http://127.0.0.1:1/mcp; rm x")),
            "codex"
        );
        assert_eq!(
            with_mcp_url("codex", Some("codex"), Some("http://evil.example/mcp")),
            "codex"
        );
    }
    #[test]
    fn windows_hook_runs_in_codexs_own_powershell() {
        let c = format_command(r"C:\Users\x\AppData\Local\Swarmterm GN\swarmterm.exe", true);
        assert_eq!(
            c,
            "& 'C:/Users/x/AppData/Local/Swarmterm GN/swarmterm.exe' --codex-session-hook"
        );
        assert!(is_ours(&c));
    }
    #[test]
    fn inline_install_drops_a_stale_json_copy_of_ours() {
        let dir = tempfile::tempdir().unwrap();
        let stale = r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"notify"}]},{"hooks":[{"type":"command","command":"& 'D:/dev/swarmterm.exe' --codex-session-hook","timeout":5}]}]}}"#;
        fs::write(dir.path().join("hooks.json"), stale).unwrap();
        fs::write(dir.path().join("config.toml"), "[hooks]\n").unwrap();
        install(dir.path(), OURS).unwrap();
        let json = fs::read_to_string(dir.path().join("hooks.json")).unwrap();
        assert!(json.contains("notify"));
        assert!(!json.contains("codex-session-hook"));
        assert!(fs::read_to_string(dir.path().join("config.toml"))
            .unwrap()
            .contains("--codex-session-hook"));
    }
    #[test]
    fn current_toml_still_drops_a_stale_json_copy() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("config.toml"),
            "[hooks]
",
        )
        .unwrap();
        install(dir.path(), OURS).unwrap();
        let stale = r#"{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"& 'D:/dev/swarmterm.exe' --codex-session-hook","timeout":5}]}]}}"#;
        fs::write(dir.path().join("hooks.json"), stale).unwrap();
        install(dir.path(), OURS).unwrap();
        let json = fs::read_to_string(dir.path().join("hooks.json")).unwrap();
        assert!(!json.contains("codex-session-hook"));
    }
    #[test]
    fn json_is_additive_and_idempotent() {
        let original = r#"{"other":true,"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"notify"}]}]}}"#;
        let HooksWrite::Write(next) = merge_json(Some(original), OURS).unwrap() else {
            panic!()
        };
        let parsed: serde_json::Value = serde_json::from_str(&next).unwrap();
        assert_eq!(
            parsed["hooks"]["SessionStart"][0]["hooks"][0]["command"],
            "notify"
        );
        assert_eq!(parsed["other"], true);
        assert!(matches!(
            merge_json(Some(&next), OURS).unwrap(),
            HooksWrite::Unchanged
        ));
        assert!(merge_json(Some("broken"), OURS).is_err());
    }
    #[test]
    fn toml_preserves_user_comments_and_repairs_only_ours() {
        let original = "# Keep this\nmodel = 'test'\n[features]\nhooks = false\n[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = 'command'\ncommand = 'notify'\n";
        let next = merge_toml(original, OURS).unwrap().unwrap();
        assert!(next.contains("# Keep this"));
        assert!(next.contains("command = 'notify'"));
        assert!(next.contains("hooks = false"));
        assert!(merge_toml(&next, OURS).unwrap().is_none());
        let moved = OURS.replace("C:/Swarmterm", "D:/Swarmterm");
        let repaired = merge_toml(&next, &moved).unwrap().unwrap();
        assert!(!repaired.contains(OURS));
        assert!(repaired.contains("D:/Swarmterm"));
    }
    /// SWA-71: an install from before the turn edges gains Stop/Interrupt,
    /// leaves the trusted SessionStart/UserPromptSubmit groups as they are,
    /// and asks for 3 s on Interrupt (Codex's clamp).
    #[test]
    fn an_older_install_gains_the_turn_edges_additively() {
        let ours =
            |t: u64| serde_json::json!({"hooks":[{"type":"command","command":OURS,"timeout":t}]});
        let old = serde_json::json!({"hooks":{
            "SessionStart":[{"hooks":[{"type":"command","command":"notify"}]}, ours(5)],
            "UserPromptSubmit":[ours(5)]
        }})
        .to_string();
        let HooksWrite::Write(next) = merge_json(Some(&old), OURS).unwrap() else {
            panic!()
        };
        let v: serde_json::Value = serde_json::from_str(&next).unwrap();
        assert_eq!(
            v["hooks"]["SessionStart"][0]["hooks"][0]["command"],
            "notify"
        );
        assert_eq!(v["hooks"]["SessionStart"][1], ours(5));
        assert_eq!(v["hooks"]["UserPromptSubmit"], serde_json::json!([ours(5)]));
        assert_eq!(v["hooks"]["Stop"], serde_json::json!([ours(5)]));
        assert_eq!(v["hooks"]["Interrupt"], serde_json::json!([ours(3)]));
        assert!(matches!(
            merge_json(Some(&next), OURS).unwrap(),
            HooksWrite::Unchanged
        ));

        let toml = merge_toml("[hooks]\n", OURS).unwrap().unwrap();
        let doc = toml.parse::<DocumentMut>().unwrap();
        let timeout = |e: &str| doc["hooks"][e][0]["hooks"][0]["timeout"].as_integer();
        assert_eq!(EVENTS.map(timeout), [Some(5), Some(5), Some(5), Some(3)]);
        assert!(merge_toml(&toml, OURS).unwrap().is_none());
    }

    #[test]
    fn malformed_config_is_never_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("config.toml"), "[broken").unwrap();
        assert!(install(dir.path(), OURS).is_err());
        assert!(!dir.path().join("hooks.json").exists());
        assert_eq!(
            fs::read_to_string(dir.path().join("config.toml")).unwrap(),
            "[broken"
        );
    }

    #[test]
    fn probe_path_keeps_a_short_inherited_path_first_and_dedups() {
        let binary = std::path::Path::new(r"C:\npm\codex.cmd");
        // nvm's node only in the process PATH: stays, and stays first.
        let inherited = r"C:\nvm\v22;C:\Windows";
        assert_eq!(
            probe_path(r"C:\WINDOWS;C:\nodejs", inherited, binary),
            r"C:\nvm\v22;C:\Windows;C:\npm;C:\nodejs"
        );
        assert_eq!(
            probe_path(r"C:\npm\;C:\nvm\v22", r"C:\npm;C:\nvm\v22", binary),
            r"C:\npm;C:\nvm\v22"
        );
    }

    fn long_dev_path() -> String {
        (0..150)
            .map(|i| format!(r"D:\repo\src-tauri\target\debug\build\crate-{i:04}\out"))
            .chain((0..300).map(|i| format!(r"C:\tools\some-long-folder-name-{i:04}")))
            .collect::<Vec<_>>()
            .join(";")
    }

    #[test]
    fn probe_path_over_the_cmd_limit_shrinks_to_binary_folder_and_login() {
        let binary = std::path::Path::new(r"C:\npm\codex.cmd");
        let inherited = long_dev_path();
        let path = probe_path(r"C:\Windows;C:\nodejs", &inherited, binary);
        assert_eq!(path, r"C:\npm;C:\Windows;C:\nodejs");
        // Build folders alone are dropped before the limit is checked.
        let short = r"C:\nodejs;D:\r\target\debug\build\a-1\out;C:\Windows";
        assert_eq!(
            probe_path("", short, binary),
            r"C:\nodejs;C:\Windows;C:\npm"
        );
        assert!(probe_path("", &inherited, binary).len() <= CMD_VAR_LIMIT);
    }

    #[test]
    fn exit_log_names_a_class_and_never_stderr_text() {
        let cases: [(&str, &str); 5] = [
            (
                "'node' is not recognized as an internal or external command",
                "not-recognized",
            ),
            (
                "Der Befehl \"node\" ist entweder falsch geschrieben oder",
                "not-recognized",
            ),
            ("Error: OPENAI_API_KEY=sk-secretvalue123", "other"),
            (
                r"failed in C:\Company Internal Tools\bin and C:private-config.toml",
                "other",
            ),
            ("  \n", "empty"),
        ];
        for (stderr, class) in cases {
            let line = exit_log_line(Some(1), stderr.as_bytes(), stderr.len() as u64);
            assert_eq!(
                line,
                format!(
                    "[codex] isolation probe: exit Some(1), stderr {} bytes, class {class}",
                    stderr.len()
                )
            );
            for leak in ["sk-secret", "OPENAI", "Internal", "private-config", "node"] {
                assert!(!line.contains(leak), "{leak} leaked: {line}");
            }
        }
    }
}
