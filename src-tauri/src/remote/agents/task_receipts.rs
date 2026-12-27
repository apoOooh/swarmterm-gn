//! Run only under an already authorized transcript root. Never interpret
//! provider hints as paths. A receipt must occur in a matching shell result
//! after the fork floor, never in ordinary conversation or a call argument.
use super::*;
use std::collections::{HashMap, HashSet};
type Branches = HashMap<String, Vec<String>>;

// Codex can return the shell result as JSON in a text part, sometimes
// inside a labelled tuple or a batch. Read only command result envelopes.
fn shell_outputs(value: &Value, depth: usize, emit: &mut impl FnMut(&str)) {
    if depth > 4 {
        return;
    }
    if let Some(items) = value.as_array() {
        for item in items {
            shell_outputs(item, depth + 1, emit);
        }
    } else if value["chunk_id"].is_string() && value["wall_time_seconds"].is_number() {
        if let Some(text) = value["output"].as_str() {
            emit(text);
        }
    }
}

fn tool_text(text: &str, codex: bool, result: &mut impl FnMut(&str)) {
    result(text);
    if codex && text.contains("swarmterm-task: ticket ") {
        if let Ok(value) = serde_json::from_str::<Value>(text) {
            shell_outputs(&value, 0, result);
        }
    }
}

#[derive(Default)]
struct Calls(HashSet<(bool, String)>);
impl Calls {
    fn event(&mut self, row: &Value, codex: bool, mut result: impl FnMut(&str)) {
        let custom = codex
            && matches!(
                row["payload"]["type"].as_str(),
                Some("custom_tool_call" | "custom_tool_call_output")
            );
        let mut pair = |id: &Value, call: bool, output: &Value| {
            let Some(id) = id.as_str().filter(|s| !s.is_empty() && s.len() < 256) else {
                return;
            };
            if call {
                self.0.insert((custom, id.to_owned()));
            } else if self.0.remove(&(custom, id.to_owned())) {
                if let Some(text) = output.as_str() {
                    tool_text(text, codex, &mut result)
                } else if let Some(parts) = output.as_array() {
                    for part in parts {
                        if matches!(part["type"].as_str(), Some("input_text" | "text")) {
                            if let Some(text) = part["text"].as_str() {
                                tool_text(text, codex, &mut result)
                            }
                        }
                    }
                }
            }
        };
        if codex {
            if row["type"] != "response_item" {
                return;
            }
            let p = &row["payload"];
            match p["type"].as_str() {
                Some("custom_tool_call")
                    if matches!(p["name"].as_str(), Some("exec" | "exec_command" | "wait")) =>
                {
                    pair(&p["call_id"], true, &Value::Null)
                }
                Some("custom_tool_call_output") => pair(&p["call_id"], false, &p["output"]),
                Some("function_call")
                    if matches!(
                        p["name"].as_str(),
                        Some(
                            "exec"
                                | "exec_command"
                                | "shell_command"
                                | "shell"
                                | "write_stdin"
                                | "wait"
                        )
                    ) =>
                {
                    pair(&p["call_id"], true, &Value::Null)
                }
                Some("function_call_output") => pair(&p["call_id"], false, &p["output"]),
                _ => (),
            }
        } else if let Some(items) = row["message"]["content"].as_array() {
            for p in items {
                match (row["type"].as_str(), p["type"].as_str()) {
                    (Some("assistant"), Some("tool_use"))
                        if matches!(p["name"].as_str(), Some("Bash" | "PowerShell")) =>
                    {
                        pair(&p["id"], true, &Value::Null)
                    }
                    (Some("user"), Some("tool_result")) => {
                        pair(&p["tool_use_id"], false, &p["content"])
                    }
                    _ => (),
                }
            }
        }
    }
}

