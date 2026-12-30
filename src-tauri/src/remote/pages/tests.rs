use super::*;
use crate::remote::update;
use serde_json::json;
use std::{collections::HashSet, fs, io::Write};

const ID: &str = "018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f";
const AT: &str = "2026-12-20T08:13:34.120Z";
const FIRST: &str = r#"{"type":"user","message":{"content":"first"}}"#;
const LAST: &str = r#"{"type":"assistant","message":{"content":"last"}}"#;

#[test]
fn remote_codex_image_receipt_requires_one_visible_image_in_the_same_record() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("codex.jsonl");
    let meta = json!({"type":"session_meta","payload":{"id":ID}});
    let text = |s: &str| json!({"type":"input_text","text":s});
    let label = text("[Image #1]");
    let open = text("<image name=[Image #1] path=private.jpg>");
    let close = text("</image>");
    let image = json!({"type":"input_image","image_url":"data:image/jpeg;base64,cHJpdmF0ZQ=="});
    for (blocks, expect) in [
        (json!([open, image, close, label]), true),
        (json!([image, label]), true),
        (json!([label]), false),
        (json!([open, close, label]), false),
        (json!([image, image, label]), false),
        (json!([image, text("caption"), label]), false),
        (json!([image, text("[Image #2]")]), false),
        (
            json!([{"type":"input_image","image_url":"https://private"},label]),
            false,
        ),
        (
            json!([{"type":"input_image","isMeta":true,"image_url":"data:image/png;base64,eA=="},label]),
            false,
        ),
    ] {
        let line = json!({"type":"response_item","timestamp":AT,"payload":{
            "type":"message","role":"user","content":blocks}});
        fs::write(&path, format!("{meta}\n{line}")).unwrap();
        let (_, page) = update(
            Ok(Some(path.clone())),
            "codex",
            ID,
            None,
            Request::default(),
        )
        .unwrap();
        let wire = serde_json::to_value(page.unwrap()).unwrap();
        let rows = wire["messages"].as_array().unwrap();
        assert_eq!(
            rows.last().unwrap().get("codexImage"),
            expect.then_some(&Value::Bool(true))
        );
        assert!(!wire.to_string().contains("private"));
        assert!(!wire.to_string().contains("base64"));
    }
}

#[test]
fn remote_activity_claude_request_is_visible_but_the_desktop_reader_is_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("parent.jsonl");
    let line = json!({"type":"assistant","timestamp":AT,"message":{"content":[
        {"type":"tool_use","id":"private-id","name":"Agent","input":{
            "description":"Inspect keyboard behavior","prompt":"private instructions",
            "run_in_background":true
        }}
    ]}})
    .to_string();
    fs::write(&path, &line).unwrap();
    let mut desktop = vec![];
    thread::parse_claude_line(&line, &mut desktop);
    assert_eq!(
        serde_json::to_value(desktop).unwrap(),
        json!([{"role":"tool","text":"→ Agent","at":AT}])
    );
    let page = read(&path, None);
    let row = &serde_json::to_value(&page).unwrap()["messages"][0];
    assert_eq!(
        row["activity"],
        json!({"kind":"subagent","action":"spawn","state":"requested","name":"Inspect keyboard behavior"})
    );
    assert_eq!(row["text"], "Subagent requested: Inspect keyboard behavior");
    assert_eq!(row["role"], "tool");
    assert_eq!(row["at"], AT);
    assert!(!serde_json::to_string(&page).unwrap().contains("private"));
}

fn read(path: &Path, before: Option<&str>) -> Page {
    let request = Request {
        before,
        ..Request::default()
    };
    let (_, page) = update(Ok(Some(path.into())), "claude-code", ID, None, request).unwrap();
    let page = page.unwrap();
    assert!(page.found);
    assert!(page.messages.len() <= MAX_MESSAGES);
    assert!(serde_json::to_vec(&page).unwrap().len() <= MAX_CHARS);
    assert!(page.older.is_none() || page.older.as_deref() != before);
    page
}

