use super::*;
use crate::{Control, State};
use serde_json::{json, Value};
use std::process::{Command, Stdio};
thread_local! {pub(super) static REFERENCE:std::cell::Cell<Option<bool>>=const{std::cell::Cell::new(None)};}

fn fixture() -> tempfile::TempDir {
    tempfile::tempdir_in(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("target"),
    )
    .unwrap()
}
fn sample() -> Value {
    let queued = now_ticks().max(filetime_for_fixture());
    let pid = std::process::id();
    json!({"id":format!("{pid}-{queued}"),"pid":pid,"started":filetime_for_fixture(),
        "kind":"build","cwd":"C:\\safe\u{001b}\u{202e}\n","cmd":"SECRET command","max":10,
        "prio":1,"queued":queued,"noRebalance":false,"priority":"Idle","state":"running","reason":"",
        "cores":["P4","E18"],"orig":8,"threads":22,"memGB":12.0,"memNowGB":0.0,"peakGB":0.0,
        "runSince":queued+1,"seen":queued+10,"futureDisplay":42})
}
fn filetime_for_fixture() -> u64 {
    crate::process::birth().unwrap() + wire::FILETIME
}
fn fake(path: &Path) -> Legacy {
    Legacy {
        native: path.join("native"),
        _pin: identity::pin(path).unwrap(),
        binding: Binding {
            version: 1,
            directory: path.to_owned(),
            script: path.join("fake"),
            digest: String::new(),
            owner: String::new(),
            volume: 1,
            file_id: String::new(),
            reserved_mask: String::new(),
            topology: String::new(),
            confirmed: true,
        },
    }
}
fn write_pool(path: &Path, entries: Vec<Value>) {
    publish(&path.join("heavy-pool.json"), &json!({"entries":entries})).unwrap()
}

#[test]
fn round_trip_keeps_wire_values_and_redacts_projection() {
    let tmp = fixture();
    let q = fake(tmp.path());
    let mut record = sample();
    record["queued"] = json!(record["queued"].as_u64().unwrap() + 1);
    write_pool(q.dir(), vec![record.clone()]);
    let rows = q.load().unwrap();
    assert_eq!(rows[0].row.cpus, [8, 9, 18]);
    assert_eq!(rows[0].row.demand, 8);
    assert_eq!(rows[0].birth, crate::process::birth().unwrap());
    assert_eq!(rows[0].queued_ticks(), record["queued"].as_u64().unwrap());
    assert_eq!(rows[0].row.cwd, "C:\\safe���");
    assert!(!serde_json::to_string(&rows[0].row)
        .unwrap()
        .contains("SECRET"));
    assert_eq!(q.previews().unwrap()[&rows[0].row.id], "SECRET command");
    q.save(&rows).unwrap();
    let file: Value =
        serde_json::from_slice(&fs::read(q.dir().join("heavy-pool.json")).unwrap()).unwrap();
    assert_eq!(file["entries"][0], record);
    let original = &rows[0];
    q.save(&[]).unwrap();
    let task = LegacyRow::new(
        original.row.clone(),
        original.birth,
        original.row.queued_ms,
        None,
    )
    .with_queued_ticks(original.queued_ticks());
    q.save(&[task]).unwrap();
    assert_eq!(q.load().unwrap()[0].queued_ticks(), original.queued_ticks());
    q.event(&rows[0].row, "finished", Some(7), &[]).unwrap();
    let file = q.dir().join("heavy-history.log");
    let line = fs::read_to_string(&file)
        .unwrap()
        .replace("[Swarmterm task]", "SECRET\u{1b}\u{009b}\u{202e}");
    fs::write(file, line + "opaque SECRET\n").unwrap();
    let redacted = q.history(5, false).unwrap();
    assert_eq!(redacted[1], "[Unrecognized history record]");
    assert!(redacted[0].contains("exit=7"));
    assert!(!redacted.join("").contains("SECRET"));
    let preview = q.history(5, true).unwrap();
    assert!(preview[0].contains("SECRET���"));
}

