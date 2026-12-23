//! Temporary link interface on the scheduler-only branch. Replace at integration.
use crate::{Control, Entry};
use std::{
    fs::File,
    path::{Path, PathBuf},
    time::Duration,
};
pub(crate) struct Legacy;
pub(crate) struct LegacyRow {
    pub row: Entry,
    pub birth: u64,
    pub seen_ms: u64,
    pub action: Option<Control>,
}
impl LegacyRow {
    pub fn with_queued_ticks(self, _ticks: u64) -> Self {
        self
    }
    pub fn new(row: Entry, birth: u64, seen_ms: u64, action: Option<Control>) -> Self {
        Self {
            row,
            birth,
            seen_ms,
            action,
        }
    }
    pub fn queued_ticks(&self) -> u64 {
        0
    }
}
#[derive(Default)]
pub(crate) struct SlotGuards {
    _private: (),
}
impl SlotGuards {
    pub fn merge(&mut self, _other: Self) {}
    pub fn retain(&mut self, _mask: usize) {}
    pub fn covered(&self) -> usize {
        0
    }
}
pub(crate) fn open(native: &Path) -> Result<Option<Legacy>, String> {
    if native
        .join("workspace-v1.json")
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        return Err("workspace v1 not linked".into());
    }
    let _ = crate::topology::reference_layout as fn() -> bool;
    Ok(None)
}
impl Legacy {
    pub fn previews(&self) -> Result<std::collections::BTreeMap<String, String>, String> {
        unreachable!()
    }
    pub fn dir(&self) -> &Path {
        unreachable!()
    }
    pub fn lock(&self, _timeout: Duration) -> Result<File, String> {
        unreachable!()
    }
    pub fn load(&self) -> Result<Vec<LegacyRow>, String> {
        unreachable!()
    }
    pub fn save(&self, _rows: &[LegacyRow]) -> Result<(), String> {
        unreachable!()
    }
    pub fn blocked(&self, _running_mask: usize) -> Result<usize, String> {
        unreachable!()
    }
    pub fn hold(&self, _mask: usize) -> Result<SlotGuards, String> {
        unreachable!()
    }
    pub fn reset_held(&self) -> Result<bool, String> {
        unreachable!()
    }
    pub fn marker(&self, _id: &str) -> PathBuf {
        unreachable!()
    }
    pub fn ack(&self, _id: &str) -> PathBuf {
        unreachable!()
    }
    pub fn history(&self, _lines: usize, _previews: bool) -> Result<Vec<String>, String> {
        unreachable!()
    }
    pub fn event(
        &self,
        _row: &Entry,
        _name: &str,
        _code: Option<i32>,
        _previous: &[u8],
    ) -> Result<(), String> {
        unreachable!()
    }
}
