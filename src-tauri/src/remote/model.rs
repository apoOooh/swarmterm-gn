//! The model and effort of one live conversation, read from the end of its
//! own transcript. Account usage shares the verified file lookup.
use super::{guard_existing, locate, sessions, try_open_plain, Location, TranscriptStore};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    sync::Mutex,
    time::Instant,
};
use tauri::Manager;

const TAIL: u64 = 512 * 1024;
const MAX_LOCATIONS: usize = 64;

/// One entry per conversation. Sharing the thread view's single slot would
/// make both search the profile again on every poll.
static LOCATIONS: Mutex<Option<HashMap<String, Option<Location>>>> = Mutex::new(None);

/// A missing model means the CLI switched to something this reader cannot
/// name. The phone then shows nothing rather than the previous model.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Model {
    pub model: Option<String>,
    pub effort: Option<String>,
}

fn label(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()
        && value.len() <= 48
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" .-_[]".contains(&b)))
    .then(|| value.to_owned())
}

fn field(value: Option<&Value>) -> Option<String> {
    label(value?.as_str()?)
}

/// Drop SGR colours and the backticks newer CLIs put around names.
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => {
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            '`' => {}
            _ => out.push(c),
        }
    }
    out
}

/// What a local `/model` or `/effort` reported. The outer option says whether
/// this is such a record at all.
enum Change {
    Model(Option<String>, Option<String>),
    Effort(Option<String>),
}

fn local_change(record: &Value) -> Option<Change> {
    let text = record.pointer("/message/content")?.as_str()?;
    let text = plain(text.strip_prefix("<local-command-stdout>")?);
    for prefix in ["Set effort level to ", "Effort level set to "] {
        if let Some(rest) = text.strip_prefix(prefix) {
            let word: String = rest.chars().take_while(char::is_ascii_lowercase).collect();
            return Some(Change::Effort(label(&word).filter(|w| w != "auto")));
        }
    }
    for prefix in ["Set model to ", "Kept model as "] {
        let Some(rest) = text.strip_prefix(prefix) else {
            continue;
        };
        let rest = rest.split("</local-command-stdout>").next().unwrap_or("");
        let effort = rest.split_once(" with ").and_then(|(_, tail)| {
            let (word, _) = tail.split_once(" effort")?;
            label(word)
        });
        let words: Vec<&str> = rest.split_whitespace().collect();
        let name = match words.as_slice() {
            [id, ..] if id.starts_with("claude-") => label(id),
            [family, version, ..]
                if ["Opus", "Sonnet", "Haiku", "Fable"].contains(family)
                    && version.starts_with(|c: char| c.is_ascii_digit()) =>
            {
                let version = version.trim_end_matches(|c: char| !c.is_ascii_digit());
                label(&format!("{family} {version}"))
            }
            _ => None,
        };
        return Some(Change::Model(name, effort));
    }
    None
}

