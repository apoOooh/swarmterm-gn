use super::*;
use serde_json::json;

fn claude(name: &str, input: Value) -> (Option<String>, Vec<Value>) {
    recorded(name, input, Value::Null)
}

fn recorded(name: &str, input: Value, meta: Value) -> (Option<String>, Vec<Value>) {
    let block = json!({"type":"tool_use","id":"toolu_1","name":name,"input":input});
    let call = Call::claude(&block).unwrap();
    (call.summary(), wire(&call.blocks(&meta)))
}

fn codex(body: Value) -> (Option<String>, Vec<Value>) {
    let call = Call::codex(&body).unwrap();
    (call.summary(), wire(&call.blocks(&Value::Null)))
}

fn wire(blocks: &[Block]) -> Vec<Value> {
    blocks
        .iter()
        .map(|b| serde_json::to_value(b).unwrap())
        .collect()
}

fn block(kind: &str, label: &str, text: &str) -> Value {
    json!({"kind":kind,"label":label,"text":text})
}

#[test]
fn remote_tool_shell_calls_show_the_command_first_for_every_recorded_shape() {
    let (summary, blocks) = claude(
        "Bash",
        json!({"command":"git status\ngit diff","description":"Check changes","timeout":5}),
    );
    assert_eq!(summary.unwrap(), "git status");
    assert_eq!(
        blocks,
        [
            block("command", "Command", "git status\ngit diff"),
            block("field", "Description", "Check changes"),
            block("field", "Timeout", "5"),
        ]
    );
    for (args, expected) in [
        (json!({"command":["bash","-lc","ls -la"]}), "ls -la"),
        (json!({"command":["pwsh.exe","-Command","dir"]}), "dir"),
        (json!({"cmd":"ls"}), "ls"),
        (json!({"command":["cat","my file"]}), "cat 'my file'"),
        (
            json!({"command":["C:\\Windows\\cmd.exe","/C","ver"]}),
            "ver",
        ),
        (json!({"command":["grep","-c","TODO"]}), "grep -c TODO"),
        (json!({"command":["make","-C","sub"]}), "make -C sub"),
    ] {
        let (summary, blocks) = codex(
            json!({"type":"function_call","name":"exec_command","arguments":args.to_string()}),
        );
        assert_eq!(summary.as_deref(), Some(expected));
        assert_eq!(blocks, [block("command", "Command", expected)]);
        let local = json!({"type":"local_shell_call","action":args});
        assert_eq!(codex(local).0.as_deref(), Some(expected));
    }
}

#[test]
fn remote_tool_edits_become_diffs_and_prefer_the_recorded_patch() {
    let input = json!({"file_path":"C:/work/src/app.ts","old_string":"a\nold\nz","new_string":"a\nnew\nmore\nz","replace_all":false});
    let (summary, blocks) = claude("Edit", input.clone());
    assert_eq!(summary.unwrap(), "src/app.ts");
    assert_eq!(
        blocks,
        [
            block("field", "Path", "C:/work/src/app.ts"),
            block("diff", "Changes", " a\n-old\n+new\n+more\n z\n"),
        ]
    );
    let meta = json!({"structuredPatch":[{"oldStart":7,"oldLines":1,"newStart":7,"newLines":1,"lines":["-old","+new"]}]});
    let (_, blocks) = recorded("Edit", input, meta);
    assert_eq!(blocks[1]["text"], "@@ -7,1 +7,1 @@\n-old\n+new\n");
    let edits = json!([{"old_string":"a","new_string":"b"},{"old_string":"c","new_string":""}]);
    let (_, blocks) = claude("MultiEdit", json!({"file_path":"x.rs","edits":edits}));
    assert_eq!(blocks[1]["text"], "-a\n+b\n");
    assert_eq!(blocks[2]["text"], "-c\n");
    let (_, blocks) = claude("Edit", json!({"file_path":"x.rs","edits":"odd"}));
    assert_eq!(blocks[1], block("field", "Edits", "odd"));
    let (_, blocks) = claude(
        "Write",
        json!({"file_path":"x.rs","content":"fn main() {}\n"}),
    );
    assert_eq!(blocks[1], block("code", "Content", "fn main() {}\n"));
}

