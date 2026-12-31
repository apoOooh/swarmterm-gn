//! Presentation metadata belongs to Remote. The desktop reader still owns
//! ordinary message filtering, timestamps, text caps and original block numbers.
use super::tool;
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
    pub codex_image: bool,
    /// The phone may ask for the recorded input and result of this row.
    pub open: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Activity {
    Tool {
        action: ToolAction,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        /// The command, file or first error line, capped for one short row.
        #[serde(skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        /// Opaque handle for this one row. The pager issues and checks it.
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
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

pub(super) fn tool_name(raw: &str) -> Option<String> {
    label(raw)
        .filter(|s| s.chars().all(|c| c.is_alphanumeric() || "_-.".contains(c)))
        .map(str::to_owned)
}

impl Activity {
    fn call(block: &Value, fallback: &str) -> Self {
        let name = block["name"]
            .as_str()
            .and_then(tool_name)
            .unwrap_or_else(|| fallback.into());
        Self::Tool {
            action: ToolAction::Call,
            name: Some(name),
            summary: None,
            detail: None,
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
            Self::Tool { action, name, .. } => match action {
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
            codex_image: false,
            open: false,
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
    matches!(v["role"].as_str(), Some("system" | "developer")) || flagged(v)
}

fn flagged(v: &Value) -> bool {
    ["isMeta", "isSidechain"]
        .iter()
        .any(|key| v.get(key).is_some_and(|flag| flag != false))
}

/// The recorded call or result behind a tool row. Metadata that is hidden
/// from the conversation also keeps its input and output off the phone.
pub(super) fn block(v: &Value, codex: bool, index: usize) -> Option<&Value> {
    let body = body(v, codex)?;
    let block = if codex {
        body
    } else {
        &body["content"].as_array()?[index]
    };
    // An ordinary argument can be called "role". Only the provider's own
    // flags hide an input or the metadata of a result.
    let private = hidden(block) || flagged(&block["input"]) || flagged(&v["toolUseResult"]);
    (!private).then_some(block)
}

pub(super) fn body(v: &Value, codex: bool) -> Option<&Value> {
    let body = if codex { &v["payload"] } else { &v["message"] };
    let wrong_role = !codex && body.get("role").is_some_and(|role| role != &v["type"]);
    (!hidden(v) && !hidden(body) && !wrong_role).then_some(body)
}

fn describe(row: &mut Row, block: &Value, codex: bool) {
    let Some(Activity::Tool {
        action, summary, ..
    }) = &mut row.activity
    else {
        return;
    };
    row.open = true;
    *summary = match action {
        ToolAction::Call if codex => tool::Call::codex(block),
        ToolAction::Call => tool::Call::claude(block),
        ToolAction::Error => {
            *summary = tool::error_summary(block);
            return;
        }
        ToolAction::Result => None,
    }
    .and_then(|call| call.summary());
}

// Codex can replace an image-only paste with a numbered label. A label
// alone is also ordinary typed text. Keep only the presence of the image
// in this exact user record, never the temporary path or embedded data.
fn image_only(body: &Value, index: usize) -> bool {
    let Some(parts) = body["content"].as_array() else {
        return false;
    };
    if index + 1 != parts.len() || parts.iter().any(hidden) {
        return false;
    }
    let image = match &parts[..index] {
        [image] => image,
        [open, image, close]
            if open["type"] == "input_text"
                && open["text"].as_str().is_some_and(|s| {
                    s.starts_with("<image name=") && s.contains("[Image #1]") && s.ends_with('>')
                })
                && close["type"] == "input_text"
                && close["text"] == "</image>" =>
        {
            image
        }
        _ => return false,
    };
    image["type"] == "input_image"
        && image["image_url"]
            .as_str()
            .and_then(|url| url.strip_prefix("data:image/"))
            .and_then(|url| url.split_once(";base64,"))
            .is_some_and(|(mime, data)| {
                matches!(mime, "jpeg" | "png" | "webp" | "jpg") && !data.is_empty()
            })
}

/// Activity is local to one parent record. Never join by proximity or mutate
/// an earlier message when a later page arrives. The synthetic events are
/// disjoint from the records accepted by the ordinary thread reader.
pub(super) fn messages(
    v: &Value,
    codex: bool,
    before: usize,
) -> impl DoubleEndedIterator<Item = (usize, Row)> + '_ {
    let visible = body(v, codex).filter(|_| before > 0);
    visible.into_iter().flat_map(move |body| {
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
                let mut row = activity.row(content.at);
                if let Some(block) = block(v, codex, index) {
                    describe(&mut row, block, codex);
                }
                row
            } else {
                Row {
                    codex_image: codex
                        && content.role == Role::User
                        && content.text == "[Image #1]"
                        && image_only(body, index),
                    content,
                    activity: None,
                    open: false,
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
