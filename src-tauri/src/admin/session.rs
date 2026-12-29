//! One SSH connection with sudo and the root broker, from the password to the
//! end of the session.
//!
//! **The password is written only as the answer to a prompt.** sudo runs with
//! `-k` (ignore a cached credential) and a random `-p` prompt. As long as that
//! prompt has not arrived on stderr nothing is written at all, so with
//! NOPASSWD the password never leaves this process. After the prompt exactly
//! one line is written, then nothing until the bootstrap has reported on
//! stdout that sudo has started it. At that point there is nothing in the
//! pipe that sudo could have read too far, whatever its buffering. As a second
//! line of defence the bootstrap drops everything up to its start mark and
//! checks length and hash of what follows before it runs it.
//!
//! What the server says is never logged or shown. It is reduced to the fixed
//! words in `Problem` and `Closed`.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::config::Server;

const BROKER: &str = include_str!("broker.py");
/// Travels as an argument in single quotes through any login shell, so one
/// line without a single quote, backslash, `!` or `%`.
const BOOT: &str = include_str!("boot.py");
/// Older versions of sudo keep 255 bytes. A longer line would be cut.
pub const MAX_PASSWORD: usize = 250;
const HEARTBEAT: Duration = Duration::from_secs(15);
/// What is kept of the server's text while waiting for one of our marks.
const KEEP: usize = 16 * 1024;

/// The password and its line feed. No `Debug`, `Clone` or `Display`, wiped on
/// drop, and never reallocated, so no copy stays behind in this process.
pub struct Secret(Zeroizing<Vec<u8>>);

impl Secret {
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        let text = std::str::from_utf8(bytes).ok()?;
        let fits = !text.is_empty() && text.len() <= MAX_PASSWORD;
        if !fits
            || text
                .chars()
                .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
        {
            return None;
        }
        let mut line = Zeroizing::new(Vec::with_capacity(bytes.len() + 1));
        line.extend_from_slice(bytes);
        line.push(b'\n');
        Some(Self(line))
    }
}

/// Why no session was opened. The renderer has the texts (`admin-text.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Problem {
    Plink,
    Network,
    HostKey,
    SshKey,
    Prompt,
    Sudo,
    Sudoer,
    Python,
    Busy,
    Timeout,
    Lost,
}

