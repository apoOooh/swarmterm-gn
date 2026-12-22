//! Ask an installed agent CLI which commands, skills and models it offers.
//!
//! No prompt is sent and no conversation starts. Claude Code answers an SDK
//! `initialize` control request, with hooks, MCP servers and session files
//! off. The Codex app server lists skills under the user's own configuration,
//! but has no way to list slash commands. The pane's own variables are
//! removed, so a probe can never be taken for activity in a pane.
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::{mpsc, Mutex},
    time::{Duration, Instant},
};

const TIMEOUT: Duration = Duration::from_secs(20);
/// All output of one probe, including records that are skipped.
const MAX_OUTPUT: u64 = 8 * 1024 * 1024;
const MAX_ROWS: usize = 400;
const REQUEST: &str = "swarmterm-commands";

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub command: String,
    pub hint: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub args: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub value: String,
    pub name: String,
    pub efforts: Vec<String>,
}

/// Names and descriptions only. The reply also holds account data, which is
/// never copied out of the parsed value.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub commands: Vec<Item>,
    pub models: Vec<Choice>,
}

fn text(value: Option<&Value>, max: usize) -> String {
    let raw = value.and_then(Value::as_str).unwrap_or_default();
    let clean: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.chars().count() <= max {
        return clean;
    }
    clean.chars().take(max - 1).chain(['…']).collect()
}

/// The same names the phone and the PC accept (`src/remote/slash.ts`).
fn name(value: Option<&Value>) -> Option<&str> {
    let value = value?.as_str()?;
    (value.len() <= 100
        && !value.starts_with("__")
        && value.starts_with(|c: char| c.is_alphanumeric() || c == '_')
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || "_:.-".contains(c)))
    .then_some(value)
}

fn rows(value: Option<&Value>) -> impl Iterator<Item = &Value> {
    value.and_then(Value::as_array).into_iter().flatten()
}

fn claude(record: &Value) -> Option<Catalog> {
    if record.get("type")?.as_str()? != "control_response"
        || record.pointer("/response/request_id")?.as_str()? != REQUEST
    {
        return None;
    }
    let reply = record.pointer("/response/response")?;
    let commands = rows(reply.get("commands"))
        .filter_map(|row| {
            let hint = text(row.get("description"), 160);
            if hint.starts_with("(removed)") {
                return None;
            }
            Some(Item {
                command: format!("/{}", name(row.get("name"))?),
                hint,
                args: text(row.get("argumentHint"), 80),
                aliases: rows(row.get("aliases"))
                    .filter_map(|v| Some(format!("/{}", name(Some(v))?)))
                    .take(8)
                    .collect(),
            })
        })
        .take(MAX_ROWS)
        .collect();
    let models = rows(reply.get("models"))
        .filter_map(|row| {
            // A model value becomes the argument of `/model`.
            let value = row.get("value")?.as_str()?;
            let plain = |s: &str| {
                !s.is_empty()
                    && s.len() <= 100
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.:/@[]".contains(&b))
            };
            Some(Choice {
                value: plain(value).then(|| value.to_owned())?,
                name: text(row.get("displayName"), 60),
                efforts: rows(row.get("supportedEffortLevels"))
                    .filter_map(Value::as_str)
                    .filter(|s| plain(s))
                    .map(str::to_owned)
                    .take(12)
                    .collect(),
            })
        })
        .take(40)
        .collect();
    Some(Catalog { commands, models })
}

fn codex(record: &Value) -> Option<Catalog> {
    if record.get("id")?.as_str()? != REQUEST {
        return None;
    }
    // Skills are written as `$name` in an ordinary message, not as a command.
    let commands = rows(record.pointer("/result/data"))
        .flat_map(|folder| rows(folder.get("skills")))
        .filter(|row| row.get("enabled").and_then(Value::as_bool) != Some(false))
        .filter_map(|row| {
            Some(Item {
                command: format!("${}", name(row.get("name"))?),
                hint: text(row.get("description"), 160),
                ..Item::default()
            })
        })
        .take(MAX_ROWS)
        .collect();
    Some(Catalog {
        commands,
        models: Vec::new(),
    })
}

fn failed(record: &Value) -> bool {
    record.get("error").is_some()
        || record.pointer("/response/subtype").and_then(Value::as_str) == Some("error")
}

