//! Subscription limit hits (SWA-114). A `StopFailure` with
//! `error: "rate_limit"` covers both a subscription window running out and a
//! short API throttle; only the first may rotate an account pool, so the
//! CLI classifies the error text here and sends ONLY the window enum and the
//! numbers of the reset hint — never the text.
//!
//! The classifier is a strict prefix match on the texts Claude Code prints
//! (`You've hit your 5-hour limit · resets 3:10pm (Europe/Berlin)`,
//! `You've hit your weekly limit · resets Dec 9, 12pm (…) · out of usage
//! credits`, and the `session` variant of the 5-hour one). Anything else —
//! the Opus/Sonnet model limits (user decision 2026-12-11: ignored),
//! `Request rejected (429)`, `Server is temporarily limiting requests`, a
//! reworded text after a CLI update — is `None`: failing safe means no
//! rotation and no block, the pane just idles as before.

/// Which subscription window ran out. `session` texts count as five-hour.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LimitWindow {
    FiveHour,
    Weekly,
}

/// The reset hint as printed, in the user's local clock (Claude Code prints
/// the system time zone). `month`/`day` only when the text names a date.
/// The renderer resolves it to the next matching local time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LimitReset {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub month: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub day: Option<u8>,
    pub hour: u8,
    pub minute: u8,
    /// Compare to the renderer's local zone without sending text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone_code: Option<u32>,
}

impl LimitReset {
    pub fn is_valid(&self) -> bool {
        self.hour < 24
            && self.minute < 60
            && self.month.is_none_or(|m| (1..=12).contains(&m))
            && self.day.is_none_or(|d| (1..=31).contains(&d))
            // A date is a month AND a day; half of one is not a hint.
            && self.month.is_some() == self.day.is_some()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LimitHit {
    pub window: LimitWindow,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset: Option<LimitReset>,
}

impl LimitHit {
    pub fn is_valid(&self) -> bool {
        self.reset.as_ref().is_none_or(LimitReset::is_valid)
    }
}

/// Payload of the `agent:limit` Tauri event (camelCase, lockstep with
/// `src/tauri/agent-state.ts::AgentLimitEvent`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLimitEvent {
    pub identity: String,
    pub spawn_id: String,
    pub session_id: String,
    pub terminal_id: String,
    pub window: LimitWindow,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset: Option<LimitReset>,
    pub at_ms: u64,
}

const PREFIXES: [(&str, LimitWindow); 3] = [
    ("you've hit your 5-hour limit", LimitWindow::FiveHour),
    ("you've hit your session limit", LimitWindow::FiveHour),
    ("you've hit your weekly limit", LimitWindow::Weekly),
];

/// Classifies one limit text. Case and the typographic apostrophe are
/// normalised; nothing else is forgiven.
pub fn classify_limit_text(text: &str) -> Option<LimitHit> {
    let norm = text.trim().replace('\u{2019}', "'").to_lowercase();
    let window = PREFIXES
        .iter()
        .find(|(p, _)| {
            norm.strip_prefix(p).is_some_and(|tail| {
                tail.is_empty() || tail.starts_with(" · ") || tail.starts_with(" resets ")
            })
        })
        .map(|(_, w)| *w)?;
    Some(LimitHit {
        window,
        reset: parse_reset(&norm),
    })
}

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];