fn next(path: &Path, page: &Page) -> Page {
    read(
        path,
        Some(page.older.as_deref().expect("missing continuation")),
    )
}

// Feed the same synthetic parent file to both read directions. The normal
// catalog additionally verifies folder membership before returning a preview.
fn activity_page(path: &Path, codex: bool, before: Option<&str>) -> Page {
    let file = File::open(path).unwrap();
    let meta = file.metadata().unwrap();
    let request = Request {
        before,
        ..Request::default()
    };
    let pager = || Pager::new(&file, &meta, path, codex, ID, None, request).unwrap();
    let live = pager().read().unwrap();
    let mut preview = pager().preview();
    let mut offset = 0;
    for line in fs::read_to_string(path).unwrap().split_inclusive('\n') {
        let record = line.trim_end_matches(['\r', '\n']).as_bytes();
        let value = serde_json::from_slice(record).unwrap();
        preview
            .record(&value, offset + record.len() as u64, record)
            .unwrap();
        offset += line.len() as u64;
    }
    assert_eq!(live, preview.finish().unwrap());
    assert!(live.messages.len() <= MAX_MESSAGES);
    let wire = serde_json::to_string(&live).unwrap();
    assert!(wire.len() <= MAX_CHARS);
    assert!(!wire.contains("private"));
    live
}

#[test]
fn remote_activity_review_timestamps_are_validated_in_live_and_preview_rows() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("parent.jsonl");
    let offset = "2026-12-20T10:13:34.987654+02:00";
    for (codex, mut call, mut event) in [
        (
            true,
            json!({"type":"response_item","payload":{"type":"function_call","name":"read"}}),
            json!({"type":"event_msg","payload":{"type":"sub_agent_activity","kind":"completed","agent_path":"/root/reviewer"}}),
        ),
        (
            false,
            json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Agent","input":{"description":"Review"}}]}}),
            json!({"type":"user","message":{"content":
                "<task-notification><task-id>private</task-id><status>completed</status><summary>Agent \"Review\" finished</summary></task-notification>"
            }}),
        ),
    ] {
        let mut file = File::create(&path).unwrap();
        for stamp in [
            "C:/private",
            ID,
            "2026-01-12T12:23:00Z private",
            "2026-13-40T77:88:99Z",
            AT,
            offset,
        ] {
            call["timestamp"] = json!(stamp);
            event["timestamp"] = json!(stamp);
            writeln!(file, "{call}\n{event}").unwrap();
        }
        drop(file);
        let page = activity_page(&path, codex, None);
        assert_eq!(page.messages.len(), 12);
        assert!(page.messages.iter().all(|row| row.activity.is_some()));
        assert!(!serde_json::to_string(&page).unwrap().contains(ID));
        let stamps: Vec<_> = page
            .messages
            .iter()
            .filter_map(|row| row.content.at.as_deref())
            .collect();
        assert_eq!(stamps, [AT, AT, offset, offset]);
    }
}

