use super::{io_error, now_ticks, read, reject_links, Legacy};
use crate::{Entry, Kind};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::windows::fs::OpenOptionsExt;
use windows_sys::Win32::System::{SystemInformation::GetLocalTime, Time::GetTimeZoneInformation};
const MAX: u64 = 5 * 1024 * 1024;
const NAME: &str = "heavy-history.log";
fn local_time() -> String {
    // SAFETY: both calls populate local fixed-size structures.
    unsafe {
        let mut t = std::mem::zeroed();
        let mut zone = std::mem::zeroed();
        GetLocalTime(&mut t);
        let offset = match GetTimeZoneInformation(&mut zone) {
            1 => -zone.Bias - zone.StandardBias,
            2 => -zone.Bias - zone.DaylightBias,
            _ => -zone.Bias,
        };
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{}{:02}:{:02}",
            t.wYear,
            t.wMonth,
            t.wDay,
            t.wHour,
            t.wMinute,
            t.wSecond,
            if offset < 0 { "-" } else { "+" },
            offset.abs() / 60,
            offset.abs() % 60
        )
    }
}
fn valid(name: &str) -> bool {
    matches!(
        name,
        "queued"
            | "started"
            | "rebalanced"
            | "promoted"
            | "finished"
            | "timed-out"
            | "cancelled"
            | "aborted"
            | "gave-up"
            | "start-failed"
            | "execution-failed"
    )
}
fn project(line: &str, previews: bool) -> Option<String> {
    if line.len() > 65536 {
        return None;
    }
    let (meta, tail) = line.split_once(" cwd=")?;
    let (cwd, cmd) = tail.split_once(" cmd=")?;
    let mut fields = meta.split_whitespace();
    let time = fields.next()?;
    let event = fields.next()?;
    if !(19..=32).contains(&time.len())
        || !time
            .chars()
            .all(|c| c.is_ascii_digit() || "-+:TZ".contains(c))
        || !valid(event)
    {
        return None;
    }
    let pid = fields.next()?.strip_prefix("id=")?.parse::<u32>().ok()?;
    let kind = fields.next()?.strip_prefix("kind=")?.to_ascii_lowercase();
    if pid == 0 || !matches!(kind.as_str(), "test" | "build") {
        return None;
    }
    let mut text = format!("{time} {event} id={pid} kind={kind}");
    for pair in fields {
        if pair == "urgent" {
            text.push_str(" urgent");
            continue;
        }
        let (key, value) = pair.split_once('=')?;
        match key {
            "wait" | "run" | "cores" | "threads" | "ram_est" | "ram_peak" | "from" | "exit"
                if value.len() <= 128
                    && value
                        .chars()
                        .all(|c| c.is_ascii_digit() || "s,.-GB".contains(c)) =>
            {
                text.push(' ');
                text.push_str(pair);
            }
            "priority" if matches!(value, "Idle" | "BelowNormal") => {
                text.push(' ');
                text.push_str(pair)
            }
            _ => (),
        }
    }
    text.push_str(" cwd=");
    text.extend(crate::display(cwd).chars().take(512));
    if previews {
        text.push_str(" cmd=");
        text.extend(crate::display(cmd).chars().take(100));
    }
    Some(text)
}

fn cores(ids: &[u8]) -> String {
    if ids.is_empty() {
        return "-".into();
    }
    ids.iter()
        .filter(|n| **n >= 16 || **n % 2 == 0)
        .map(|&n| {
            if n < 16 {
                format!("{n}-{}", n + 1)
            } else {
                n.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(",")
}
impl Legacy {
    pub fn history(&self, lines: usize, previews: bool) -> Result<Vec<String>, String> {
        let Some(data) = read(&self.dir().join(NAME), MAX + 65536)? else {
            return Ok(vec![]);
        };
        let mut out: Vec<_> = String::from_utf8_lossy(&data)
            .lines()
            .rev()
            .filter(|l| !l.is_empty())
            .take(lines.min(4096))
            .map(|l| project(l, previews).unwrap_or_else(|| "[Unrecognized history record]".into()))
            .collect();
        out.reverse();
        Ok(out)
    }
    pub fn event(
        &self,
        row: &Entry,
        name: &str,
        code: Option<i32>,
        previous: &[u8],
    ) -> Result<(), String> {
        if !valid(name) {
            return Err("unknown workspace event".into());
        }
        let now = (now_ticks() - super::wire::UNIX) / 10000;
        let wait = row.started_ms.unwrap_or(now).saturating_sub(row.queued_ms) / 1000;
        let elapsed = now.saturating_sub(row.started_ms.unwrap_or(now)) / 1000;
        let kind = match row.kind {
            Kind::Build => "build",
            Kind::Test => "test",
        };
        let mut line=format!("{} {name:<10} id={} kind={kind} wait={wait}s run={elapsed}s cores={} threads={} ram_est={:.1}GB ram_peak={:.2}GB",
            local_time(),row.pid,cores(&row.cpus),row.threads,row.estimate_gb,row.peak_bytes.unwrap_or_default() as f64/1073741824.);
        if let Some(exit) = code {
            line.push_str(&format!(" exit={exit}"))
        }
        if !previous.is_empty() {
            line.push_str(&format!(" from={}", cores(previous)))
        }
        if name == "started" {
            line.push_str(&format!(" priority={:?}", row.priority))
        }
        line.push_str(" cwd=");
        line.extend(crate::display(&row.cwd).chars().take(4096));
        line.push_str(" cmd=");
        line.push_str(&super::command(&row.label, 100));
        line.push('\n');
        let file = self.dir().join(NAME);
        let old = self.dir().join("heavy-history.1.log");
        reject_links(&file)?;
        reject_links(&old)?;
        for _ in 0..20 {
            match OpenOptions::new()
                .create(true)
                .append(true)
                .share_mode(0)
                .open(&file)
            {
                Ok(mut log) => {
                    if log.metadata().map_err(io_error)?.len() > MAX {
                        drop(log);
                        fs::rename(&file, &old).map_err(io_error)?;
                        continue;
                    }
                    return log.write_all(line.as_bytes()).map_err(io_error);
                }
                Err(e) if matches!(e.raw_os_error(), Some(32 | 33)) => {
                    std::thread::sleep(std::time::Duration::from_millis(20))
                }
                Err(e) => return Err(io_error(e)),
            }
        }
        Err("workspace history busy".into())
    }
}