fn claude(text: &str) -> Option<Model> {
    // The newest record wins for each field. A later local command overrides
    // the last answer until the next one confirms it.
    let mut effort: Option<Option<String>> = None;
    for line in text.lines().rev() {
        let answer = line.contains("\"assistant\"");
        if !answer && !line.contains("<local-command-stdout>") {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if record.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        match record.get("type").and_then(Value::as_str) {
            Some("assistant") => {
                let Some(model) = field(record.pointer("/message/model")) else {
                    continue; // "<synthetic>" notices name no model
                };
                return Some(Model {
                    model: Some(model),
                    effort: effort.unwrap_or_else(|| field(record.get("effort"))),
                });
            }
            Some("user") => match local_change(&record) {
                Some(Change::Effort(value)) if effort.is_none() => effort = Some(value),
                Some(Change::Model(model, own)) => {
                    return Some(Model {
                        model,
                        effort: effort.unwrap_or(own),
                    })
                }
                _ => {}
            },
            _ => {}
        }
    }
    None
}

fn codex(text: &str) -> Option<Model> {
    text.lines().rev().find_map(|line| {
        if !line.contains("\"turn_context\"") {
            return None;
        }
        let record: Value = serde_json::from_str(line).ok()?;
        if record.get("type")?.as_str()? != "turn_context" {
            return None;
        }
        Some(Model {
            model: Some(field(record.pointer("/payload/model"))?),
            effort: field(record.pointer("/payload/effort")),
        })
    })
}

fn tail(mut file: &File) -> Option<String> {
    let len = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(len.saturating_sub(TAIL))).ok()?;
    let mut bytes = Vec::new();
    file.take(TAIL).read_to_end(&mut bytes).ok()?;
    // The first line can start inside a record. The parsers skip it.
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

async fn with_transcript<T: Send + 'static>(
    webview: tauri::Webview,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
    read: impl FnOnce(&File, &str, bool, &std::path::Path, &std::path::Path) -> Option<T>
        + Send
        + 'static,
) -> Result<Option<T>, String> {
    webview
        .state::<crate::pty::AppState>()
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    if !sessions::is_uuid(&session_id) {
        return Err("Remote thread unavailable".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let store = TranscriptStore::select(&agent_id, account_id.as_deref(), || {
            crate::accounts::list(webview.app_handle())
        })?;
        let Some(root) = store.root() else {
            return Ok(None);
        };
        let path = {
            let mut slots = LOCATIONS.lock().map_err(|_| "Remote thread unavailable")?;
            let slots = slots.get_or_insert_default();
            if slots.len() >= MAX_LOCATIONS && !slots.contains_key(&session_id) {
                // Keep hot sessions cached when a large workspace exceeds the cap.
                if let Some(key) = slots.keys().next().cloned() {
                    slots.remove(&key);
                }
            }
            let slot = slots.entry(session_id.clone()).or_default();
            locate(slot, root.clone(), &agent_id, &session_id, Instant::now())
        };
        let Ok(Some(path)) = path else {
            return Ok(None);
        };
        let Some(Some(_parents)) = path.parent().and_then(guard_existing) else {
            return Ok(None);
        };
        let Ok(Some(file)) = try_open_plain(&path, false) else {
            return Ok(None);
        };
        Ok(read(&file, &session_id, agent_id == "codex", &path, &root))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub(crate) struct Header {
    version: String,
    model: Option<Model>,
    dirty: bool,
}

fn version(file: &File) -> Option<String> {
    let meta = file.metadata().ok()?;
    Some(format!("{}:{:?}", meta.len(), meta.modified().ok()?))
}

pub(crate) async fn query(
    webview: tauri::Webview,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
    previous: Option<String>,
    watched: bool,
) -> Result<Option<Header>, String> {
    with_transcript(
        webview,
        agent_id,
        session_id,
        account_id,
        move |file, session, is_codex, path, _| {
            let version = version(file)?;
            let model = if previous.as_ref() == Some(&version) {
                None
            } else {
                if is_codex && !sessions::codex::rollout_matches(file, session) {
                    return None;
                }
                let text = tail(file)?;
                if is_codex {
                    codex(&text)
                } else {
                    claude(&text)
                }
            };
            Some(Header {
                version,
                model,
                dirty: watched && super::agents::changed(path),
            })
        },
    )
    .await
}

type Sample = (String, Option<crate::account_status::Usage>);

// The existing Remote watch detects appends by length even while Windows
// defers the rollout's modification time until the CLI closes its handle.
// Never read the JSONL or the large session header again on an unchanged tick.
fn changed_usage(
    file: &File,
    path: &std::path::Path,
    session: &str,
    previous: Option<&str>,
) -> Option<Sample> {
    let version = version(file)?;
    let mut start = file;
    start.rewind().ok()?;
    if previous == Some(version.as_str()) || !sessions::codex::rollout_matches(file, session) {
        return None;
    }
    let sample = crate::account_status::local_tail(file, path)
        .and_then(|text| crate::account_status::parse_codex_rollout_tail(&text))
        .map(|(usage, _)| usage);
    Some((version, sample))
}

pub(crate) type BoundSample = (String, Option<crate::account_status::Usage>, String);

fn bound_usage(home: &std::path::Path, (version, sample): Sample) -> Option<BoundSample> {
    use crate::account_status::{credential_status, profile_identity, LoginState};
    let auth = home.join("auth.json");
    let changed = std::fs::metadata(&auth).ok()?.modified().ok()?;
    let status = credential_status("codex", home);
    if status.state != LoginState::Connected || status.plan.as_deref() == Some("API key") {
        return None;
    }
    let identity = profile_identity("codex", home);
    if std::fs::metadata(auth).ok()?.modified().ok()? != changed {
        return None;
    }
    let since = changed
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as u64;
    Some((version, sample.filter(|s| s.at >= since), identity))
}

pub(crate) async fn usage(
    webview: tauri::Webview,
    session_id: String,
    account_id: Option<String>,
    previous: Option<String>,
) -> Result<Option<BoundSample>, String> {
    with_transcript(
        webview,
        "codex".into(),
        session_id,
        account_id,
        move |file, session, _, path, root| {
            let update = changed_usage(file, path, session, previous.as_deref())?;
            bound_usage(root.parent()?, update)
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn text(rows: &[Value]) -> String {
        // A cut first record must never matter.
        let rows: Vec<String> = rows.iter().map(Value::to_string).collect();
        format!("ut\":\"assistant\"}}\n{}\n", rows.join("\n"))
    }
    fn answer(model: &str, effort: &str) -> Value {
        json!({"type":"assistant","effort":effort,"message":{"role":"assistant","model":model}})
    }
    fn local(out: &str) -> Value {
        json!({"type":"user","message":{"role":"user",
            "content":format!("<local-command-stdout>{out}</local-command-stdout>")}})
    }
    fn found(model: Option<&str>, effort: Option<&str>) -> Option<Model> {
        Some(Model {
            model: model.map(str::to_owned),
            effort: effort.map(str::to_owned),
        })
    }

    #[test]
    fn remote_model_claude_follows_the_last_answer_and_later_local_commands() {
        let first = answer("claude-opus-5-6", "medium");
        let id = Some("claude-opus-5-6");
        assert_eq!(
            claude(&text(std::slice::from_ref(&first))),
            found(id, Some("medium"))
        );
        let effort = local("Set effort level to high (saved as your default for new sessions): x");
        assert_eq!(
            claude(&text(&[first.clone(), effort.clone()])),
            found(id, Some("high"))
        );
        let model = local("Set model to \u{1b}[1mSonnet 5.6\u{1b}[22m with low effort");
        assert_eq!(
            claude(&text(&[first.clone(), effort.clone(), model.clone()])),
            found(Some("Sonnet 5.6"), Some("low"))
        );
        assert_eq!(
            claude(&text(&[first.clone(), model, effort])),
            found(Some("Sonnet 5.6"), Some("high"))
        );
        assert_eq!(
            claude(&text(&[first.clone(), local("Kept model as `Opus 5.6`")])),
            found(Some("Opus 5.6"), None)
        );
        assert_eq!(
            claude(&text(&[first, local("Set model to something new")])),
            found(None, None)
        );
        assert_eq!(claude(&text(&[local("Set effort level to auto")])), None);
    }

    #[test]
    fn remote_model_claude_ignores_sidechains_synthetic_notices_and_quotes() {
        let mut side = answer("claude-haiku-5-5", "low");
        side["isSidechain"] = json!(true);
        let quote = json!({"type":"user","message":{"content":"say Set model to Opus 5.5"}});
        let rows = [
            answer("claude-opus-5-6", "high"),
            side,
            answer("<synthetic>", "low"),
            quote,
        ];
        assert_eq!(
            claude(&text(&rows)),
            found(Some("claude-opus-5-6"), Some("high"))
        );
        assert_eq!(claude("garbage\n"), None);
    }

    #[test]
    fn remote_model_codex_uses_the_last_turn_context_only() {
        let turn = |model: &str, effort: Value| json!({"type":"turn_context","payload":{"model":model,"effort":effort}});
        let rows = [
            turn("gpt-6-sol", json!("high")),
            turn("gpt-6.3-astra", Value::Null),
            json!({"type":"response_item","payload":{"text":"\"turn_context\""}}),
        ];
        assert_eq!(codex(&text(&rows)), found(Some("gpt-6.3-astra"), None));
        assert_eq!(codex(&text(&rows[2..])), None);
        assert_eq!(codex(&text(&[turn("C:\\private", json!("low"))])), None);
    }

    #[test]
    fn remote_model_usage_refuses_api_keys_and_signed_out_profiles() {
        let home = tempfile::tempdir().unwrap();
        for auth in ["{}", r#"{"OPENAI_API_KEY":"fixture"}"#] {
            std::fs::write(home.path().join("auth.json"), auth).unwrap();
            assert!(bound_usage(home.path(), ("v".into(), None)).is_none());
        }
    }

    #[test]
    fn remote_model_usage_follows_appends_on_the_same_session() {
        use std::io::Write;
        let temp = tempfile::NamedTempFile::new().unwrap();
        let path = temp.path();
        let mut file = temp.reopen().unwrap();
        let header = json!({"type":"session_meta","payload":{"id":"session"}});
        let event = |pct: u8| {
            json!({"timestamp":"2026-12-25T09:10:11Z","type":"event_msg",
            "payload":{"type":"token_count","rate_limits":{"secondary":{"window_minutes":10080,"used_percent":pct}}}})
        };
        writeln!(file, "{header}\n{}", event(72)).unwrap();
        assert!(changed_usage(&file, path, "other", None).is_none());
        let (version, first) = changed_usage(&file, path, "session", None).unwrap();
        assert_eq!(first.unwrap().seven_day.unwrap().pct, 72.0);
        assert!(changed_usage(&file, path, "session", Some(&version)).is_none());
        file.seek(SeekFrom::End(0)).unwrap();
        let mut ignored = event(99);
        ignored["payload"]["type"] = json!("other");
        writeln!(file, "{}\n{ignored}\n{{", event(78)).unwrap();
        let (next, sample) = changed_usage(&file, path, "session", Some(&version)).unwrap();
        assert_ne!(next, version);
        assert_eq!(sample.unwrap().seven_day.unwrap().pct, 78.0);
    }

    #[test]
    fn remote_model_reads_only_the_end_of_a_large_transcript() {
        use std::io::Write;
        let mut file = tempfile::tempfile().unwrap();
        writeln!(file, "{}", answer("claude-opus-5-5", "low")).unwrap();
        file.write_all(&vec![b'x'; TAIL as usize]).unwrap();
        writeln!(file, "\n{}", answer("claude-opus-5-6", "max")).unwrap();
        let end = tail(&file).unwrap();
        assert!(end.len() <= TAIL as usize && !end.contains("opus-5-5"));
        assert_eq!(claude(&end), found(Some("claude-opus-5-6"), Some("max")));
    }
}