#[test]
fn remote_activity_codex_sparse_wait_pages_join_without_repeating_status_or_changing_keys() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("rollout.jsonl");
    let mut statuses =
        vec![json!({"agent_nickname":"Atlas","status":{"completed":"private"}}); 120];
    statuses.insert(59, json!({"status":"running"}));
    statuses.insert(60, json!({"status":"pending_init"}));
    let wait = json!({"type":"event_msg","timestamp":AT,"payload":{"type":"collab_waiting_end",
        "agent_statuses":statuses, "statuses":{"private-id":{"completed":"private"}}}});
    let mut desktop = vec![];
    thread::parse_codex_line(&wait.to_string(), &mut desktop);
    assert!(desktop.is_empty());
    fs::write(&path, wait.to_string()).unwrap();
    let tail = activity_page(&path, true, None);
    let append = json!({"type":"event_msg","payload":{
        "type":"sub_agent_activity","kind":"completed","agent_path":"/root/reviewer"
    }});
    write!(
        File::options().append(true).open(&path).unwrap(),
        "\r\n{append}\r\n"
    )
    .unwrap();
    let newer = activity_page(&path, true, None);
    assert_eq!(newer.messages[..59], tail.messages[1..]);
    assert_eq!(
        newer.messages[59].content.text,
        "Subagent completed: reviewer"
    );
    let older = activity_page(&path, true, tail.older.as_deref());
    assert!(older.older.is_none());
    let keys: HashSet<_> = older
        .messages
        .iter()
        .chain(&tail.messages)
        .map(|row| {
            assert_eq!(row.content.at.as_deref(), Some(AT));
            assert_eq!(row.content.text, "Subagent completed: Atlas");
            &row.key
        })
        .collect();
    assert_eq!(keys.len(), 120);
}

#[test]
fn remote_activity_claude_pages_charge_the_full_wire_size_and_keep_one_request_per_launch() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("parent.jsonl");
    let tool = json!({"type":"tool_use","name":"Agent","input":{"description":"界".repeat(96)}});
    let mut blocks = vec![tool; 30];
    blocks.push(json!({"type":"text","text":"\u{1}".repeat(20_000)}));
    let calls = json!({"type":"assistant","message":{"content":blocks}});
    let result = json!({"type":"user","message":{"content":[{"type":"tool_result","content":"private"}]},
        "toolUseResult":{"agentId":"private","status":"async_launched","description":"private"}});
    let done = json!({"type":"user","message":{"content":
        "<task-notification><task-id>private</task-id><status>completed</status><summary>Agent \"Review\" completed</summary><result>private</result></task-notification>"
    }});
    fs::write(&path, format!("{FIRST}\n{calls}\n{result}\n{done}")).unwrap();
    let tail = activity_page(&path, false, None);
    assert_eq!(
        tail.messages.last().unwrap().content.text,
        "Subagent completed: Review"
    );
    let older = activity_page(&path, false, tail.older.as_deref());
    assert!(older.older.is_none());
    assert_eq!(older.messages.len() + tail.messages.len(), 33);
    assert_eq!(older.messages[0].content.text, "first");
    assert!(older.messages[0].activity.is_none());
    assert_eq!(
        tail.messages[tail.messages.len() - 2].content.text.len(),
        20_000
    );
}

#[test]
fn remote_pages_codex_appends_keep_duplicate_block_keys_and_mid_record_cursors() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("rollout.jsonl");
    let meta = json!({"type":"session_meta","payload":{"id":ID}});
    let mut blocks = vec![json!({"type":"output_text","text":"equal\n🦀"}); 119];
    blocks.insert(58, json!({"type":"image","url":"ignored"}));
    blocks.insert(60, json!({"type":"output_text","text":"   "}));
    let row = json!({"type":"response_item","timestamp":"T",
        "payload":{"type":"message","role":"assistant","content":blocks}});
    let tool = json!({"type":"response_item","payload":{"type":"function_call","name":"call"}});
    fs::write(&path, format!("{meta}\r\nbad\r\n{tool}\r\n{row}")).unwrap();
    let query = |before, previous| {
        let request = Request {
            before,
            ..Request::default()
        };
        let (version, result) =
            update(Ok(Some(path.clone())), "codex", ID, previous, request).unwrap();
        (version, result.unwrap())
    };
    let (_, tail) = query(None, None);
    assert_eq!(tail.messages.len(), MAX_MESSAGES);
    write!(
        File::options().append(true).open(&path).unwrap(),
        "\r\n{tool}\r\n"
    )
    .unwrap();
    let (version, newer) = query(None, None);
    assert_eq!(newer.messages[..59], tail.messages[1..]);
    let (_, older) = query(tail.older.as_deref(), Some(&version));
    assert_eq!(older.messages.len(), MAX_MESSAGES);
    assert!(older.older.is_none());
    assert_eq!(older.messages[0].content.text, "→ call");
    let keys: HashSet<_> = older
        .messages
        .iter()
        .chain(&tail.messages)
        .map(|m| &m.key)
        .collect();
    assert_eq!(keys.len(), 120);
    assert!(tail
        .messages
        .iter()
        .all(|m| m.content.text == "equal\n🦀" && m.content.at.as_deref() == Some("T")));
}

