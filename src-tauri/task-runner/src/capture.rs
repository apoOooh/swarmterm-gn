//! Session-local, pagefile-backed capture. A fresh section per ticket, no
//! files, remote paths or handles passed to the child. Readers never lock
//! the writer. Retaining a read handle keeps the command and masked output alive.
use crate::cli::Request;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    fs::File,
    io::{Read, Write},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::{
        atomic::{AtomicU64, Ordering::SeqCst},
        mpsc, Arc, LazyLock,
    },
    thread,
};
use unicode_segmentation::UnicodeSegmentation;
use windows_sys::Win32::{
    Foundation::*,
    Security::{
        Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW, SECURITY_ATTRIBUTES,
    },
    System::{Memory::*, Threading::GetCurrentProcess},
};

#[derive(Clone, Serialize, serde::Deserialize)]
pub struct Chunk {
    pub seq: u64,
    pub stderr: bool,
    pub text: String,
}
#[derive(Clone, Serialize, serde::Deserialize)]
pub struct Detail {
    #[serde(skip)]
    pub branch_hint: Option<String>,
    pub title: Option<String>,
    pub command: Option<String>,
    pub state: String,
    pub chunks: Vec<Chunk>,
    pub gap: bool,
    pub more: bool,
    pub exit: Option<i32>,
}

