//! Real console supervisor and disposable queue. No installed queue access.
//! Run under -NoRebalance so the test host retains the same topology as the owner.
#![cfg(all(windows, debug_assertions))]
mod support;
use std::{
    process::Command,
    thread,
    time::{Duration, Instant},
};
use swarmterm_task::{schedule, snapshot, Entry, State};

fn until(condition: impl Fn(&Entry) -> bool) -> Entry {
    let start = Instant::now();
    loop {
        if let Ok(s) = snapshot() {
            if let Some(r) = s.entries.into_iter().find(|r| condition(r)) {
                return r;
            }
        }
        assert!(
            start.elapsed() < Duration::from_secs(22),
            "scheduler did not settle: {:?}",
            snapshot()
        );
        thread::sleep(Duration::from_millis(100));
    }
}
#[test]
fn supervised_successor_and_stale_preview() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("tasks");
    std::env::set_var("SWARMTERM_TASK_TEST_DIR", &dir);
    let mut child = Command::new(env!("CARGO_BIN_EXE_swarmterm-task"))
        .env_remove("SWARMTERM_TASK_ACTIVE")
        .env_remove("SWARMTERM_TASK_QUEUE_ID")
        .env_remove("SSH_CONNECTION")
        .env_remove("SSH_CLIENT")
        .env_remove("SSH_TTY")
        .current_dir(root.path())
        .args([
            "-Kind",
            "test",
            "-MaxRunMinutes",
            "1",
            "-Restartable",
            "-Title",
            "Scheduler verification",
            "-Run",
            &format!("echo run >> runs.txt & {} > nul", support::ping(40)),
        ])
        .spawn()
        .unwrap();
    let first = until(|r| {
        r.state == State::Running
            && r.wait_reason.is_none()
            && root.path().join("runs.txt").exists()
    });
    assert_eq!(first.label, "Scheduler verification");
    let old = schedule(&first.id, "abort", None, None).unwrap();
    let requested = first
        .physical_cores
        .saturating_sub(1)
        .max(first.threads.div_ceil(4))
        .min(first.physical_cores);
    let pin = schedule(&first.id, "manual", Some(requested), None).unwrap();
    schedule(&first.id, "manual", Some(requested), Some(&pin.revision)).unwrap();
    assert!(schedule(&first.id, "abort", None, Some(&old.revision)).is_err());
    until(|r| r.physical_cores == requested && r.manual_cores == Some(requested));
    let p = schedule(&first.id, "requeue", None, None).unwrap();
    schedule(&first.id, "requeue", None, Some(&p.revision)).unwrap();
    assert!(schedule(&first.id, "requeue", None, Some(&p.revision)).is_err());
    let second = until(|r| {
        r.state == State::Running
            && r.predecessor.as_ref() == Some(&first.id)
            && std::fs::read_to_string(root.path().join("runs.txt"))
                .unwrap_or_default()
                .lines()
                .count()
                == 2
    });
    assert_ne!(second.id, first.id);
    let stopped = swarmterm_task::completion(&first.id).unwrap();
    assert_eq!(stopped.outcome, "requeued");
    assert_eq!(stopped.successor.as_ref(), Some(&second.id));
    assert!(!second.restartable);
    assert!(schedule(&second.id, "requeue", None, None).is_err());
    let p = schedule(&second.id, "abort", None, None).unwrap();
    schedule(&second.id, "abort", None, Some(&p.revision)).unwrap();
    assert_eq!(child.wait().unwrap().code(), Some(96));
    assert!(snapshot().unwrap().entries.is_empty());
    assert_eq!(
        swarmterm_task::completion(&second.id).unwrap().outcome,
        "aborted"
    );
}