#[test]
fn rejects_bad_ids_portable_cores_ambiguous_schemas_and_duplicate_grants() {
    let tmp = fixture();
    let q = fake(tmp.path());
    for (field, v) in [
        ("id", json!("../x")),
        ("cores", json!(["P8"])),
        ("cores", json!(["P2", "P2"])),
        ("version", json!(2)),
        ("pid", json!(0)),
        ("cmd", json!({})),
        ("PID", json!(7)),
    ] {
        let mut row = sample();
        row[field] = v;
        write_pool(q.dir(), vec![row]);
        let original = fs::read(q.dir().join("heavy-pool.json")).unwrap();
        assert!(q.load().is_err(), "{field}");
        assert!(q.save(&[]).is_err());
        assert_eq!(fs::read(q.dir().join("heavy-pool.json")).unwrap(), original);
    }
    write_pool(q.dir(), vec![sample(), sample()]);
    assert!(q.load().is_err());
    fs::write(
        q.dir().join("heavy-pool.json"),
        br#"{"version":1,"entries":[]}"#,
    )
    .unwrap();
    assert!(q.load().is_err());
}

#[test]
fn queue_order_keeps_ticks_and_urgent_tier() {
    let tmp = fixture();
    let q = fake(tmp.path());
    let t = now_ticks();
    let make = |pid: u32, delta: u64, prio: u8| {
        let mut row = sample();
        row["pid"] = json!(pid);
        row["id"] = json!(format!("{pid}-{t}"));
        row["prio"] = json!(prio);
        row["queued"] = json!(t + delta);
        row["seen"] = json!(t + 100);
        row["state"] = json!("waiting");
        row["cores"] = json!([]);
        row["orig"] = json!(0);
        row["threads"] = json!(0);
        row["runSince"] = json!(0);
        row["reason"] = json!("queue");
        row
    };
    write_pool(
        q.dir(),
        vec![make(10, 8, 1), make(11, 7, 1), make(12, 9, 0)],
    );
    let entries = q.load().unwrap();
    assert_eq!(
        entries.iter().map(|t| t.row.pid).collect::<Vec<_>>(),
        [12, 11, 10]
    );
}

#[test]
fn slot_guards_exclude_old_writers_and_bound_tickets() {
    let tmp = fixture();
    let q = fake(tmp.path());
    let mut held: SlotGuards = q.hold(0x30).unwrap();
    assert_eq!(held.covered(), 0xff);
    assert_eq!(q.blocked(0).unwrap(), 0xff);
    assert_eq!(q.blocked(0x30).unwrap(), 0);
    assert!(q.hold(0xc0).is_err());
    held.merge(q.hold(0xff00).unwrap());
    assert_eq!(q.blocked(0).unwrap(), 0xffff);
    held.retain(0xc0);
    assert_eq!(q.blocked(0).unwrap(), 0xff);
    drop(held);
    assert_eq!(q.blocked(0).unwrap(), 0);
    let queue = q.dir().join("heavy-test-queue");
    fs::create_dir(&queue).unwrap();
    let ticket = queue.join(format!("test-{}-slot.ticket", now_ticks()));
    let record = |started| json!({"pid":std::process::id(),"started":started,"max":5});
    publish(&ticket, &record(filetime_for_fixture())).unwrap();
    assert_eq!(q.blocked(0).unwrap(), 0xfff0);
    assert!(q.hold(0x300).is_err());
    publish(&ticket, &record(filetime_for_fixture() - 1)).unwrap();
    assert_eq!(q.blocked(0).unwrap(), 0);
    fs::write(ticket, b"access interrupted").unwrap();
    assert_eq!(q.blocked(0).unwrap(), 0xfff0);
    fs::write(q.dir().join("heavy-pool.reset"), b"1").unwrap();
    assert!(q.reset_held().unwrap());
}

#[test]
fn refuses_known_portable_default_and_overrides() {
    let dir = fixture();
    let path = dir.path();
    let config = path.join("portable.json");
    publish(&config, &json!({"stateDir":path})).unwrap();
    assert!(portable(path, path, None).is_err());
    assert!(portable(path, &path.join("heavy"), Some(config)).is_err());
    fs::write(path.join("config.json"), b"{}").unwrap();
    assert!(portable(path, &path.join("heavy"), None).is_err());
}

