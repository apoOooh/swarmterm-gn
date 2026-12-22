use super::super::{Page, Request};
use super::*;
use serde_json::json;
use std::{fs, path::Path};

const ID: &str = "018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f";

fn with<T>(path: &Path, codex: bool, id: &str, run: impl FnOnce(Pager) -> T) -> T {
    let file = File::open(path).unwrap();
    let meta = file.metadata().unwrap();
    run(Pager::new(&file, &meta, path, codex, id, None, Request::default()).unwrap())
}

fn page(path: &Path, codex: bool) -> Page {
    with(path, codex, ID, |pager| pager.read()).unwrap()
}

fn read(path: &Path, codex: bool, handle: &str) -> Option<ToolDetail> {
    with(path, codex, ID, |pager| pager.detail(handle))
}

fn handles(page: &Page) -> Vec<String> {
    page.messages
        .iter()
        .filter_map(|m| match &m.activity {
            Some(Activity::Tool { detail, .. }) => detail.clone(),
            _ => None,
        })
        .collect()
}

fn write(path: &Path, rows: &[Value]) {
    let text: Vec<_> = rows.iter().map(Value::to_string).collect();
    fs::write(path, text.join("\n")).unwrap();
}

fn call(id: &str, command: &str) -> Value {
    json!({"type":"tool_use","id":id,"name":"Bash","input":{"command":command}})
}

fn result(id: &str, text: &str, error: bool) -> Value {
    json!({"type":"tool_result","tool_use_id":id,"content":text,"is_error":error})
}

fn record(kind: &str, blocks: Vec<Value>) -> Value {
    json!({"type":kind,"message":{"role":kind,"content":blocks}})
}

#[test]
fn remote_tool_details_pair_parallel_calls_by_id_and_never_by_position() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.jsonl");
    write(
        &path,
        &[
            record(
                "assistant",
                vec![call("toolu_a", "one"), call("toolu_b", "two")],
            ),
            // The ID in an unrelated text is not a result.
            record(
                "assistant",
                vec![
                    json!({"type":"text","text":"noted"}),
                    json!({"type":"thinking","thinking":"toolu_a"}),
                ],
            ),
            record("user", vec![result("toolu_b", "second", true)]),
            record("user", vec![result("toolu_a", "first", false)]),
            record("user", vec![result("toolu_unknown", "orphan", true)]),
            record("assistant", vec![call("toolu_c", "three")]),
        ],
    );
    let page = page(&path, false);
    let wire = serde_json::to_string(&page).unwrap();
    assert!(!wire.contains("toolu_"), "{wire}");
    let details: Vec<_> = handles(&page)
        .iter()
        .map(|handle| read(&path, false, handle).unwrap())
        .collect();
    assert_eq!(details.len(), 6);
    let show = |d: &ToolDetail| {
        (
            d.input.as_ref().map(|b| b[0].text.clone()),
            d.state,
            d.result.first().map(|b| b.text.clone()),
        )
    };
    let text = |s: &str| Some(s.to_owned());
    assert_eq!(show(&details[0]), (text("one"), State::Ok, text("first")));
    assert_eq!(
        show(&details[1]),
        (text("two"), State::Error, text("second"))
    );
    assert_eq!(
        show(&details[2]),
        (text("two"), State::Error, text("second"))
    );
    assert_eq!(show(&details[3]), (text("one"), State::Ok, text("first")));
    assert_eq!(show(&details[4]), (None, State::Error, text("orphan")));
    assert_eq!(show(&details[5]), (text("three"), State::Pending, None));
    assert_eq!(details[2].name.as_deref(), Some("Bash"));
    assert!(!serde_json::to_string(&details).unwrap().contains("toolu_"));
}

#[test]
fn remote_tool_details_read_codex_outputs_that_have_no_row() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("rollout.jsonl");
    let item = |payload: Value| json!({"type":"response_item","payload":payload});
    write(
        &path,
        &[
            item(
                json!({"type":"function_call","name":"exec_command","call_id":"call_1","arguments":"{\"cmd\":\"ls\"}"}),
            ),
            item(
                json!({"type":"custom_tool_call","name":"exec","call_id":"call_2","input":"text(1)"}),
            ),
            json!({"type":"event_msg","payload":{"type":"other","call_id":"call_1","output":"private"}}),
            item(
                json!({"type":"custom_tool_call_output","call_id":"call_2","output":[{"type":"input_text","text":"1"}]}),
            ),
            item(
                json!({"type":"function_call_output","call_id":"call_1","output":"Exit code: 3\nOutput:\nno"}),
            ),
        ],
    );
    let page = page(&path, true);
    let handles = handles(&page);
    assert_eq!(handles.len(), 2);
    let first = read(&path, true, &handles[0]).unwrap();
    assert_eq!(first.state, State::Error);
    assert_eq!(first.input.unwrap()[0].text, "ls");
    assert!(first.result[1].text.ends_with("no"));
    let second = read(&path, true, &handles[1]).unwrap();
    assert_eq!(
        (second.state, second.result[0].text.as_str()),
        (State::Ok, "1")
    );
}

