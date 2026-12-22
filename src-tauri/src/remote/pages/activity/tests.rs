use super::*;
use serde_json::json;

fn rows(v: &Value, codex: bool) -> Vec<Value> {
    // Summaries deliberately show tool input. Everything else on the row,
    // including the fallback text for older phones, must still omit it.
    let rows: Vec<_> = messages(v, codex, usize::MAX)
        .map(|(index, mut row)| {
            if let Some(Activity::Tool { summary, .. }) = &mut row.activity {
                *summary = None;
            }
            json!({"index":index, "content":row.content, "activity":row.activity})
        })
        .collect();
    let wire = serde_json::to_string(&rows).unwrap();
    for forbidden in ["private", "/root/", "toolu_", "call_", "018f3b2a"] {
        assert!(!wire.contains(forbidden), "{wire}");
    }
    rows
}

fn codex(payload: Value) -> Vec<Value> {
    rows(&json!({"type":"response_item","payload":payload}), true)
}

fn event(payload: Value) -> Vec<Value> {
    rows(&json!({"type":"event_msg","payload":payload}), true)
}

#[test]
fn remote_activity_codex_calls_only_read_known_request_metadata() {
    for ns in ["collaboration", "multi_agent", "functions"] {
        let spawn = codex(
            json!({"type":"function_call","namespace":ns,"name":"spawn_agent",
            "call_id":"call_private","arguments":json!({
                "task_name":"/root/private/android_review","message":"private invitation"
            }).to_string()}),
        );
        assert_eq!(
            spawn[0]["activity"],
            json!({
                "kind":"subagent","action":"spawn","state":"requested","name":"android_review"
            })
        );
        let follow = codex(
            json!({"type":"function_call","namespace":ns,"name":"followup_task",
            "arguments":json!({"target":"/root/android_review","message":"private"}).to_string()}),
        );
        assert_eq!(
            follow[0]["activity"],
            json!({
                "kind":"subagent","action":"followup","state":"requested","name":"android_review"
            })
        );
        assert_eq!(
            follow[0]["content"]["text"],
            "Subagent follow-up requested: android_review"
        );
    }
    let send = codex(
        json!({"type":"function_call","namespace":"collaboration","name":"send_message",
        "arguments":r#"{"target":"private","message":"private"}"#}),
    );
    assert_eq!(
        send[0]["activity"],
        json!({"kind":"tool","action":"call","name":"send_message"})
    );

    for (namespace, args) in [
        ("other", r#"{"task_name":"private"}"#),
        ("functions", "not-json"),
        ("multi_agent", r#"{"task_name":42}"#),
        ("collaboration", r#"{"message":"private"}"#),
    ] {
        let bad = codex(json!({"type":"function_call","namespace":namespace,
            "name":"spawn_agent","arguments":args}));
        assert_eq!(
            bad[0]["activity"],
            json!({"kind":"tool","action":"call","name":"spawn_agent"})
        );
    }
    assert!(
        codex(json!({"type":"function_call_output","name":"spawn_agent",
        "output":{"task_name":"private","status":"completed"}}))
        .is_empty()
    );
}

#[test]
fn remote_activity_codex_lifecycle_uses_observed_status_without_answers() {
    for (kind, expected) in [
        ("started", "started"),
        ("completed", "completed"),
        ("interrupted", "stopped"),
    ] {
        let update = event(
            json!({"type":"sub_agent_activity","agent_path":"/root/reviewer",
            "kind":kind,"agent_thread_id":"private","event_id":"private"}),
        );
        assert_eq!(
            update[0]["activity"],
            json!({
                "kind":"subagent","action":"update","state":expected,"name":"reviewer"
            })
        );
    }
    let spawn = event(json!({"type":"collab_agent_spawn_end","prompt":"private",
        "new_agent_nickname":"Atlas","status":"running"}));
    assert_eq!(
        spawn[0]["activity"],
        json!({
            "kind":"subagent","action":"update","state":"started","name":"Atlas"
        })
    );
    let failed = event(json!({"type":"collab_agent_spawn_end","status":{"errored":"private"}}));
    assert_eq!(
        failed[0]["activity"],
        json!({"kind":"subagent","action":"update","state":"failed"})
    );
    for payload in [
        json!({"type":"sub_agent_activity","kind":"interacted","agent_path":"/root/reviewer"}),
        json!({"type":"sub_agent_activity","kind":"completed","agent_path":"C:/private"}),
        json!({"type":"collab_agent_spawn_begin","prompt":"private"}),
        json!({"type":"collab_agent_spawn_end","status":"pending_init"}),
        json!({"type":"collab_agent_spawn_end","status":{"completed":"private","other":"private"}}),
        json!({"type":"collab_agent_spawn_end","status":{"completed":{"arbitrary":"private"}}}),
        json!({"type":"collab_agent_interaction_end","status":"running"}),
    ] {
        assert!(event(payload).is_empty());
    }
    let anonymous = event(json!({"type":"collab_waiting_end","statuses":{
        "private-id":{"completed":"private"},"private-id-2":"running"
    }}));
    assert_eq!(anonymous.len(), 1);
    assert_eq!(
        anonymous[0]["activity"],
        json!({"kind":"subagent","action":"update","state":"completed"})
    );
}

fn claude_result(status: &str, error: bool) -> Value {
    json!({"type":"user","message":{"content":[{"type":"tool_result","is_error":error,
        "tool_use_id":"toolu_private","content":"private"}]},"toolUseResult":{
        "agentId":"private","description":"Fix layout","prompt":"private",
        "outputFile":"C:/private","status":status
    }})
}

#[test]
fn remote_activity_claude_acknowledgement_is_quiet_but_results_never_hide_errors() {
    let tools = rows(
        &json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","name":"Task","input":{"subagent_type":"Explore","prompt":"private"}},
            {"type":"tool_use","name":"Read","input":{"file_path":"C:/private"}},
            {"type":"tool_use","name":"SendMessage","input":{"recipient":"private","content":"private"}}
        ]}}),
        false,
    );
    assert_eq!(
        tools[0]["activity"],
        json!({"kind":"subagent","action":"spawn","state":"requested","name":"Explore"})
    );
    assert_eq!(
        tools[1]["activity"],
        json!({"kind":"tool","action":"call","name":"Read"})
    );
    assert_eq!(tools[2]["activity"]["kind"], "tool");
    assert!(rows(&claude_result("async_launched", false), false).is_empty());
    for (status, error, expected) in [
        ("completed", false, "completed"),
        ("failed", false, "failed"),
        ("async_launched", true, "failed"),
    ] {
        let result = rows(&claude_result(status, error), false);
        assert_eq!(
            result[0]["activity"],
            json!({
                "kind":"subagent","action":"update","state":expected,"name":"Fix layout"
            })
        );
    }
    let mut invalid = claude_result("completed", true);
    invalid["toolUseResult"]["agentId"] = Value::Null;
    let result = rows(&invalid, false);
    assert_eq!(
        result[0]["activity"],
        json!({"kind":"tool","action":"error"})
    );
    assert_eq!(result[0]["content"]["text"], "← tool error");
    let mut multiple = claude_result("async_launched", false);
    multiple["message"]["content"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "type":"tool_result","is_error":true,"content":"private"
        }));
    let both = rows(&multiple, false);
    assert_eq!(
        both[0]["activity"],
        json!({"kind":"tool","action":"result"})
    );
    assert_eq!(both[1]["activity"], json!({"kind":"tool","action":"error"}));
}

