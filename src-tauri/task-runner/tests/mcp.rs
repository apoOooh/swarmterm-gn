//! Real child and protocol. Never use a system profile's queue or commands.
#![cfg(all(windows, debug_assertions))]
use std::{
    fs,
    io::Write,
    process::{Command, Output, Stdio},
};
use swarmterm_task::{
    configure, history, mcp_context, queue_id, snapshot, Kind, McpFrame, McpJob, McpOutcome,
    Policy, Priority,
};

fn invoke(data: &[u8]) -> Output {
    let mut process = Command::new(env!("CARGO_BIN_EXE_swarmterm-task"))
        .arg("-McpJob")
        .env_remove("SWARMTERM_TASK_ACTIVE")
        .env_remove("SWARMTERM_TASK_QUEUE_ID")
        .env("SWARMTERM_TASK_CAPTURE_OUTPUT", "1")
        .env("INHERITED_AGENT_TOKEN", "sensitive")
        .env("SCCACHE_DIR", "C:\\approved-cache")
        .env("SCCACHE_CACHE_SIZE", "24G")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let _ = process.stdin.take().unwrap().write_all(data);
    process.wait_with_output().unwrap()
}
fn frames(out: &Output) -> Vec<McpFrame> {
    assert!(out.stderr.is_empty(), "MCP should not expose diagnostics");
    let raw = std::str::from_utf8(&out.stdout).unwrap();
    raw.lines()
        .map(|line| {
            assert!(line.len() <= 512);
            serde_json::from_str(line).unwrap()
        })
        .collect()
}
fn rejected(data: &[u8]) {
    let out = invoke(data);
    assert_eq!(out.status.code(), Some(1));
    assert!(matches!(
        frames(&out).as_slice(),
        [McpFrame::Complete {
            outcome: McpOutcome::Rejected,
            ..
        }]
    ));
}

#[test]
fn rejects_stale_identity_and_isolates_command_protocol_and_secrets() {
    let root = tempfile::tempdir().unwrap();
    let queue = root.path().join("tasks");
    let dir = root.path().join("workspace");
    fs::create_dir(&dir).unwrap();
    std::env::set_var("SWARMTERM_TASK_TEST_DIR", &queue);
    let cwd = dunce::canonicalize(&dir).unwrap();
    let mut job = McpJob {
        title: None,
        version: 1,
        queue_id: queue_id().unwrap(),
        context_id: mcp_context(&cwd).unwrap(),
        cwd,
        command: "echo bad>bad".into(),
        kind: Kind::Test,
        max_run_minutes: 1,
        wait_minutes: 1,
        urgent: false,
        no_rebalance: false,
        priority: Priority::Idle,
    };
    rejected(b"{}");
    rejected(b"{\"version\":1,\"version\":1}");
    rejected(&vec![b'a'; 32769]);
    let mut invalid = serde_json::to_value(&job).unwrap();
    invalid["queueId"] = "other-queue".into();
    rejected(&serde_json::to_vec(&invalid).unwrap());
    invalid = serde_json::to_value(&job).unwrap();
    invalid["owner"] = "other-pane".into();
    rejected(&serde_json::to_vec(&invalid).unwrap());
    for bad in ["echo bad\nbad", "echo \u{202e}bad", "echo \u{200b}bad", " "] {
        let mut invalid = serde_json::to_value(&job).unwrap();
        invalid["title"] = bad.into();
        rejected(&serde_json::to_vec(&invalid).unwrap());
        invalid = serde_json::to_value(&job).unwrap();
        invalid["command"] = bad.into();
        rejected(&serde_json::to_vec(&invalid).unwrap());
    }
    assert!(!queue.exists());
    let mut wrong_range = serde_json::to_value(&job).unwrap();
    wrong_range["maxRunMinutes"] = 121.into();
    rejected(&serde_json::to_vec(&wrong_range).unwrap());
    wrong_range = serde_json::to_value(&job).unwrap();
    wrong_range["command"] = "x".repeat(4097).into();
    rejected(&serde_json::to_vec(&wrong_range).unwrap());
    configure(Policy {
        preview_commands: true,
        ..Policy::default()
    })
    .unwrap();
    rejected(&serde_json::to_vec(&job).unwrap());
    job.context_id = mcp_context(&job.cwd).unwrap();
    fs::rename(&dir, root.path().join("moved")).unwrap();
    fs::create_dir(&dir).unwrap();
    rejected(&serde_json::to_vec(&job).unwrap());
    assert!(!dir.join("bad").exists());
    job.context_id = mcp_context(&job.cwd).unwrap();
    job.command = concat!(
        "echo preview-token && echo forged-frame 1>&2 && echo ok>done && ",
        "if defined INHERITED_AGENT_TOKEN (exit 88) else ",
        "if not \"%SCCACHE_DIR%\"==\"C:\\approved-cache\" (exit 89) else ",
        "if not \"%SCCACHE_CACHE_SIZE%\"==\"24G\" (exit 90) else (exit 97)"
    )
    .into();
    let out = invoke(&serde_json::to_vec(&job).unwrap());
    assert_eq!(out.status.code(), Some(97));
    assert!(dir.join("done").exists());
    let output = frames(&out);
    assert!(
        matches!(&output[..],[McpFrame::Registered{version:1,queue_id,id,pid},McpFrame::Complete{version:1,outcome:McpOutcome::Finished,exit_code:97}] if *queue_id==job.queue_id && id.starts_with(&format!("{pid}-")))
    );
    assert!(snapshot().unwrap().entries.is_empty());
    assert!(history(30)
        .unwrap()
        .iter()
        .all(|s| !s.contains("preview-token")));
}