#[test]
fn remote_tool_handles_survive_appends_but_not_other_scopes_or_rewrites() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.jsonl");
    let first = record("assistant", vec![call("toolu_a", "one")]);
    write(
        &path,
        &[
            first.clone(),
            record("assistant", vec![call("toolu_b", "two")]),
        ],
    );
    let before = page(&path, false);
    let handle = handles(&before)[0].clone();
    assert_eq!(read(&path, false, &handle).unwrap().state, State::Pending);
    let mut text = fs::read_to_string(&path).unwrap();
    text.push_str(&format!(
        "\r\n{}\r\n",
        record("user", vec![result("toolu_a", "done", false)])
    ));
    fs::write(&path, &text).unwrap();
    assert_eq!(handles(&page(&path, false))[0], handle);
    assert_eq!(read(&path, false, &handle).unwrap().result[0].text, "done");

    // A tool handle is not a page cursor.
    let file = File::open(&path).unwrap();
    let meta = file.metadata().unwrap();
    let request = Request {
        before: Some(&handle),
        ..Request::default()
    };
    let pager = Pager::new(&file, &meta, &path, false, ID, None, request);
    assert!(pager.and_then(Pager::read).is_none());
    // Neither is it valid for another session, another block or a forgery.
    let other = "018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e60";
    assert!(with(&path, false, other, |pager| pager.detail(&handle)).is_none());
    let mut moved = handle.clone();
    moved.replace_range(16..24, "00000002");
    let zero = "0".repeat(64);
    for bad in [moved.as_str(), &zero, "", "../chat.jsonl", &handle[..63]] {
        assert!(read(&path, false, bad).is_none());
    }
    fs::write(&path, text.replacen("one", "two", 1)).unwrap();
    assert!(read(&path, false, &handle).is_none());
}

#[test]
fn remote_tool_details_keep_hidden_records_and_metadata_off_the_phone() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.jsonl");
    let mut marked = call("toolu_b", "private");
    marked["input"]["isSidechain"] = json!(true);
    let mut role = call("toolu_r", "role argument");
    role["input"]["role"] = json!("system");
    let mut meta = record("user", vec![result("toolu_a", "private", false)]);
    meta["isMeta"] = json!(true);
    let mut side = record("user", vec![result("toolu_a", "private", false)]);
    side["toolUseResult"] = json!({"isSidechain":true});
    write(
        &path,
        &[
            record("assistant", vec![call("toolu_a", "ls"), marked, role]),
            meta,
            side,
        ],
    );
    let page = page(&path, false);
    assert!(!serde_json::to_string(&page).unwrap().contains("private"));
    let handles = handles(&page);
    assert_eq!(handles.len(), 2);
    let detail = read(&path, false, &handles[0]).unwrap();
    assert_eq!((detail.state, detail.result.len()), (State::Pending, 0));
}

#[test]
fn remote_tool_details_stop_searching_at_the_window_and_bound_the_reply() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.jsonl");
    let filler = record(
        "user",
        vec![json!({"type":"text","text":"x".repeat(MAX_LINE / 2)})],
    );
    let near = [
        record("assistant", vec![call("toolu_a", &"é ".repeat(60_000))]),
        record(
            "user",
            vec![result("toolu_a", &"\\\" ".repeat(60_000), true)],
        ),
    ];
    write(&path, &near);
    let handle = &handles(&page(&path, false))[0];
    let detail = read(&path, false, handle).unwrap();
    assert!(serde_json::to_vec(&detail).unwrap().len() <= tool::DETAIL_BYTES + 512);
    assert!(detail.input.unwrap()[0].omitted > 0 && detail.result[0].omitted > 0);
    let [first, last] = near;
    write(&path, std::slice::from_ref(&first));
    let handle = handles(&page(&path, false)).remove(0);
    write(
        &path,
        &[first, filler.clone(), filler.clone(), filler, last],
    );
    assert_eq!(read(&path, false, &handle).unwrap().state, State::Missing);
}