#[test]
fn remote_tool_patches_are_recognized_in_all_three_codex_forms() {
    let patch = "*** Begin Patch\n*** Update File: src/one.rs\n@@\n-a\n+b\n*** Add File: two.rs\n+x\n*** End Patch";
    for body in [
        json!({"type":"custom_tool_call","name":"apply_patch","input":patch}),
        json!({"type":"function_call","name":"apply_patch","arguments":json!({"input":patch}).to_string()}),
        json!({"type":"function_call","name":"shell","arguments":json!({"command":["apply_patch",patch]}).to_string()}),
    ] {
        let (summary, blocks) = codex(body);
        assert_eq!(summary.unwrap(), "src/one.rs +1 more");
        assert_eq!(blocks, [block("diff", "Patch", patch)]);
    }
}

#[test]
fn remote_tool_scripts_lift_out_only_literal_commands() {
    let script =
        |source: &str| codex(json!({"type":"custom_tool_call","name":"exec","input":source}));
    let source = "// @exec: {}\nconst r = await tools.exec_command({cmd: \"rg \\\"cmd:\\\" src\\nls\", workdir: 'x'})";
    let (summary, blocks) = script(source);
    assert_eq!(summary.unwrap(), "rg \"cmd:\" src");
    assert_eq!(
        blocks,
        [
            block("command", "Command", "rg \"cmd:\" src\nls"),
            block("code", "Script", source)
        ]
    );
    let (summary, blocks) = script(r#"await eval(load("sh"))("git log", 5)"#);
    assert_eq!(summary.unwrap(), "git log");
    assert_eq!(blocks[0], block("command", "Argument", "git log"));
    let patch = "await tools.apply_patch(`*** Begin Patch\n*** Delete File: a.rs\n*** End Patch`)";
    let (summary, blocks) = script(patch);
    assert_eq!(summary.unwrap(), "a.rs");
    assert_eq!(blocks[0]["kind"], "diff");
    for source in [
        "\n// note\nawait tools.exec_command({cmd: `ls ${dir}`})",
        "\n\nawait tools.exec_command({cmd: name})",
        "text(cmdline)",
        "tools.exec_command({cmd: \"open",
        "eval(load(",
        "x = \"\\u12\"; cmd: \"\\u12\"",
    ] {
        let (summary, blocks) = script(source);
        assert!(summary.is_some());
        assert_eq!(blocks, [block("code", "Script", source)], "{source}");
    }
}

#[test]
fn remote_tool_searches_and_unknown_tools_stay_readable() {
    let (summary, blocks) = claude(
        "Grep",
        json!({"output_mode":"content","path":"C:/work/src","pattern":"fn main"}),
    );
    assert_eq!(summary.unwrap(), "fn main in work/src");
    assert_eq!(
        blocks,
        [
            block("field", "Path", "C:/work/src"),
            block("field", "Pattern", "fn main"),
            block("field", "Output mode", "content"),
        ]
    );
    let (summary, blocks) = claude(
        "mcp__board__create",
        json!({"title":"Fix","labels":["a"],"body":"one\ntwo","none":null}),
    );
    assert_eq!(summary.unwrap(), "Fix");
    assert_eq!(
        blocks,
        [
            block("field", "Title", "Fix"),
            block("json", "Labels", "[\n  \"a\"\n]"),
            block("code", "Body", "one\ntwo"),
        ]
    );
    let (summary, blocks) = claude("ListAgents", json!({}));
    assert_eq!(summary, None);
    assert_eq!(blocks, [json!({"kind":"note","text":"No input"})]);
    let (_, blocks) = codex(json!({"type":"function_call","name":"wait","arguments":"{broken"}));
    assert_eq!(blocks[0]["text"], "{broken");
}

#[test]
fn remote_tool_text_is_inert_and_binary_is_a_placeholder() {
    let raw = "\u{1b}[31mred\u{1b}[0m\u{1b}]0;title\u{7}\u{9b}\u{202e}\tok\r\n<img src=x>";
    assert_eq!(printed(raw), "red\tok\n<img src=x>");
    assert_eq!(printed("10%\r100%\n\u{1b}]0;open\nnext"), "100%\n\nnext");
    // Input is evidence of what ran. Hidden characters become visible.
    assert_eq!(written("a\rb\r\nc\u{1b}[8md\u{202e}"), "a\nb\nc␛[8md");
    let (_, blocks) = claude("Write", json!({"content":"one\rtwo"}));
    assert_eq!(blocks[0]["text"], "one\ntwo");
    let wrapped = format!("{}\n", "QUJj1a+/".repeat(9)).repeat(20);
    assert!(binary(&wrapped).is_some());
    assert!(binary(&"word\n".repeat(400)).is_none());
    let hashes = format!("{}\n", "0a1b2c3d".repeat(8)).repeat(40);
    assert!(binary(&hashes).is_none());
    assert!(binary("data: see ;base64, below").is_none());
    let (summary, _) = claude("Bash", json!({"command":"\u{1b}[2Jls\u{202e}  -l"}));
    assert_eq!(summary.unwrap(), "␛[2Jls -l");
    let data = "iVBORw0KGgo".repeat(200);
    let result = claude_result(&json!({"type":"tool_result","content":[
        {"type":"text","text":"Shot"},
        {"type":"image","source":{"type":"base64","media_type":"image/png","data":data}},
        {"type":"tool_reference","tool_name":"Read"},
        {"type":"unknown","blob":data}
    ]}));
    let text = serde_json::to_string(&result.blocks).unwrap();
    assert!(!text.contains("iVBOR"), "{text}");
    assert_eq!(result.blocks[1].text, "Image · image/png · 2 KB");
    let url = format!("data:image/jpeg;base64,{data}");
    let result = codex_result(&json!({"output":[{"type":"input_image","image_url":url}]}));
    assert_eq!(result.blocks[0].text, "Image · image/jpeg · 2 KB");
    let (_, blocks) = claude("Upload", json!({"image":url,"nested":{"data":data}}));
    assert!(!serde_json::to_string(&blocks).unwrap().contains("iVBOR"));
}

#[test]
fn remote_tool_results_report_failures_without_reading_them_from_output() {
    let shell = |text: &str| codex_result(&json!({"output":text}));
    let failed = shell("Chunk ID: a\nProcess exited with code 2\nOutput:\nboom");
    assert!(failed.error);
    assert_eq!(wire(&failed.blocks)[0], block("field", "Exit code", "2"));
    assert!(!shell("Exit code: 0\nOutput:\nExit code: 1").error);
    assert!(!shell("Script completed\nOutput:\nScript failed").error);
    assert!(!shell("Exit code: 1").error);
    assert!(codex_result(&json!({"output":[{"type":"input_text","text":"Script failed\nWall time 1\nOutput:\n"}]})).error);
    let old = json!({"output":" text","metadata":{"exit_code":1}}).to_string();
    let old = shell(&old);
    assert!(old.error);
    assert_eq!(wire(&old.blocks)[1], block("output", "Output", " text"));
    let error =
        json!({"is_error":true,"content":"<tool_use_error>File not read\nmore</tool_use_error>"});
    assert_eq!(error_summary(&error).unwrap(), "File not read");
    let result = claude_result(&error);
    assert!(result.error);
    assert_eq!(result.blocks[0].text, "File not read\nmore");
    assert_eq!(
        claude_result(&json!({"content":""})).blocks[0].text,
        "No output"
    );
    let parsed = claude_result(&json!({"content":"{\"ok\":true}"}));
    assert_eq!(
        wire(&parsed.blocks)[0],
        block("json", "Output", "{\n  \"ok\": true\n}")
    );
}

#[test]
fn remote_tool_limits_keep_the_end_of_a_log_and_say_what_is_missing() {
    let log = format!("start {} end", "🦀".repeat(BLOCK_CHARS));
    let result = claude_result(&json!({"content":log}));
    let block = &result.blocks[0];
    assert_eq!(block.omitted, 10);
    assert!(block.text.starts_with("start") && block.text.ends_with(" end"));
    assert!(block.text.contains("10 characters not shown"));
    let long = "x y".repeat(BLOCK_CHARS);
    let (summary, blocks) = claude("Bash", json!({"command":long}));
    assert_eq!(summary.unwrap().chars().count(), SUMMARY_CHARS);
    assert_eq!(blocks[0]["omitted"], BLOCK_CHARS * 2);
    let mut many: Vec<_> = (0..90)
        .map(|_| Block::new(Kind::Code, None, &"\\\"".repeat(BLOCK_CHARS / 2)))
        .collect();
    let mut room = DETAIL_BYTES;
    assert!(fit(&mut many, &mut room));
    assert!(serde_json::to_vec(&many).unwrap().len() <= DETAIL_BYTES + 2);
    let mut log = vec![Block::new(
        Kind::Output,
        None,
        &format!("{}last error", "\"".repeat(50_000)),
    )];
    let mut room = 6_000;
    fit(&mut log, &mut room);
    let block = &log[0];
    assert!(block.text.ends_with("last error"));
    assert_eq!(block.text.matches("not shown").count(), 1);
    assert!(block
        .text
        .contains(&format!("… {} characters", block.omitted)));
    let source = "cmd ".repeat(200_000);
    assert!(script(&source).is_empty());
}
