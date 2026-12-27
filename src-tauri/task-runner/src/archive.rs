//! Completed jobs only. Store the same submitted command and bounded transcript
//! as the live viewer. Read headers without loading every transcript.
use crate::{
    capture::{self, Detail},
    queue::{now, publish, reject_link},
    Entry,
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
};

const DAY: u64 = 86_400_000;
fn dir() -> Result<PathBuf, String> {
    let d = crate::location()?.join("archive");
    for p in d.ancestors() {
        reject_link(p)?;
    }
    fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}
fn days(d: &Path) -> Result<u64, String> {
    let path = d.join("days");
    reject_link(&path)?;
    let f = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(7),
        Err(e) => return Err(e.to_string()),
    };
    let mut text = String::new();
    f.take(8)
        .read_to_string(&mut text)
        .map_err(|e| e.to_string())?;
    if text.len() > 2 {
        return Err("Invalid history duration".into());
    }
    text.parse::<u64>()
        .ok()
        .filter(|v| (1..=90).contains(v))
        .ok_or_else(|| "Invalid history duration".into())
}
pub fn configure(n: u64) -> Result<(), String> {
    if !(1..=90).contains(&n) {
        return Err("Expected 1–90 days".into());
    }
    publish(&dir()?, "days", n.to_string().as_bytes())?;
    cleanup()
}
fn timestamp(key: &str) -> Option<u64> {
    if key.len() > 80 || !key.bytes().all(|c| c.is_ascii_digit() || c == b'-') {
        return None;
    }
    key.split_once('-')?.0.parse().ok()
}
fn expired(key: &str, time: u64, n: u64) -> bool {
    timestamp(key).is_none_or(|t| time.saturating_sub(t) >= n * DAY)
}
fn scan(d: &Path, n: u64) -> Result<Vec<String>, String> {
    let time = now();
    let mut keys = vec![];
    for f in fs::read_dir(d).map_err(|e| e.to_string())?.flatten() {
        let name = f.file_name();
        let Some(key) = name.to_str().and_then(|s| s.strip_suffix(".job")) else {
            continue;
        };
        if timestamp(key).is_none() {
            continue;
        }
        if expired(key, time, n) {
            if reject_link(&f.path()).is_ok() && days(d)? == n {
                let _ = fs::remove_file(f.path());
            }
        } else {
            keys.push(key.to_owned())
        }
    }
    keys.sort_unstable_by(|a, b| b.cmp(a));
    Ok(keys)
}
pub fn cleanup() -> Result<(), String> {
    let d = dir()?;
    scan(&d, days(&d)?)?;
    Ok(())
}
pub(crate) fn save(
    e: &Entry,
    end: u64,
    cpu: Option<u64>,
    outcome: &str,
    code: i32,
) -> Result<(), String> {
    let d = dir()?;
    let mut detail = capture::snapshot(&e.id);
    let chunks = detail
        .as_mut()
        .map(|d| std::mem::take(&mut d.chunks))
        .unwrap_or_default();
    let key = format!("{end}-{}", e.id);
    let header = json!({"key":key,"kind":e.kind,"title":detail.as_ref().and_then(|x|x.title.as_ref()),
        "endedAt":end,"elapsedMs":end.saturating_sub(e.started_ms.unwrap_or(end)),
        "waitMs":e.started_ms.unwrap_or(end).saturating_sub(e.queued_ms),
        "cpuMs":cpu,"peakBytes":e.peak_bytes,"cores":e.physical_cores,"threads":e.threads,
        "cpus":e.cpus.len(),"outcome":outcome,"exit":code});
    let mut data = header.to_string().into_bytes();
    data.push(b'\n');
    serde_json::to_writer(&mut data, &detail).map_err(|e| e.to_string())?;
    data.push(b'\n');
    serde_json::to_writer(&mut data, &chunks).map_err(|e| e.to_string())?;
    publish(&d, &format!("{key}.job"), &data)?;
    cleanup()
}
fn open(d: &Path, key: &str) -> Option<(Value, impl BufRead)> {
    let p = d.join(format!("{key}.job"));
    reject_link(&p).ok()?;
    let mut f = BufReader::new(fs::File::open(p).ok()?.take(8 * 1024 * 1024));
    let mut line = String::new();
    f.by_ref().take(4096).read_line(&mut line).ok()?;
    let head: Value = serde_json::from_str(&line).ok()?;
    (head["key"] == key).then_some((head, f))
}
pub fn list(offset: usize) -> Result<Value, String> {
    let d = dir()?;
    let n = days(&d)?;
    let keys = scan(&d, n)?;
    let rows: Vec<_> = keys
        .iter()
        .skip(offset)
        .take(20)
        .filter_map(|k| open(&d, k).map(|p| p.0))
        .collect();
    Ok(json!({"rows":rows,"days":n,"more":keys.len()>offset.saturating_add(20)}))
}
pub fn page(
    key: &str,
    command: bool,
    output: bool,
    after: Option<u64>,
    before: Option<u64>,
) -> Option<Detail> {
    let d = dir().ok()?;
    if expired(key, now(), days(&d).ok()?) {
        return None;
    }
    let (header, mut file) = open(&d, key)?;
    let mut metadata = String::new();
    file.by_ref()
        .take(640 * 1024)
        .read_line(&mut metadata)
        .ok()?;
    let mut detail: Detail = serde_json::from_str::<Option<Detail>>(&metadata)
        .ok()?
        .unwrap_or_else(|| Detail {
            title: None,
            branch_hint: None,
            command: None,
            state: "unavailable".into(),
            chunks: vec![],
            gap: true,
            more: false,
            exit: header["exit"].as_i64().map(|x| x as i32),
        });
    if !command {
        detail.command = None
    }
    if output {
        let mut chunks: Vec<capture::Chunk> = serde_json::from_reader(file).ok()?;
        if after.is_none() {
            chunks.reverse()
        }
        let mut budget = 11500;
        for chunk in chunks {
            if after.is_some_and(|a| chunk.seq <= a) || before.is_some_and(|b| chunk.seq >= b) {
                continue;
            }
            let cost = 64 + chunk.text.len() * 2;
            if cost > budget {
                detail.more = after.is_some();
                break;
            }
            budget -= cost;
            detail.chunks.push(chunk)
        }
        if after.is_none() {
            detail.chunks.reverse()
        }
    }
    Some(detail)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invalid_duration_never_falls_back_to_shorter_retention() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(days(tmp.path()).unwrap(), 7);
        for value in ["", "0", "100", "bad", "00000001"] {
            fs::write(tmp.path().join("days"), value).unwrap();
            assert!(days(tmp.path()).is_err());
        }
    }
    #[test]
    fn retention_boundary_and_invalid_names() {
        assert!(!expired("100-2-3", 100 + 7 * DAY - 1, 7));
        assert!(expired("100-2-3", 100 + 7 * DAY, 7));
        assert!(expired("100-2-3", 100 + DAY, 1));
        assert!(expired("100-../outside", 101, 7));
    }
}