struct Scan<'a> {
    session: &'a str,
    codex: bool,
    expected: HashMap<String, (String, Option<String>)>,
    seen: HashMap<String, Option<String>>,
    remaining: u64,
}
impl Scan<'_> {
    fn scan(&mut self, mut file: &File, floor: u64, child: Option<&Candidate>) -> Option<()> {
        let raw = child.map_or(self.session, |c| c.id.as_str());
        if !self
            .expected
            .values()
            .any(|(_, hint)| hint.as_deref().is_none_or(|h| h == raw))
        {
            return Some(());
        }
        let end = file.metadata().ok()?.len();
        let start = floor.max(end.saturating_sub(1024 * 1024));
        let bytes = end.checked_sub(start)?;
        self.remaining = self.remaining.checked_sub(bytes)?;
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut calls = Calls::default();
        let mut reader = BufReader::new(file.take(bytes));
        let mut line = Vec::new();
        if start > floor {
            reader.read_until(b'\n', &mut line).ok()?;
        }
        loop {
            line.clear();
            if reader.read_until(b'\n', &mut line).ok()? == 0 || line.last() != Some(&b'\n') {
                break;
            }
            let Ok(row) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            if !self.codex
                && (row["sessionId"] != self.session
                    || (if child.is_some() {
                        row["agentId"] != raw || row["isSidechain"] != true
                    } else {
                        row["isSidechain"] == true || !row["agentId"].is_null()
                    }))
            {
                continue;
            }
            calls.event(&row, self.codex, |text| {
                for line in text.lines() {
                    let Some(receipt) = line.trim().strip_prefix("swarmterm-task: ticket ") else {
                        continue;
                    };
                    let Some((id, hint)) = self.expected.get(receipt) else {
                        continue;
                    };
                    if hint.as_deref().is_some_and(|s| s != raw) {
                        continue;
                    }
                    self.seen
                        .entry(id.clone())
                        .and_modify(|v| *v = None)
                        .or_insert_with(|| {
                            Some(child.map_or_else(String::new, |c| c.node.id.clone()))
                        });
                }
            });
        }
        Some(())
    }
}
// Throttle empty scans only. Never reuse a previous attribution. Recheck the live
// process chain and authorized root identity even on a cache hit.
struct Recent {
    key: [u8; 32],
    started: Instant,
}
static RECENT: Mutex<Vec<Recent>> = Mutex::new(Vec::new());

