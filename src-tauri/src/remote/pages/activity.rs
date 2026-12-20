//! Presentation metadata belongs to Remote. The desktop reader still owns
//! ordinary message filtering, timestamps, text caps and original block numbers.
use crate::sessions::thread::{self, Role, ThreadMessage};
use serde::Serialize;
use serde_json::Value;

mod claude;
mod codex;
#[cfg(test)]
mod tests;

pub(super) struct Row {
    pub content: ThreadMessage,
    pub activity: Option<Activity>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Activity {
    Tool {
        action: ToolAction,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    Subagent {
        action: AgentAction,
        state: State,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ToolAction {
    Call,
    Result,
    Error,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AgentAction {
    Spawn,
    Followup,
    Update,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum State {
    Requested,
    Started,
    Waiting,
    Completed,
    Failed,
    Stopped,
}

// Reject the whole label on suspicious input. Truncating a path, identifier,
// prompt or multi-line string would still disclose part of it in the fallback.
fn label(raw: &str) -> Option<&str> {
    let name = raw.trim_matches(' ');
    if name.is_empty()
        || name.len() > 384
        || name.chars().count() > 96
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || " _-.,:()'#+–—".contains(c))
        || name.contains("toolu_")
        || name.contains("call_")
        || name
            .split(|c: char| !c.is_ascii_hexdigit())
            .any(|s| s.len() >= 8)
    {
        return None;
    }
    Some(name)
}

impl Activity {
    fn call(block: &Value, fallback: &str) -> Self {
        let name = block["name"]
            .as_str()
            .and_then(label)
            .filter(|s| s.chars().all(|c| c.is_alphanumeric() || "_-.".contains(c)))
            .unwrap_or(fallback);
        Self::Tool {
            action: ToolAction::Call,
            name: Some(name.into()),
        }
    }

    fn agent(action: AgentAction, state: State, name: Option<&str>) -> Self {
        Self::Subagent {
            action,
            state,
            name: name.and_then(label).map(str::to_owned),
        }
    }

    // Older phones display text, so the exact same sanitized fields must
    // drive both representations. Never use provider text as a fallback.
    fn row(self, at: Option<String>) -> Row {
        let text = match &self {
            Self::Tool { action, name } => match action {
                ToolAction::Call => format!("→ {}", name.as_deref().unwrap_or("tool")),
                ToolAction::Result => "← tool result".into(),
                ToolAction::Error => "← tool error".into(),
            },
            Self::Subagent {
                action,
                state,
                name,
            } => {
                let title = match state {
                    State::Requested if *action == AgentAction::Followup => {
                        "Subagent follow-up requested"
                    }
                    State::Requested => "Subagent requested",
                    State::Started => "Subagent started",
                    State::Waiting => "Subagent waiting",
                    State::Completed => "Subagent completed",
                    State::Failed => "Subagent failed",
                    State::Stopped => "Subagent stopped",
                };
                match name {
                    Some(name) => format!("{title}: {name}"),
                    None => title.into(),
                }
            }
        };
        Row {
            content: ThreadMessage {
                role: Role::Tool,
                text,
                at: at.filter(|s| is_timestamp(s)),
            },
            activity: Some(self),
        }
    }
}

// The provider timestamp is untrusted metadata too. TOML offset date-times
// use RFC 3339, so reuse the existing parser and require an explicit zone.
fn is_timestamp(s: &str) -> bool {
    (20..=35).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_digit() || b"-:.+TZ".contains(&c))
        && s.parse::<toml_edit::Datetime>()
            .is_ok_and(|t| t.offset.is_some())
}

fn hidden(v: &Value) -> bool {
    matches!(v["role"].as_str(), Some("system" | "developer"))
        || ["isMeta", "isSidechain"]
            .iter()
            .any(|key| v.get(key).is_some_and(|flag| flag != false))
}

/// Activity is local to one parent record. Never join by proximity or mutate
/// an earlier message when a later page arrives. The synthetic events are
/// disjoint from the records accepted by the ordinary thread reader.
pub(super) fn messages(
    v: &Value,
    codex: bool,
    before: usize,
) -> impl DoubleEndedIterator<Item = (usize, Row)> + '_ {
    let body = if codex { &v["payload"] } else { &v["message"] };
    let wrong_role = !codex && body.get("role").is_some_and(|role| role != &v["type"]);
    let visible = before > 0 && !hidden(v) && !hidden(body) && !wrong_role;
    visible.then_some(body).into_iter().flat_map(move |body| {
        let ordinary = thread::messages(v, codex, before).filter_map(move |(index, content)| {
            // Check each original block before using its label or text. Filtering
            // after enumeration preserves indices used by an older-page cursor.
            if body["content"].get(index).is_some_and(hidden) {
                return None;
            }
            let row = if content.role == Role::Tool {
                let activity = if codex {
                    codex::call(body)
                } else {
                    claude::tool(v, index)?
                };
                activity.row(content.at)
            } else {
                Row {
                    content,
                    activity: None,
                }
            };
            Some((index, row))
        });

        let event = (codex && v["type"] == "event_msg").then_some(body);
        let notification = (!codex && v["type"] == "user")
            .then(|| claude::notification(body["content"].as_str()?))
            .flatten()
            .map(|activity| (0, activity));
        let updates =
            codex::events(event, before)
                .chain(notification)
                .map(move |(index, activity)| {
                    (
                        index,
                        activity.row(v["timestamp"].as_str().map(str::to_owned)),
                    )
                });
        ordinary.chain(updates)
    })
}
