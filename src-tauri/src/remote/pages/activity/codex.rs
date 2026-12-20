use super::{Activity, AgentAction, State};
use serde::Deserialize;
use serde_json::Value;

// The v2 API accepts relative names and /root/... paths. Never display a
// filesystem path, a thread ID, or even the parent part of the task path.
fn task_name(raw: &str) -> Option<&str> {
    if raw.len() > 512 || (raw.contains('/') && !raw.starts_with("/root/")) {
        return None;
    }
    let path = raw.strip_prefix("/root/").unwrap_or(raw);
    if path.split('/').any(|part| {
        part.is_empty()
            || !part
                .chars()
                .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
    }) {
        return None;
    }
    path.rsplit('/').next()
}

#[derive(Deserialize)]
struct Request {
    task_name: Option<String>,
    target: Option<String>,
}

fn request(block: &Value) -> Option<Activity> {
    if block["type"] != "function_call"
        || !matches!(
            block["namespace"].as_str(),
            Some("collaboration" | "multi_agent" | "functions")
        )
    {
        return None;
    }
    let action = match block["name"].as_str()? {
        "spawn_agent" => AgentAction::Spawn,
        "followup_task" => AgentAction::Followup,
        _ => return None,
    };
    // Deserialize only the two allowed fields. In particular do not retain
    // the invitation, or look in a function_call_output for confirmation.
    let json = block["arguments"].as_str()?;
    if json.len() > 128 * 1024 || !json.trim_start().starts_with('{') {
        return None;
    }
    let args: Request = serde_json::from_str(json).ok()?;
    let name = if action == AgentAction::Spawn {
        args.task_name
    } else {
        args.target
    }?;
    Some(Activity::agent(action, State::Requested, task_name(&name)))
}

pub(super) fn call(block: &Value) -> Activity {
    request(block).unwrap_or_else(|| Activity::call(block, "shell"))
}

// In Codex's AgentStatus the completed/errored enum value contains the
// agent's answer or diagnostics. Only consume the tag and verify the shape.
fn terminal(status: &Value) -> Option<State> {
    match status {
        Value::String(s) if matches!(s.as_str(), "shutdown" | "interrupted") => {
            Some(State::Stopped)
        }
        Value::Object(map) if map.len() == 1 => match map.iter().next()? {
            (tag, Value::String(_) | Value::Null) if tag == "completed" => Some(State::Completed),
            (tag, Value::String(_)) if tag == "errored" => Some(State::Failed),
            _ => None,
        },
        _ => None,
    }
}

fn lifecycle(p: &Value) -> Option<Activity> {
    let (state, name) = match p["type"].as_str()? {
        "sub_agent_activity" => {
            let state = match p["kind"].as_str()? {
                "started" => State::Started,
                "completed" => State::Completed,
                "interrupted" => State::Stopped,
                _ => return None,
            };
            (state, Some(task_name(p["agent_path"].as_str()?)?))
        }
        "collab_agent_spawn_end" => {
            let state = if p["status"] == "running" {
                State::Started
            } else {
                terminal(&p["status"])?
            };
            (state, p["new_agent_nickname"].as_str())
        }
        _ => return None,
    };
    Some(Activity::agent(AgentAction::Update, state, name))
}

pub(super) fn events(
    event: Option<&Value>,
    before: usize,
) -> impl DoubleEndedIterator<Item = (usize, Activity)> + '_ {
    let event = event.filter(|_| before > 0);
    let single = event.and_then(lifecycle).map(|a| (0, a));
    let wait = event.filter(|p| p["type"] == "collab_waiting_end");
    // A wait can report many agents, including both representations of the
    // same status. Prefer named entries and preserve their original indices
    // for cursors, including gaps for unsupported or still-running states.
    let named = wait
        .and_then(|p| p["agent_statuses"].as_array())
        .filter(|rows| !rows.is_empty());
    let anonymous = wait
        .filter(|_| named.is_none())
        .and_then(|p| p["statuses"].as_object());
    let names = named.into_iter().flat_map(move |rows| {
        rows.iter()
            .take(before)
            .enumerate()
            .filter(|(_, row)| !super::hidden(row))
            .filter_map(|(index, row)| {
                let state = terminal(&row["status"])?;
                Some((
                    index,
                    Activity::agent(AgentAction::Update, state, row["agent_nickname"].as_str()),
                ))
            })
    });
    let unnamed = anonymous.into_iter().flat_map(move |rows| {
        rows.values()
            .take(before)
            .enumerate()
            .filter_map(|(index, status)| {
                Some((
                    index,
                    Activity::agent(AgentAction::Update, terminal(status)?, None),
                ))
            })
    });
    single.into_iter().chain(names).chain(unnamed)
}
