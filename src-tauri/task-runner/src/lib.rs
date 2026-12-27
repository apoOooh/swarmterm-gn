//! Shared local queue inspection and control for the GUI and console.
//! Execution lives exclusively in the invoking console process.
use serde::{Deserialize, Serialize};

#[cfg(windows)]
pub mod capture;
#[cfg(windows)]
pub mod archive;
#[cfg(windows)]
mod cli;
#[cfg(windows)]
pub mod legacy;
#[cfg(windows)]
mod mcp_job;
#[cfg(windows)]
mod process;
#[cfg(windows)]
mod queue;
#[cfg(windows)]
mod records;
#[cfg(windows)]
mod reducer;
#[cfg(windows)]
mod topology;
#[cfg(windows)]
pub use mcp_job::{mcp_context, valid_mcp_command, McpFrame, McpJob, McpOutcome};
#[cfg(windows)]
pub fn run_cli() -> i32 {
    let mut args = std::env::args_os().skip(1);
    if args
        .next()
        .is_some_and(|s| s.eq_ignore_ascii_case("-McpJob"))
        && args.next().is_none()
    {
        return mcp_job::run();
    }
    cli::run_cli()
}
#[cfg(windows)]
pub use queue::{
    completion, configure, control, history, location, observe, policy, pool_report, queue_id,
    schedule, snapshot, Completion, ControlError, GrantChange, ObservationError, SchedulePreview,
};

/// Logical processors available after whole-core filtering and reservations.
#[cfg(windows)]
pub fn logical_capacity() -> Option<usize> {
    Some(
        topology::detect_with(&policy().ok()?)
            .ok()?
            .all()
            .count_ones() as usize,
    )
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
    #[serde(default)]
    pub demand: usize,
    #[serde(default)]
    pub physical_cores: usize,
    #[serde(default)]
    pub estimate_gb: f64,
    #[serde(default)]
    pub peak_bytes: Option<u64>,
    #[serde(default)]
    pub tuning_failures: u32,
    #[serde(default)]
    pub wait_reason: Option<String>,
    #[serde(default)]
    pub pending: Option<Control>,
    #[serde(default)]
    pub topology: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub manual_cores: Option<usize>,
    #[serde(default)]
    pub min_cores: usize,
    #[serde(default)]
    pub scheduler_version: u8,
    #[serde(default)]
    pub restartable: bool,
    #[serde(default)]
    pub requeue_pending: bool,
    #[serde(default)]
    pub predecessor: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub version: u32,
    pub queue_id: String,
    pub entries: Vec<Entry>,
    #[serde(default)]
    pub pool: Option<PoolReport>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    pub version: u32,
    pub fingerprint: String,
    pub reserved_cpus: Option<Vec<u8>>,
    pub max_share: Option<usize>,
    pub lone_share: Option<usize>,
    #[serde(default)]
    pub preview_commands: bool,
}
impl Default for Policy {
    fn default() -> Self {
        Self {
            version: 1,
            fingerprint: String::new(),
            reserved_cpus: None,
            max_share: None,
            lone_share: None,
            preview_commands: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolReport {
    pub total: usize,
    pub free: usize,
    pub share: usize,
    pub max_share: usize,
    pub lone_share: usize,
    pub reserved_cpus: Vec<u8>,
    pub excluded_cpus: Vec<u8>,
    pub excluded_groups: Vec<u16>,
    pub units: Vec<Vec<u8>>,
    pub p_cores: usize,
    pub fingerprint: String,
    pub available_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub recovering: bool,
}

// Diagnostic streams must not interpret a filename as terminal input.
#[cfg(windows)]
fn display(raw: &str) -> String {
    raw.chars().map(|ch| if ch.is_control() || matches!(ch,
        '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
    ) { '�' } else { ch }).collect()
}