impl Problem {
    pub fn code(self) -> &'static str {
        match self {
            Problem::Plink => "plink",
            Problem::Network => "network",
            Problem::HostKey => "host-key",
            Problem::SshKey => "ssh-key",
            Problem::Prompt => "prompt",
            Problem::Sudo => "sudo",
            Problem::Sudoer => "sudoer",
            Problem::Python => "python",
            Problem::Busy => "busy",
            Problem::Timeout => "timeout",
            Problem::Lost => "lost",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum End {
    /// sudo did not accept the password.
    Wrong,
    /// No session was opened.
    Failed(Problem),
    /// Stopped from here before a session was open.
    Cancelled,
    /// The open session ended.
    Closed(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    Open,
    Jobs(u32),
}

/// The remote command and what its bootstrap reads.
pub struct Script {
    pub command: String,
    tag: String,
    payload: Vec<u8>,
}

impl Script {
    pub fn new(idle_minutes: u32) -> Self {
        let tag = format!("swarmterm-{}", uuid::Uuid::new_v4().simple());
        let source = format!("TAG = \"{tag}\"\nIDLE = {idle_minutes}\n{BROKER}");
        let hash: String = Sha256::digest(source.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let boot = BOOT
            .trim_end()
            .replace("@TAG@", &tag)
            .replace("@LENGTH@", &source.len().to_string())
            .replace("@HASH@", &hash);
        let command = format!(
            "/usr/bin/env LC_ALL=C /usr/bin/sudo -k -S -p {tag}: -- /usr/bin/python3 -I -S -c '{boot}'"
        );
        let mut payload = format!("{tag}-go\n").into_bytes();
        payload.extend_from_slice(source.as_bytes());
        Self {
            command,
            tag,
            payload,
        }
    }
}

/// Only what plink and Windows' own libraries need. In particular no
/// `PLINK_PROTOCOL` and none of the app's variables.
const ENVIRONMENT: &[&str] = &[
    "SystemRoot",
    "windir",
    "SystemDrive",
    "USERPROFILE",
    "USERNAME",
    "USERDOMAIN",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
];

pub fn plink(program: &str, server: &Server, host_key: &str) -> Command {
    let mut command = crate::terminal_env::command(Path::new(program));
    command.env_clear();
    for name in ENVIRONMENT {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    command
        .args(["-ssh", "-batch", "-noshare", "-T", "-x", "-a"])
        // A saved PuTTY session could log what is typed, forward ports or name
        // a proxy command. Select a fresh, nonexistent profile before the host
        // so neither a fixed profile name nor the host selects a saved session.
        .args(["-no-antispoof", "-load"])
        .arg(format!("swarmterm-admin-{}", uuid::Uuid::new_v4().simple()))
        .args(["-hostkey", host_key, "-P", &server.port.to_string()])
        .args(["-l", &server.user]);
    command
}

pub fn connect(server: &Server, script: &Script) -> Command {
    let mut command = plink(&server.plink, server, &server.fingerprint);
    command.args(["-agent", &server.host, &script.command]);
    command
}

/// Words of plink, sudo, sudo-rs and the shell. Only used to pick a message.
fn problem(stderr: &[u8]) -> Option<Problem> {
    let text = String::from_utf8_lossy(stderr).to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| text.contains(w));
    if has(&["manually configured list", "host key verification"]) {
        Some(Problem::HostKey)
    } else if has(&["no supported authentication methods", "access denied"]) {
        Some(Problem::SshKey)
    } else if has(&[
        "network error",
        "network connection",
        "host does not exist",
        "unable to open",
    ]) {
        Some(Problem::Network)
    } else if has(&[
        "not in the sudoers",
        "is not allowed to",
        "may not run sudo",
        "afraid i can't do that",
    ]) {
        Some(Problem::Sudoer)
    } else if text.contains("python3") && has(&["not found", "no such file", "unable to execute"]) {
        Some(Problem::Python)
    } else {
        None
    }
}

/// sudo and sudo-rs after a wrong password, with `LC_ALL=C`.
fn refused(stderr: &[u8]) -> bool {
    let text = String::from_utf8_lossy(stderr).to_lowercase();
    [
        "try again",
        "incorrect password",
        "incorrect authentication",
    ]
    .iter()
    .any(|w| text.contains(w))
}

enum Prompt {
    None,
    Password,
    /// Something other than a password is wanted, such as a one-time code.
    Other,
}

/// Look for our prompt in `text` and drop everything up to its end.
///
/// sudo prints exactly the prompt, or PAM's own text without our tag if it
/// asks for something else. sudo-rs prints `[sudo: <tag>:] <PAM text>`.
fn prompt(text: &mut Vec<u8>, tag: &str) -> Prompt {
    let mark = format!("{tag}:");
    // A login shell with `set -x` repeats the command, `-p <tag>:` included.
    // sudo has not asked then.
    let mut from = 0;
    let at = loop {
        let Some(found) = find(&text[from..], mark.as_bytes()) else {
            return Prompt::None;
        };
        let at = from + found;
        let before = String::from_utf8_lossy(&text[..at]);
        if !before.trim_end_matches([' ', '\'', '"']).ends_with("-p") {
            break at;
        }
        from = at + mark.len();
    };
    let wrapped = text[..at].ends_with(b"[sudo: ");
    let mut end = at + mark.len();
    let mut answer = Prompt::Password;
    if wrapped {
        let Some(colon) = text[end..].iter().position(|b| *b == b':') else {
            return Prompt::None;
        };
        let asked = String::from_utf8_lossy(&text[end..end + colon]).to_lowercase();
        if !asked.contains("password") {
            answer = Prompt::Other;
        }
        end += colon + 1;
    }
    text.drain(..end);
    answer
}

fn find(text: &[u8], mark: &[u8]) -> Option<usize> {
    text.windows(mark.len()).position(|w| w == mark)
}

/// The next complete line that carries our tag, without it.
fn word(text: &mut Vec<u8>, tag: &str) -> Option<String> {
    while let Some(end) = text.iter().position(|b| *b == b'\n') {
        let line: Vec<u8> = text.drain(..=end).collect();
        let line = String::from_utf8_lossy(&line);
        if let Some(rest) = line.trim().strip_prefix(tag) {
            return rest.strip_prefix('-').map(str::to_owned);
        }
    }
    None
}

#[derive(PartialEq)]
enum Input {
    Out(Vec<u8>),
    Err(Vec<u8>),
}

fn pump(
    mut from: impl Read + Send + 'static,
    send: mpsc::SyncSender<Input>,
    wrap: fn(Vec<u8>) -> Input,
) {
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        while let Ok(n) = from.read(&mut buffer) {
            if n == 0 || send.send(wrap(buffer[..n].to_vec())).is_err() {
                break;
            }
        }
    });
}

enum Line {
    Secret(Secret),
    Plain(Vec<u8>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Connecting,
    /// The password was sent.
    Checking,
    Starting,
    Open,
}

#[derive(Clone, Copy)]
pub struct Limits {
    pub answer: Duration,
    pub goodbye: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            answer: Duration::from_secs(45),
            goodbye: Duration::from_secs(12),
        }
    }
}

/// Blocks until the session is over. `stop` ends it from another thread.
pub fn run(
    mut command: Command,
    script: Script,
    secret: Secret,
    stop: &AtomicBool,
    limits: Limits,
    mut on: impl FnMut(Event),
) -> End {
    let mut secret = Some(secret);
    let Script { tag, payload, .. } = script;
    let mut payload = Some(payload);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let Some(mut process) = crate::contained::spawn(command) else {
        return End::Failed(Problem::Plink);
    };
    let (Some(mut stdin), Some(stdout), Some(stderr)) = (
        process.child.stdin.take(),
        process.child.stdout.take(),
        process.child.stderr.take(),
    ) else {
        process.stop();
        return End::Failed(Problem::Plink);
    };
    let (send, inputs) = mpsc::sync_channel(64);
    pump(stdout, send.clone(), Input::Out);
    pump(stderr, send, Input::Err);
    // Its own thread: a stalled connection must not block the limits below.
    // Dropping `lines` closes plink's stdin, which ends the broker.
    let (lines, queue) = mpsc::channel::<Line>();
    std::thread::spawn(move || {
        while let Ok(line) = queue.recv() {
            let written = match &line {
                Line::Secret(secret) => stdin.write_all(&secret.0),
                Line::Plain(bytes) => stdin.write_all(bytes),
            };
            if written.is_err() {
                break;
            }
        }
    });

    let mut phase = Phase::Connecting;
    let mut deadline = Instant::now() + limits.answer;
    let mut beat = Instant::now();
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let mut farewell = None;
    let end = 'session: loop {
        if stop.load(Ordering::SeqCst) {
            break if phase == Phase::Open {
                End::Closed("stop")
            } else {
                End::Cancelled
            };
        }
        let now = Instant::now();
        if phase == Phase::Open {
            if now >= beat {
                beat = now + HEARTBEAT;
                let _ = lines.send(Line::Plain(b".".to_vec()));
            }
        } else if now >= deadline {
            break End::Failed(problem(&err).unwrap_or(Problem::Timeout));
        }
        match inputs.recv_timeout(Duration::from_millis(100)) {
            Ok(Input::Err(bytes)) => {
                err.extend_from_slice(&bytes);
                if phase == Phase::Open {
                    err.clear();
                    continue;
                }
                match prompt(&mut err, &tag) {
                    Prompt::None => {}
                    Prompt::Other => break End::Failed(Problem::Prompt),
                    Prompt::Password => match (phase, secret.take()) {
                        (Phase::Connecting, Some(password)) => {
                            let _ = lines.send(Line::Secret(password));
                            phase = Phase::Checking;
                            deadline = Instant::now() + limits.answer;
                        }
                        // Asked again: the first answer was wrong.
                        _ => break End::Wrong,
                    },
                }
                let extra = err.len().saturating_sub(KEEP);
                err.drain(..extra);
            }
            Ok(Input::Out(bytes)) => {
                out.extend_from_slice(&bytes);
                while let Some(word) = word(&mut out, &tag) {
                    match (phase, word.as_str()) {
                        (Phase::Connecting | Phase::Checking, "ready") => {
                            // Not needed, or already gone.
                            drop(secret.take());
                            if let Some(payload) = payload.take() {
                                let _ = lines.send(Line::Plain(payload));
                            }
                            phase = Phase::Starting;
                            deadline = Instant::now() + limits.answer;
                        }
                        (Phase::Starting, "busy") => break 'session End::Failed(Problem::Busy),
                        (Phase::Starting, "open") => {
                            phase = Phase::Open;
                            on(Event::Open);
                        }
                        (Phase::Open, word) => {
                            if let Some(n) = word.strip_prefix("jobs ").and_then(|n| n.parse().ok())
                            {
                                on(Event::Jobs(n));
                            }
                            farewell = match word {
                                "end stop" => Some("stop"),
                                "end idle" => Some("idle"),
                                "end max" => Some("max"),
                                _ => farewell,
                            };
                        }
                        _ => {}
                    }
                }
                let extra = out.len().saturating_sub(KEEP);
                out.drain(..extra);
            }
            Err(RecvTimeoutError::Timeout) => {}
            // Both pipes closed: plink has ended.
            Err(RecvTimeoutError::Disconnected) => {
                break match phase {
                    Phase::Connecting => End::Failed(problem(&err).unwrap_or(Problem::Sudo)),
                    Phase::Checking if refused(&err) => End::Wrong,
                    Phase::Checking => End::Failed(problem(&err).unwrap_or(Problem::Sudo)),
                    Phase::Starting => End::Failed(problem(&err).unwrap_or(Problem::Lost)),
                    Phase::Open => End::Closed(farewell.unwrap_or("lost")),
                }
            }
        }
    };
    drop(secret);
    drop(lines);
    // Closing stdin lets the broker stop its jobs and remove its socket.
    // Without that it would notice only when the connection drops.
    if phase == Phase::Open || phase == Phase::Starting {
        let until = Instant::now() + limits.goodbye;
        while matches!(process.child.try_wait(), Ok(None)) && Instant::now() < until {
            // Keep plink's pipes moving.
            if inputs.recv_timeout(Duration::from_millis(50)) == Err(RecvTimeoutError::Disconnected)
            {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
    process.stop();
    end
}

/// A key that no server has.
fn nobody() -> String {
    format!("SHA256:{}", "A".repeat(43))
}

fn probe(server: &Server) -> Command {
    let mut command = plink(&server.plink, server, &nobody());
    command.args(["-v", "-noagent", &server.host, "true"]);
    command
}

/// Ask a server for its host key without signing in. The pinned key matches
/// no server, so plink stops right after it has printed the real one.
pub fn fingerprint(server: &Server, limit: Duration) -> Result<String, Problem> {
    read_key(probe(server), limit)
}

fn read_key(mut command: Command, limit: Duration) -> Result<String, Problem> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut process = crate::contained::spawn(command).ok_or(Problem::Plink)?;
    let (send, inputs) = mpsc::sync_channel(64);
    if let Some(stderr) = process.child.stderr.take() {
        pump(stderr, send, Input::Err);
    }
    let deadline = Instant::now() + limit;
    let mut text = Vec::new();
    let late = loop {
        match inputs.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Input::Err(bytes) | Input::Out(bytes)) if text.len() < 4 * KEEP => {
                text.extend_from_slice(&bytes)
            }
            Ok(_) => {}
            Err(e) => {
                break e == RecvTimeoutError::Timeout;
            }
        }
        if Instant::now() >= deadline {
            break true;
        }
    };
    process.stop();
    let text = String::from_utf8_lossy(&text);
    if let Some(key) = shown_key(&text).filter(|key| *key != nobody()) {
        return Ok(key);
    }
    Err(match problem(text.as_bytes()) {
        Some(Problem::Network) => Problem::Network,
        _ if late => Problem::Timeout,
        _ => Problem::HostKey,
    })
}

/// plink -v: `Host key fingerprint is:` and, on the next line,
/// `ssh-ed25519 255 SHA256:<43 characters>`.
fn shown_key(text: &str) -> Option<String> {
    let (_, after) = text.split_once("Host key fingerprint is:")?;
    after
        .split_whitespace()
        .take(4)
        .find(|w| super::config::valid_fingerprint(w))
        .map(str::to_owned)
}

#[cfg(test)]
#[path = "session_tests.rs"]
mod tests;
