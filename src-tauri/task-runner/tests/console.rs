//! Exercise the real console and kernel inside a separate, disposable queue.
//! All helpers block or sleep. None of the tests creates CPU load deliberately.
#![cfg(all(windows, debug_assertions))]
mod support;

use std::{
    fs,
    os::windows::fs::OpenOptionsExt,
    path::Path,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use swarmterm_task::{Snapshot, State};
use windows_sys::Win32::{
    Foundation::{CloseHandle, WAIT_OBJECT_0},
    System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
};

fn console(dir: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_swarmterm-task"));
    cmd.current_dir(dir)
        .env("SWARMTERM_TASK_TEST_DIR", dir)
        .env("SWARMTERM_TASK_TEST_SINGLE_CORE", "1")
        .env_remove("SWARMTERM_TASK_TEST_BARRIER")
        .env_remove("SWARMTERM_TASK_QUEUE_ID")
        .env_remove("SWARMTERM_TASK_ACTIVE");
    cmd
}
fn status(dir: &Path) -> Snapshot {
    let out = console(dir).args(["-Status", "-Json"]).output().unwrap();
    assert!(out.status.success(), "{out:?}");
    serde_json::from_slice(&out.stdout).unwrap()
}

fn run(dir: &Path, line: &str) -> Command {
    let mut cmd = console(dir);
    cmd.args(["-Kind", "test", "-MaxRunMinutes", "1", "-Run", line]);
    cmd
}

fn until(mut ready: impl FnMut() -> bool) {
    // The real controller has a 20s acknowledgement budget. Allow
    // contention from the outer job while still enforcing that bound.
    let end = Instant::now() + Duration::from_secs(15);
    while !ready() {
        assert!(Instant::now() < end, "state deadline");
        std::thread::sleep(Duration::from_millis(50));
    }
}

// Drop cleans up the test owner even on assertion failure.
struct Owner(Child);
impl Drop for Owner {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn show_config_describes_native_state_and_compatibility() {
    let tmp = tempfile::tempdir().unwrap();
    let out = console(tmp.path())
        .args(["-ShowConfig", "-Json"])
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    let data: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(data["mode"], "native");
    assert!(data["binding"].is_null());
    assert_eq!(data["stateDirectory"], tmp.path().to_str().unwrap());
    assert_eq!(data["nativeDirectory"], data["stateDirectory"]);
    assert!(data["compatibilityWarning"]
        .as_str()
        .unwrap()
        .contains("wrapper"));
    assert!(fs::read_dir(tmp.path()).unwrap().next().is_none());
}

#[test]
fn batch_controls_mark_all_tickets_before_waiting_for_the_first_ack() {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::Threading::GetProcessTimes;
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let mut tickets = Vec::new();
    let mut owners = Vec::new();
    for _ in 0..2 {
        let owner = Owner(
            Command::new(support::ping_exe())
                .args(["-n", "31", "127.0.0.1"])
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let pid = owner.0.id();
        // SAFETY: the live child owns a queryable process handle, and each
        // output points to a distinct initialized FILETIME.
        let birth = unsafe {
            let [mut a, mut b, mut c, mut d] = [std::mem::zeroed(); 4];
            assert_ne!(
                GetProcessTimes(owner.0.as_raw_handle(), &mut a, &mut b, &mut c, &mut d),
                0
            );
            (u64::from(a.dwHighDateTime) << 32) | u64::from(a.dwLowDateTime)
        };
        tickets.push(serde_json::json!({
            "row":{"id":format!("{pid}-{birth}"), "pid":pid, "kind":"build",
                "state":"waiting", "cwd":"C:\\work", "maxRunMinutes":1,
                "queuedMs":0, "cpus":[], "threads":0, "priority":"Idle",
                "urgent":false, "noRebalance":false},
            "birth":birth,"seenMs":0,"action":null
        }));
        owners.push(owner);
    }
    let path = dir.join("heavy-pool.json");
    fs::write(
        &path,
        serde_json::to_vec(&serde_json::json!({"version":1,"entries":tickets})).unwrap(),
    )
    .unwrap();
    let mut controller = Owner(
        console(dir)
            .args([
                "-Cancel",
                &format!("{},4294967295,{}", owners[0].0.id(), owners[1].0.id()),
            ])
            .spawn()
            .unwrap(),
    );
    // Both simulated owners withhold acknowledgement until the whole batch
    // has been published, including the target after an unknown PID.
    until(|| {
        let pool: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        pool["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["action"] == "cancel")
            .count()
            == 2
    });
    for t in tickets.iter().rev() {
        let id = t["row"]["id"].as_str().unwrap();
        assert_eq!(
            fs::read(dir.join(format!("heavy-cancel-{id}"))).unwrap(),
            b"cancel"
        );
        fs::write(dir.join(format!("heavy-ack-{id}")), b"cancelled").unwrap();
    }
    until(|| controller.0.try_wait().unwrap().is_some());
    assert_eq!(controller.0.wait().unwrap().code(), Some(2));
}

#[test]
fn ping_fixture_works_with_oversized_cargo_path() {
    let tmp = tempfile::tempdir().unwrap();
    // Simulate Cargo prepending native build directories without touching
    // this process or any concurrent test's environment.
    let path = r"C:\ci\target\debug\build\native-dependency\out;".repeat(200);
    assert!(path.len() > 8191);
    let out = run(tmp.path(), &support::ping(1))
        .env("PATH", path)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "fixture did not run with a long PATH: {out:?}"
    );
}

#[test]
fn pass_through_and_mismatch() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    let queue = status(dir);
    assert_eq!(queue.version, 1);
    assert_eq!(fs::read_dir(dir).unwrap().count(), 0);
    let out = run(
        dir,
        r#"(echo %HEAVY_THREADS%)>"file with spaces.txt" && echo token && echo err 1>&2 && exit 7"#,
    )
    .env("SWARMTERM_TASK_QUEUE_ID", &queue.queue_id)
    .output()
    .unwrap();
    assert_eq!(out.status.code(), Some(7), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stdout).contains("token"));
    assert!(String::from_utf8_lossy(&out.stderr).contains("err"));
    assert!(
        fs::read_to_string(dir.join("file with spaces.txt"))
            .unwrap()
            .trim()
            .parse::<usize>()
            .unwrap()
            > 0
    );
    assert!(status(dir).entries.is_empty());
    let history = fs::read_to_string(dir.join("heavy-history.log")).unwrap();
    assert_eq!(history.matches(" finished ").count(), 1);
    assert!(history.contains("exit=7"));
    assert!(!history.contains("token"));
    let other = dir.join("mismatch");
    let out = run(dir, "echo bad > bad")
        .env("SWARMTERM_TASK_TEST_DIR", &other)
        .env("SWARMTERM_TASK_QUEUE_ID", queue.queue_id)
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(!other.exists());
    assert!(!dir.join("bad").exists());
}

#[test]
fn committed_status_is_read_only_even_during_an_exclusive_transaction() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let path = dir.join("heavy-pool.json");
    let sample = br#"{ "version":1, "entries":[] }"#;
    fs::write(&path, sample).unwrap();
    let time = fs::metadata(&path).unwrap().modified().unwrap();
    let _lock = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(dir.join("heavy-pool.lock"))
        .unwrap();
    assert!(status(dir).entries.is_empty());
    assert_eq!(fs::read(&path).unwrap(), sample);
    assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), time);
    let _deny_read = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(path)
        .unwrap();
    let out = console(dir).args(["-Abort", "1"]).output().unwrap();
    assert_eq!(out.status.code(), Some(5));
}