fn private_folder(path: &Path) {
    fs::create_dir(path).unwrap();
    // Restrict only this newly-created, disposable child of the test tempdir.
    let system = std::env::var_os("SystemRoot").unwrap();
    let user = std::env::var("USERNAME").unwrap();
    let status = Command::new(Path::new(&system).join("System32/icacls.exe"))
        .arg(path)
        .args(["/inheritance:r", "/grant:r"])
        .arg(format!("{user}:(OI)(CI)F"))
        .output()
        .unwrap();
    assert!(status.status.success());
}

fn workspace(path: &Path) -> (PathBuf, PathBuf, PathBuf) {
    REFERENCE.set(Some(true));
    let native = path.join("native");
    let external = path.join("isolated");
    let script = path.join("heavy.ps1");
    fs::create_dir(&native).unwrap();
    private_folder(&external);
    let source = PathBuf::from(
        std::env::var_os("SWARMTERM_LEGACY_FIXTURE").expect("point at workspace v1 source file"),
    );
    let data = read(&source, 1024 * 1024).unwrap().unwrap();
    assert_eq!(format!("{:x}", Sha256::digest(&data)), SOURCE);
    fs::write(&script, data).unwrap();
    (native, external, script)
}

#[test]
#[ignore = "requires SWARMTERM_LEGACY_FIXTURE pointing to the verified workspace v1 script"]
fn binding_requires_attestation_source_identity_topology_and_drain() {
    let tmp = fixture();
    let (native, external, script) = workspace(tmp.path());
    assert!(open(&native).unwrap().is_none());
    assert!(bind(&native, &external, &script, false).is_err());
    REFERENCE.set(Some(false));
    assert_eq!(bind(&native, &external, &script, true).unwrap_err(), LAYOUT);
    REFERENCE.set(Some(true));
    let bad = tmp.path().join("bad.ps1");
    fs::write(&bad, b"throw 'must not run'").unwrap();
    assert!(bind(&native, &external, &bad, true).is_err());
    let mut row = sample();
    row["cores"] = json!(["P4"]);
    write_pool(&external, vec![row.clone()]);
    assert_eq!(bind(&native, &external, &script, true).unwrap_err(), DRAIN);
    row["state"] = json!("waiting");
    row["cores"] = json!([]);
    row["reason"] = json!("queue");
    row["threads"] = json!(0);
    row["orig"] = json!(0);
    row["runSince"] = json!(0);
    write_pool(&external, vec![row]);
    assert_eq!(bind(&native, &external, &script, true).unwrap_err(), DRAIN);
    assert!(!external.join("heavy-pool.lock").exists());
    write_pool(&external, vec![]);
    let held = fake(&external).hold(0xff00).unwrap();
    assert_eq!(bind(&native, &external, &script, true).unwrap_err(), DRAIN);
    drop(held);
    let binding = bind(&native, &external, &script, true).unwrap();
    let q = open(&native).unwrap().unwrap();
    let guard = q.lock(WAIT).unwrap();
    assert!(q.lock(Duration::ZERO).is_err());
    drop(guard);
    let settings = native.join(SETTINGS);
    let mut changed = binding.clone();
    changed.reserved_mask = String::new();
    publish(&settings, &changed).unwrap();
    assert!(q.lock(WAIT).is_err());
    assert!(open(&native).is_err());
    publish(&settings, &binding).unwrap();
    let original = fs::read(&script).unwrap();
    fs::write(&script, b"changed").unwrap();
    assert!(q.lock(WAIT).is_err());
    assert!(open(&native).is_err());
    fs::write(&script, original).unwrap();
    let mut bad = sample();
    bad["cores"] = json!(["P8"]);
    write_pool(&external, vec![bad]);
    assert!(q.lock(WAIT).is_err());
    write_pool(&external, vec![]);
    drop(q);
    fs::rename(&external, tmp.path().join("old")).unwrap();
    assert!(open(&native).is_err());
    private_folder(&external);
    assert!(open(&native).is_err());
    assert!(unbind(&native).is_err());
    assert!(external.read_dir().unwrap().next().is_none());
    assert_ne!(
        bind(&native, &external, &script, true).unwrap().file_id,
        binding.file_id
    );
}