/// `resets 3:10pm`, `resets 12pm`, `resets dec 9, 12pm`, `resets 15:10`
/// (lowercased input). A hint that does not parse is dropped, the hit
/// stays: the renderer then falls back to the usage sample's reset.
fn parse_reset(norm: &str) -> Option<LimitReset> {
    let rest = &norm[norm.find("resets ")? + "resets ".len()..];
    let mut words = rest.split_whitespace().peekable();
    let (mut month, mut day) = (None, None);
    let first = *words.peek()?;
    if let Some(m) = MONTHS
        .iter()
        .position(|m| first.len() >= 3 && first.starts_with(m))
    {
        words.next();
        let d = words.next()?.trim_end_matches(',');
        month = Some(m as u8 + 1);
        day = Some(d.parse::<u8>().ok()?);
    }
    let mut clock = words.next()?.to_owned();
    if matches!(words.peek(), Some(&"am" | &"pm")) {
        clock.push_str(words.next()?);
    }
    let time_zone_code = match words.next() {
        None | Some("·") => None,
        Some(word) => {
            let zone = word.strip_prefix('(')?.strip_suffix(')')?;
            if zone.is_empty()
                || zone.len() > 64
                || !zone
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"/_+-".contains(&b))
            {
                return None;
            }
            // FNV-1a, in lockstep with tauri/agent-state.ts::timeZoneCode.
            Some(zone.bytes().fold(2_166_136_261_u32, |hash, byte| {
                (hash ^ u32::from(byte)).wrapping_mul(16_777_619)
            }))
        }
    };
    let reset = parse_clock(&clock).map(|(hour, minute)| LimitReset {
        month,
        day,
        hour,
        minute,
        time_zone_code,
    })?;
    reset.is_valid().then_some(reset)
}

/// `3:10pm`, `12pm`, `12am`, `15:10` → 24 h clock.
fn parse_clock(word: &str) -> Option<(u8, u8)> {
    let word = word.trim_end_matches([',', '.', ')']);
    let (clock, meridiem) = if let Some(c) = word.strip_suffix("am") {
        (c, Some(false))
    } else if let Some(c) = word.strip_suffix("pm") {
        (c, Some(true))
    } else {
        (word, None)
    };
    let (h, m) = match clock.split_once(':') {
        Some((h, m)) => (h.parse::<u8>().ok()?, m.parse::<u8>().ok()?),
        None => (clock.parse::<u8>().ok()?, 0),
    };
    if m >= 60 {
        return None;
    }
    let hour = match meridiem {
        Some(pm) if (1..=12).contains(&h) => (h % 12) + if pm { 12 } else { 0 },
        Some(_) => return None,
        // A bare number without minutes is no clock (could be a date).
        None if !clock.contains(':') => return None,
        None => h,
    };
    (hour < 24).then_some((hour, m))
}