#[test]
fn losing_committed_pool_never_grants_live_cpus_twice() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let mut first = Owner(
        run(dir, &format!("echo ok>ready && {}", support::ping(31)))
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    until(|| dir.join("ready").exists());
    fs::remove_file(dir.join("heavy-pool.json")).unwrap();
    let mut second = Owner(run(dir, "echo ok>second").spawn().unwrap());
    until(|| {
        assert!(!dir.join("second").exists());
        let rows = status(dir).entries;
        rows.iter()
            .any(|e| e.state == State::Running && e.pid == first.0.id())
            && rows
                .iter()
                .any(|e| e.state == State::Waiting && e.pid == second.0.id())
    });
    let aborted = console(dir)
        .args(["-Abort", &first.0.id().to_string()])
        .output()
        .unwrap();
    assert!(aborted.status.success(), "{aborted:?}");
    assert_eq!(first.0.wait().unwrap().code(), Some(96));
    until(|| dir.join("second").exists());
    assert!(second.0.wait().unwrap().success());
}

#[test]
fn temporary_pool_read_denial_keeps_waiter_and_fifo_order() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let mut first = Owner(
        run(dir, &support::ping(31))
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    until(|| {
        status(dir)
            .entries
            .iter()
            .any(|e| e.state == State::Running)
    });
    let mut second = Owner(run(dir, "echo second>>order").spawn().unwrap());
    until(|| status(dir).entries.len() == 2);
    // A worker can be reading the ledger as we acquire the fixture lock.
    // Retry only sharing violations before the denial interval begins.
    let mut exclusive = None;
    until(|| {
        match fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(dir.join("heavy-pool.json"))
        {
            Ok(file) => exclusive = Some(file),
            Err(error) if error.raw_os_error() == Some(32) => return false,
            Err(error) => panic!("cannot acquire ledger: {error}"),
        }
        true
    });
    let denied = exclusive.unwrap();
    std::thread::sleep(Duration::from_millis(3500));
    assert!(second.0.try_wait().unwrap().is_none());
    drop(denied);
    // Drop the ledger and release the entire physical core. The newcomer
    // must not start ahead of a waiter whose owner has yet to poll.
    first.0.kill().unwrap();
    first.0.wait().unwrap();
    fs::remove_file(dir.join("heavy-pool.json")).unwrap();
    let mut third = Owner(run(dir, "echo third>>order").spawn().unwrap());
    until(|| third.0.try_wait().unwrap().is_some());
    assert!(third.0.wait().unwrap().success());
    assert!(second.0.wait().unwrap().success());
    assert_eq!(
        fs::read_to_string(dir.join("order"))
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        ["second", "third"]
    );
}

