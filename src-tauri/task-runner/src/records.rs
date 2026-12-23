//! Bounded owner-local peak estimates and history. No process output is stored.
use crate::{
    display,
    queue::{now, reject_link},
    Entry, Kind, Priority,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    os::windows::fs::OpenOptionsExt,
    path::Path,
    time::{Duration, Instant},
};
use windows_sys::Win32::System::SystemInformation::GetLocalTime;

const GIB: f64 = 1_073_741_824.;
const LIMIT: u64 = 5 * 1024 * 1024;
type Peaks = BTreeMap<String, f64>;

fn key(row: &Entry) -> String {
    format!("{:?}|{}", row.kind, row.cwd).to_lowercase()
}

fn read(dir: &Path) -> Result<Peaks, String> {
    let path = dir.join("heavy-mem.json");
    reject_link(&path)?;
    let mut bytes = Vec::new();
    match fs::File::open(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Peaks::new()),
        Err(e) => return Err(e.to_string()),
        Ok(f) => {
            f.take(LIMIT + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
        }
    }
    if bytes.len() as u64 > LIMIT {
        return Err("task memory records too large".into());
    }
    serde_json::from_slice(bytes.strip_prefix(&[239, 187, 191]).unwrap_or(&bytes))
        .map_err(|_| "invalid task memory records".into())
}
pub fn learned(dir: &Path, row: &Entry) -> Option<f64> {
    read(dir).ok()?.get(&key(row)).copied()
}
pub fn estimate(learned: Option<f64>, threads: usize, kind: Kind, total: Option<u64>) -> f64 {
    if let Some(value) = learned.filter(|x| *x > 0.) {
        let cap = total
            .map(|b| (((b as f64 / GIB - 6.) * 10.).floor() / 10.).max(0.))
            .unwrap_or(f64::MAX);
        return ((value * 1.2).max(0.5).min(cap) * 100.).round() / 100.;
    }
    if kind == Kind::Build {
        threads.clamp(1, 12) as f64
    } else {
        2.
    }
}
/// Called with the pool lock held after a natural exit.
pub fn learn(dir: &Path, row: &Entry) -> Result<(), String> {
    let Some(bytes) = row.peak_bytes.filter(|v| *v > 0) else {
        return Ok(());
    };
    let mut state = read(dir)?;
    state.insert(key(row), (bytes as f64 / GIB * 100.).round() / 100.);
    let data = serde_json::to_vec(&state).map_err(|e| e.to_string())?;
    if data.len() as u64 > LIMIT {
        return Err("task memory records too large".into());
    }
    crate::queue::publish(dir, "heavy-mem.json", &data)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Detail {
    kind: Kind,
    priority: Priority,
    urgent: bool,
    fixed: bool,
    wait_ms: u64,
    run_ms: u64,
    cores: usize,
    cpus: Vec<u8>,
    from: Vec<u8>,
    demand: usize,
    threads: usize,
    estimate_gb: f64,
    peak_bytes: Option<u64>,
    tuning_failures: u32,
    reason: Option<String>,
    cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<String>,
}
pub fn append(
    dir: &Path,
    row: &Entry,
    name: &str,
    code: Option<i32>,
    previous: &[u8],
) -> Result<(), String> {
    let file = dir.join("heavy-history.log");
    let old = dir.join("heavy-history.1.log");
    let lock = dir.join("heavy-history.lock");
    for path in [&file, &old, &lock] {
        reject_link(path)?;
    }
    let deadline = Instant::now() + Duration::from_millis(250);
    let _guard = loop {
        match OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .share_mode(0)
            .open(&lock)
        {
            Ok(f) => break f,
            Err(e) if e.raw_os_error() == Some(32) && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(15))
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    if file.metadata().is_ok_and(|m| m.len() >= LIMIT) {
        fs::rename(&file, old).map_err(|e| e.to_string())?;
    }
    let mut output = OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
        .map_err(|e| e.to_string())?;
    let ts = now();
    let start = row.started_ms.unwrap_or(ts);
    let detail = Detail {
        kind: row.kind,
        priority: row.priority,
        urgent: row.urgent,
        fixed: row.no_rebalance,
        wait_ms: start.saturating_sub(row.queued_ms),
        run_ms: ts.saturating_sub(start),
        cores: row.physical_cores,
        cpus: row.cpus.clone(),
        from: previous.to_vec(),
        demand: row.demand,
        threads: row.threads,
        estimate_gb: row.estimate_gb,
        peak_bytes: row.peak_bytes,
        tuning_failures: row.tuning_failures,
        reason: row.wait_reason.clone(),
        cwd: display(&row.cwd),
        preview: (!row.label.is_empty()).then(|| display(&row.label).chars().take(100).collect()),
    };
    let metadata = serde_json::to_string(&detail).map_err(|e| e.to_string())?;
    let stamp = unsafe {
        let mut ts = std::mem::zeroed();
        GetLocalTime(&mut ts);
        ts
    };
    let exit = code.map(|n| format!(" exit={n}")).unwrap_or_default();
    writeln!(
        output,
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02} {name} id={}{} {metadata}",
        stamp.wYear,
        stamp.wMonth,
        stamp.wDay,
        stamp.wHour,
        stamp.wMinute,
        stamp.wSecond,
        row.id,
        exit
    )
    .map_err(|e| e.to_string())
}

fn render(line: &str, previews: bool) -> Option<String> {
    let (prefix, data) = line.split_once(" {")?;
    let mut parts = prefix.split_ascii_whitespace();
    let ts = parts.next()?;
    let event = parts.next()?;
    let id = parts.next()?.strip_prefix("id=")?;
    let (pid, birth) = id.split_once('-')?;
    if ts.len() != 19
        || !ts
            .bytes()
            .all(|c| c.is_ascii_digit() || b"T-:".contains(&c))
        || !matches!(
            event,
            "queued"
                | "started"
                | "rebalanced"
                | "promoted"
                | "finished"
                | "cancelled"
                | "aborted"
                | "timed-out"
                | "gave-up"
                | "start-failed"
                | "execution-failed"
        )
    {
        return None;
    }
    let pid = pid.parse::<u32>().ok()?;
    let birth = birth.parse::<u64>().ok()?;
    let exit = match parts.next() {
        Some(s) => format!(" exit={}", s.strip_prefix("exit=")?.parse::<i32>().ok()?),
        None => String::new(),
    };
    if parts.next().is_some() {
        return None;
    }
    let mut detail: Detail = serde_json::from_str(&format!("{{{data}")).ok()?;
    if !previews {
        detail.preview = None;
    }
    if !matches!(
        detail.reason.as_deref(),
        None | Some("pcores" | "cores" | "queue" | "recovery")
    ) {
        return None;
    }
    Some(display(&format!(
        "{ts} {event} id={pid}-{birth}{exit} {}",
        serde_json::to_string(&detail).ok()?
    )))
}
pub fn tail(dir: &Path, lines: usize, previews: bool) -> Result<Vec<String>, String> {
    let path = dir.join("heavy-history.log");
    reject_link(&path)?;
    let mut data = String::new();
    match fs::File::open(path) {
        Ok(file) => {
            file.take(LIMIT + 131073)
                .read_to_string(&mut data)
                .map_err(|_| "invalid task history")?;
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
    }
    if data.len() as u64 > LIMIT + 131072 {
        return Err("task history too large".into());
    }
    let mut output: Vec<_> = data
        .lines()
        .rev()
        .take(lines.min(10000))
        .map(|s| render(s, previews).unwrap_or_else(|| "Unrecognized task event".into()))
        .collect();
    output.reverse();
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn estimates_do_not_limit_memory() {
        assert_eq!(estimate(None, 48, Kind::Build, None), 12.);
        assert_eq!(estimate(None, 2, Kind::Test, None), 2.);
        assert_eq!(estimate(Some(0.1), 2, Kind::Test, None), 0.5);
        assert_eq!(estimate(Some(2.), 2, Kind::Test, None), 2.4);
        assert_eq!(estimate(Some(4.), 2, Kind::Test, Some(8 << 30)), 2.);
        assert_eq!(estimate(Some(4.), 2, Kind::Test, Some(4 << 30)), 0.);
    }
}