pub(crate) fn task_branches(
    webview: &tauri::Webview,
    agent: &str,
    session: &str,
    account: Option<&str>,
    tickets: &[String],
) -> Branches {
    let mut out = HashMap::new();
    if !sessions::is_uuid(session) || tickets.is_empty() || tickets.len() > 1024 {
        return out;
    }
    let state = webview.state::<crate::pty::AppState>();
    let owners = crate::task_origins::owners(&state, tickets);
    let mut scan = Scan {
        session,
        codex: agent == "codex",
        expected: HashMap::new(),
        seen: HashMap::new(),
        remaining: 16 * 1024 * 1024,
    };
    for ticket in owners.keys() {
        let Some((_, nonce)) = swarmterm_task::capture::origin(ticket) else {
            continue;
        };
        let hint =
            swarmterm_task::capture::read(ticket, false, false, None).and_then(|d| d.branch_hint);
        scan.expected
            .insert(format!("{ticket} {nonce}"), (ticket.clone(), hint));
    }
    if scan.expected.is_empty() {
        return out;
    }
    let Ok(Ok(Some(path))) = transcript(webview, agent, session, account) else {
        return out;
    };
    let Some(_guard) = path.parent().and_then(guard) else {
        return out;
    };
    let Some(file) = open_plain(&path, false) else {
        return out;
    };
    if scan.codex && !sessions::codex::rollout_matches(&file, session) {
        return out;
    }
    let Some(identity) = pages::file_id(&file) else {
        return out;
    };
    let mut keys: Vec<_> = scan.expected.keys().collect();
    keys.sort_unstable();
    let key: [u8; 32] = Sha256::digest(format!(
        "{agent}:{session}:{account:?}:{path:?}:{identity:?}:{keys:?}"
    ))
    .into();
    if let Ok(mut cache) = RECENT.lock() {
        cache.retain(|c| c.started.elapsed() < Duration::from_secs(1));
        if cache.iter().any(|c| c.key == key) {
            return out;
        }
        if cache.len() >= 8 {
            cache.remove(0);
        }
        cache.push(Recent {
            key,
            started: Instant::now(),
        });
    }
    if scan.scan(&file, 0, None).is_none() {
        return out;
    }
    // A verified root receipt with a matching Codex thread hint cannot
    // belong to a descendant. An incomplete child tree must not hide it.
    if scan.codex {
        for (ticket, hint) in scan.expected.values() {
            if hint.as_deref() == Some(session)
                && matches!(scan.seen.get(ticket), Some(Some(id)) if id.is_empty())
            {
                out.insert(ticket.clone(), vec![]);
            }
        }
        if out.len() == scan.expected.len() {
            if let Ok(mut cache) = RECENT.lock() {
                cache.retain(|c| c.key != key);
            }
            return out;
        }
    }
    let mut failed = false;
    let Some(tree) = build_verified(
        &path,
        session,
        scan.codex,
        None,
        Request {
            account,
            before: None,
            detail: None,
        },
        false,
        |candidate, file, floor| {
            if scan.scan(file, floor, Some(candidate)).is_none() {
                failed = true
            }
        },
    ) else {
        return out;
    };
    if failed || tree.partial {
        return out;
    }
    for (ticket, id) in scan.seen {
        let Some(mut id) = id else { continue };
        let mut chain = Vec::new();
        while !id.is_empty() && chain.len() < LIMIT {
            let Some(node) = tree.agents.iter().find(|n| n.id == id) else {
                break;
            };
            chain.push(id);
            id = node.parent.clone().unwrap_or_default();
        }
        if id.is_empty() {
            chain.reverse();
            out.insert(ticket, chain);
        }
    }
    if !out.is_empty() {
        if let Ok(mut cache) = RECENT.lock() {
            cache.retain(|c| c.key != key)
        }
    }
    out
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn codex_wait_reads_only_paired_command_output_in_labelled_batches() {
        let receipt = "swarmterm-task: ticket 12-34 abc";
        let part = json!(["build",{"chunk_id":"f70f3d","wall_time_seconds":10.01,
            "session_id":123,"output":format!("{receipt}\nworking")}])
        .to_string();
        let output = json!({"type":"response_item","payload":{"type":"function_call_output",
            "call_id":"c","output":[{"type":"input_text","text":part}]}});
        let mut calls = Calls::default();
        let mut count = 0;
        let mut emit = |s: &str| count += s.lines().filter(|line| *line == receipt).count();
        for name in ["other", "wait", "exec"] {
            calls.event(
                &json!({"type":"response_item","payload":{"type":"function_call",
                "name":name,"call_id":"c"}}),
                true,
                &mut emit,
            );
            calls.event(&output, true, &mut emit);
            calls.event(&output, true, &mut emit);
        }
        tool_text(&json!({"output":receipt}).to_string(), true, &mut emit);
        assert_eq!(count, 2);
    }

    #[test]
    fn task_origin_accepts_only_paired_shell_results() {
        let mut calls = Calls::default();
        let mut found = Vec::new();
        let mut push = |s: &str| found.push(s.to_owned());
        let output = json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"c","output":"receipt"}});
        calls.event(&output, true, &mut push);
        calls.event(&json!({"type":"response_item","payload":{"type":"function_call","name":"exec_command","call_id":"c"}}),true,&mut push);
        calls.event(&output, true, &mut push);
        calls.event(&output, true, &mut push);
        calls.event(&json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"a","name":"Bash"}]}}),false,&mut push);
        calls.event(&json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a","content":"second"}]}}),false,&mut push);
        calls.event(&json!({"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"c"}}),true,&mut push);
        calls.event(&output, true, &mut push);
        calls.event(&json!({"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c","output":[{"type":"input_text","text":"third"}]}}),true,&mut push);
        assert_eq!(found, ["receipt", "second", "third"]);
    }
}
