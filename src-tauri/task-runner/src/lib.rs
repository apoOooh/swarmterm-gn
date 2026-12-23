//! Shared local queue inspection and control for the GUI and console.
//! Execution lives exclusively in the invoking console process.
use serde::{Deserialize, Serialize};

#[cfg(windows)]
mod cli;
#[cfg(windows)]
mod process;
#[cfg(windows)]
mod queue;
#[cfg(windows)]
mod topology;
#[cfg(windows)]
pub use cli::run_cli;
#[cfg(windows)]
pub use queue::{control, observe, queue_id, snapshot, ControlError, ObservationError};

/// Logical processors available after whole-core filtering and reservations.
#[cfg(windows)]
pub fn logical_capacity() -> Option<usize> {
    Some(topology::detect().ok()?.all().count_ones() as usize)
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Build,
    Test,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum Priority {
    Idle,
    BelowNormal,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Waiting,
    Running,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Control {
    Cancel,
    Abort,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub pid: u32,
    pub kind: Kind,
    pub state: State,
    pub cwd: String,
    pub max_run_minutes: u32,
    pub queued_ms: u64,
    pub started_ms: Option<u64>,
    /// Sampled by the owner from verified members of its own Windows job.
    #[serde(default)]
    pub private_bytes: Option<u64>,
    #[serde(default)]
    pub private_sampled_ms: Option<u64>,
    pub cpus: Vec<u8>,
    pub threads: usize,
    pub priority: Priority,
    pub urgent: bool,
    pub no_rebalance: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub version: u32,
    pub queue_id: String,
    pub entries: Vec<Entry>,
}

// Diagnostic streams must not interpret a filename as terminal input.
#[cfg(windows)]
fn display(raw: &str) -> String {
    raw.chars().map(|ch| if ch.is_control() || matches!(ch,
        '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
    ) { '�' } else { ch }).collect()
}