/// Write `input`, then hand each JSON line to `answer` until it returns a
/// value. Input stays open until then because the Codex server exits on EOF.
/// The whole process tree is gone when this returns.
fn converse<T>(
    mut cmd: Command,
    input: &str,
    timeout: Duration,
    answer: impl Fn(&Value) -> Option<T>,
) -> Option<T> {
    let deadline = Instant::now() + timeout;
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut process = crate::contained::spawn(cmd)?;
    let stdin = process.child.stdin.take();
    let (send, lines) = mpsc::channel();
    if let Some(out) = process.child.stdout.take() {
        // Detached: it ends at EOF, which `stop` below guarantees.
        std::thread::spawn(move || {
            for line in BufReader::new(out.take(MAX_OUTPUT)).lines() {
                let Ok(line) = line else { break };
                if send.send(line).is_err() {
                    break;
                }
            }
        });
    }
    // The requests are far smaller than a pipe buffer, so this cannot block.
    let written = stdin
        .as_ref()
        .is_some_and(|mut pipe| pipe.write_all(input.as_bytes()).is_ok());
    let mut found = None;
    while written && found.is_none() {
        let left = deadline.saturating_duration_since(Instant::now());
        let Ok(line) = lines.recv_timeout(left) else {
            break;
        };
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        found = answer(&record);
        if found.is_none() && failed(&record) {
            break;
        }
    }
    // Let the CLI finish by itself on EOF, then take down what is left.
    drop(stdin);
    let grace = Instant::now() + Duration::from_secs(2);
    while matches!(process.child.try_wait(), Ok(None)) && Instant::now() < grace.min(deadline) {
        std::thread::sleep(Duration::from_millis(50));
    }
    process.stop();
    found
}

fn command(binary: &Path, cwd: &Path, account: Option<&crate::accounts::AgentAccount>) -> Command {
    let mut env = crate::terminal_env::child_policy().inherited();
    if let Some(account) = account {
        crate::accounts::apply_environment(&mut env, account);
    }
    let mut cmd = Command::new(binary);
    cmd.env_clear();
    cmd.envs(
        env.iter()
            .filter(|(key, _)| !key.to_ascii_uppercase().starts_with("SWARMTERM_")),
    );
    cmd.current_dir(cwd);
    cmd
}

/// One probe at a time. A second pane waits instead of starting more CLIs.
static PROBE: Mutex<()> = Mutex::new(());

