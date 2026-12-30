//! Native Remote history. The cursor only narrows an already-authorized
//! transcript. Never use a cursor to discover a file or choose an account.
use crate::sessions::thread::{self, ThreadMessage};
use activity::{Activity, Row};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs::{File, Metadata},
    io::{Read, Seek, SeekFrom},
    path::Path,
    sync::OnceLock,
};

mod activity;
mod detail;
mod tool;
pub(crate) use detail::ToolDetail;
#[cfg(test)]
mod tests;

const MAX_MESSAGES: usize = 60;
const MAX_CHARS: usize = 128_000;
pub(crate) const MAX_TIMESTAMP: usize = 128;
const MAX_LINE: usize = thread::TAIL_CAP as usize;
const CHUNK: usize = 64 * 1024;
const MAX_LINES: usize = 32_768;

#[derive(Clone, Copy, Default)]
pub(crate) struct Request<'a> {
    pub account: Option<&'a str>,
    pub before: Option<&'a str>,
    /// Read one tool row of an earlier page instead of a page.
    pub detail: Option<&'a str>,
}

impl Request<'_> {
    /// Only a first page may answer "nothing recorded yet".
    pub fn continues(&self) -> bool {
        self.before.is_some() || self.detail.is_some()
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Message {
    pub key: String,
    #[serde(rename = "codexImage", skip_serializing_if = "std::ops::Not::not")]
    pub codex_image: bool,
    #[serde(flatten)]
    pub content: ThreadMessage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<Activity>,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Page {
    pub found: bool,
    /// The CLI has not written this conversation yet. Never set when a file
    /// or folder exists but cannot be used.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub absent: bool,
    pub truncated: bool,
    pub messages: Vec<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub older: Option<String>,
}

// "end" is exclusive, just before LF or the old EOF. "before" is the
// exclusive original block index. Zero discards the rest of an oversized
// line. MAX retries a whole record straddling a read boundary.
#[derive(Clone, Copy)]
struct Position {
    end: u64,
    before: u32,
}

impl Position {
    fn whole(end: u64) -> Self {
        Self {
            end,
            before: u32::MAX,
        }
    }

    fn decode(value: &str, len: u64) -> Option<Self> {
        if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let end = u64::from_str_radix(&value[..16], 16).ok()?;
        let before = u32::from_str_radix(&value[16..24], 16).ok()?;
        (end > 0 && end <= len).then_some(Self { end, before })
    }
}

/// File ID survives appends and distinguishes a replacement at the same path.
#[cfg(windows)]
pub(crate) fn file_id(file: &File) -> Option<(u32, u32, u32)> {
    use std::{mem::MaybeUninit, os::windows::io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: file owns the live handle. Success initializes the output.
    let info = unsafe {
        if GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) == 0 {
            return None;
        }
        info.assume_init()
    };
    Some((
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    ))
}

pub(crate) struct Pager<'a> {
    file: &'a File,
    scope: Sha256,
    upper: Position,
    pending_record: Option<String>,
    codex: bool,
    page: Page,
    room: usize,
    child: Option<super::agents::Child>,
}

impl<'a> Pager<'a> {
    pub(crate) fn new(
        file: &'a File,
        meta: &Metadata,
        path: &Path,
        codex: bool,
        id: &str,
        folder: Option<&str>,
        request: Request<'_>,
    ) -> Option<Self> {
        let account = request.account;
        let mut scope =
            Sha256::new().chain_update(format!("{path:?}:{codex}:{id}:{account:?}:{folder:?}"));
        #[cfg(windows)]
        scope.update(format!("{:?}", file_id(file)?));
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            scope.update(meta.dev().to_le_bytes());
            scope.update(meta.ino().to_le_bytes());
        }
        let mut pager = Self {
            file,
            scope,
            upper: Position::whole(meta.len()),
            pending_record: None,
            codex,
            page: Page {
                found: true,
                ..Page::default()
            },
            // Charge serialized UTF-8 bytes (at least as many as JS UTF-16
            // units), including keys and escapes. Reserve the page envelope.
            room: MAX_CHARS - 256,
            child: None,
        };
        if let Some(value) = request.before {
            let position = Position::decode(value, meta.len())?;
            if position.before != 0 && position.before != u32::MAX {
                // Verify against the full bounded record when the ordinary
                // reader reaches it. No extra read of a multi-MiB message.
                pager.pending_record = Some(value.to_owned());
            } else if pager.scan_cursor(position)? != value {
                return None;
            }
            // A rewritten file could leave the anchor bytes intact but
            // turn an old EOF into the middle of a different JSON record.
            let mut reader = file;
            if position.before != 0 && position.end < meta.len() {
                let mut separator = [0; 2];
                let n = (meta.len() - position.end).min(2) as usize;
                reader.seek(SeekFrom::Start(position.end)).ok()?;
                reader.read_exact(&mut separator[..n]).ok()?;
                if separator[0] != b'\n' && separator != *b"\r\n" {
                    return None;
                }
            }
            pager.upper = position;
            // The catalog's full verification pass starts at byte zero.
            reader.rewind().ok()?;
        }
        Some(pager)
    }

    // Only the main renderer sees this poll version. Cursor checks are
    // independent of it because an append must not invalidate earlier pages.
    pub(crate) fn version(&self, meta: &Metadata) -> String {
        let stamp = format!("{}:{:?}", meta.len(), meta.modified());
        format!("{:x}", self.scope.clone().chain_update(stamp).finalize())
    }

    // At a scan boundary we have no block index and possibly no complete
    // record at all. Bind the seek to a bounded sample at that byte offset.
    fn scan_cursor(&self, pos: Position) -> Option<String> {
        let mut file = self.file;
        let mut sample = [0; 1024];
        let start = pos.end.saturating_sub(sample.len() as u64);
        let sample = &mut sample[..(pos.end - start) as usize];
        file.seek(SeekFrom::Start(start)).ok()?;
        file.read_exact(sample).ok()?;
        Some(self.cursor(pos, Sha256::digest(sample).into()))
    }

    fn cursor(&self, pos: Position, anchor: [u8; 32]) -> String {
        self.handle(pos, anchor, b"")
    }

    // The purpose keeps a tool handle from working as a page cursor and
    // the reverse, although both carry a position in the same transcript.
    fn handle(&self, pos: Position, anchor: [u8; 32], purpose: &[u8]) -> String {
        static NONCE: OnceLock<uuid::Uuid> = OnceLock::new();
        let prefix = format!("{:016x}{:08x}", pos.end, pos.before);
        let hash = self
            .scope
            .clone()
            .chain_update(prefix.as_bytes())
            .chain_update(anchor)
            .chain_update(NONCE.get_or_init(uuid::Uuid::new_v4).as_bytes())
            .chain_update(purpose)
            .finalize();
        let tag = format!("{hash:x}");
        format!("{prefix}{}", &tag[..40])
    }

    // Feed newest first. Stop on the first *visible* message that cannot
    // fit, so an exact multiple of 60 never invents an extra empty page.
    fn push(
        &mut self,
        pos: Position,
        Row {
            content,
            codex_image,
            mut activity,
            open,
        }: Row,
        mut record_hash: impl FnMut() -> [u8; 32],
    ) -> Option<bool> {
        let bytes = serde_json::to_vec(&content).ok()?;
        let key = self
            .scope
            .clone()
            .chain_update(pos.end.to_le_bytes())
            .chain_update(pos.before.to_le_bytes())
            .chain_update(&bytes)
            .finalize();
        if let Some(Activity::Tool { detail, .. }) = &mut activity {
            *detail = open.then(|| self.handle(pos, record_hash(), detail::PURPOSE));
        }
        // Keep the content key independent of optional presentation metadata.
        // Charge {"key":"<64 hex>", ...}, one comma and the complete activity.
        let mut cost = bytes.len() + 74;
        if codex_image {
            cost += br#","codexImage":true"#.len();
        }
        if let Some(value) = &activity {
            cost += br#","activity":"#.len() + serde_json::to_vec(value).ok()?.len();
        }
        if self.page.messages.len() == MAX_MESSAGES || cost > self.room {
            // The common 20,000-char cap fits even worst-case JSON escaping.
            if self.page.messages.is_empty() {
                return None;
            }
            self.page.older = Some(self.cursor(pos, record_hash()));
            return Some(false);
        }
        self.room -= cost;
        self.page.messages.push(Message {
            key: format!("{key:x}"),
            codex_image,
            content,
            activity,
        });
        Some(true)
    }

    fn finish(mut self) -> Option<Page> {
        // A cut, deleted or invalid target record never authorizes output.
        if self.pending_record.is_some() {
            return None;
        }
        self.page.messages.reverse();
        Some(self.page)
    }

    fn record(&mut self, line: &[u8], end: u64) -> Option<bool> {
        if end == self.upper.end && self.upper.before == 0 {
            self.page.truncated = true;
            return Some(true);
        }
        let (line, end) = match line.strip_suffix(b"\r") {
            Some(trimmed) => (trimmed, end - 1),
            None => (line, end),
        };
        if line.len() > MAX_LINE {
            self.page.truncated = true;
            return Some(true);
        }
        let before = self.block_limit(end, line)?;
        let Ok(mut v) = serde_json::from_slice::<Value>(line) else {
            // A half-written last line or damaged record must not hide older rows.
            return Some(true);
        };
        if v["timestamp"]
            .as_str()
            .is_some_and(|s| s.len() > MAX_TIMESTAMP)
        {
            v["timestamp"] = Value::Null;
        }
        if let Some(child) = &self.child {
            if !child.prepare(&mut v) {
                return Some(true);
            }
        }
        let mut digest = None;
        for (index, content) in activity::messages(&v, self.codex, before).rev() {
            if !self.push(
                Position {
                    end,
                    before: index as u32 + 1,
                },
                content,
                || *digest.get_or_insert_with(|| Sha256::digest(line).into()),
            )? {
                return Some(false);
            }
        }
        Some(true)
    }

    fn block_limit(&mut self, end: u64, line: &[u8]) -> Option<usize> {
        if end != self.upper.end {
            return Some(usize::MAX);
        }
        if let Some(expected) = self.pending_record.take() {
            if self.cursor(self.upper, Sha256::digest(line).into()) != expected {
                return None;
            }
        }
        Some(self.upper.before as usize)
    }

    pub(super) fn child(mut self, child: super::agents::Child) -> Option<Page> {
        self.child = Some(child);
        self.read()
    }

    /// The slab grows backwards in fixed reads. Stop as soon as the page is
    /// full. Three extra bytes cover the preceding LF and trailing CRLF of
    /// an exactly MAX_LINE record. Never parse a fragment as a JSON record.
    pub(crate) fn read(mut self) -> Option<Page> {
        let floor = self.child.as_ref().map_or(0, |child| child.floor);
        if floor > self.upper.end {
            return None;
        }
        let start = floor.max(self.upper.end.saturating_sub((MAX_LINE + 3) as u64));
        let mut slab = vec![0; (self.upper.end - start) as usize];
        let mut unread = slab.len();
        let mut end = unread;
        let mut records = 0;
        let mut file = self.file;
        while unread > 0 {
            let from = unread.saturating_sub(CHUNK);
            file.seek(SeekFrom::Start(start + from as u64)).ok()?;
            file.read_exact(&mut slab[from..unread]).ok()?;
            for i in (from..unread).rev().filter(|&i| slab[i] == b'\n') {
                if !self.record(&slab[i + 1..end], start + end as u64)? {
                    return self.finish();
                }
                end = i;
                records += 1;
                if records == MAX_LINES {
                    let next = start + end as u64;
                    if next > floor {
                        self.page.older = Some(self.scan_cursor(Position::whole(next))?);
                    }
                    return self.finish();
                }
            }
            unread = from;
        }
        if start == floor {
            self.record(&slab[..end], start + end as u64)?;
        } else {
            // Retry an ordinary boundary record in full. An oversized line
            // can span any number of reads. Mark it and advance a whole slab
            // even if this one had no complete lines or visible messages.
            let next = if end > MAX_LINE + 1 || (end == slab.len() && self.upper.before == 0) {
                self.page.truncated = true;
                Position {
                    end: start,
                    before: 0,
                }
            } else {
                Position::whole(start + end as u64)
            };
            self.page.older = Some(self.scan_cursor(next)?);
        }
        self.finish()
    }

    pub(crate) fn preview(self) -> Preview<'a> {
        Preview {
            pager: self,
            rows: VecDeque::new(),
        }
    }
}

/// Recent must verify the *entire* file on each request. Retain one page
/// plus a lookahead as that reader streams forward, so every displayed byte
/// is from the validated pass, even if a writer is active.
pub(crate) struct Preview<'a> {
    pager: Pager<'a>,
    rows: VecDeque<(Position, Row, [u8; 32])>,
}

impl Preview<'_> {
    pub(crate) fn record(&mut self, v: &Value, end: u64, line: &[u8]) -> Option<()> {
        if end > self.pager.upper.end {
            return Some(());
        }
        let before = self.pager.block_limit(end, line)?;
        let mut digest = None;
        for (index, message) in activity::messages(v, self.pager.codex, before) {
            if self.rows.len() > MAX_MESSAGES {
                self.rows.pop_front();
            }
            self.rows.push_back((
                Position {
                    end,
                    before: index as u32 + 1,
                },
                message,
                *digest.get_or_insert_with(|| Sha256::digest(line).into()),
            ));
        }
        Some(())
    }

    pub(crate) fn finish(mut self) -> Option<Page> {
        for (pos, message, digest) in self.rows.into_iter().rev() {
            if !self.pager.push(pos, message, || digest)? {
                break;
            }
        }
        self.pager.finish()
    }
}
