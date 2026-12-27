//! Workspace heavy.ps1 v1. Keep raw metadata out of the app projection.
//! A writer preserves PowerShell-owned commands, timestamp precision and
//! extension fields by reading the original record under the pool lock.
use super::{read, Legacy, LEGACY};
use crate::{Control, Entry, Kind, Priority, State};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub(super) const UNIX: u64 = 621_355_968_000_000_000;
pub(super) const FILETIME: u64 = 504_911_232_000_000_000;
pub(super) fn ticks(ms: u64) -> u64 {
    ms.saturating_mul(10000).saturating_add(UNIX)
}
fn ms(ticks: u64) -> Result<u64, String> {
    ticks
        .checked_sub(UNIX)
        .map(|t| t / 10000)
        .ok_or_else(|| LEGACY.into())
}

pub(crate) struct LegacyRow {
    pub row: Entry,
    pub birth: u64,
    pub seen_ms: u64,
    pub action: Option<Control>,
    queued: u64,
}
impl LegacyRow {
    pub fn new(row: Entry, birth: u64, seen_ms: u64, action: Option<Control>) -> Self {
        let queued = ticks(row.queued_ms);
        Self {
            row,
            birth,
            seen_ms,
            action,
            queued,
        }
    }
    pub fn with_queued_ticks(mut self, queued: u64) -> Self {
        if queued != 0 {
            self.queued = queued;
        }
        self
    }
    pub fn queued_ticks(&self) -> u64 {
        self.queued
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pool {
    entries: Vec<Wire>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Wire {
    id: String,
    pid: u32,
    started: u64,
    kind: String,
    cwd: String,
    cmd: String,
    max: u32,
    prio: u8,
    queued: u64,
    no_rebalance: bool,
    priority: String,
    state: State,
    reason: String,
    cores: Vec<String>,
    orig: usize,
    threads: usize,
    #[serde(rename = "memGB")]
    estimate: f64,
    #[serde(rename = "memNowGB")]
    current: f64,
    #[serde(rename = "peakGB")]
    peak: f64,
    run_since: u64,
    seen: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    cancel: Option<Control>,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

fn units() -> impl Iterator<Item = (String, usize)> {
    (2..=7)
        .map(|i| (format!("P{i}"), 3 << (2 * i)))
        .chain((18..=31).map(|i| (format!("E{i}"), 1 << i)))
}
fn mask(names: &[String]) -> Result<usize, String> {
    let mut used = 0;
    for name in names {
        let (_, bits) = units().find(|(key, _)| key == name).ok_or(LEGACY)?;
        if used & bits != 0 {
            return Err(LEGACY.into());
        }
        used |= bits;
    }
    Ok(used)
}
fn names(bits: usize) -> Result<Vec<String>, String> {
    let names = units()
        .filter_map(|(name, m)| (m & bits == m).then_some(name))
        .collect::<Vec<_>>();
    if mask(&names)? != bits {
        return Err(LEGACY.into());
    }
    Ok(names)
}
pub(super) fn valid_id(id: &str) -> bool {
    let Some((pid, serial)) = id.split_once('-') else {
        return false;
    };
    matches!((pid.parse::<u32>(),serial.parse::<u64>()),(Ok(pid),Ok(serial)) if pid>0 && serial>0 && id==format!("{pid}-{serial}"))
}
impl Wire {
    fn decode(&self) -> Result<LegacyRow, String> {
        let bits = mask(&self.cores)?;
        let queued_ms = ms(self.queued)?;
        if !valid_id(&self.id)
            || !self.id.starts_with(&format!("{}-", self.pid))
            || self.started <= FILETIME
            || self.started > self.queued
            || self.seen < self.queued
            || !(1..=120).contains(&self.max)
            || self.prio > 1
            || self.threads > 64
            || self.orig > 16
            || !matches!(self.reason.as_str(), "" | "queue" | "cores" | "pcores")
            || [self.current, self.estimate, self.peak]
                .iter()
                .any(|v| !v.is_finite() || *v < 0.)
            || self.extra.iter().any(|(k, v)| {
                k.len() > 80
                    || k.chars().any(char::is_control)
                    || v.is_object()
                    || v.is_array()
                    || matches!(
                        k.to_ascii_lowercase().as_str(),
                        "id" | "pid"
                            | "started"
                            | "kind"
                            | "cwd"
                            | "cmd"
                            | "max"
                            | "prio"
                            | "queued"
                            | "norebalance"
                            | "priority"
                            | "state"
                            | "reason"
                            | "cores"
                            | "orig"
                            | "threads"
                            | "memgb"
                            | "memnowgb"
                            | "peakgb"
                            | "runsince"
                            | "seen"
                            | "cancel"
                            | "version"
                            | "schema"
                    )
            })
            || match self.state {
                State::Waiting => {
                    bits != 0
                        || self.run_since != 0
                        || self.threads != 0
                        || self.orig != 0
                        || self.cancel == Some(Control::Abort)
                }
                State::Running => {
                    bits == 0
                        || self.run_since < self.queued
                        || self.threads == 0
                        || self.orig == 0
                        || self.cancel == Some(Control::Cancel)
                        || self.no_rebalance && bits & !0xfff0 != 0
                }
            }
        {
            return Err(LEGACY.into());
        }
        let kind = match self.kind.to_ascii_lowercase().as_str() {
            "build" => Kind::Build,
            "test" => Kind::Test,
            _ => return Err(LEGACY.into()),
        };
        let priority = match self.priority.to_ascii_lowercase().as_str() {
            "idle" => Priority::Idle,
            "belownormal" => Priority::BelowNormal,
            _ => return Err(LEGACY.into()),
        };
        // V1 reports rounded GiB. Zero can mean no sweep yet; never
        // present an undated or stale sample as measured job memory.
        let now = super::now_ticks();
        let private_bytes = (self.state == State::Running
            && self.current > 0.
            && self.seen <= now
            && now - self.seen <= 100_000_000)
            .then_some((self.current * 1073741824.) as u64)
            .filter(|v| (1..=9_007_199_254_740_991).contains(v));
        let row = Entry {
            id: self.id.clone(),
            pid: self.pid,
            kind,
            state: self.state,
            cwd: crate::display(&self.cwd),
            max_run_minutes: self.max,
            queued_ms,
            started_ms: if self.run_since > 0 {
                Some(ms(self.run_since)?)
            } else {
                None
            },
            private_bytes,
            private_sampled_ms: private_bytes.map(|_| (self.seen - UNIX) / 10000),
            demand: self.orig,
            physical_cores: self.cores.len(),
            estimate_gb: self.estimate,
            peak_bytes: (self.peak > 0.).then_some((self.peak * 1073741824.) as u64),
            tuning_failures: 0,
            wait_reason: (!self.reason.is_empty()).then(|| self.reason.clone()),
            topology: String::new(),
            label: String::new(),
            manual_cores: None,
            min_cores: 0,
            scheduler_version: 0,
            restartable: false,
            requeue_pending: false,
            predecessor: None,

            pending: self.cancel,
            cpus: crate::topology::cpus(bits),
            threads: self.threads,
            priority,
            urgent: self.prio == 0,
            no_rebalance: self.no_rebalance,
        };
        Ok(LegacyRow {
            row,
            birth: self.started - FILETIME,
            seen_ms: ms(self.seen)?,
            action: self.cancel,
            queued: self.queued,
        })
    }

    fn encode(old: Option<Self>, ticket: &LegacyRow) -> Result<Self, String> {
        let r = &ticket.row;
        let started = ticket.birth.checked_add(FILETIME).ok_or(LEGACY)?;
        let cores = names(crate::topology::mask(&r.cpus)?)?;
        let mut wire = old.unwrap_or_else(|| Self {
            id: r.id.clone(),
            pid: r.pid,
            started,
            kind: match r.kind {
                Kind::Build => "build",
                Kind::Test => "test",
            }
            .into(),
            cwd: crate::display(&r.cwd),
            cmd: super::command(&r.label, 80),
            max: r.max_run_minutes,
            prio: u8::from(!r.urgent),
            queued: ticket.queued_ticks(),
            no_rebalance: r.no_rebalance,
            priority: format!("{:?}", r.priority),
            state: r.state,
            reason: "queue".into(),
            cores: vec![],
            orig: 0,
            threads: 0,
            estimate: 0.,
            current: 0.,
            peak: 0.,
            run_since: 0,
            seen: 0,
            cancel: None,
            extra: BTreeMap::new(),
        });
        if wire.started != started || wire.pid != r.pid || ms(wire.queued)? != r.queued_ms {
            return Err(LEGACY.into());
        }
        wire.state = r.state;
        wire.cancel = ticket.action;
        let fresh_sweep = wire.seen.checked_sub(UNIX).map(|v| v / 10000) != Some(ticket.seen_ms);
        if fresh_sweep {
            wire.seen = ticks(ticket.seen_ms).max(wire.queued);
        }
        if r.state == State::Running {
            if wire.orig == 0 {
                wire.orig = if r.demand > 0 { r.demand } else { cores.len() }
            }
            wire.reason.clear();
            if wire.run_since == 0 {
                wire.run_since = ticks(r.started_ms.ok_or(LEGACY)?).max(wire.queued)
            }
        }
        if r.state == State::Waiting {
            wire.reason = match r.wait_reason.as_deref() {
                Some("cores") => "cores",
                Some("pcores") => "pcores",
                _ => "queue",
            }
            .into();
        }
        wire.estimate = r.estimate_gb;
        wire.threads = r.threads;
        if mask(&wire.cores)? != crate::topology::mask(&r.cpus)? {
            wire.cores = cores
        }
        // An external writer's unmodified row may have an expired sample
        // hidden by decode(). Preserve its original wire values. For our
        // own heartbeat a failed sweep must invalidate the previous value.
        if fresh_sweep {
            wire.current = r.private_bytes.unwrap_or_default() as f64 / 1073741824.;
            wire.peak = wire
                .peak
                .max(wire.current)
                .max(r.peak_bytes.unwrap_or_default() as f64 / 1073741824.);
        }
        Ok(wire)
    }
}

impl Pool {
    fn validate(&self) -> Result<Vec<LegacyRow>, String> {
        if self.entries.len() > 1024 {
            return Err(LEGACY.into());
        }
        let mut used = 0;
        let mut ids = BTreeSet::new();
        let mut rows = Vec::new();
        for entry in &self.entries {
            let row = entry.decode()?;
            let bits = crate::topology::mask(&row.row.cpus)?;
            if used & bits != 0 || !ids.insert(row.row.id.clone()) {
                return Err(LEGACY.into());
            }
            used |= bits;
            rows.push(row);
        }
        rows.sort_by_key(|r| {
            (
                r.row.state != State::Running,
                !r.row.urgent,
                r.queued,
                r.row.pid,
            )
        });
        Ok(rows)
    }
    fn read(q: &Legacy) -> Result<Self, String> {
        let path = q.dir().join("heavy-pool.json");
        match read(&path, super::LIMIT)? {
            None => Ok(Self::default()),
            Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| LEGACY.into()),
        }
    }
}

impl Legacy {
    // Only the local, explicitly opted-in snapshot path asks for these.
    // The regular ledger projection never carries command text.
    pub(crate) fn previews(&self) -> Result<BTreeMap<String, String>, String> {
        let raw = Pool::read(self)?;
        raw.validate()?;
        Ok(raw
            .entries
            .into_iter()
            .map(|item| (item.id, super::command(&item.cmd, 80)))
            .collect())
    }
    pub(crate) fn load(&self) -> Result<Vec<LegacyRow>, String> {
        Pool::read(self)?.validate()
    }
    pub(crate) fn save(&self, rows: &[LegacyRow]) -> Result<(), String> {
        let raw = Pool::read(self)?;
        raw.validate()?;
        let mut old: BTreeMap<_, _> = raw
            .entries
            .into_iter()
            .map(|row| (row.id.clone(), row))
            .collect();
        let mut pool = Pool::default();
        for row in rows {
            pool.entries
                .push(Wire::encode(old.remove(&row.row.id), row)?);
        }
        pool.validate()?;
        super::publish(&self.dir().join("heavy-pool.json"), &pool)
    }
}