fn unsafe_char(c: char) -> bool {
    c.is_control()
        || matches!(c,'\u{061c}'|'\u{200b}'|'\u{200e}'..='\u{200f}'|'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{206f}'|'\u{feff}')
}
pub fn valid_title(s: &str) -> bool {
    s.len() <= 320
        && !s.trim().is_empty()
        && !s.chars().any(unsafe_char)
        && s.graphemes(true).count() <= 80
}
fn sensitive(s: &str) -> bool {
    static SECRET: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)password|passwd|passphrase|secret|token|authorization|bearer|cookie|api[-_ ]?key|private[-_ ]?key|credential|://[^/\s]+@|gh[pousr]_|github_pat_|\bsk-|AKIA|eyJ[A-Za-z0-9_-]+\.|[a-z0-9_+/=-]{36}").unwrap()
    });
    SECRET.is_match(s)
}
// Preserve the original live ring layout for readers of earlier versions.
// A Windows command line can contain up to 32767 UTF-16 code units.
const MAX_COMMAND: usize = 3 * 32768;
const EXTENDED: usize = SIZE + 8 + MAX_COMMAND;
const SIZE: usize = 1024 * 1024;
const SLOT: usize = 1024;
const HEADER: usize = 16384;
const COUNT: u64 = ((SIZE - HEADER) / SLOT) as u64;
const STATES: [&str; 6] = [
    "disabled",
    "waiting",
    "live",
    "interactive",
    "unavailable",
    "finished",
];
pub struct Retention(OwnedHandle);
struct View(MEMORY_MAPPED_VIEW_ADDRESS, usize);
impl Drop for View {
    fn drop(&mut self) {
        unsafe {
            UnmapViewOfFile(self.0);
        }
    }
}
fn name(id: &str) -> Option<Vec<u16>> {
    let queue = crate::queue_id().ok()?;
    Some(
        format!(
            "Local\\SwarmtermDetailV1-{:x}\0",
            Sha256::digest(format!("{queue}:{id}"))
        )
        .encode_utf16()
        .collect(),
    )
}
pub fn retain(id: &str) -> Option<Retention> {
    let h = unsafe { OpenFileMappingW(FILE_MAP_READ, 0, name(id)?.as_ptr()) };
    (!h.is_null()).then(|| Retention(unsafe { OwnedHandle::from_raw_handle(h) }))
}
impl Retention {
    fn create(id: &str, size: usize) -> Option<Self> {
        let name = name(id)?;
        // OW is the object owner. No inherited access and no reuse of existing mappings.
        let acl: Vec<u16> = "D:P(A;;GA;;;OW)\0".encode_utf16().collect();
        let mut descriptor = std::ptr::null_mut();
        unsafe {
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                acl.as_ptr(),
                1,
                &mut descriptor,
                std::ptr::null_mut(),
            ) == 0
            {
                return None;
            }
            let sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            let h = CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                &sa,
                PAGE_READWRITE,
                0,
                size as u32,
                name.as_ptr(),
            );
            let exists = GetLastError() == ERROR_ALREADY_EXISTS;
            LocalFree(descriptor);
            if h.is_null() {
                return None;
            }
            let map = Self(OwnedHandle::from_raw_handle(h));
            (!exists).then_some(map)
        }
    }
    fn map(&self, write: bool) -> Option<View> {
        self.map_size(write, EXTENDED)
            .or_else(|| self.map_size(write, SIZE))
            .or_else(|| self.map_size(write, HEADER))
    }
    fn map_size(&self, write: bool, size: usize) -> Option<View> {
        let v = unsafe {
            MapViewOfFile(
                self.0.as_raw_handle(),
                if write { FILE_MAP_WRITE } else { FILE_MAP_READ },
                0,
                0,
                size,
            )
        };
        (!v.Value.is_null()).then_some(View(v, size))
    }
}
impl View {
    // All fields use aligned, cross-process atomic accesses. Only the owner
    // writes. Lengths are checked against fixed slot bounds on every read.
    fn word(&self, offset: usize) -> &AtomicU64 {
        assert!(offset < self.1 && offset.is_multiple_of(8));
        unsafe { &*self.0.Value.cast::<u8>().add(offset).cast::<AtomicU64>() }
    }
    fn set(&self, offset: usize, n: u64) {
        self.word(offset).store(n, SeqCst)
    }
    fn get(&self, offset: usize) -> u64 {
        self.word(offset).load(SeqCst)
    }
    fn put(&self, pos: usize, s: &str) {
        for (i, p) in s.as_bytes().chunks(8).enumerate() {
            let mut b = [0; 8];
            b[..p.len()].copy_from_slice(p);
            self.set(pos + 8 + i * 8, u64::from_le_bytes(b))
        }
        self.set(pos, s.len() as u64)
    }
    fn string(&self, pos: usize, max: usize) -> Option<String> {
        let n = self.get(pos) as usize;
        if n == 0 || n > max {
            return None;
        }
        let mut bytes = Vec::with_capacity(n);
        for i in 0..n.div_ceil(8) {
            bytes.extend(self.get(pos + 8 + i * 8).to_le_bytes())
        }
        bytes.truncate(n);
        String::from_utf8(bytes).ok()
    }
    fn emit(&self, stderr: bool, mut line: &str) {
        while !line.is_empty() {
            let n = line.floor_char_boundary(line.len().min(SLOT - 24));
            let seq = self.get(8) + 1;
            let p = slot(seq);
            self.set(p, 0);
            self.set(p + 8, stderr as u64);
            self.put(p + 16, &line[..n]);
            self.set(p, seq);
            self.set(8, seq);
            if self.get(0) != 5 {
                self.set(0, 2);
            }
            line = &line[n..];
        }
    }
}
fn slot(seq: u64) -> usize {
    HEADER + (seq % COUNT) as usize * SLOT
}
pub fn read(id: &str, command: bool, output: bool, after: Option<u64>) -> Option<Detail> {
    page(id, command, output, after, None)
}
pub fn page(
    id: &str,
    command: bool,
    output: bool,
    after: Option<u64>,
    before: Option<u64>,
) -> Option<Detail> {
    read_page(id, command, output, after, before, 11500)
}
pub(crate) fn snapshot(id: &str) -> Option<Detail> {
    read_page(id, true, true, None, None, usize::MAX)
}
fn read_page(
    id: &str,
    command: bool,
    output: bool,
    after: Option<u64>,
    before: Option<u64>,
    budget: usize,
) -> Option<Detail> {
    let v = retain(id)?.map(false)?;
    let state = *STATES.get(v.get(0) as usize)?;
    let title = v
        .string(64, 320)
        .filter(|s| valid_title(s) && !sensitive(s));
    let command = if command {
        (v.1 == EXTENDED)
            .then(|| v.string(SIZE, MAX_COMMAND))
            .flatten()
            .or_else(|| v.string(512, 8192))
            .or_else(|| {
                // Compatibility with runners started before the upgrade.
                retain(&format!("command-{id}"))
                    .and_then(|m| m.map_size(false, HEADER))
                    .and_then(|c| c.string(512, 6144))
            })
    } else {
        None
    };
    let exit = (v.get(32) == 1).then(|| v.get(24) as i32);
    let mut chunks = Vec::new();
    let mut gap = false;
    let mut more = false;
    if output && v.1 >= SIZE {
        let last = v.get(8);
        let first = last.saturating_sub(COUNT - 1).max(1);
        gap = v.get(16) != 0 || after.unwrap_or(0) < first - 1;
        let mut budget = budget.saturating_sub(command.as_deref().map_or(0, |s| s.len() * 2));
        let mut seq = after.map_or(
            before.map_or(last, |b| b.saturating_sub(1).min(last)),
            |a| a.saturating_add(1).max(first),
        );
        while seq >= first && seq <= last {
            let p = slot(seq);
            if v.get(p) != seq {
                gap = true;
                break;
            }
            let stderr = v.get(p + 8) != 0;
            let text = v.string(p + 16, SLOT - 24)?;
            if v.get(p) != seq
                || text
                    .chars()
                    .any(|c| unsafe_char(c) && c != '\n' && c != '\t')
            {
                gap = true;
                break;
            }
            let cost = 64 + text.len() * 2;
            if cost > budget {
                more = after.is_some();
                gap |= after.is_none();
                break;
            }
            budget -= cost;
            chunks.push(Chunk { seq, stderr, text });
            if after.is_some() {
                seq = seq.checked_add(1)?
            } else {
                seq -= 1
            }
        }
        if after.is_none() {
            chunks.reverse()
        }
    }
    Some(Detail {
        branch_hint: v.string(9000, 128),
        title,
        command,
        state: state.into(),
        chunks,
        gap,
        more,
        exit,
    })
}