fn notification(header: &str) -> Value {
    let text = format!("<task-notification>\n<task-id>private</task-id>\n{header}\n<result>private</result></task-notification>");
    json!({"type":"user","message":{"content":text}})
}

#[test]
fn remote_activity_claude_waits_are_not_completions_and_failure_reasons_stay_private() {
    for (status, summary, expected, fallback) in [
        (
            "completed",
            "is waiting on its own background work",
            "waiting",
            "Subagent waiting: Review",
        ),
        (
            "completed",
            "finished",
            "completed",
            "Subagent completed: Review",
        ),
        (
            "failed",
            "failed: private failure reason C:/private",
            "failed",
            "Subagent failed: Review",
        ),
    ] {
        let header = format!(
            "<output-file>C:/private</output-file>\n<status>{status}</status>\n<summary>Agent \"Review\" {summary}</summary>"
        );
        let update = rows(&notification(&header), false);
        assert_eq!(update.len(), 1);
        assert_eq!(
            update[0]["activity"],
            json!({
                "kind":"subagent","action":"update","state":expected,"name":"Review"
            })
        );
        assert_eq!(update[0]["content"]["text"], fallback);
    }
}

#[test]
fn remote_activity_claude_requires_a_bounded_agent_header_and_consistent_status() {
    for (status, extra) in [
        (
            "completed",
            "<tool-use-id>toolu_private</tool-use-id>\n<output-file>C:/private</output-file>",
        ),
        ("failed", "<output-file>C:/private</output-file>"),
        ("stopped", ""),
    ] {
        let header = format!(
            "{extra}\n<status>{status}</status>\n<summary>Agent \"Fix layout\" {status}</summary>"
        );
        let update = rows(&notification(&header), false);
        assert_eq!(
            update[0]["activity"],
            json!({
                "kind":"subagent","action":"update","state":status,"name":"Fix layout"
            })
        );
    }
    for header in [
        "<status>completed</status><summary>Background command \"private\" completed</summary>",
        "<status>completed</status><summary>Agent \"private\" failed</summary>",
        "<status>failed</status><summary>Agent \"private\" finished</summary>",
        "<status>completed</status><summary>Agent \"private\" is waiting for input</summary>",
        "<status>completed</status><summary>Agent \"private\" is waiting on its own background work…</summary>",
        "<status>unknown</status><summary>Agent \"private\" unknown</summary>",
        "<result><status>completed</status><summary>Agent \"private\" completed</summary>",
        "<status>completed</status><summary>Agent \"private\" completed",
        &format!(
            "{}<status>completed</status><summary>Agent \"private\" completed</summary>",
            "🦀".repeat(900)
        ),
    ] {
        assert!(rows(&notification(header), false).is_empty());
    }
}

