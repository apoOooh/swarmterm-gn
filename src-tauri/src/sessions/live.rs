//! Which conversation does the Claude Code in a pane have open right now?
//!
//! A pane that survived an app restart in the terminal host has only its
//! launch metadata, and `/resume`, `/clear` or a copy for another login may
//! have replaced that conversation long ago. Claude Code itself keeps
//! `<profile>/sessions/<pid>.json` up to date with the session it shows. The
//! record counts only for a process below this pane's shell whose start time
//! is the recorded one, so a file left behind for a reused pid proves nothing.

use crate::agent_process::{is_script_host, process_is_agent, ProcInfo};
use crate::remote_catalog::{guard, open_plain};
use std::collections::HashSet;
use std::io::Read;
use std::path::Path;

const AGENT: &str = "claude-code";
const MAX_RECORD: u64 = 64 * 1024;

/// The nearest agents below `root`, or `root` itself for a direct launch. A
/// Claude started by another one is that one's business: never look below.
fn agents(
    procs: &[ProcInfo],
    root: u32,
    started: &impl Fn(u32) -> Option<u64>,
    cmdline: &impl Fn(u32) -> Option<String>,
) -> Vec<(u32, u64)> {
    let mut found = Vec::new();
    let Some(shell) = procs.iter().find(|p| p.pid == root) else {
        return found;
    };
    let mut visited = HashSet::from([root]);
    let mut frontier = vec![(shell, 0)];
    while let Some((p, parent_born)) = frontier.pop() {
        // A parent pid can belong to an older, unrelated process.
        let Some(born) = started(p.pid).filter(|&t| t >= parent_born) else {
            continue;
        };
        let cmd = is_script_host(&p.exe).then(|| cmdline(p.pid)).flatten();
        if process_is_agent(&p.exe, cmd.as_deref(), AGENT) {
            found.push((p.pid, born));
            continue;
        }
        for child in procs.iter().filter(|c| c.parent == p.pid) {
            if visited.insert(child.pid) {
                frontier.push((child, born));
            }
        }
    }
    found
}

fn record(base: &Path, pid: u32, born: u64) -> Option<String> {
    let dir = base.join("sessions");
    let _guard = guard(&dir)?;
    let file = open_plain(&dir.join(format!("{pid}.json")), false)?;
    let mut text = String::new();
    file.take(MAX_RECORD).read_to_string(&mut text).ok()?;
    let row: serde_json::Value = serde_json::from_str(&text).ok()?;
    let start = match &row["procStart"] {
        serde_json::Value::String(s) => s.parse().ok()?,
        v => v.as_u64()?,
    };
    let id = row["sessionId"].as_str()?;
    (row["pid"] == pid && start == born && row["kind"] == "interactive" && super::is_uuid(id))
        .then(|| id.to_owned())
}

/// `None` on any doubt: no agent, several of them, an older Claude Code
/// without the record, or a record of another process.
pub fn session(
    procs: &[ProcInfo],
    root: u32,
    base: &Path,
    started: impl Fn(u32) -> Option<u64>,
    cmdline: impl Fn(u32) -> Option<String>,
) -> Option<String> {
    match agents(procs, root, &started, &cmdline)[..] {
        [(pid, born)] => record(base, pid, born),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "e38e4b33-44c1-4987-b20c-f98fb9ec546e";

    fn p(pid: u32, parent: u32, exe: &str) -> ProcInfo {
        ProcInfo {
            pid,
            parent,
            exe: exe.into(),
        }
    }

    fn row(pid: u32, start: &str) -> String {
        format!(
            r#"{{"pid":{pid},"sessionId":"{ID}","procStart":{start},"kind":"interactive","name":"x"}}"#
        )
    }

    fn read(procs: &[ProcInfo], base: &Path) -> Option<String> {
        // Every process starts at ten times its pid.
        session(procs, 10, base, |pid| Some(u64::from(pid) * 10), |_| None)
    }

    #[test]
    fn reads_the_record_of_the_agent_below_the_shell() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = dir.path().join("sessions");
        std::fs::create_dir(&sessions).unwrap();
        let put = |pid: u32, body: &str| {
            std::fs::write(sessions.join(format!("{pid}.json")), body).unwrap()
        };
        let pane = [
            p(10, 1, "pwsh.exe"),
            p(11, 10, "cmd.exe"),
            p(12, 11, "claude.exe"),
            p(13, 12, "claude.exe"),
            p(20, 1, "claude.exe"),
        ];
        // Someone else's session and a nested one never stand in for ours.
        put(20, &row(20, "\"200\""));
        put(13, &row(13, "\"130\""));
        assert_eq!(read(&pane, dir.path()), None);
        for start in ["\"120\"", "120"] {
            put(12, &row(12, start));
            assert_eq!(read(&pane, dir.path()).as_deref(), Some(ID));
        }
        // Launched directly, without a shell.
        put(10, &row(10, "\"100\""));
        assert_eq!(
            read(&[p(10, 1, "claude.exe")], dir.path()).as_deref(),
            Some(ID)
        );
        for bad in [
            row(12, "\"121\""),
            row(20, "\"120\""),
            row(12, "\"120\"").replace("interactive", "print"),
            row(12, "\"120\"").replace(ID, "../evil"),
            "{".into(),
        ] {
            put(12, &bad);
            assert_eq!(read(&pane, dir.path()), None, "{bad}");
        }
        put(12, &row(12, "\"120\""));
        // Two agents side by side: which one the pane shows is unknown.
        let mut two = pane.to_vec();
        two.push(p(14, 10, "claude.exe"));
        assert_eq!(read(&two, dir.path()), None);
        assert_eq!(read(&pane[2..], dir.path()), None);
    }

    #[test]
    fn a_reused_parent_pid_is_not_a_descendant() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("sessions")).unwrap();
        std::fs::write(dir.path().join("sessions/5.json"), row(5, "50")).unwrap();
        // Process 5 is older than the shell that now has its parent's pid.
        let procs = [p(10, 1, "pwsh.exe"), p(5, 10, "claude.exe")];
        assert_eq!(read(&procs, dir.path()), None);
    }
}
