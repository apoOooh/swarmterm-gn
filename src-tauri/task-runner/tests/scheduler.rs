//! One isolated process exercises the public configuration + lifecycle path.
#![cfg(all(windows, debug_assertions))]
mod support;
use std::{
    fs,
    path::Path,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use swarmterm_task::{configure, history, policy, snapshot, Policy, State};

fn console(dir: &Path, line: &str) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_swarmterm-task"));
    cmd.current_dir(dir)
        .env_remove("SWARMTERM_TASK_ACTIVE")
        .env_remove("SWARMTERM_TASK_QUEUE_ID")
        .args(["-Kind", "test", "-MaxRunMinutes", "1", "-Run", line]);
    cmd
}
struct Runner(Child);
impl Drop for Runner {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn wait(mut predicate: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(15);
    while !predicate() {
        assert!(Instant::now() < end, "state deadline");
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn live_shrink_restore_history_memory_and_corruption() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    std::env::set_var("SWARMTERM_TASK_TEST_DIR", dir);
    std::env::remove_var("SWARMTERM_TASK_TEST_SINGLE_CORE");
    std::env::remove_var("SWARMTERM_TASK_TEST_BARRIER");
    configure(Policy {
        preview_commands: true,
        ..Policy::default()
    })
    .unwrap();
    let out = console(dir, "echo preview-token").output().unwrap();
    assert!(out.status.success());
    assert!(history(1).unwrap()[0].contains("preview-token"));
    configure(Policy::default()).unwrap();
    assert!(!history(1).unwrap()[0].contains("preview-token"));
    let log_file = dir.join("heavy-history.log");
    fs::File::create(&log_file)
        .unwrap()
        .set_len(5 * 1024 * 1024)
        .unwrap();
    assert!(console(dir, "exit 0").output().unwrap().status.success());
    assert_eq!(
        dir.join("heavy-history.1.log").metadata().unwrap().len(),
        5 * 1024 * 1024
    );
    let peaks = fs::read(dir.join("heavy-mem.json")).unwrap();
    let out = console(dir, &support::ping(31))
        .env("SWARMTERM_TASK_TEST_TIMEOUT_MS", "500")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(98));
    assert_eq!(fs::read(dir.join("heavy-mem.json")).unwrap(), peaks);
    assert!(history(1).unwrap()[0].contains(" timed-out "));
    fs::write(dir.join("heavy-history.log"), b"untrusted preview-token").unwrap();
    assert_eq!(history(1).unwrap(), ["Unrecognized task event"]);
    fs::write(dir.join("heavy-pool.json"), b"malformed").unwrap();
    let mut recovery = Runner(
        console(dir, "echo ok>recovered")
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    wait(|| dir.join("heavy-pool.reset").exists());
    let start = Instant::now();
    assert!(!dir.join("recovered").exists());
    wait(|| recovery.0.try_wait().unwrap().is_some());
    assert!(recovery.0.wait().unwrap().success());
    assert!(start.elapsed() >= Duration::from_secs(9));
    assert!(dir.join("recovered").exists());
    assert!(fs::read_dir(dir).unwrap().flatten().any(|e| e
        .file_name()
        .to_string_lossy()
        .starts_with("heavy-pool.invalid-")));

    // An outer scheduler can admit this process with a short grant
    // and expand its effective affinity after the next heartbeat.
    let deadline = Instant::now() + Duration::from_secs(30);
    let all = loop {
        let current = configure(Policy {
            reserved_cpus: Some(vec![]),
            ..Policy::default()
        })
        .unwrap();
        if current.total >= 2 || Instant::now() >= deadline {
            break current;
        }
        std::thread::sleep(Duration::from_secs(1));
    };
    assert!(
        all.total >= 2,
        "live shrink requires at least two inherited physical cores"
    );
    let config = Policy {
        fingerprint: all.fingerprint,
        reserved_cpus: Some(all.units.iter().skip(2).map(|u| u[0]).collect()),
        max_share: Some(1),
        lone_share: Some(2),
        ..Policy::default()
    };
    let pool = configure(config).unwrap();
    assert_eq!(pool.total, 2);
    assert_eq!(policy().unwrap().max_share, Some(1));
    let batch = format!(
        "@echo off\r\n:wait\r\nif exist %1 exit /b 7\r\n{} >nul || exit /b 8\r\ngoto wait\r\n",
        support::ping(2)
    );
    fs::write(dir.join("wait.cmd"), batch).unwrap();
    let mut first = Runner(console(dir, "wait.cmd release-one").spawn().unwrap());
    wait(|| {
        snapshot()
            .unwrap()
            .entries
            .iter()
            .any(|e| e.physical_cores == 2 && e.private_bytes.is_some())
    });
    let original = snapshot().unwrap().entries.remove(0);
    assert_eq!(original.demand, 2);
    assert!(configure(Policy::default()).is_err());
    let mut second = Runner(console(dir, "wait.cmd release-two").spawn().unwrap());
    wait(|| {
        snapshot()
            .unwrap()
            .entries
            .iter()
            .filter(|e| e.state == State::Running)
            .count()
            == 2
    });
    let rows = snapshot().unwrap().entries;
    let shrunk = rows.iter().find(|r| r.id == original.id).unwrap();
    assert_eq!(shrunk.physical_cores, 1);
    assert_eq!(shrunk.threads, original.threads);
    assert!(rows[0].cpus.iter().all(|id| !rows[1].cpus.contains(id)));
    fs::write(dir.join("release-two"), b"").unwrap();
    wait(|| second.0.try_wait().unwrap().is_some());
    assert_eq!(second.0.wait().unwrap().code(), Some(7));
    wait(|| {
        snapshot()
            .unwrap()
            .entries
            .iter()
            .any(|r| r.id == original.id && r.physical_cores == 2)
    });
    assert_eq!(snapshot().unwrap().entries[0].threads, original.threads);
    fs::write(dir.join("release-one"), b"").unwrap();
    wait(|| first.0.try_wait().unwrap().is_some());
    assert_eq!(first.0.wait().unwrap().code(), Some(7));
    let log = history(100).unwrap();
    assert!(log.iter().filter(|s| s.contains(" rebalanced ")).count() >= 2);
    assert!(log.iter().all(|s| !s.contains("release-one")));
    assert!(dir.join("heavy-mem.json").exists());
    assert_eq!(history(1).unwrap().len(), 1);

    // Both the requested change and rollback fail. The internal job kill
    // code must never be treated as the command's own natural exit.
    fs::remove_file(dir.join("heavy-mem.json")).unwrap();
    let mut broken = Runner(
        console(dir, "wait.cmd never")
            .env("SWARMTERM_TASK_TEST_RESIZE_FAIL", "1")
            .spawn()
            .unwrap(),
    );
    wait(|| {
        snapshot()
            .unwrap()
            .entries
            .iter()
            .any(|e| e.physical_cores == 2 && e.private_bytes.is_some())
    });
    let mut successor = Runner(console(dir, "wait.cmd release-three").spawn().unwrap());
    wait(|| broken.0.try_wait().unwrap().is_some());
    assert_eq!(broken.0.wait().unwrap().code(), Some(1));
    assert!(history(10)
        .unwrap()
        .iter()
        .any(|e| e.contains(" execution-failed ")));
    assert!(!dir.join("heavy-mem.json").exists());
    wait(|| {
        snapshot()
            .unwrap()
            .entries
            .iter()
            .any(|e| e.pid == successor.0.id() && e.physical_cores == 2)
    });
    fs::write(dir.join("release-three"), b"").unwrap();
    wait(|| successor.0.try_wait().unwrap().is_some());
    assert_eq!(successor.0.wait().unwrap().code(), Some(7));
}