#[test]
fn waiter_restores_its_original_ticket_and_owner_reports_live_memory() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let mut first = Owner(
        run(dir, &support::ping(31))
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    until(|| {
        status(dir)
            .entries
            .iter()
            .any(|e| e.state == State::Running)
    });
    let mut second = Owner(run(dir, "echo bad > bad").spawn().unwrap());
    until(|| {
        status(dir)
            .entries
            .iter()
            .any(|e| e.state == State::Waiting)
    });
    let waiting = status(dir).entries.remove(1);
    assert_eq!(waiting.pid, second.0.id());
    fs::remove_file(dir.join("heavy-pool.json")).unwrap();
    until(|| {
        let rows = status(dir).entries;
        assert!(!dir.join("bad").exists());
        rows.len() == 2 && rows[0].private_bytes.is_some_and(|b| b > 0)
    });
    let rows = status(dir).entries;
    assert_eq!(rows[0].pid, first.0.id());
    assert!(rows[0].private_sampled_ms.unwrap() >= rows[0].started_ms.unwrap());
    assert_eq!(rows[1].id, waiting.id);
    assert_eq!(rows[1].queued_ms, waiting.queued_ms);
    assert!(rows[1].private_bytes.is_none() && rows[1].private_sampled_ms.is_none());
    for (flag, owner, code) in [("-Cancel", &mut second, 97), ("-Abort", &mut first, 96)] {
        let out = console(dir)
            .args([flag, &owner.0.id().to_string()])
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        assert_eq!(owner.0.wait().unwrap().code(), Some(code));
    }
    assert!(!dir.join("bad").exists());
}

#[test]
fn owner_consumes_durable_abort_after_ledger_loss() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let mut first = Owner(
        run(dir, &format!("echo ok>ready && {}", support::ping(31)))
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    until(|| dir.join("ready").exists());
    let id = status(dir).entries.remove(0).id;
    let mut guard = None;
    until(|| {
        guard = fs::OpenOptions::new()
            .write(true)
            .share_mode(0)
            .open(dir.join("heavy-pool.lock"))
            .ok();
        guard.is_some()
    });
    fs::write(dir.join(format!("heavy-cancel-{id}")), b"abort").unwrap();
    fs::remove_file(dir.join("heavy-pool.json")).unwrap();
    drop(guard);
    until(|| first.0.try_wait().unwrap().is_some());
    assert_eq!(first.0.wait().unwrap().code(), Some(96));
    assert!(dir.join(format!("heavy-ack-{id}")).exists());
}

#[test]
fn incomplete_marker_holds_waiter_until_a_complete_request_arrives() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let mut first = Owner(
        run(dir, &format!("echo ok>ready && {}", support::ping(31)))
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    until(|| dir.join("ready").exists());
    let mut waiter = Owner(run(dir, "echo bad>bad").spawn().unwrap());
    until(|| status(dir).entries.len() == 2);
    let waiting = status(dir).entries.remove(1);
    assert_eq!(waiting.state, State::Waiting);
    let marker = dir.join(format!("heavy-cancel-{}", waiting.id));
    fs::write(&marker, b"c").unwrap();
    let out = console(dir)
        .args(["-Abort", &first.0.id().to_string()])
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    assert_eq!(first.0.wait().unwrap().code(), Some(96));
    std::thread::sleep(Duration::from_secs(3));
    assert!(waiter.0.try_wait().unwrap().is_none());
    assert_eq!(status(dir).entries[0].state, State::Waiting);
    assert!(!dir.join("bad").exists());
    fs::write(&marker, b"cancel").unwrap();
    until(|| waiter.0.try_wait().unwrap().is_some());
    assert_eq!(waiter.0.wait().unwrap().code(), Some(97));
}

