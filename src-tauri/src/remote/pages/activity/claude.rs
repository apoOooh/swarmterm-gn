use super::{Activity, AgentAction, State, ToolAction};
use serde_json::Value;

fn terminal(status: &str) -> Option<State> {
    match status {
        "completed" => Some(State::Completed),
        "failed" => Some(State::Failed),
        "stopped" => Some(State::Stopped),
        _ => None,
    }
}

pub(super) fn tool(v: &Value, index: usize) -> Option<Activity> {
    let blocks = v["message"]["content"].as_array()?;
    let block = &blocks[index];
    if block["type"] == "tool_use" {
        let input = &block["input"];
        if v["type"] == "assistant"
            && matches!(block["name"].as_str(), Some("Agent" | "Task"))
            && input.is_object()
            && !super::hidden(input)
        {
            let name = input["description"]
                .as_str()
                .or_else(|| input["subagent_type"].as_str());
            return Some(Activity::agent(AgentAction::Spawn, State::Requested, name));
        }
        return Some(Activity::call(block, "tool"));
    }

    // Only a single result can unambiguously own the top-level metadata.
    // The async acknowledgement would duplicate the request. Never hide an
    // error, even if the metadata is incomplete or contradictory.
    let error = block["is_error"] == true;
    let result = &v["toolUseResult"];
    if v["type"] == "user"
        && blocks.len() == 1
        && !super::hidden(result)
        && result["agentId"].as_str().is_some_and(|id| !id.is_empty())
    {
        let status = result["status"].as_str().unwrap_or_default();
        if !error && status == "async_launched" {
            return None;
        }
        let state = if error {
            Some(State::Failed)
        } else {
            terminal(status)
        };
        if let Some(state) = state {
            return Some(Activity::agent(
                AgentAction::Update,
                state,
                result["description"].as_str(),
            ));
        }
    }
    Some(Activity::Tool {
        action: if error {
            ToolAction::Error
        } else {
            ToolAction::Result
        },
        name: None,
        summary: None,
        detail: None,
    })
}

// Consume the next literal tag only. Never search ahead into the task's
// result or allow an arbitrary nested XML fragment to supply a status.
fn tag<'a>(s: &mut &'a str, open: &str, close: &str) -> Option<&'a str> {
    let body = s.trim_start().strip_prefix(open)?;
    let (value, rest) = body.split_at(body.find('<')?);
    *s = rest.strip_prefix(close)?;
    (!value.trim().is_empty()).then_some(value)
}

pub(super) fn notification(text: &str) -> Option<Activity> {
    let header = text.strip_prefix("<task-notification>")?;
    let mut s = &header[..header.floor_char_boundary(2048)];
    tag(&mut s, "<task-id>", "</task-id>")?;
    if s.trim_start().starts_with("<tool-use-id>") {
        tag(&mut s, "<tool-use-id>", "</tool-use-id>")?;
    }
    if s.trim_start().starts_with("<output-file>") {
        tag(&mut s, "<output-file>", "</output-file>")?;
    }
    let status = tag(&mut s, "<status>", "</status>")?;
    // Shell tasks use this envelope too. Also, a completed notification
    // need not mean a completed agent. Trust only known combinations and
    // never copy the explanation that may follow a failure.
    let title = tag(&mut s, "<summary>", "</summary>")?;
    let (name, detail) = title.strip_prefix("Agent \"")?.split_once("\" ")?;
    if name.trim().is_empty() || name.contains('"') {
        return None;
    }
    let state = match (status, detail) {
        ("completed", "is waiting on its own background work") => State::Waiting,
        ("completed", "finished") => State::Completed,
        ("failed", explanation) if explanation.starts_with("failed: ") => State::Failed,
        _ if status == detail => terminal(status)?,
        _ => return None,
    };
    Some(Activity::agent(AgentAction::Update, state, Some(name)))
}
