//! One isolated process so that the desktop's inherited environment can be varied.
#![cfg(all(windows, debug_assertions))]
use std::{
    fs,
    os::windows::fs::OpenOptionsExt,
    time::{SystemTime, UNIX_EPOCH},
};
use swarmterm_task::{observe, queue_id, snapshot, ObservationError};

#[test]
fn desktop_ignores_pane_id_and_observation_never_touches_queue_or_processes() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("uninitialized");
    std::env::set_var("SWARMTERM_TASK_TEST_DIR", &dir);
    std::env::set_var("SWARMTERM_TASK_QUEUE_ID", "another-profile");
    assert_eq!(observe().unwrap_err(), ObservationError::Missing);
    assert_eq!(snapshot().unwrap().queue_id, queue_id().unwrap());
    assert!(!dir.exists());
    fs::create_dir(&dir).unwrap();
    let file = dir.join("heavy-pool.json");
    fs::write(&file, b"{invalid").unwrap();
    assert_eq!(observe().unwrap_err(), ObservationError::Invalid);
    assert_eq!(fs::read(&file).unwrap(), b"{invalid");
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let mut doc = serde_json::json!({"version":1,"entries":[{
        "birth":1,"seenMs":ts,"action":null,
        "row":{"id":"31337-1","pid":31337,"kind":"test","state":"running","cwd":"C:/test",
        "maxRunMinutes":1,"queuedMs":ts,"startedMs":ts,"cpus":[0],"threads":1,
        "priority":"Idle","urgent":false,"noRebalance":false,
        "privateBytes":12345678,"privateSampledMs":ts}
    }]});
    fs::write(&file, doc.to_string()).unwrap();
    let stamp = fs::metadata(&file).unwrap().modified().unwrap();
    let no_write = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&file)
        .unwrap();
    let rows = observe().unwrap().entries;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].private_bytes, Some(12345678));
    assert_eq!(rows[0].private_sampled_ms, Some(ts));
    assert_eq!(fs::metadata(&file).unwrap().modified().unwrap(), stamp);
    assert_eq!(fs::read_to_string(&file).unwrap(), doc.to_string());
    drop(no_write);
    let no_read = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&file)
        .unwrap();
    assert_eq!(observe().unwrap_err(), ObservationError::Busy);
    drop(no_read);
    for bad in [
        serde_json::Value::Null,
        (ts - 10_001).into(),
        (ts + 30_000).into(),
    ] {
        doc["entries"][0]["row"]["privateSampledMs"] = bad;
        fs::write(&file, doc.to_string()).unwrap();
        let rows = observe().unwrap().entries;
        assert_eq!(rows[0].private_bytes, None);
        assert_eq!(rows[0].private_sampled_ms, None);
    }
    doc["entries"][0]["seenMs"] = 0.into();
    fs::write(&file, doc.to_string()).unwrap();
    assert!(observe().unwrap().entries.is_empty());
    doc["entries"][0]["row"]["cpus"] = serde_json::json!([63, 63]);
    fs::write(&file, doc.to_string()).unwrap();
    assert_eq!(observe().unwrap_err(), ObservationError::Invalid);
    assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
}
