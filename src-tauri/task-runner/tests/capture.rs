#![cfg(all(windows, debug_assertions))]
mod support;
use std::{
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use swarmterm_task::{capture, snapshot};
#[test]
fn isolated_capture() {
    let root = tempfile::tempdir().unwrap();
    std::env::set_var("SWARMTERM_TASK_TEST_DIR", root.path());
    let command = format!(
        "echo hello&& echo token=private 1>&2&& echo world 1>&2&& {} >nul&& exit /b 42",
        support::ping(3)
    );
    let command = command.as_str();
    let generation = uuid::Uuid::new_v4().to_string();
    let spawn = |cmd: &str| {
        let mut c = Command::new(env!("CARGO_BIN_EXE_swarmterm-task"));
        c.current_dir(root.path())
            .env_remove("SWARMTERM_TASK_QUEUE_ID")
            .env_remove("SWARMTERM_TASK_ACTIVE")
            .env("SWARMTERM_TASK_TEST_SINGLE_CORE", "1")
            .env("SWARMTERM_TASK_CAPTURE_OUTPUT", "0")
            .env("SWARMTERM_PTY_GENERATION", &generation)
            .args([
                "-Kind",
                "test",
                "-MaxRunMinutes",
                "1",
                "-Title",
                "Run checks",
                "-Run",
                cmd,
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        c
    };
    let child = spawn(command).spawn().unwrap();
    let start = Instant::now();
    let (id, held) = loop {
        if let Some(id) = snapshot()
            .ok()
            .and_then(|s| s.entries.first().map(|e| e.id.clone()))
        {
            if let Some(h) = capture::retain(&id) {
                break (id, h);
            }
        }
        assert!(start.elapsed() < Duration::from_secs(8));
        std::thread::sleep(Duration::from_millis(20));
    };
    let live = capture::read(&id, true, false, None).unwrap();
    assert_eq!(live.command.as_deref(), Some(command));
    assert!(live.chunks.is_empty());
    let out = child.wait_with_output().unwrap();
    let (observed, receipt) = capture::origin(&id).unwrap();
    assert_eq!(observed, generation);
    assert!(String::from_utf8_lossy(&out.stderr).contains(&format!("ticket {id} {receipt}")));
    assert_eq!(out.status.code(), Some(42), "{out:?}");
    assert_eq!(out.stdout, b"hello\r\n");
    assert!(String::from_utf8_lossy(&out.stderr).contains("token=private"));
    let d = capture::read(&id, true, true, None).unwrap();
    assert_eq!(d.title.as_deref(), Some("Run checks"));
    assert_eq!(d.command.as_deref(), Some(command));
    assert_eq!(d.exit, Some(42));
    assert!(d
        .chunks
        .iter()
        .any(|c| c.stderr && c.text.contains("world")));
    assert!(d
        .chunks
        .iter()
        .any(|c| !c.stderr && c.text.contains("hello")));
    assert!(d.chunks.iter().all(|c| !c.text.contains("private")));
    drop(held);
    assert!(capture::read(&id, true, true, None).is_none());
    use swarmterm_task::archive;
    let history = archive::list(0).unwrap();
    assert_eq!(history["days"], 7);
    let row = &history["rows"][0];
    assert_eq!(row["exit"], 42);
    assert!(
        row["cpuMs"].is_number() && row["peakBytes"].is_number(),
        "{row}"
    );
    assert!(row["elapsedMs"].as_u64().unwrap() > 0);
    let key = row["key"].as_str().unwrap();
    let saved = archive::page(key, true, true, None, None).unwrap();
    assert_eq!(saved.command, d.command);
    assert_eq!(saved.chunks.len(), d.chunks.len());
    assert!(saved.chunks.iter().all(|c| !c.text.contains("private")));
    let restricted = archive::page(key, false, false, None, None).unwrap();
    assert!(restricted.command.is_none() && restricted.chunks.is_empty());
    assert!(archive::configure(0).is_err());
    let old = root.path().join("archive/100-1-2.job");
    std::fs::write(&old, "expired").unwrap();
    archive::configure(3).unwrap();
    assert!(!old.exists());
    assert_eq!(archive::list(0).unwrap()["days"], 3);
    let redirected = format!(
        r#"(echo first&& echo second&& {}) > "build log.txt" 2>&1"#,
        support::ping(3)
    );
    let redirected = redirected.as_str();
    let child = spawn(redirected).spawn().unwrap();
    let start = Instant::now();
    let (id, _retain) = loop {
        if let Some(id) = snapshot()
            .ok()
            .and_then(|s| s.entries.first().map(|e| e.id.clone()))
        {
            if let Some(h) = capture::retain(&id) {
                if let Some(d) = capture::read(&id, true, true, None) {
                    if d.chunks.iter().any(|c| c.text.contains("second")) {
                        assert_eq!(d.command.as_deref(), Some(redirected));
                        assert_eq!(d.state, "live");
                        break (id, h);
                    }
                }
            }
        }
        assert!(start.elapsed() < Duration::from_secs(8));
        std::thread::sleep(Duration::from_millis(20));
    };
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{out:?}");
    assert!(out.stdout.is_empty());
    assert!(std::fs::read_to_string(root.path().join("build log.txt"))
        .unwrap()
        .contains("first"));
    let done = capture::read(&id, true, true, None).unwrap();
    assert_eq!(done.command.as_deref(), Some(redirected));
    assert_eq!(done.state, "finished");
    let out = spawn("echo data")
        .args(["-LogFile", "local.log"])
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    assert_eq!(
        std::fs::read(root.path().join("local.log")).unwrap(),
        b"data\r\n"
    );
    assert!(out.stdout.is_empty());
    let out = spawn("echo overwrite")
        .args(["-LogFile", "local.log"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert_eq!(
        std::fs::read(root.path().join("local.log")).unwrap(),
        b"data\r\n"
    );
    let burst =
        "for /l %i in (1,1,4000) do @(echo 123456789012345678901234567890&& echo stderr-%i 1>&2)";
    let out = spawn(burst).output().unwrap();
    assert!(out.status.success());
    assert_eq!(
        out.stdout,
        b"123456789012345678901234567890\r\n".repeat(4000)
    );
    assert_eq!(
        String::from_utf8_lossy(&out.stderr)
            .matches("stderr-")
            .count(),
        4000
    );

    // Fill an output pipe before launching a child whose last write fits
    // inside the runner's pipe. Leave the external read end open but idle.
    use std::{
        io::Write,
        os::windows::io::{FromRawHandle, OwnedHandle},
    };
    use windows_sys::Win32::System::Pipes::CreatePipe;
    let (reader, mut writer) = unsafe {
        let (mut read, mut write) = (std::ptr::null_mut(), std::ptr::null_mut());
        assert_ne!(CreatePipe(&mut read, &mut write, std::ptr::null(), 4096), 0);
        (
            OwnedHandle::from_raw_handle(read),
            std::fs::File::from_raw_handle(write),
        )
    };
    writer.write_all(&[0; 4096]).unwrap();
    let mut blocked = spawn("echo last&& echo exited>finished.txt")
        .stdout(writer)
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(22);
    let mut held = None;
    let status = loop {
        if held.is_none() {
            if let Some(id) = snapshot()
                .ok()
                .and_then(|s| s.entries.first().map(|e| e.id.clone()))
            {
                held = capture::retain(&id).map(|h| (id, h));
            }
        }
        if let Some(status) = blocked.try_wait().unwrap() {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = blocked.kill();
            panic!(
                "stalled relay: child marker {}, registered {}",
                root.path().join("finished.txt").exists(),
                held.is_some()
            );
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    drop(reader);

    assert!(root.path().join("finished.txt").exists());
    assert_eq!(status.code(), Some(1));
    let (id, _hold) = held.unwrap();
    let d = capture::read(&id, false, true, None).unwrap();
    assert!(d.gap);
    assert_eq!(d.exit, Some(1));
    assert!(snapshot().unwrap().entries.is_empty());
}