#[test]
fn durable_controls_work_while_pool_replacement_is_denied() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let mut first = Owner(
        run(dir, &support::ping(31))
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    until(|| {
        status(dir)
            .entries
            .iter()
            .any(|e| e.state == State::Running)
    });
    let mut second = Owner(run(dir, "echo bad > bad").spawn().unwrap());
    until(|| status(dir).entries.len() == 2);
    let _deny_replace = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(dir.join("heavy-pool.json"))
        .unwrap();
    for (flag, owner, code) in [("-Cancel", &mut second, 97), ("-Abort", &mut first, 96)] {
        let out = console(dir)
            .args([flag, &owner.0.id().to_string()])
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        assert_eq!(owner.0.wait().unwrap().code(), Some(code));
    }
    assert!(!dir.join("bad").exists());
    assert!(status(dir).entries.is_empty());
}

#[test]
fn rejects_bad_requests_before_enqueue() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    for args in [
        vec!["-Kind", "test", "-Run", "echo bad > bad"],
        vec![
            "-Kind",
            "test",
            "-MaxRunMinutes",
            "121",
            "-Run",
            "echo bad > bad",
        ],
        vec![
            "-Kind",
            "test",
            "-MaxRunMinutes",
            "1",
            "-Run",
            "echo bad > bad",
            "-Priority",
            "Normal",
        ],
        vec![
            "-Kind",
            "test",
            "-MaxRunMinutes",
            "1",
            "-Run",
            "echo bad > bad",
            "-WaitMinutes",
            "0",
        ],
    ] {
        let out = console(dir).args(args).output().unwrap();
        assert_eq!(out.status.code(), Some(1));
    }
    assert!(fs::read_dir(dir).unwrap().next().is_none());
}

#[test]
fn suspended_root_dies_with_owner() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    let mut owner = Owner(
        run(dir, "echo bad > bad")
            .env("SWARMTERM_TASK_TEST_BARRIER", "1")
            .spawn()
            .unwrap(),
    );
    let marker = dir.join("suspended");
    until(|| fs::read_to_string(&marker).is_ok_and(|s| !s.is_empty()));
    let pid = fs::read_to_string(marker).unwrap().parse().unwrap();
    // Open the process while still live to distinguish a reused PID.
    let root = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    assert!(!root.is_null());
    owner.0.kill().unwrap();
    owner.0.wait().unwrap();
    let wait = unsafe { WaitForSingleObject(root, 3000) };
    unsafe { CloseHandle(root) };
    assert_eq!(wait, WAIT_OBJECT_0);
    assert!(!dir.join("bad").exists());
    assert!(status(dir).entries.is_empty());
    assert!(run(dir, "exit 0").status().unwrap().success());
}

#[test]
fn cancel_then_abort_by_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    let mut first = Owner(
        run(dir, &support::ping(31))
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    until(|| {
        status(dir)
            .entries
            .iter()
            .any(|e| e.state == State::Running && e.pid == first.0.id())
    });
    let mut second = Owner(run(dir, "echo bad > bad").spawn().unwrap());
    until(|| {
        status(dir)
            .entries
            .iter()
            .any(|e| e.state == State::Waiting && e.pid == second.0.id())
    });
    let wrong = console(dir)
        .args(["-Cancel", &first.0.id().to_string()])
        .output()
        .unwrap();
    assert_eq!(wrong.status.code(), Some(3));
    let cancelled = console(dir)
        .args(["-Cancel", &second.0.id().to_string()])
        .output()
        .unwrap();
    assert!(cancelled.status.success(), "{cancelled:?}");
    assert_eq!(second.0.wait().unwrap().code(), Some(97));
    assert!(!dir.join("bad").exists());
    let aborted = console(dir)
        .args(["-Abort", &first.0.id().to_string()])
        .output()
        .unwrap();
    assert!(aborted.status.success(), "{aborted:?}");
    assert_eq!(first.0.wait().unwrap().code(), Some(96));
    assert!(status(dir).entries.is_empty());
}
