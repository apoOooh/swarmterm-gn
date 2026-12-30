//! Per-pane subscription usage (Claude Code `rate_limits`), fed by the status
//! line's `/status` probe — same transport as `context_usage`.
//!
//! Claude Code supplies numeric window usage via the status line and mod.
//! Pool fallback polls can also update the same account.

//! Encoding and parsing of the query live together in this file so the probe
//! (sender) and the `/status` handler (receiver) cannot drift apart. The
//! parameters ride the same request as `ctx=`: `rl5`/`rl7` are percentages,
//! `rl5r`/`rl7r` reset times. A window without a valid percentage is simply
//! absent — never 0 %.
//!
//! Coalesce repeated status renders briefly. Another pane or a live poll
//! can correct the same account in between two identical readings.

use std::{
    collections::HashMap,
    path::PathBuf,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};

/// One rate-limit window as Claude Code sends it on the status line's stdin.
#[derive(Debug, Default, Clone, Copy, PartialEq, Deserialize)]
pub struct RawWindow {
    pub used_percentage: Option<f64>,
    pub resets_at: Option<f64>,
}

/// The `rate_limits` object of the status line payload.
#[derive(Debug, Default, Clone, Copy, PartialEq, Deserialize)]
pub struct RawRateLimits {
    pub five_hour: Option<RawWindow>,
    pub seven_day: Option<RawWindow>,
}

/// A validated window: percent plus optional reset (epoch seconds).
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub pct: f64,
    pub resets_at: Option<u64>,
}

/// Both windows, each absent when Claude Code did not report it.
#[derive(Debug, Default, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimits {
    pub five_hour: Option<Window>,
    pub seven_day: Option<Window>,
}

impl RateLimits {
    pub fn is_empty(&self) -> bool {
        self.five_hour.is_none() && self.seven_day.is_none()
    }
}

fn pct_of(v: f64) -> Option<f64> {
    (v.is_finite() && (0.0..=100.0).contains(&v)).then_some(v)
}

fn reset_of(v: f64) -> Option<u64> {
    (v.is_finite() && v.fract() == 0.0 && (1.0..=253_402_300_799.0).contains(&v))
        .then_some(v as u64)
}

fn window_of(raw: Option<RawWindow>) -> Option<Window> {
    let raw = raw?;
    Some(Window {
        pct: pct_of(raw.used_percentage?)?,
        resets_at: raw.resets_at.and_then(reset_of),
    })
}

/// Reduce the raw payload to what is shown. Garbage per window is dropped.
pub fn from_raw(raw: Option<&RawRateLimits>) -> RateLimits {
    let Some(raw) = raw else {
        return RateLimits::default();
    };
    RateLimits {
        five_hour: window_of(raw.five_hour),
        seven_day: window_of(raw.seven_day),
    }
}

/// Query parameters for the probe, each prefixed with `&` so the caller can
/// append them after `?ctx=…` or turn the first `&` into `?`.
pub fn to_query(limits: &RateLimits) -> String {
    let mut out = String::new();
    for (key, w) in [("rl5", limits.five_hour), ("rl7", limits.seven_day)] {
        if let Some(w) = w {
            out.push_str(&format!("&{key}={}", w.pct));
            if let Some(r) = w.resets_at {
                out.push_str(&format!("&{key}r={r}"));
            }
        }
    }
    out
}

fn param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == key).then_some(v)
    })
}

/// Lenient for the same reason as `parse_ctx_query`: a malformed cosmetic
/// parameter must never turn the probe into a 400 (`mcp ✗`).
pub fn parse_query(query: Option<&str>) -> RateLimits {
    let Some(q) = query else {
        return RateLimits::default();
    };
    let window = |key: &str, reset_key: &str| -> Option<Window> {
        let pct = pct_of(param(q, key)?.parse::<f64>().ok()?)?;
        let resets_at = param(q, reset_key)
            .and_then(|v| v.parse::<f64>().ok())
            .and_then(reset_of);
        Some(Window { pct, resets_at })
    };
    RateLimits {
        five_hour: window("rl5", "rl5r"),
        seven_day: window("rl7", "rl7r"),
    }
}

#[derive(Debug)]
struct Reading {
    id: String,
    spawn: String,
    limits: RateLimits,
    sent: Instant,
}

#[derive(Debug, Default)]
pub struct RateLimitUsage {
    by_profile: HashMap<Option<PathBuf>, Reading>,
}

impl RateLimitUsage {
    pub fn record(
        &mut self,
        id: &str,
        spawn_id: &str,
        profile: Option<PathBuf>,
        limits: RateLimits,
    ) -> Option<RateLimits> {
        if limits.is_empty()
            || self.by_profile.get(&profile).is_some_and(|last| {
                last.id == id
                    && last.spawn == spawn_id
                    && last.limits == limits
                    && last.sent.elapsed() < Duration::from_secs(10)
            })
        {
            return None;
        }
        self.by_profile.insert(
            profile,
            Reading {
                id: id.to_owned(),
                spawn: spawn_id.to_owned(),
                limits,
                sent: Instant::now(),
            },
        );
        Some(limits)
    }

