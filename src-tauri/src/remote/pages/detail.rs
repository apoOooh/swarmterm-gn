//! One tool call with its result, read when the phone opens a row. The handle
//! names a block of a page this process already issued for the same file, so
//! it cannot select another conversation, a hidden record or a path.
use super::{
    activity::{self, Activity},
    tool::{self, Block, Call, Outcome},
    Pager, Position, MAX_LINE, MAX_LINES,
};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
};

pub(super) const PURPOSE: &[u8] = b"tool";
const CHUNK: usize = 64 * 1024;
/// Look this far for the other half of a pair: one bounded page scan.
const WINDOW: u64 = (MAX_LINE + 3) as u64;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum State {
    Ok,
    Error,
    /// The transcript ends without a result for this call.
    Pending,
    /// No result with this call's ID within the search limit.
    Missing,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct ToolDetail {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Absent when a result's own call could not be identified.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<Vec<Block>>,
    pub state: State,
    pub result: Vec<Block>,
    /// Blocks were left out, in addition to any shortened ones.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

/// Visit whole records backwards from `end`, newest first, until the visitor
/// returns true. A record cut by the window is never visited.
fn backwards(mut file: &File, end: u64, mut visit: impl FnMut(&[u8]) -> bool) -> Option<()> {
    let start = end.saturating_sub(WINDOW);
    let mut slab = vec![0; (end - start) as usize];
    let (mut unread, mut stop) = (slab.len(), slab.len());
    let mut records = 0;
    while unread > 0 {
        let from = unread.saturating_sub(CHUNK);
        file.seek(SeekFrom::Start(start + from as u64)).ok()?;
        file.read_exact(&mut slab[from..unread]).ok()?;
        for i in (from..unread).rev().filter(|&i| slab[i] == b'\n') {
            records += 1;
            if visit(&slab[i + 1..stop]) || records == MAX_LINES {
                return Some(());
            }
            stop = i;
        }
        unread = from;
    }
    if start == 0 {
        visit(&slab[..stop]);
    }
    Some(())
}

/// Returns whether the end of the file was reached.
fn forwards(mut file: &File, from: u64, mut visit: impl FnMut(&[u8]) -> bool) -> Option<bool> {
    file.seek(SeekFrom::Start(from)).ok()?;
    let mut reader = BufReader::new(file.take(WINDOW));
    let mut line = Vec::new();
    for _ in 0..MAX_LINES {
        line.clear();
        if reader.read_until(b'\n', &mut line).ok()? == 0 {
            return Some(reader.get_ref().limit() > 0);
        }
        if visit(&line) {
            return Some(false);
        }
    }
    Some(false)
}

/// Parse only records that mention the ID. Provider IDs are plain ASCII, so
/// JSON never escapes them.
fn mentions(line: &[u8], id: &str) -> Option<Value> {
    std::str::from_utf8(line).ok()?.contains(id).then_some(())?;
    serde_json::from_slice(line).ok()
}

fn is_result(block: &Value, codex: bool, id: &str) -> bool {
    if codex {
        block["type"]
            .as_str()
            .is_some_and(|kind| kind.ends_with("_call_output"))
            && block["call_id"] == id
    } else {
        block["type"] == "tool_result" && block["tool_use_id"] == id
    }
}

/// The visible block of one record that `test` accepts.
fn find<'a>(v: &'a Value, codex: bool, test: impl Fn(&Value) -> bool) -> Option<&'a Value> {
    let kind = v["type"].as_str()?;
    if !(if codex {
        kind == "response_item"
    } else {
        matches!(kind, "user" | "assistant")
    }) {
        return None;
    }
    let blocks = if codex {
        1
    } else {
        activity::body(v, codex)?["content"].as_array()?.len()
    };
    (0..blocks)
        .filter_map(|index| activity::block(v, codex, index))
        .find(|block| test(block))
}

fn outcome(block: &Value, codex: bool) -> Outcome {
    if codex {
        tool::codex_result(block)
    } else {
        tool::claude_result(block)
    }
}

