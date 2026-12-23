//! Slot queues predating the shared v1 pool. These masks apply only after
//! the exact original processor mapping has been verified.
use super::{io_error, now_ticks, read, reject_links, wire::FILETIME, Legacy};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
const SLOTS: [(&str, usize); 5] = [
    ("heavy-build-1.lock", 0xff),
    ("heavy-test-1.lock", 0x300),
    ("heavy-test-2.lock", 0xc00),
    ("heavy-test-3.lock", 0x3000),
    ("heavy-test-4.lock", 0xc000),
];
const MINUTE: u64 = 600_000_000;
#[derive(Default)]
pub(crate) struct SlotGuards(Vec<(usize, File)>);
impl SlotGuards {
    pub fn retain(&mut self, mask: usize) {
        self.0.retain(|(m, _)| m & mask != 0)
    }
    pub fn merge(&mut self, mut other: Self) {
        self.0.append(&mut other.0)
    }
    pub fn covered(&self) -> usize {
        self.0.iter().fold(0, |bits, (m, _)| bits | m)
    }
}
#[derive(serde::Deserialize)]
struct Ticket {
    pid: u32,
    started: u64,
    max: u32,
}
fn live(path: &Path) -> Result<bool, String> {
    reject_links(path)?;
    let queued = fs::metadata(path).map_err(io_error)?.creation_time() + FILETIME;
    let now = now_ticks();
    let parsed = read(path, 65536)
        .ok()
        .flatten()
        .and_then(|b| serde_json::from_slice::<Ticket>(&b).ok());
    let Some(t) =
        parsed.filter(|t| t.pid > 0 && t.started > FILETIME && (1..=120).contains(&t.max))
    else {
        return Ok(now < queued.saturating_add(365 * MINUTE));
    };
    if let Some(alive) = crate::process::alive(t.pid, t.started - FILETIME) {
        return Ok(alive);
    }
    let mut stamp = path.as_os_str().to_owned();
    stamp.push(".run");
    reject_links(Path::new(&stamp))?;
    let limit = match fs::metadata(stamp) {
        Ok(m) => m
            .creation_time()
            .saturating_add(FILETIME)
            .saturating_add((u64::from(t.max) + 5) * MINUTE),
        Err(e) if e.kind() == io::ErrorKind::NotFound => path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.split('-').nth(1))
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|v| *v >= FILETIME && *v <= now)
            .unwrap_or(queued)
            .saturating_add(365 * MINUTE),
        Err(e) => return Err(io_error(e)),
    };
    Ok(now < limit)
}
impl Legacy {
    fn tickets(&self) -> Result<bool, String> {
        for name in ["heavy-build-queue", "heavy-test-queue"] {
            let path = self.dir().join(name);
            reject_links(&path)?;
            let dir = match fs::read_dir(path) {
                Ok(dir) => dir,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(io_error(e)),
            };
            for (index, file) in dir.enumerate() {
                if index >= 2048 {
                    return Err("too many legacy slot files".into());
                }
                let path = file.map_err(io_error)?.path();
                if path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("ticket"))
                    && live(&path)?
                {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
    pub fn blocked(&self, running_mask: usize) -> Result<usize, String> {
        let mut bits = if self.tickets()? { 0xfff0 } else { 0 };
        for (name, mask) in SLOTS {
            if running_mask & mask != 0 {
                continue;
            }
            let path = self.dir().join(name);
            reject_links(&path)?;
            if let Err(e) = OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(path)
            {
                match e.raw_os_error() {
                    Some(2) => (),
                    Some(32 | 33) => bits |= mask,
                    _ => return Err(io_error(e)),
                }
            }
        }
        Ok(bits)
    }
    pub fn hold(&self, add_mask: usize) -> Result<SlotGuards, String> {
        let mut guards = SlotGuards::default();
        for (name, mask) in SLOTS {
            if add_mask & mask == 0 {
                continue;
            }
            let path = self.dir().join(name);
            reject_links(&path)?;
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .share_mode(0)
                .open(path)
                .map_err(io_error)?;
            guards.0.push((mask, file));
        }
        if add_mask & 0xfff0 != 0 && self.tickets()? {
            return Err("legacy slot caller is waiting".into());
        }
        Ok(guards)
    }
}