#[test]
fn remote_activity_review_excludes_codex_privileged_roles_from_requests_and_updates() {
    let update = json!({"type":"event_msg","payload":{
        "type":"sub_agent_activity","kind":"started","agent_path":"/root/private"
    }});
    let request = json!({"type":"response_item","payload":{
        "type":"function_call","namespace":"collaboration","name":"spawn_agent",
        "arguments":r#"{"task_name":"private","message":"private instructions"}"#
    }});
    for mut v in [update, request] {
        for role in ["developer", "system"] {
            v["payload"]["role"] = json!(role);
            assert!(rows(&v, true).is_empty());
            v["payload"].as_object_mut().unwrap().remove("role");
            v["role"] = json!(role);
            assert!(rows(&v, true).is_empty());
            v.as_object_mut().unwrap().remove("role");
        }
    }
}

#[test]
fn remote_activity_review_never_lifts_hidden_claude_metadata_onto_a_visible_block() {
    let request = json!({"type":"assistant","message":{"content":[
        {"type":"tool_use","name":"Agent","input":{"description":"private","isSidechain":true}}
    ]}});
    let mut result = claude_result("completed", true);
    result["toolUseResult"]["description"] = json!("private");
    result["toolUseResult"]["isMeta"] = json!(true);
    // The parent blocks themselves are visible, including the error.
    assert_eq!(rows(&request, false)[0]["content"]["text"], "→ Agent");
    assert_eq!(rows(&result, false)[0]["content"]["text"], "← tool error");
}

#[test]
fn remote_activity_review_skips_hidden_blocks_and_wait_entries_at_original_indices() {
    let claude = json!({"type":"assistant","message":{"content":[
        {"type":"tool_use","name":"Read"},
        {"type":"tool_use","name":"Agent","isSidechain":true,"input":{"description":"private"}},
        {"type":"tool_use","name":"private","isMeta":true},
        {"type":"text","role":"developer","text":"private"},
        {"type":"tool_use","name":"Agent","input":{"description":"Review"}}
    ]}});
    let wait = json!({"type":"event_msg","payload":{"type":"collab_waiting_end","agent_statuses":[
        {"agent_nickname":"One","status":{"completed":"private"}},
        {"agent_nickname":"private","status":{"completed":"private"},"isMeta":true},
        {"agent_nickname":"private","status":"shutdown","isSidechain":true},
        {"agent_nickname":"private","status":"shutdown","role":"system"},
        {"agent_nickname":"Review","status":{"completed":"private"}}
    ]}});
    for (codex, v) in [(false, claude), (true, wait)] {
        let visible = rows(&v, codex);
        assert_eq!(visible.len(), 2);
        assert_eq!(visible[0]["index"], 0);
        assert_eq!(visible[1]["index"], 4);
        assert_eq!(visible[1]["activity"]["name"], "Review");
        let previous: Vec<_> = messages(&v, codex, 4)
            .rev()
            .map(|(index, _)| index)
            .collect();
        assert_eq!(previous, [0]);
    }
}