#[test]
fn remote_pages_reject_invalid_cross_scope_replaced_and_rewritten_cursors() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a.jsonl");
    let data = format!("{FIRST}\n{}", format!("{LAST}\n").repeat(60));
    fs::write(&path, &data).unwrap();
    let cursor = read(&path, None).older.unwrap();
    assert_eq!(cursor.len(), 64);
    let accepts = |id: &str, account: Option<&str>, before: &str| {
        update(
            Ok(Some(path.clone())),
            "claude-code",
            id,
            None,
            Request {
                account,
                before: Some(before),
                ..Request::default()
            },
        )
        .is_ok()
    };
    assert!(accepts(ID, None, &cursor));
    assert!(!accepts(ID, Some("other-profile"), &cursor));
    assert!(!accepts(
        "018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e60",
        None,
        &cursor
    ));
    for malformed in [
        "",
        "../not-a-file",
        &"f".repeat(64),
        &"é".repeat(32),
        &cursor[1..],
    ] {
        assert!(!accepts(ID, None, malformed));
    }
    let altered = format!("{}00000002{}", &cursor[..16], &cursor[24..]);
    assert!(!accepts(ID, None, &altered));
    fs::write(&path, data.replacen('\n', " ", 1)).unwrap();
    assert!(!accepts(ID, None, &cursor));
    fs::write(&path, data.replace("first", "other")).unwrap();
    assert!(!accepts(ID, None, &cursor));
    fs::rename(&path, dir.path().join("old")).unwrap();
    fs::write(&path, &data).unwrap();
    assert!(!accepts(ID, None, &cursor));
    fs::write(&path, "").unwrap();
    assert!(!accepts(ID, None, &cursor));
}

#[test]
fn remote_pages_review_reject_same_length_mid_record_rewrite_with_unchanged_suffix() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a.jsonl");
    let block = json!({"type":"text","text":"repeat"});
    let original = json!({"type":"assistant","message":{"content":vec![block.clone(); 62]},
        "attachment":"A".repeat(4096)})
    .to_string();
    fs::write(&path, &original).unwrap();
    let cursor = read(&path, None).older.unwrap();
    // Drop the first block but pad its space, preserving every subsequent
    // byte offset while shifting all remaining block numbers.
    let prefix = format!("{block},");
    let changed = original.replacen(&prefix, &" ".repeat(prefix.len()), 1);
    assert_ne!(original, changed);
    assert_eq!(original.len(), changed.len());
    assert_eq!(&original[256..], &changed[256..]);
    fs::write(&path, &changed).unwrap();
    let request = Request {
        before: Some(&cursor),
        ..Request::default()
    };
    assert!(update(Ok(Some(path)), "claude-code", ID, None, request).is_err());
}

#[test]
fn remote_pages_review_valid_oversized_attachment_reports_omission_and_keeps_history_reachable() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a.jsonl");
    let oversized = json!({"type":"user","message":{"content":[
        {"type":"text","text":"caption"},
        {"type":"image","source":{"type":"base64","data":"A".repeat(MAX_LINE)}}
    ]}});
    fs::write(&path, format!("{FIRST}\n{oversized}\n{LAST}")).unwrap();
    let mut page = read(&path, None);
    assert_eq!(page.messages[0].content.text, "last");
    let mut omitted = false;
    for _ in 0..3 {
        omitted |= page.truncated;
        if page.older.is_none() {
            break;
        }
        page = next(&path, &page);
    }
    assert!(omitted);
    assert!(page.older.is_none());
    assert_eq!(page.messages[0].content.text, "first");
}