#[derive(Default)]
struct Line {
    bytes: Vec<u8>,
    escape: u8,
    skipped: bool,
    encoding: Option<bool>,
    low: Option<u8>,
    wide: Vec<u16>,
    key_block: bool,
}
impl Line {
    fn push(&mut self, v: &View, err: bool, data: &[u8]) {
        // Buffer the BOM and split UTF-16LE code units. UTF-8 bytes stay
        // together until a line boundary, including across pipe reads.
        for &c in data {
            if self.encoding.is_none() {
                if let Some(first) = self.low.take() {
                    self.encoding = Some(first == 0xff && c == 0xfe);
                    if self.encoding == Some(true) {
                        continue;
                    }
                    self.byte(v, err, first);
                } else if c == 0xff {
                    self.low = Some(c);
                    continue;
                } else {
                    self.encoding = Some(false)
                }
            }
            if self.encoding == Some(true) {
                if let Some(first) = self.low.take() {
                    let word = u16::from_le_bytes([first, c]);
                    if word == 10 || word == 13 {
                        self.flush(v, err)
                    } else if self.wide.len() < 8192 {
                        self.wide.push(word)
                    } else {
                        self.skipped = true
                    }
                } else {
                    self.low = Some(c)
                }
            } else {
                self.byte(v, err, c)
            }
        }
    }
    fn byte(&mut self, v: &View, err: bool, c: u8) {
        if matches!(c, b'\r' | b'\n') {
            self.flush(v, err);
            return;
        }
        self.escape = match (self.escape, c) {
            (3, 7) | (4, b'\\') => 0,
            (3, 27) => 4,
            (3 | 4, _) => 3,
            (_, 27) => 1,
            (1, b'[') => 2,
            (1, b']' | b'P' | b'_' | b'^') => 3,
            (1, _) => 0,
            (2, 64..=126) => 0,
            (2, _) => 2,
            _ => {
                if self.bytes.len() < 16384 {
                    self.bytes.push(c)
                } else {
                    self.skipped = true
                }
                0
            }
        }
    }
    fn flush(&mut self, v: &View, err: bool) {
        if !self.wide.is_empty() {
            for c in String::from_utf16_lossy(&self.wide).bytes() {
                self.byte(v, err, c)
            }
            self.wide.clear();
        }
        if self.skipped || self.bytes.contains(&0) {
            v.emit(err, "[omitted]\n")
        } else if !self.bytes.is_empty() {
            let mut line = std::str::from_utf8(&self.bytes)
                .map(str::to_owned)
                .unwrap_or_else(|_| {
                    use windows_sys::Win32::Globalization::{MultiByteToWideChar, CP_OEMCP};
                    let mut words = vec![0u16; self.bytes.len()];
                    // SAFETY: bounded byte buffer, destination size in UTF-16 code units.
                    let n = unsafe {
                        MultiByteToWideChar(
                            CP_OEMCP,
                            0,
                            self.bytes.as_ptr(),
                            self.bytes.len() as i32,
                            words.as_mut_ptr(),
                            words.len() as i32,
                        )
                    };
                    String::from_utf16_lossy(&words[..n as usize])
                });
            line.retain(|c| !unsafe_char(c));
            if line.contains("-----BEGIN") && line.contains("PRIVATE KEY") {
                self.key_block = true
            }
            if self.key_block || sensitive(&line) {
                if line.contains("-----END") && line.contains("PRIVATE KEY") {
                    self.key_block = false
                }
                line = "[redacted]".into()
            }
            line.push('\n');
            v.emit(err, &line)
        }
        self.bytes.clear();
        self.skipped = false;
    }
}
struct Active {
    map: Arc<Retention>,
    workers: Vec<thread::JoinHandle<()>>,
    failed: Arc<std::sync::atomic::AtomicBool>,
}
thread_local! {static ACTIVE:RefCell<Option<Active>>=const{RefCell::new(None)};}
pub(crate) struct Guard(String);
impl Guard {
    pub(crate) fn receipt(&self) -> &str {
        &self.0
    }
}
/// Host-only evidence. Require both the launch generation and OS ancestry.
pub fn origin(id: &str) -> Option<(String, String)> {
    let v = retain(id)?.map_size(false, HEADER)?;
    let generation = v.string(9504, 36)?;
    let receipt = v.string(9600, 32)?;
    uuid::Uuid::parse_str(&generation).ok()?;
    uuid::Uuid::parse_str(&receipt).ok()?;
    Some((generation, receipt))
}
// Never derive a title from arbitrary arguments, paths or script names.
fn suggested_title(run: &str) -> Option<&'static str> {
    let words: Vec<_> = run.split_ascii_whitespace().take(3).collect();
    match words.as_slice() {
        ["cargo", "test", ..] => Some("Rust tests"),
        ["cargo", "build", ..] => Some("Rust build"),
        ["cargo", "clippy", ..] => Some("Rust lint checks"),
        ["npm" | "yarn" | "pnpm", "test", ..] | ["npx", "vitest", ..] => Some("JavaScript tests"),
        ["npm" | "pnpm", "run", "build"] => Some("Web build"),
        ["npm", "run", "remote:build"] => Some("Remote web build"),
        ["npm", "run", "remote:test"] => Some("Remote tests"),
        ["npx", "playwright", "test"] => Some("Browser tests"),
        ["pytest", ..] | ["python" | "python3", "-m", "pytest"] => Some("Python tests"),
        ["dotnet", "test", ..] => Some(".NET tests"),
        ["dotnet", "build", ..] => Some(".NET build"),
        _ => None,
    }
}
pub(crate) fn start(req: &Request, id: &str) -> Guard {
    let mut suffix = String::new();
    if req.run.len() > MAX_COMMAND {
        return Guard(suffix);
    }
    let size = if req.run.len() > 8192 { EXTENDED } else { SIZE };
    if let Some(map) = Retention::create(id, size) {
        if let Some(v) = map.map_size(true, size) {
            v.set(0, 1);
            if let Some(t) = req.title.as_deref().or_else(|| suggested_title(&req.run)) {
                if valid_title(t) && !sensitive(t) {
                    v.put(64, t)
                }
            }
            // Command access is permission-gated independently from masked output.
            if v.1 == EXTENDED {
                v.put(SIZE, &req.run);
            } else {
                v.put(512, &req.run);
            }
            if let Ok(generation) = std::env::var("SWARMTERM_PTY_GENERATION") {
                if uuid::Uuid::parse_str(&generation).is_ok() && generation.len() == 36 {
                    let receipt = uuid::Uuid::new_v4().simple().to_string();
                    v.put(9504, &generation);
                    v.put(9600, &receipt);
                    suffix = format!(" {receipt}");
                }
            }
            if let Some(hint) = branch_hint() {
                v.put(9000, &hint)
            }
            ACTIVE.with(|a| {
                *a.borrow_mut() = Some(Active {
                    map: Arc::new(map),
                    workers: vec![],
                    failed: Default::default(),
                })
            });
        }
    }
    Guard(suffix)
}
fn branch_hint() -> Option<String> {
    let codex = std::env::var("CODEX_THREAD_ID").ok().filter(|s| {
        s.len() == 36
            && s.bytes().enumerate().all(|(i, c)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    c == b'-'
                } else {
                    c.is_ascii_hexdigit()
                }
            })
    });
    let claude = std::env::var("CLAUDE_CODE_AGENT_ID").ok().filter(|s| {
        !s.is_empty()
            && s.len() <= 128
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    });
    match (codex, claude) {
        (Some(s), None) | (None, Some(s)) => Some(s),
        _ => None,
    }
}
impl Guard {
    pub(crate) fn finish(&self, code: i32, natural: bool) -> Result<(), &'static str> {
        self.close(Some(code), natural)
    }
    fn close(&self, code: Option<i32>, natural: bool) -> Result<(), &'static str> {
        let Some(a) = ACTIVE.with(|a| a.take()) else {
            return Ok(());
        };
        // All relays share one drain budget. The caller may have stopped
        // consuming a pipe even if the child already exited successfully.
        let deadline = std::time::Instant::now()
            + std::time::Duration::from_secs(if natural { 10 } else { 3 });
        let mut timed_out = false;
        for w in a.workers {
            while !w.is_finished() && std::time::Instant::now() < deadline {
                thread::sleep(std::time::Duration::from_millis(2));
            }
            if !w.is_finished() {
                // Interrupt any pending synchronous WriteFile. The thread
                // handle stays owned by the join handle for this call.
                unsafe {
                    windows_sys::Win32::System::IO::CancelSynchronousIo(w.as_raw_handle());
                }
                timed_out = true;
                continue;
            }
            if w.join().is_err() {
                a.failed.store(true, SeqCst)
            }
        }
        let failed = timed_out || a.failed.load(SeqCst);
        let relay_failed = failed && natural;
        if let Some(v) = a.map.map(true) {
            if failed {
                v.set(16, 1)
            }
            if let Some(code) = code {
                v.set(24, if relay_failed { 1 } else { code as u64 });
                v.set(32, 1)
            }
            v.set(0, 5);
        }
        if !relay_failed {
            Ok(())
        } else if timed_out {
            Err("Task output drain timed out. Output may be incomplete.")
        } else {
            Err("Task output relay failed. Output may be incomplete.")
        }
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        let _ = self.close(None, false);
    }
}
// Move only an unambiguous whole-command log sink into the relay.
// Never read a file named in shell text. Preserve cmd's 2>&1 ordering.
pub(crate) fn log_redirect(req: &Request) -> Option<(&str, &str, bool)> {
    if req.log_file.is_some() {
        return None;
    }
    static LOG: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r#"(?i)\s+(>>?)\s*(?:"([^"%!^<>|\r\n]+)"|([^\s"%!^&<>|()]+))(?:\s+2>&1)?\s*$"#,
        )
        .unwrap()
    });
    let m = LOG.captures(&req.run)?;
    let path = m.get(2).or_else(|| m.get(3))?.as_str();
    if path.starts_with(['\\', '/'])
        || path.contains(':') && path.as_bytes().get(1) != Some(&b':')
        || ![".log", ".txt", ".out"]
            .iter()
            .any(|ext| path.to_ascii_lowercase().ends_with(ext))
    {
        return None;
    }
    let body = &req.run[..m.get(0)?.start()];
    let mut quoted = false;
    let mut depth = 0usize;
    for ch in body.chars() {
        match ch {
            '^' | '\r' | '\n' => return None,
            '"' => quoted = !quoted,
            _ if quoted => (),
            '(' => depth += 1,
            ')' => depth = depth.checked_sub(1)?,
            '&' | '|' if depth == 0 => return None,
            '>' | '<' => return None,
            _ => (),
        }
    }
    if quoted || depth != 0 || body.trim().is_empty() {
        return None;
    }
    Some((body, path, &m[1] == ">>"))
}
pub(crate) fn streams(
    req: &Request,
    redirect: Option<(&str, &str, bool)>,
    out: OwnedHandle,
    err: OwnedHandle,
) -> Result<(OwnedHandle, OwnedHandle), String> {
    ACTIVE.with(|a| {
        let mut active = a.borrow_mut();
        let Some(a) = active.as_mut() else {
            return Err("cannot initialize mandatory task capture".into());
        };
        let mut dst = [File::from(out), File::from(err)];
        if let Some(path) = &req.log_file {
            let log = File::create_new(path).map_err(|e| format!("create new task log: {e}"))?;
            dst = [log.try_clone().map_err(|e| e.to_string())?, log]
        } else if let Some((_, path, append)) = redirect {
            let log = File::options()
                .write(true)
                .create(true)
                .append(append)
                .truncate(!append)
                .open(req.cwd.join(path))
                .map_err(|e| format!("open redirected task log: {e}"))?;
            dst[0] = log;
        }
        let (tx, rx) = mpsc::sync_channel::<(bool, Vec<u8>, bool)>(32);
        let map = a.map.clone();
        let worker = thread::Builder::new()
            .spawn(move || {
                let Some(v) = map.map(true) else { return };
                let mut lines = [Line::default(), Line::default()];
                for (err, data, gap) in rx {
                    let line = &mut lines[err as usize];
                    if gap {
                        line.skipped = true;
                        v.set(16, 1)
                    }
                    line.push(&v, err, &data);
                }
                lines[0].flush(&v, false);
                lines[1].flush(&v, true);
            })
            .map_err(|e| e.to_string())?;
        let mut pipe = |mut dst: File, err: bool| -> Result<OwnedHandle, String> {
            let (mut reader, writer) = std::io::pipe().map_err(|e| e.to_string())?;
            let handle =
                crate::process::duplicate(unsafe { GetCurrentProcess() }, writer.as_raw_handle())?;
            let tx = tx.clone();
            let map = a.map.clone();
            let failed = a.failed.clone();
            a.workers.push(
                thread::Builder::new()
                    .spawn(move || {
                        let mut buf = [0; 8192];
                        let mut gap = false;
                        loop {
                            let n = match reader.read(&mut buf) {
                                Ok(0) => break,
                                Ok(n) => n,
                                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                                Err(_) => {
                                    failed.store(true, SeqCst);
                                    break;
                                }
                            };
                            if dst.write_all(&buf[..n]).is_err() {
                                failed.store(true, SeqCst);
                                break;
                            }
                            gap = tx.try_send((err, buf[..n].to_vec(), gap)).is_err();
                        }
                        if gap {
                            if let Some(v) = map.map(true) {
                                v.set(16, 1)
                            }
                        }
                    })
                    .map_err(|e| e.to_string())?,
            );
            Ok(handle)
        };
        let [out, err] = dst;
        let handles = (pipe(out, false)?, pipe(err, true)?);
        a.workers.push(worker);
        Ok(handles)
    })
}
pub(crate) fn safe_title(s: &str) -> bool {
    valid_title(s) && !sensitive(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn capture_titles() {
        assert_eq!(suggested_title("cargo test --private"), Some("Rust tests"));
        assert_eq!(suggested_title("npm run private-script"), None);
        assert_eq!(suggested_title("echo private"), None);
        assert!(valid_title(&"a\u{301}".repeat(80)));
        assert!(!valid_title(&"x".repeat(81)));
        assert!(!valid_title("a\u{202e}b"));
        assert!(!safe_title("token=abc"));
    }
    #[test]
    fn extended_command_preserves_secrets_and_unicode_without_overwriting_output() {
        let id = uuid::Uuid::new_v4().to_string();
        let hold = Retention::create(&id, EXTENDED).unwrap();
        let view = hold.map_size(true, EXTENDED).unwrap();
        let command = format!("echo --token={}", "京都".repeat(3000));
        view.put(SIZE, &command);
        view.emit(false, "ok");
        // The live protocol requests the command and bounded tail separately.
        let detail = read(&id, true, false, None).unwrap();
        assert_eq!(detail.command.as_deref(), Some(command.as_str()));
        let tail = read(&id, false, true, None).unwrap();
        assert!(tail.command.is_none());
        assert_eq!(tail.chunks[0].text, "ok");
        let archive = snapshot(&id).unwrap();
        assert_eq!(archive.command, detail.command);
        assert_eq!(archive.chunks[0].text, "ok");
    }
    #[test]
    fn capture_sanitizes_across_chunks() {
        let id = uuid::Uuid::new_v4().to_string();
        let hold = Retention::create(&id, SIZE).unwrap();
        let v = hold.map(true).unwrap();
        let mut line = Line::default();
        let mut bytes = "\u{1b}[31mŻółć\u{1b}[0m\rpassword=hidden\n"
            .as_bytes()
            .to_vec();
        bytes.extend(vec![b'x'; 16385]);
        bytes.push(10);
        for c in bytes {
            line.push(&v, false, &[c])
        }
        let mut wide = Line::default();
        for c in "\u{feff}京都\n".encode_utf16().flat_map(u16::to_le_bytes) {
            wide.push(&v, true, &[c])
        }
        let d = read(&id, false, true, None).unwrap();
        assert_eq!(
            d.chunks.iter().map(|c| c.text.as_str()).collect::<String>(),
            "Żółć\n[redacted]\n[omitted]\n京都\n"
        );
        for _ in 0..2000 {
            v.emit(false, "another line\n")
        }
        let d = read(&id, false, true, Some(0)).unwrap();
        assert!(d.gap && d.more);
        assert!(serde_json::to_vec(&d).unwrap().len() < 16384);
    }
}
