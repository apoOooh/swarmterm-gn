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
    provider: &str,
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
        if process_is_agent(&p.exe, cmd.as_deref(), provider) {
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

/// Match service launches only in their command position. An arbitrary
/// build mentioning a service name, option or source path is still work.
fn service(name: &str, cmd: &str) -> bool {
    let args = if let Some(quoted) = cmd.trim_start().strip_prefix('"') {
        quoted.split_once('"').map(|(_, rest)| rest)
    } else {
        cmd.split_once(char::is_whitespace).map(|(_, rest)| rest)
    };
    let mut args = args
        .unwrap_or_default()
        .split_ascii_whitespace()
        .map(|s| s.trim_matches('"'));
    match name {
        "claude" => matches!(
            args.next(),
            Some("--ant-search-server" | "--claude-in-chrome-mcp" | "--chrome-native-host")
        ),
        "swarmterm" => matches!(args.next(), Some("--mcp-stdio" | "--statusline" | "--hook")),
        "cmd" | "bash" | "sh" => {
            let mut action = args.skip_while(|s| matches!(*s, "/d" | "/s" | "/c" | "-c"));
            match action.next() {
                Some("swarmterm" | "swarmterm.exe") => {
                    matches!(
                        action.next(),
                        Some("--mcp-stdio" | "--statusline" | "--hook")
                    ) && action.next().is_none()
                }
                Some("npx" | "npx.cmd" | "uvx") => {
                    action
                        .find(|s| !matches!(*s, "-y" | "--yes"))
                        .is_some_and(|s| {
                            let bin = s.rsplit('/').next().unwrap_or_default();
                            let bin = bin.split('@').next().unwrap_or_default();
                            s.starts_with("@modelcontextprotocol/server-")
                                || bin == "mcp"
                                || bin.starts_with("mcp-server")
                                || bin.ends_with("-mcp")
                        })
                        && !cmd.contains(['&', '|', ';'])
                }
                _ => false,
            }
        }
        _ => false,
    }
}

/// Live shells, queued task runners and nested agents under this pane's
/// Claude. Do not treat every child as work. MCP servers, language servers
/// and UI helpers can live for the entire CLI session. Never send process
/// names, command lines or the resulting IDs to the renderer.
pub fn background_commands(
    procs: &[ProcInfo],
    root: u32,
    provider: &str,
    started: impl Fn(u32) -> Option<u64>,
    cmdline: impl Fn(u32) -> Option<String>,
) -> Option<Vec<(u32, u64)>> {
    let [(agent, birth)] = agents(procs, root, provider, &started, &cmdline)[..] else {
        return None;
    };
    let mut children = std::collections::HashMap::<u32, Vec<&ProcInfo>>::new();
    for p in procs {
        children.entry(p.parent).or_default().push(p);
    }
    let mut work = vec![];
    let mut frontier = vec![(agent, birth)];
    while let Some((parent, born)) = frontier.pop() {
        for p in children.remove(&parent).unwrap_or_default() {
            if p.pid == agent {
                return None;
            }
            let exe = p.exe.to_ascii_lowercase();
            let name = exe.strip_suffix(".exe").unwrap_or(&exe);
            if matches!(name, "conhost" | "openconsole" | "rg") {
                continue;
            }
            let child = started(p.pid)?;
            if child < born {
                continue;
            }
            if name == "swarmterm-task" {
                work.push((p.pid, child));
                continue;
            }
            let cmd = if matches!(name, "claude" | "swarmterm" | "cmd" | "bash" | "sh")
                || is_script_host(name)
            {
                cmdline(p.pid).unwrap_or_default().to_ascii_lowercase()
            } else {
                String::new()
            };
            if service(name, &cmd) {
                continue;
            }
            if matches!(
                name,
                "bash" | "sh" | "zsh" | "cmd" | "powershell" | "pwsh" | "wsl"
            ) || process_is_agent(name, Some(&cmd), AGENT)
                || process_is_agent(name, Some(&cmd), "codex")
            {
                work.push((p.pid, child));
                // The lifetime of the outer shell covers a build tree. Do
                // not enumerate every short-lived compiler process within.
                continue;
            }
            frontier.push((p.pid, child));
        }
    }
    work.sort_unstable();
    Some(work)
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
    match agents(procs, root, AGENT, &started, &cmdline)[..] {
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
    fn desktop_move_detects_work_under_a_direct_codex_launch() {
        let rows = [p(10, 1, "codex.exe"), p(12, 10, "pwsh.exe")];
        let check = |provider: &str| {
            background_commands(&rows, 10, provider, |pid| Some(u64::from(pid)), |_| None)
        };
        assert_eq!(check("codex"), Some(vec![(12, 12)]));
        assert_eq!(check(AGENT), None);
    }

    #[test]
    fn background_commands_belong_to_one_live_claude_process() {
        let mut pane = vec![
            p(10, 1, "pwsh.exe"),
            p(11, 10, "cmd.exe"),
            p(12, 11, "claude.exe"),
            p(7, 12, "bash.exe"), // stale parent pid
            p(21, 12, "swarmterm.exe"),
            p(22, 12, "node.exe"),
            p(23, 12, "cmd.exe"),
            p(24, 12, "claude.exe"),
            p(25, 12, "rg.exe"),
            p(26, 12, "bash.exe"),
            p(27, 21, "pwsh.exe"), // MCP infrastructure
            p(28, 12, "claude.exe"),
            p(30, 1, "claude.exe"),
            p(31, 30, "swarmterm-task.exe"),
        ];
        let probe = |rows: &[ProcInfo]| {
            background_commands(
                rows,
                10,
                AGENT,
                |pid| Some(u64::from(pid)),
                |pid| match pid {
                    21 => Some("swarmterm --mcp-stdio".into()),
                    23 => Some("cmd /c npx -y @example/mcp-server".into()),
                    24 => Some("claude --claude-in-chrome-mcp".into()),
                    26 => Some("bash -c swarmterm --statusline".into()),
                    28 => Some(r#""C:\a b\claude.exe" --ant-search-server"#.into()),
                    40 => Some("bash -c cargo test mcp-server -- --mcp-stdio".into()),
                    41 => Some("bash -c cat docs/--statusline".into()),
                    42 => Some("bash -c npx mcp-server && cargo test".into()),
                    43 => Some("bash -c npx test-mcp-plugin".into()),
                    _ => None,
                },
            )
        };
        assert_eq!(probe(&pane), Some(vec![]));
        pane.extend((40..47).map(|id| p(id, 12, "BASH.EXE")));
        let seven = probe(&pane).unwrap();
        assert_eq!(seven.len(), 7);
        pane.push(p(47, 22, "swarmterm-task.exe"));
        pane.push(p(48, 12, "pwsh.exe"));
        pane.push(p(49, 12, "claude.exe"));
        assert_eq!(probe(&pane).unwrap().len(), 10);
        pane.retain(|p| p.pid < 40 || p.pid == 47);
        assert_eq!(probe(&pane), Some(vec![(47, 47)]));
        pane.push(p(50, 10, "claude.exe"));
        assert_eq!(probe(&pane), None);
        assert_eq!(probe(&[]), None);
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