#[test]
fn remote_pages_retry_an_exactly_eight_mib_record_split_across_reads() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a.jsonl");
    let mut file = File::create(&path).unwrap();
    writeln!(file, "{FIRST}").unwrap();
    let line = r#"{"type":"assistant","message":{"content":"boundary"}}"#;
    write!(file, "{line}").unwrap();
    file.write_all(&vec![b' '; MAX_LINE - line.len()]).unwrap();
    write!(file, "\r\n{LAST}\r\n").unwrap();
    drop(file);
    let tail = read(&path, None);
    assert_eq!(tail.messages.len(), 1);
    assert_eq!(tail.messages[0].content.text, "last");
    let middle = next(&path, &tail);
    assert_eq!(middle.messages.len(), 1);
    assert_eq!(middle.messages[0].content.text, "boundary");
    let start = next(&path, &middle);
    assert_eq!(start.messages[0].content.text, "first");
    assert!(start.older.is_none());
    assert!(!tail.truncated && !middle.truncated && !start.truncated);
}

#[test]
fn remote_pages_progress_across_giant_line_and_sparse_runs_without_parsing_fragments() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a.jsonl");
    let mut file = File::create(&path).unwrap();
    writeln!(file, "{FIRST}").unwrap();
    writeln!(
        file,
        "{}",
        "{\"type\":\"metadata\"}\n".repeat(2 * MAX_LINES)
    )
    .unwrap();
    // A JSON-looking prefix at the *exact* cut must never be treated as a
    // complete record. An invalid UTF-8 byte and unfinished EOF are harmless.
    write!(file, "{LAST}").unwrap();
    file.seek(SeekFrom::Current(2 * (MAX_LINE as i64 + 3)))
        .unwrap();
    write!(file, "\n{LAST}\n").unwrap();
    file.write_all(b"\xff\n{\"type\":").unwrap();
    drop(file);
    let mut page = read(&path, None);
    assert_eq!(page.messages.len(), 1);
    assert_eq!(page.messages[0].content.text, "last");
    let mut seen = HashSet::new();
    let mut truncated = false;
    while let Some(ref cursor) = page.older {
        assert!(seen.insert(cursor.clone()) && seen.len() < 10);
        truncated |= page.truncated;
        page = next(&path, &page);
        if page.older.is_some() {
            assert!(page.messages.is_empty());
        }
    }
    assert!(truncated && seen.len() >= 4);
    assert_eq!(page.messages.len(), 1);
    assert_eq!(page.messages[0].content.text, "first");
}

#[test]
fn remote_pages_count_json_escapes_cap_timestamp_and_page_tool_blocks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a.jsonl");
    let mut blocks = vec![json!({"type":"tool_use","name":"tool"}); 120];
    blocks.push(json!({"type":"text","text":"\u{1}".repeat(20_000)}));
    blocks.push(json!({"type":"text","text":"🐾".repeat(20_000)}));
    let row = json!({"type":"assistant","timestamp":"x".repeat(4096),"message":{"content":blocks}});
    fs::write(&path, row.to_string()).unwrap();
    let first = read(&path, None);
    assert_eq!(first.messages.len(), 1);
    assert_eq!(first.messages[0].content.text, "🐾".repeat(20_000));
    let second = next(&path, &first);
    assert_eq!(
        second.messages.last().unwrap().content.text,
        "\u{1}".repeat(20_000)
    );
    let mut count = 1;
    let mut page = second;
    loop {
        assert!(page.messages.iter().all(|m| m.content.at.is_none()));
        count += page.messages.len();
        if page.older.is_none() {
            break;
        }
        page = next(&path, &page);
    }
    assert_eq!(count, 122);
}