#[test]
fn remote_activity_excludes_hidden_records_and_unsafe_names_from_metadata_and_fallback() {
    let complete =
        notification("<status>completed</status><summary>Agent \"private\" completed</summary>");
    for (codex, v) in [
        (false, complete.clone()),
        (false, claude_result("completed", false)),
        (
            true,
            json!({"type":"event_msg","payload":{"type":"sub_agent_activity","kind":"completed","agent_path":"/root/private"}}),
        ),
        (
            true,
            json!({"type":"response_item","payload":{"type":"function_call","name":"private"}}),
        ),
    ] {
        for flag in ["isMeta", "isSidechain"] {
            let mut hidden = v.clone();
            hidden[flag] = json!(true);
            assert!(rows(&hidden, codex).is_empty());
        }
    }
    let mut hidden = complete;
    hidden["message"]["role"] = json!("developer");
    assert!(rows(&hidden, false).is_empty());
    assert!(codex(json!({"type":"message","role":"developer","content":[
        {"type":"input_text","text":"private"}
    ]}))
    .is_empty());
    for name in [
        "Open C:\\Users\\private",
        "Read /home/private",
        "Look at toolu_private",
        "call_private",
        "Inspect 018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f",
        "private\ninstructions",
        "private\u{202e}",
        "<private/>",
        &"private".repeat(100),
    ] {
        let tools = rows(
            &json!({"type":"assistant","message":{"content":[
                {"type":"tool_use","name":"Agent","input":{"description":name}},
                {"type":"tool_use","name":name}
            ]}}),
            false,
        );
        assert!(tools[0]["activity"].get("name").is_none());
        assert_eq!(tools[1]["content"]["text"], "→ tool");
        let follow = codex(
            json!({"type":"function_call","name":"followup_task","namespace":"functions",
            "arguments":json!({"target":name,"message":"private"}).to_string()}),
        );
        assert!(follow[0]["activity"].get("name").is_none());
    }
}

#[test]
fn queued_human_prompt_keeps_transcript_order_without_queue_metadata() {
    let queued = json!({"type":"attachment","timestamp":"2026-12-22T22:44:22.397Z",
        "attachment":{"type":"queued_command", "prompt":"Status overview",
            "source_uuid":"private", "commandMode":"prompt", "origin":{"kind":"human"}, "humanTurn":true}});
    let mut timeline = Vec::new();
    for record in [
        json!({"type":"queue-operation","operation":"enqueue","content":"Status overview"}),
        json!({"type":"queue-operation","operation":"remove","content":"Status overview"}),
        queued.clone(),
        json!({"type":"assistant","message":{"content":"Overview follows"}}),
        json!({"type":"user","message":{"content":"Give me a status overview"}}),
    ] {
        timeline.extend(messages(&record, false, usize::MAX).map(|(_, row)| row.content.text));
    }
    assert_eq!(
        timeline,
        [
            "Status overview",
            "Overview follows",
            "Give me a status overview"
        ]
    );
    assert_eq!(rows(&queued, false)[0]["content"]["role"], "user");
    assert_eq!(
        messages(&queued, false, 1)
            .next()
            .unwrap()
            .1
            .content
            .at
            .as_deref(),
        Some("2026-12-22T22:44:22.397Z")
    );
    assert!(messages(&queued, false, 0).next().is_none());
    assert!(rows(&queued, true).is_empty());
    let mut hidden = queued.clone();
    hidden["role"] = json!("developer");
    assert!(thread::messages(&hidden, false, 1).next().is_none());
    hidden = queued.clone();
    hidden["attachment"]["isMeta"] = Value::Null;
    assert!(thread::messages(&hidden, false, 1).next().is_none());
    for (field, value) in [
        ("type", json!("other")),
        ("humanTurn", json!(false)),
        ("isMeta", json!(true)),
        ("origin", json!({"kind":"agent"})),
        ("commandMode", json!("system")),
        ("prompt", json!([{"type":"text","text":"private"}])),
    ] {
        let mut hidden = queued.clone();
        hidden["attachment"][field] = value;
        assert!(rows(&hidden, false).is_empty());
    }
}