#[test]
#[ignore = "requires SWARMTERM_LEGACY_FIXTURE pointing to the verified workspace v1 script"]
fn unbind_requires_same_drained_folder_even_when_script_and_topology_have_changed() {
    let tmp = fixture();
    let (native, external, script) = workspace(tmp.path());
    bind(&native, &external, &script, true).unwrap();
    REFERENCE.set(Some(false));
    assert!(open(&native).is_err());
    fs::remove_file(script).unwrap();
    assert!(open(&native).is_err());
    write_pool(&external, vec![sample()]);
    assert_eq!(unbind(&native).unwrap_err(), DRAIN);
    write_pool(&external, vec![]);
    let slots = fake(&external).hold(0xff00).unwrap();
    assert_eq!(unbind(&native).unwrap_err(), DRAIN);
    drop(slots);
    assert!(stored(&native).unwrap().is_some());
    unbind(&native).unwrap();
    assert!(open(&native).unwrap().is_none());
    assert!(external.join("heavy-pool.json").is_file());
}

// Every child runs a verified fixture copy under a fresh directory, never
// the workspace script or its default queue. No application job is started.
struct Child(std::process::Child);
impl Drop for Child {
    fn drop(&mut self) {
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}
impl Child {
    fn spawn(q: &Legacy, args: &[&str]) -> Self {
        let script = &q.binding.script;
        let root = script.parent().unwrap();
        assert_eq!(q.dir(), root.join("isolated"));
        assert_eq!(
            format!("{:x}", Sha256::digest(fs::read(script).unwrap())),
            SOURCE
        );
        Child(
            Command::new("pwsh")
                .args(["-NoProfile", "-NonInteractive", "-File"])
                .arg(script)
                .current_dir(root)
                .env("HEAVY_LOCK_DIR", q.dir())
                .env("SCCACHE_DIR", root.join("cache"))
                .args(args)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        )
    }
    fn finish(mut self, expected: i32) -> String {
        let status = poll(|| self.0.try_wait().unwrap());
        let mut out = String::new();
        self.0
            .stdout
            .take()
            .unwrap()
            .read_to_string(&mut out)
            .unwrap();
        self.0
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut out)
            .unwrap();
        assert_eq!(status.code(), Some(expected), "{out}");
        out
    }
}
fn poll<T>(mut f: impl FnMut() -> Option<T>) -> T {
    let until = Instant::now() + Duration::from_secs(18);
    loop {
        if let Some(value) = f() {
            return value;
        }
        assert!(
            Instant::now() < until,
            "timed out waiting for isolated v1 writer"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
#[ignore = "requires SWARMTERM_LEGACY_FIXTURE pointing to the verified workspace v1 script"]
fn reference_script_reads_native_row_and_requests_abort() {
    let tmp = fixture();
    let (native, external, script) = workspace(tmp.path());
    bind(&native, &external, &script, true).unwrap();
    let q = open(&native).unwrap().unwrap();
    let id = {
        let _lock = q.lock(WAIT).unwrap();
        write_pool(q.dir(), vec![sample()]);
        let r = q.load().unwrap().remove(0);
        let id = r.row.id.clone();
        q.save(&[]).unwrap();
        q.save(&[LegacyRow::new(r.row, r.birth, r.seen_ms, None)])
            .unwrap();
        id
    };
    let pid = std::process::id().to_string();
    let status = Child::spawn(&q, &["-Status"]).finish(0);
    assert!(
        status.contains(&pid) && status.contains("[Swarmterm task]") && !status.contains("SECRET"),
        "{status}"
    );
    // The v1 controller just writes the request and waits for the owner's ack.
    let controller = Child::spawn(&q, &["-Abort", &pid]);
    poll(|| q.marker(&id).exists().then_some(()));
    {
        let _lock = q.lock(WAIT).unwrap();
        assert_eq!(fs::read_to_string(q.marker(&id)).unwrap(), "abort");
        assert_eq!(q.load().unwrap()[0].action, Some(Control::Abort));
        fs::write(q.ack(&id), "aborted").unwrap();
        q.save(&[]).unwrap();
    }
    assert!(controller.finish(0).contains("aborted"));
    assert!(!q.ack(&id).exists());
}

#[test]
#[ignore = "requires SWARMTERM_LEGACY_FIXTURE pointing to the verified workspace v1 script"]
fn reference_script_waits_on_slot_guards_and_accepts_native_cancel() {
    let tmp = fixture();
    let (native, external, script) = workspace(tmp.path());
    bind(&native, &external, &script, true).unwrap();
    let q = open(&native).unwrap().unwrap();
    let _hold = q.hold(0xfff0).unwrap();
    let mut owner = Child::spawn(
        &q,
        &[
            "-Kind",
            "test",
            "-MaxRunMinutes",
            "1",
            "-WaitMinutes",
            "1",
            "-NoRebalance",
            "-Run",
            "exit /b 92",
        ],
    );
    let id = poll(|| {
        assert!(owner.0.try_wait().unwrap().is_none());
        let _lock = q.lock(WAIT).unwrap();
        let mut rows = q.load().unwrap();
        let task = rows.first_mut()?;
        assert_eq!(task.row.pid, owner.0.id());
        assert_eq!(task.row.state, State::Waiting);
        let id = task.row.id.clone();
        task.action = Some(Control::Cancel);
        fs::write(q.marker(&id), "cancel").unwrap();
        q.save(&rows).unwrap();
        Some(id)
    });
    owner.finish(97);
    assert_eq!(fs::read_to_string(q.ack(&id)).unwrap(), "cancelled");
    assert!(q.load().unwrap().is_empty());
    let history = q.history(5, false).unwrap().join("");
    assert!(
        history.contains("cancelled") && !history.contains("exit /b"),
        "{history}"
    );
}

#[test]
fn owner_peak_survives_failed_sweep_without_refreshing_stale_samples() {
    let tmp = fixture();
    let q = fake(tmp.path());
    let mut original = sample();
    original["memNowGB"] = json!(1.125);
    original["peakGB"] = json!(1.25);
    for field in ["started", "queued", "runSince", "seen"] {
        original[field] = json!(original[field].as_u64().unwrap() - 200_000_000);
    }
    write_pool(q.dir(), vec![original.clone()]);
    let mut rows = q.load().unwrap();
    assert_eq!(rows[0].row.private_bytes, None);
    q.save(&rows).unwrap();
    let read = || -> Value {
        let pool: Value =
            serde_json::from_slice(&fs::read(q.dir().join("heavy-pool.json")).unwrap()).unwrap();
        pool["entries"][0].clone()
    };
    assert_eq!(read(), original);
    rows[0].seen_ms += 10_000;
    rows[0].row.private_bytes = Some(512 * 1024 * 1024);
    rows[0].row.peak_bytes = Some(3 * 1024 * 1024 * 1024);
    q.save(&rows).unwrap();
    assert_eq!(read()["memNowGB"], 0.5);
    assert_eq!(read()["peakGB"], 3.0);
    rows[0].seen_ms += 3_000;
    rows[0].row.private_bytes = None;
    rows[0].row.peak_bytes = None;
    q.save(&rows).unwrap();
    assert_eq!(read()["memNowGB"], 0.0);
    assert_eq!(q.load().unwrap()[0].row.private_bytes, None);
    assert_eq!(read()["peakGB"], 3.0);
}

#[test]
fn bounded_previews_are_separate_and_metrics_expire() {
    let tmp = fixture();
    let q = fake(tmp.path());
    let mut row = sample();
    row["cmd"] = json!(format!("\u{1b}\u{202e}SECRET{}", "x".repeat(200)));
    row["memNowGB"] = json!(1.25);
    row["peakGB"] = json!(2.5);
    row["seen"] = json!(now_ticks());
    write_pool(q.dir(), vec![row.clone()]);
    let ticket = q.load().unwrap().remove(0);
    assert_eq!(ticket.row.private_bytes, Some(1_342_177_280));
    assert_eq!(ticket.row.peak_bytes, Some(2_684_354_560));
    assert!(ticket.row.label.is_empty());
    let preview = &q.previews().unwrap()[&ticket.row.id];
    assert!(preview.starts_with("��SECRET"));
    assert_eq!(preview.chars().count(), 80);
    for field in ["started", "queued", "runSince", "seen"] {
        row[field] = json!(row[field].as_u64().unwrap() - 200_000_000);
    }
    write_pool(q.dir(), vec![row]);
    let ticket = q.load().unwrap().remove(0);
    assert!(ticket.row.private_bytes.is_none());
    assert!(ticket.row.private_sampled_ms.is_none());
}