/// Only a single result can unambiguously own the record's metadata.
fn meta(v: &Value) -> &Value {
    let single = v["message"]["content"]
        .as_array()
        .is_some_and(|rows| rows.len() == 1);
    if single {
        &v["toolUseResult"]
    } else {
        &Value::Null
    }
}

impl Pager<'_> {
    pub(crate) fn detail(&self, handle: &str) -> Option<ToolDetail> {
        let codex = self.codex;
        let pos = Position::decode(handle, self.upper.end)?;
        let index = (pos.before as usize).checked_sub(1)?;
        let mut record = None;
        let mut start = 0;
        backwards(self.file, pos.end, |line| {
            start = pos.end - line.len() as u64;
            record = Some(line.to_vec());
            true
        })?;
        let line = record?;
        // The digest covers the whole record and the position within it.
        if self.handle(pos, Sha256::digest(&line).into(), PURPOSE) != handle {
            return None;
        }
        let v: Value = serde_json::from_slice(&line).ok()?;
        // Apply exactly the visibility rules that produced the row.
        let (_, row) = activity::messages(&v, codex, index + 1)
            .next_back()
            .filter(|(at, row)| *at == index && row.open)?;
        let Some(Activity::Tool { name, .. }) = row.activity else {
            return None;
        };
        let block = activity::block(&v, codex, index)?;
        let call = if codex {
            Call::codex(block)
        } else {
            Call::claude(block)
        };
        let mut detail = match call {
            Some(call) => self.call(&call, name, pos.end)?,
            None => self.result(&v, block, start)?,
        };
        let mut room = tool::DETAIL_BYTES;
        // Reserve half for the result: a long input must not hide its error.
        if let Some(input) = &mut detail.input {
            let mut half = room / 2;
            detail.truncated |= tool::fit(input, &mut half);
            room -= room / 2 - half;
        }
        detail.truncated |= tool::fit(&mut detail.result, &mut room);
        Some(detail)
    }

    fn call(&self, call: &Call, name: Option<String>, end: u64) -> Option<ToolDetail> {
        let codex = self.codex;
        let mut found = None;
        let mut ended = false;
        if let Some(id) = call.id {
            ended = forwards(self.file, end, |line| {
                let Some(v) = mentions(line, id) else {
                    return false;
                };
                if let Some(block) = find(&v, codex, |b| is_result(b, codex, id)) {
                    found = Some((call.blocks(meta(&v)), outcome(block, codex)));
                }
                found.is_some()
            })?;
        }
        let (input, state, result) = match found {
            Some((input, Outcome { error, blocks })) => {
                (input, if error { State::Error } else { State::Ok }, blocks)
            }
            None => (
                call.blocks(&Value::Null),
                if ended {
                    State::Pending
                } else {
                    State::Missing
                },
                Vec::new(),
            ),
        };
        Some(ToolDetail {
            name,
            input: Some(input),
            state,
            result,
            truncated: false,
        })
    }

    /// Only Claude Code has rows of its own for results.
    fn result(&self, v: &Value, block: &Value, start: u64) -> Option<ToolDetail> {
        let Outcome { error, blocks } = outcome(block, self.codex);
        let mut detail = ToolDetail {
            name: None,
            input: None,
            state: if error { State::Error } else { State::Ok },
            result: blocks,
            truncated: false,
        };
        let id = tool::id(&block["tool_use_id"]).filter(|_| start > 0);
        if let Some(id) = id {
            backwards(self.file, start - 1, |line| {
                let Some(earlier) = mentions(line, id) else {
                    return false;
                };
                let call = find(&earlier, false, |b| {
                    b["type"] == "tool_use" && b["id"] == id
                })
                .and_then(Call::claude);
                if let Some(call) = call {
                    detail.name = activity::tool_name(call.name);
                    detail.input = Some(call.blocks(meta(v)));
                }
                detail.input.is_some()
            })?;
        }
        Some(detail)
    }
}

#[cfg(test)]
mod tests;
