//! Run with cargo test -p swarmterm-task --test remote_control -- --ignored
//! under -NoRebalance after installing the frontend dependencies.
#![cfg(all(windows, debug_assertions))]
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
};
use swarmterm_task::{capture, schedule, snapshot, State};

#[test]
#[ignore = "requires Node and frontend dependencies"]
fn remote_control() {
    let root = tempfile::tempdir().unwrap();
    std::env::set_var("SWARMTERM_TASK_TEST_DIR", root.path());
    let command = concat!(
        "(echo live-marker && powershell -NoProfile -Command ",
        "\"while (!(Test-Path done)) { Start-Sleep -Milliseconds 100 }\" && echo final-marker) > build.log 2>&1"
    );
    let mut runner = Command::new(env!("CARGO_BIN_EXE_swarmterm-task"))
        .current_dir(root.path())
        .env_remove("SWARMTERM_TASK_CAPTURE_OUTPUT")
        .env_remove("SWARMTERM_TASK_ACTIVE")
        .env_remove("SWARMTERM_TASK_QUEUE_ID")
        .env_remove("SSH_CONNECTION")
        .env_remove("SSH_CLIENT")
        .env_remove("SSH_TTY")
        .args([
            "-Kind",
            "test",
            "-MaxRunMinutes",
            "1",
            "-Title",
            "Remote checks",
            "-Run",
            command,
        ])
        .spawn()
        .unwrap();
    let mut node = Command::new("node")
        .arg("tests/remote_control.mjs")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut retained = None;
    for line in BufReader::new(node.stdout.take().unwrap()).lines() {
        let q: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let id = q["id"].as_str().unwrap_or_default();
        let result = match q["op"].as_str().unwrap() {
            "list" => {
                let rows: Vec<_> = snapshot()
                    .unwrap()
                    .entries
                    .into_iter()
                    .map(|e| {
                        let title = capture::read(&e.id, false, false, None).and_then(|d| d.title);
                        let minimum = 1
                            .max(e.min_cores)
                            .max(e.threads.div_ceil(4).min(e.physical_cores));
                        json!({
                            "key": e.id, "title": title, "urgent": e.urgent,
                            "state": if e.state == State::Running {"running"} else {"waiting"},
                            "mode": if e.manual_cores.is_some() {"manual"} else {"auto"},
                            "minimum": minimum, "cores": e.physical_cores, "target": e.manual_cores,
                            "pending": e.pending.is_some(), "reason": e.wait_reason
                        })
                    })
                    .collect();
                json!({"rows":rows})
            }
            "history" => {
                drop(retained.take());
                swarmterm_task::archive::list(0).unwrap()
            }
            "archive" => json!(swarmterm_task::archive::page(
                id,
                q["command"] == true,
                q["output"] == true,
                q["after"].as_u64(),
                q["before"].as_u64()
            )),
            "detail" => {
                if q["retain"] == true && retained.is_none() {
                    retained = capture::retain(id);
                }
                json!(capture::page(
                    id,
                    q["command"] == true,
                    q["output"] == true,
                    q["after"].as_u64(),
                    None
                ))
            }
            "schedule" => json!(schedule(
                id,
                q["action"].as_str().unwrap(),
                q["value"].as_u64().map(|v| v as usize),
                q["expected"].as_str()
            )
            .unwrap()),
            "finish" => {
                std::fs::write(root.path().join("done"), []).unwrap();
                Value::Null
            }
            _ => panic!("unexpected request {q}"),
        };
        writeln!(node.stdin.as_mut().unwrap(), "{result}").unwrap();
    }
    std::fs::write(root.path().join("done"), []).unwrap();
    assert!(runner.wait().unwrap().success());
    assert!(node.wait().unwrap().success());
}