    pub fn polled(&mut self, profile: &Option<PathBuf>) {
        self.by_profile.remove(profile);
    }

    pub fn forget(&mut self, id: &str) {
        self.by_profile.retain(|_, reading| reading.id != id);
    }
}

/// Payload of the `agent:usage` event (camelCase, lockstep with
/// `src/tauri/agent-state.ts::AgentUsageEvent`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsageEvent {
    pub identity: String,
    pub terminal_id: String,
    pub spawn_id: String,
    #[serde(flatten)]
    pub limits: RateLimits,
    pub at_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(json: &str) -> RawRateLimits {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn from_raw_keeps_valid_windows() {
        let r = raw(
            r#"{"five_hour":{"used_percentage":42.4,"resets_at":1760000000},
                        "seven_day":{"used_percentage":7}}"#,
        );
        assert_eq!(
            from_raw(Some(&r)),
            RateLimits {
                five_hour: Some(Window {
                    pct: 42.4,
                    resets_at: Some(1_760_000_000)
                }),
                seven_day: Some(Window {
                    pct: 7.0,
                    resets_at: None
                }),
            }
        );
    }

    #[test]
    fn from_raw_drops_garbage_and_missing() {
        assert!(from_raw(None).is_empty());
        let r = raw(r#"{"five_hour":{"used_percentage":101},"seven_day":{"resets_at":5}}"#);
        assert!(from_raw(Some(&r)).is_empty());
    }

    #[test]
    fn query_round_trips() {
        let l = RateLimits {
            five_hour: Some(Window {
                pct: 42.0,
                resets_at: Some(1_760_000_000),
            }),
            seven_day: Some(Window {
                pct: 0.0,
                resets_at: None,
            }),
        };
        let q = to_query(&l);
        assert_eq!(q, "&rl5=42&rl5r=1760000000&rl7=0");
        assert_eq!(parse_query(Some(&format!("ctx=1{q}"))), l);
        assert_eq!(to_query(&RateLimits::default()), "");
    }

    #[test]
    fn parse_query_is_lenient() {
        assert!(parse_query(None).is_empty());
        assert_eq!(
            parse_query(Some("rl5=89.5&rl5r=1800000000000")).five_hour,
            Some(Window {
                pct: 89.5,
                resets_at: None
            })
        );
        assert!(parse_query(Some("ctx=3")).is_empty());
        assert!(parse_query(Some("rl5=abc&rl7=NaN")).is_empty());
        assert!(parse_query(Some("rl5=-1&rl7=200")).is_empty());
        // `rl5r` must not be mistaken for `rl5`.
        assert!(parse_query(Some("rl5r=99")).is_empty());
        let only_reset_garbage = parse_query(Some("rl5=10&rl5r=x"));
        assert_eq!(
            only_reset_garbage.five_hour,
            Some(Window {
                pct: 10.0,
                resets_at: None
            })
        );
    }

    #[test]
    fn profile_corrections_allow_the_same_pane_to_publish_again() {
        let mut u = RateLimitUsage::default();
        let a = parse_query(Some("rl5=95"));
        let b = parse_query(Some("rl5=10"));
        assert_eq!(u.record("a", "s", None, a), Some(a));
        assert_eq!(u.record("b", "s", None, b), Some(b));
        assert_eq!(u.record("a", "s", None, a), Some(a));
        u.polled(&None);
        assert_eq!(u.record("a", "s", None, a), Some(a));
        assert_eq!(u.record("a", "s", None, a), None);
        u.by_profile.get_mut(&None).unwrap().sent -= Duration::from_secs(11);
        assert_eq!(u.record("a", "s", None, a), Some(a));
    }

    #[test]
    fn record_dedupes_and_ignores_empty() {
        let mut u = RateLimitUsage::default();
        let a = RateLimits {
            five_hour: Some(Window {
                pct: 10.0,
                resets_at: None,
            }),
            seven_day: None,
        };
        assert_eq!(u.record("t", "s", None, a), Some(a));
        assert_eq!(u.record("t", "s", None, a), None);
        assert_eq!(u.record("t", "new", None, a), Some(a));
        // An empty sample keeps the last value (account data, not session data).
        assert_eq!(u.record("t", "s", None, RateLimits::default()), None);
        let b = RateLimits {
            five_hour: Some(Window {
                pct: 11.0,
                resets_at: None,
            }),
            seven_day: None,
        };
        assert_eq!(u.record("t", "s", None, b), Some(b));
        u.forget("t");
        assert_eq!(u.record("t", "s", None, b), Some(b));
    }

    #[test]
    fn event_serialises_camel_case_flat() {
        let e = AgentUsageEvent {
            identity: "login".into(),
            spawn_id: "s".into(),
            terminal_id: "t".into(),
            limits: RateLimits {
                five_hour: Some(Window {
                    pct: 42.0,
                    resets_at: Some(9),
                }),
                seven_day: None,
            },
            at_ms: 1,
        };
        assert_eq!(
            serde_json::to_string(&e).unwrap(),
            r#"{"identity":"login","terminalId":"t","spawnId":"s","fiveHour":{"pct":42.0,"resetsAt":9},"sevenDay":null,"atMs":1}"#
        );
    }
}