/// The limit a `StopFailure` reports, or `None` (module doc). The text is
/// `last_assistant_message`, `error_details` only when that is empty.
pub fn limit_from_input(input: &super::HookInput) -> Option<LimitHit> {
    if input.hook_event_name != "StopFailure" || input.error.as_deref() != Some("rate_limit") {
        return None;
    }
    input
        .last_assistant_message
        .as_deref()
        .filter(|t| !t.trim().is_empty())
        .or(input.error_details.as_deref())
        .and_then(classify_limit_text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(v: serde_json::Value) -> super::super::HookInput {
        serde_json::from_value(v).unwrap()
    }

    fn reset(month: Option<u8>, day: Option<u8>, hour: u8, minute: u8) -> Option<LimitReset> {
        Some(LimitReset {
            month,
            day,
            hour,
            minute,
            time_zone_code: None,
        })
    }

    fn zoned(mut hint: Option<LimitReset>, zone: u32) -> Option<LimitReset> {
        hint.as_mut()?.time_zone_code = Some(zone);
        hint
    }

    #[test]
    fn limit_classifies_real_subscription_texts() {
        assert_eq!(
            classify_limit_text("You've hit your 5-hour limit · resets 3:10pm (Europe/Berlin)"),
            Some(LimitHit {
                window: LimitWindow::FiveHour,
                reset: zoned(reset(None, None, 15, 10), 3308453396)
            })
        );
        assert_eq!(
            classify_limit_text(
                "You've hit your weekly limit · resets Dec 9, 12pm (Europe/Berlin) · out of usage credits"
            ),
            Some(LimitHit {
                window: LimitWindow::Weekly,
                reset: zoned(reset(Some(12), Some(9), 12, 0), 3308453396)
            })
        );
        assert_eq!(
            classify_limit_text("You\u{2019}ve hit your session limit · resets 12am (UTC)"),
            Some(LimitHit {
                window: LimitWindow::FiveHour,
                reset: zoned(reset(None, None, 0, 0), 1033099933)
            })
        );
    }

    #[test]
    fn limit_ignores_model_limits_api_throttles_and_other_errors() {
        for text in [
            "You've hit your weekly limit for Opus · resets 3pm",
            "You've hit your session limits",
            "You've hit your Opus limit · resets 3pm (Europe/Berlin)",
            "You've hit your Sonnet limit · resets Dec 9, 12pm",
            "Request rejected (429)",
            "Server is temporarily limiting requests",
            "API Error: 500 Internal server error",
            "Please run /login",
            "",
        ] {
            assert_eq!(classify_limit_text(text), None, "{text}");
        }
    }

    #[test]
    fn limit_reset_hint_parses_both_clocks_and_drops_garbage() {
        let hit =
            |t: &str| classify_limit_text(&format!("You've hit your 5-hour limit · {t}")).unwrap();
        assert_eq!(hit("resets 3:10 PM").reset, reset(None, None, 15, 10));
        assert_eq!(hit("resets 11am").reset, reset(None, None, 11, 0));
        assert_eq!(hit("resets 12:30pm").reset, reset(None, None, 12, 30));
        assert_eq!(hit("resets 15:10").reset, reset(None, None, 15, 10));
        assert_eq!(
            hit("resets Jan 31, 9:05am").reset,
            reset(Some(1), Some(31), 9, 5)
        );
        // The hit stays when the hint is unreadable: the renderer falls back.
        assert_eq!(hit("resets soon").reset, None);
        assert_eq!(hit("resets 13pm").reset, None);
        assert_eq!(hit("resets Dec 40, 3pm").reset, None);
        assert_eq!(hit("no hint at all").reset, None);
    }

    #[test]
    fn limit_only_on_stop_failure_with_rate_limit() {
        let text = "You've hit your 5-hour limit · resets 3:10pm (Europe/Berlin)";
        let hit = |event: &str, error: &str| {
            limit_from_input(&input(serde_json::json!({
                "hook_event_name": event, "error": error, "last_assistant_message": text
            })))
        };
        assert!(hit("StopFailure", "rate_limit").is_some());
        assert_eq!(hit("Stop", "rate_limit"), None);
        assert_eq!(hit("StopFailure", "server_error"), None);
        assert_eq!(hit("StopFailure", "authentication_failed"), None);
        assert_eq!(hit("StopFailure", "billing_error"), None);
        // error_details is the fallback text; a non-string one is no text.
        let detail = limit_from_input(&input(serde_json::json!({
            "hook_event_name": "StopFailure", "error": "rate_limit", "error_details": text
        })));
        assert_eq!(detail.map(|h| h.window), Some(LimitWindow::FiveHour));
        let odd = limit_from_input(&input(serde_json::json!({
            "hook_event_name": "StopFailure", "error": {"x": 1}, "error_details": [1]
        })));
        assert_eq!(odd, None);
    }

    #[test]
    fn limit_wire_is_strict_and_carries_no_text() {
        let hit = classify_limit_text(
            "You've hit your weekly limit · resets Dec 9, 12pm (Europe/Berlin)",
        )
        .unwrap();
        let wire = serde_json::to_string(&hit).unwrap();
        assert_eq!(
            wire,
            r#"{"window":"weekly","reset":{"month":12,"day":9,"hour":12,"minute":0,"timeZoneCode":3308453396}}"#
        );
        assert!(serde_json::from_str::<LimitHit>(r#"{"window":"weekly","text":"x"}"#).is_err());
        assert!(serde_json::from_str::<LimitHit>(
            r#"{"window":"five-hour","reset":{"hour":1,"minute":2,"tz":"x"}}"#
        )
        .is_err());
        assert!(!LimitHit {
            window: LimitWindow::FiveHour,
            reset: reset(None, None, 24, 0)
        }
        .is_valid());
        assert!(!LimitHit {
            window: LimitWindow::FiveHour,
            reset: reset(Some(3), None, 1, 0)
        }
        .is_valid());
    }
}