pub fn query(
    agent: &str,
    cwd: &Path,
    account: Option<&crate::accounts::AgentAccount>,
) -> Option<Catalog> {
    let binary = crate::agents::find_agent_binary(match agent {
        "claude-code" => "claude",
        "codex" => "codex",
        _ => return None,
    })?;
    let _one = PROBE.lock().unwrap_or_else(|e| e.into_inner());
    let mut cmd = command(&binary, cwd, account);
    if agent == "claude-code" {
        cmd.args(["-p", "--input-format", "stream-json"])
            .args(["--output-format", "stream-json", "--verbose"])
            .args(["--no-session-persistence", "--strict-mcp-config"])
            .args(["--settings", r#"{"disableAllHooks":true}"#]);
        let init = json!({"type":"control_request","request_id":REQUEST,
            "request":{"subtype":"initialize"}});
        return converse(cmd, &format!("{init}\n"), TIMEOUT, claude);
    }
    cmd.arg("app-server");
    let requests = [
        json!({"id":"initialize","method":"initialize","params":{
            "clientInfo":{"name":"swarmterm","title":null,"version":env!("CARGO_PKG_VERSION")},
            "capabilities":null}}),
        json!({"method":"initialized"}),
        json!({"id":REQUEST,"method":"skills/list","params":{"cwds":[cwd.to_string_lossy()]}}),
    ];
    let input: String = requests.iter().map(|r| format!("{r}\n")).collect();
    converse(cmd, &input, TIMEOUT, codex)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_commands_claude_keeps_names_and_drops_account_data() {
        let reply = json!({"type":"control_response","response":{"subtype":"success","request_id":REQUEST,
        "response":{
            "commands":[
                {"name":"model","description":"Set the\nmodel","argumentHint":"<model>","builtin":true},
                {"name":"clear","description":"Start over","argumentHint":"","aliases":["reset","new","../x"]},
                {"name":"team:deploy","description":"d".repeat(200)},
                {"name":"agents","description":"(removed) Ask Claude"},
                {"name":"__internal","description":"x"}, {"name":"a b"}, {"name":"x/y"}, {"description":"no name"}],
            "models":[
                {"value":"opus","displayName":"Opus 5.6","supportedEffortLevels":["low","high","bad level"]},
                {"value":"x; y","displayName":"Bad"}],
            "account":{"email":"private@example.test"}}}});
        let catalog = claude(&reply).unwrap();
        let names: Vec<_> = catalog
            .commands
            .iter()
            .map(|c| c.command.as_str())
            .collect();
        assert_eq!(names, ["/model", "/clear", "/team:deploy"]);
        assert_eq!(catalog.commands[0].hint, "Set the model");
        assert_eq!(catalog.commands[0].args, "<model>");
        assert_eq!(catalog.commands[1].aliases, ["/reset", "/new"]);
        assert_eq!(catalog.commands[2].hint.chars().count(), 160);
        assert_eq!(
            catalog.models,
            [Choice {
                value: "opus".into(),
                name: "Opus 5.6".into(),
                efforts: vec!["low".into(), "high".into()],
            }]
        );
        assert!(!serde_json::to_string(&catalog).unwrap().contains("private"));
        for other in [
            json!({"type":"system"}),
            json!({}),
            json!({"type":"control_response"}),
        ] {
            assert_eq!(claude(&other), None);
        }
    }

    #[test]
    fn remote_commands_codex_lists_enabled_skills_as_mentions() {
        let reply = json!({"id":REQUEST,"result":{"data":[{"cwd":"x","skills":[
            {"name":"review","description":"Look","path":"C:/private","enabled":true},
            {"name":"off","description":"","enabled":false}]}]}});
        let catalog = codex(&reply).unwrap();
        assert_eq!(catalog.commands.len(), 1);
        assert_eq!(catalog.commands[0].command, "$review");
        assert!(catalog.models.is_empty());
        assert_eq!(codex(&json!({"id":"initialize","result":{}})), None);
        assert_eq!(codex(&json!({"method":"status/changed"})), None);
    }

    /// An echo, standing in for a CLI that answers. `findstr` would buffer.
    #[cfg(windows)]
    #[test]
    fn remote_commands_dialog_ends_on_answer_error_and_timeout() {
        let echo = || {
            let mut cmd = Command::new("powershell.exe");
            cmd.args(["-NoProfile", "-NonInteractive", "-Command"]).arg(
                "while ($null -ne ($l = [Console]::In.ReadLine())) { [Console]::Out.WriteLine($l) }",
            );
            cmd
        };
        let id = |v: &Value| v.get("answer").and_then(Value::as_u64);
        let run = |input: &str, ms| converse(echo(), input, Duration::from_millis(ms), id);
        assert_eq!(
            run("noise\n{\"other\":1}\n{\"answer\":7}\n", 40_000),
            Some(7)
        );
        let started = Instant::now();
        assert_eq!(run("{\"error\":{}}\n{\"answer\":7}\n", 40_000), None);
        assert!(started.elapsed() < Duration::from_secs(35));
        assert_eq!(run("{\"other\":1}\n", 300), None);
        let missing = Command::new("swarmterm-no-such-cli.exe");
        assert_eq!(converse(missing, "", Duration::from_secs(1), id), None);
    }

    #[test]
    fn remote_commands_probe_never_inherits_a_pane_identity() {
        std::env::set_var("SWARMTERM_REMOTE_COMMANDS_TEST", "pane");
        let account = crate::accounts::AgentAccount {
            id: "one".into(),
            agent_id: "claude-code".into(),
            name: "Test".into(),
            config_dir: "profile-dir".into(),
        };
        let cmd = command(Path::new("claude"), Path::new("."), Some(&account));
        let env: Vec<_> = cmd
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().to_uppercase(), v.map(|v| v.to_owned())))
            .collect();
        std::env::remove_var("SWARMTERM_REMOTE_COMMANDS_TEST");
        assert!(!env.iter().any(|(k, _)| k.starts_with("SWARMTERM_")));
        assert!(
            env.iter()
                .any(|(k, v)| k == "CLAUDE_CONFIG_DIR"
                    && v.as_deref() == Some("profile-dir".as_ref()))
        );
    }
}
