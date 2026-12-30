//! Login state, plan and rate limits per account profile, read from the CLIs'
//! own files. Only metadata leaves this module: tokens are parsed in place and
//! dropped, never serialised to the renderer.
//!
//! WHY local files and no network: both CLIs already persist what the
//! Accounts panel shows. Claude Code keeps `subscriptionType` and token
//! expiries in `<config>/.credentials.json`; Codex keeps the ChatGPT plan in
//! the `id_token` claims of `<CODEX_HOME>/auth.json` and writes its server's
//! `rate_limits` (5 h = `primary`, 7 d = `secondary`) into every rollout's
//! `token_count` event. Calling the providers ourselves would mean handling
//! their tokens — exactly what the profile design avoids.
//!
//! Exception (user decision 2026-12-17, SWA-123): Claude Code keeps no usage
//! on disk, and the status line is the user's choice, so pooled Claude
//! profiles are polled through the endpoint Claude Code itself uses
//! (`fetch_claude_usage`). The access token is read here, sent only to that
//! endpoint and dropped; it is never refreshed (the CLI owns its file), logged
//! or returned.
//!
//! Everything is fail-open: an unreadable or unexpected file yields
//! `LoggedOut`/no usage, never an error that would block the panel.

use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LoginState {
    /// Credentials present and refreshable.
    Connected,
    /// Credentials present but the CLI can no longer refresh them.
    Expired,
    /// No usable credentials in the profile's folder.
    LoggedOut,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub pct: f64,
    pub resets_at: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub five_hour: Option<UsageWindow>,
    pub seven_day: Option<UsageWindow>,
    /// When the CLI recorded the sample (epoch ms).
    pub at: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    pub state: LoginState,
    pub plan: Option<String>,
    pub email: Option<String>,
    pub usage: Option<Usage>,
    #[serde(flatten)]
    pub metadata: ProfileMetadata,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_error: Option<&'static str>,
}

const MAX_CREDENTIAL_BYTES: u64 = 256 * 1024;
const ROLLOUT_TAIL_BYTES: u64 = 512 * 1024;

fn read_small(path: &Path) -> Option<Vec<u8>> {
    read_bounded(path, MAX_CREDENTIAL_BYTES)
}

fn read_bounded(path: &Path, max: u64) -> Option<Vec<u8>> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > max {
        return None;
    }
    let mut raw = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(max + 1)
        .read_to_end(&mut raw)
        .ok()?;
    (raw.len() as u64 <= max).then_some(raw)
}

fn clean_label(value: Option<&Value>) -> Option<String> {
    let s = value?.as_str()?.trim();
    (!s.is_empty() && s.len() <= 64 && !s.chars().any(char::is_control)).then(|| s.to_owned())
}

/// `<config>/.credentials.json` → state + plan. `now_ms` is injected for tests.
pub fn parse_claude_credentials(raw: &[u8], now_ms: u64) -> AccountStatus {
    let logged_out = AccountStatus {
        state: LoginState::LoggedOut,
        plan: None,
        email: None,
        usage: None,
        metadata: ProfileMetadata::default(),
    };
    let Ok(json) = serde_json::from_slice::<Value>(raw) else {
        return logged_out;
    };
    let Some(oauth) = json.get("claudeAiOauth").filter(|v| v.is_object()) else {
        return logged_out;
    };
    let has = |key: &str| {
        oauth
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    };
    if !has("accessToken") && !has("refreshToken") {
        return logged_out;
    }
    let expiry = |key: &str| oauth.get(key).and_then(Value::as_u64);
    // An expired access token is routine (the CLI refreshes it); only a dead
    // or missing refresh token means the user has to log in again.
    let refreshable =
        has("refreshToken") && expiry("refreshTokenExpiresAt").is_none_or(|t| t > now_ms);
    let access_valid = has("accessToken") && expiry("expiresAt").is_none_or(|t| t > now_ms);
    AccountStatus {
        state: if refreshable || access_valid {
            LoginState::Connected
        } else {
            LoginState::Expired
        },
        plan: clean_label(oauth.get("subscriptionType")),
        email: None,
        usage: None,
        metadata: ProfileMetadata::default(),
    }
}

/// Unpadded base64url, enough for a JWT payload; avoids a crate for 15 lines.
fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in input.trim_end_matches('=').bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            _ => return None,
        } as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

fn jwt_claims(token: &str) -> Option<Value> {
    serde_json::from_slice(&base64url_decode(token.split('.').nth(1)?)?).ok()
}

/// `<CODEX_HOME>/auth.json` → state + plan + email. The JWT is decoded for
/// display only, deliberately without signature verification.
pub fn parse_codex_auth(raw: &[u8]) -> AccountStatus {
    let logged_out = AccountStatus {
        state: LoginState::LoggedOut,
        plan: None,
        email: None,
        usage: None,
        metadata: ProfileMetadata::default(),
    };
    let Ok(json) = serde_json::from_slice::<Value>(raw) else {
        return logged_out;
    };
    let tokens = json.get("tokens").filter(|v| v.is_object());
    let refresh = tokens
        .and_then(|t| t.get("refresh_token"))
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    if let Some(claims) = tokens
        .and_then(|t| t.get("id_token"))
        .and_then(Value::as_str)
        .and_then(jwt_claims)
    {
        let auth = claims.get("https://api.openai.com/auth");
        return AccountStatus {
            state: if refresh {
                LoginState::Connected
            } else {
                LoginState::Expired
            },
            plan: clean_label(auth.and_then(|a| a.get("chatgpt_plan_type"))),
            email: clean_label(claims.get("email")),
            usage: None,
            metadata: ProfileMetadata::default(),
        };
    }
    let api_key = json
        .get("OPENAI_API_KEY")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    if api_key {
        return AccountStatus {
            state: LoginState::Connected,
            plan: Some("API key".into()),
            email: None,
            usage: None,
            metadata: ProfileMetadata::default(),
        };
    }
    logged_out
}

fn window(v: Option<&Value>) -> Option<UsageWindow> {
    let v = v?;
    let pct = v.get("used_percent")?.as_f64()?;
    if !pct.is_finite() || !(0.0..=100.0).contains(&pct) {
        return None;
    }
    Some(UsageWindow {
        pct,
        resets_at: v.get("resets_at").and_then(Value::as_u64),
    })
}

/// `YYYY-MM-DDTHH:MM:SS[.fff…](Z|±HH:MM)`: Codex writes `Z`, Anthropic's
/// usage endpoint `+00:00` with microseconds. Anything else yields `None`.
pub(crate) fn parse_rfc3339_ms(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 20
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let digits = |t: &str| {
        (!t.is_empty() && t.bytes().all(|c| c.is_ascii_digit())).then(|| t.parse::<i64>().ok())?
    };
    let num = |r: std::ops::Range<usize>| digits(s.get(r)?);
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hh, mm, ss) = (num(11..13)?, num(14..16)?, num(17..19)?);
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let last = match m {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return None,
    };
    if !(1..=last).contains(&d) || hh >= 24 || mm >= 60 || ss >= 60 {
        return None;
    }
    let rest = s.get(19..)?;
    let (frac, offset_s) = if let Some(frac) = rest.strip_suffix('Z') {
        (frac, 0)
    } else {
        let at = rest.len().checked_sub(6)?;
        let (frac, tz) = (rest.get(..at)?, rest.get(at..)?.as_bytes());
        if tz[3] != b':' || !matches!(tz[0], b'+' | b'-') {
            return None;
        }
        let part = |r: std::ops::Range<usize>| digits(std::str::from_utf8(&tz[r]).ok()?);
        let (hours, minutes) = (part(1..3)?, part(4..6)?);
        if hours >= 24 || minutes >= 60 {
            return None;
        }
        let secs = hours * 3600 + minutes * 60;
        (frac, if tz[0] == b'-' { -secs } else { secs })
    };
    let ms = match frac.strip_prefix('.') {
        Some(f) if !f.is_empty() && f.bytes().all(|c| c.is_ascii_digit()) => {
            format!("{:0<3}", &f[..f.len().min(3)])
                .parse::<i64>()
                .ok()?
        }
        None if frac.is_empty() => 0,
        _ => return None,
    };
    // Howard Hinnant's days_from_civil.
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    u64::try_from(((days * 86400 + hh * 3600 + mm * 60 + ss - offset_s) * 1000) + ms).ok()
}

/// Last `rate_limits` in a rollout's JSONL tail, plus the plan Codex reported.
/// Windows are matched by `window_minutes`, not position, so a server-side
/// reorder cannot swap 5 h and 7 d.
pub fn parse_codex_rollout_tail(text: &str) -> Option<(Usage, Option<String>)> {
    for line in text.lines().rev() {
        if !line.contains("\"rate_limits\"") {
            continue;
        }
        let Ok(json) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if json["type"] != "event_msg" || json["payload"]["type"] != "token_count" {
            continue;
        }
        let Some(limits) = json
            .pointer("/payload/rate_limits")
            .filter(|v| v.is_object())
        else {
            continue;
        };
        // Older versions omit limit_id. A named secondary bucket can
        // have exactly the same durations as the main Codex quota.
        if !limits["limit_id"].is_null() && limits["limit_id"] != "codex" {
            continue;
        }
        let mut five = None;
        let mut seven = None;
        for key in ["primary", "secondary"] {
            let w = limits.get(key);
            match w
                .and_then(|w| w.get("window_minutes"))
                .and_then(Value::as_u64)
            {
                Some(300) => five = window(w),
                Some(10080) => seven = window(w),
                _ => {}
            }
        }
        if five.is_none() && seven.is_none() {
            continue;
        }
        let at = json
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(parse_rfc3339_ms)
            .unwrap_or(0);
        return Some((
            Usage {
                five_hour: five,
                seven_day: seven,
                at,
            },
            clean_label(limits.get("plan_type")),
        ));
    }
    None
}

/// Access token from `<config>/.credentials.json`, only while it is still
/// valid for at least a minute: an expired one is left for the CLI to
/// refresh (it owns the file), and the sample simply stays unknown.
fn claude_access_token(raw: &[u8], now_ms: u64) -> Option<String> {
    let json = serde_json::from_slice::<Value>(raw).ok()?;
    let oauth = json.get("claudeAiOauth")?;
    let token = oauth.get("accessToken")?.as_str()?.trim();
    let fresh = oauth
        .get("expiresAt")
        .and_then(Value::as_u64)
        .is_some_and(|t| t > now_ms.saturating_add(60_000));
    // Header-safe characters only; anything else is not a token we send.
    (fresh && !token.is_empty() && token.bytes().all(|c| c.is_ascii_graphic()))
        .then(|| token.to_owned())
}

/// Body of Claude's OAuth usage endpoint → `Usage` stamped `at_ms`.
/// `utilization` is a percentage, `resets_at` an RFC 3339 time.
pub fn parse_claude_oauth_usage(body: &[u8], at_ms: u64) -> Option<Usage> {
    let json = serde_json::from_slice::<Value>(body).ok()?;
    let window = |key: &str| -> Option<UsageWindow> {
        let w = json.get(key)?;
        let pct = w.get("utilization")?.as_f64()?;
        if !pct.is_finite() || !(0.0..=100.0).contains(&pct) {
            return None;
        }
        let resets_at = match w.get("resets_at") {
            Some(Value::Null) | None => None,
            Some(value) => {
                let ms = parse_rfc3339_ms(value.as_str()?)?;
                let window = if key == "five_hour" {
                    5 * 3_600_000
                } else {
                    7 * 86_400_000
                };
                if ms > at_ms.saturating_add(window + 60_000) || ms < at_ms.saturating_sub(60_000) {
                    return None;
                }
                Some(ms / 1000)
            }
        };
        Some(UsageWindow { pct, resets_at })
    };
    let (five_hour, seven_day) = (window("five_hour"), window("seven_day"));
    (five_hour.is_some() || seven_day.is_some()).then_some(Usage {
        five_hour,
        seven_day,
        at: at_ms,
    })
}

const CLAUDE_USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";

/// May `get_account_status` ask the usage endpoint? Only when asked
/// (`liveUsage`), for Claude, and never while account pools are locked
/// (Corp edition, `DisableAccountPool`).
pub fn live_usage_allowed(live_usage: Option<bool>, agent_id: &str, pools_locked: bool) -> bool {
    live_usage == Some(true) && agent_id == "claude-code" && !pools_locked
}

/// The client for the usage call: never follows a redirect (the bearer must
/// not travel to another host), bounded timeouts.
fn usage_client() -> Option<reqwest::Client> {
    usage_client_builder().build().ok()
}

/// `usage_client`'s settings; the loopback test adds `no_proxy()` so a
/// `HTTP(S)_PROXY` in the environment cannot reroute it.
fn usage_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(15))
}

/// The usage request on `client`: fixed host and path, the token only as
/// bearer.
fn usage_request(client: &reqwest::Client, token: &str) -> Option<reqwest::Request> {
    client
        .get(CLAUDE_USAGE_URL)
        .bearer_auth(token)
        .header("anthropic-beta", "oauth-2025-04-20")
        .header("user-agent", "swarmterm-gn")
        .build()
        .ok()
}

/// Only fixed error categories cross IPC. Never format a request error
/// because it may include sensitive information.
pub async fn fetch_claude_usage(
    config_dir: PathBuf,
    metadata: &mut ProfileMetadata,
) -> Result<Usage, &'static str> {
    let token = tauri::async_runtime::spawn_blocking(move || {
        read_small(&config_dir.join(".credentials.json"))
            .and_then(|raw| claude_access_token(&raw, now_ms()))
    })
    .await
    .ok()
    .flatten()
    .ok_or("credentials")?;
    let client = usage_client().ok_or("client")?;
    let request = usage_request(&client, &token).ok_or("request")?;
    drop(token);
    let at = now_ms();
    let mut response = client.execute(request).await.map_err(|_| "network")?;
    if !response.status().is_success() {
        metadata.retry_after_ms = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .map(|s| s.min(86400) * 1000);
        return Err(
            if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                "throttled"
            } else {
                "http"
            },
        );
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "network")? {
        if body.len().saturating_add(chunk.len()) as u64 > MAX_CREDENTIAL_BYTES {
            return Err("size");
        }
        body.extend_from_slice(&chunk);
    }
    parse_claude_oauth_usage(&body, at).ok_or("empty")
}

// Keep the rollout byte-for-byte resumable. Only events appended beyond the
// imported prefix can say anything about this profile's own subscription.
pub(crate) fn mark_copied_rollout(path: &Path, imported_bytes: u64) -> Result<(), String> {
    use std::io::Write;
    let marker = path.with_extension("swarmterm-import");
    let mut temp =
        tempfile::NamedTempFile::new_in(path.parent().ok_or("Missing rollout directory")?)
            .map_err(|_| "Cannot stage usage boundary")?;
    write!(temp, "{imported_bytes}").map_err(|_| "Cannot record usage boundary")?;
    temp.persist(marker)
        .map_err(|_| "Cannot publish usage boundary")?;
    Ok(())
}

/// The boundary has to be in place before readers can see the new rollout.
/// If the OS refuses the final rename, the old rollout still belongs to
/// this account. Restore its exact boundary (including absence).
pub(crate) fn publish_copied_rollout(
    path: &Path,
    imported_bytes: u64,
    publish: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let marker = path.with_extension("swarmterm-import");
    let previous = match fs::symlink_metadata(&marker) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Ok(meta) if meta.is_file() && meta.len() <= 20 => {
            let file = crate::remote_catalog::open_plain(&marker, false)
                .ok_or("Cannot read usage boundary")?;
            let mut temp =
                tempfile::NamedTempFile::new_in(path.parent().ok_or("Missing rollout directory")?)
                    .map_err(|_| "Cannot save usage boundary")?;
            let n = std::io::copy(&mut file.take(21), &mut temp)
                .map_err(|_| "Cannot save usage boundary")?;
            if n != meta.len() {
                return Err("Usage boundary changed during transfer".into());
            }
            Some(temp)
        }
        _ => return Err("Cannot verify usage boundary".into()),
    };
    mark_copied_rollout(path, imported_bytes)?;
    if let Err(error) = publish() {
        let restored = match previous {
            Some(temp) => temp.persist(marker).is_ok(),
            None => fs::remove_file(marker).is_ok(),
        };
        if !restored {
            return Err(
                "Rollout replacement failed and the usage boundary could not be restored".into(),
            );
        }
        return Err(error);
    }
    Ok(())
}

pub(crate) fn local_tail(mut file: &fs::File, path: &Path) -> Option<String> {
    let marker = path.with_extension("swarmterm-import");
    let imported = match fs::symlink_metadata(&marker) {
        Ok(meta) if meta.is_file() && meta.len() <= 20 => {
            fs::read_to_string(marker).ok()?.parse::<u64>().ok()?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        _ => return None,
    };
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(ROLLOUT_TAIL_BYTES).max(imported);
    if start >= len {
        return None;
    }
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    file.take(len - start).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

// A resumed session stays in its original date folder. Rank by the server
// event time across recently written rollouts, skipping empty new sessions.
// Cap transcript reads to eight tails and avoid following directory links.
fn newest_usage(home: &Path, since: u64, now: u64) -> Option<(Usage, Option<String>)> {
    let mut dirs = vec![home.join("sessions")];
    for width in [4, 2, 2] {
        dirs = dirs
            .into_iter()
            .flat_map(|dir| fs::read_dir(dir).into_iter().flatten().flatten())
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|s| s.len() == width && s.bytes().all(|b| b.is_ascii_digit()))
            })
            .map(|e| e.path())
            .collect();
    }
    let mut files = Vec::new();
    for dir in dirs {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let Some(name) = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|s| s.strip_prefix("rollout-"))
                .and_then(|s| s.strip_suffix(".jsonl"))
            else {
                continue;
            };
            let Some(id) = name
                .get(name.len().saturating_sub(36)..)
                .filter(|id| crate::sessions::is_uuid(id))
            else {
                continue;
            };
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            if let Ok(time) = meta.modified() {
                files.push((time, id.to_owned(), path));
            }
        }
    }
    files.sort_unstable_by_key(|row| std::cmp::Reverse(row.0));
    files
        .into_iter()
        .take(8)
        .filter_map(|(_, id, path)| {
            let file = fs::File::open(&path).ok()?;
            if !crate::sessions::codex::rollout_matches(&file, &id) {
                return None;
            }
            let (usage, plan) = parse_codex_rollout_tail(&local_tail(&file, &path)?)?;
            let created = file
                .metadata()
                .ok()?
                .created()
                .ok()?
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?
                .as_millis() as u64;
            (usage.at >= since.max(created) && usage.at <= now).then_some((usage, plan))
        })
        .max_by_key(|(usage, _)| usage.at)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Local credentials only. Boot probes must not scan transcripts or
/// contact a provider to decide which profile can be tried.
pub(crate) fn credential_status(agent_id: &str, config_dir: &Path) -> AccountStatus {
    match agent_id {
        "claude-code" => read_small(&config_dir.join(".credentials.json"))
            .map(|raw| parse_claude_credentials(&raw, now_ms())),
        _ => read_small(&config_dir.join("auth.json")).map(|raw| parse_codex_auth(&raw)),
    }
    .unwrap_or(AccountStatus {
        state: LoginState::LoggedOut,
        plan: None,
        email: None,
        usage: None,
        metadata: ProfileMetadata::default(),
    })
}

/// Local identifier for a login, independent of routine token refresh.
/// Only the provider account id and folder contribute, never the token.
pub(crate) fn profile_identity(agent_id: &str, config_dir: &Path) -> String {
    let (path, pointer) = if agent_id == "claude-code" {
        let config = if std::env::var("CLAUDE_CONFIG_DIR")
            .ok()
            .is_none_or(|s| s.trim().is_empty())
            && dirs::home_dir().is_some_and(|home| home.join(".claude") == config_dir)
        {
            config_dir.with_extension("json")
        } else {
            config_dir.join(".claude.json")
        };
        (config, "/oauthAccount/accountUuid")
    } else {
        (config_dir.join("auth.json"), "/tokens/account_id")
    };
    // Claude's configuration also stores project history and can be
    // substantially larger than its separate credential file.
    let max = if agent_id == "claude-code" {
        8 * 1024 * 1024
    } else {
        MAX_CREDENTIAL_BYTES
    };
    let account = read_bounded(&path, max)
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .and_then(|v| {
            let id = clean_label(v.pointer(pointer))?;
            let org = clean_label(v.pointer("/oauthAccount/organizationUuid"));
            Some(org.map_or_else(|| id.clone(), |org| format!("{id}\0{org}")))
        });
    identity_for_login(config_dir, account)
}

/// Shared with the ownership dialog so the visible label and both login
/// IDs can be checked against a single immutable read of Claude's config.
pub(crate) fn identity_for_login(config_dir: &Path, account: Option<String>) -> String {
    use sha2::{Digest, Sha256};
    let dir = config_dir
        .canonicalize()
        .unwrap_or_else(|_| config_dir.to_owned());
    let hash = |v: &[u8]| format!("{:x}", Sha256::digest(v));
    let folder = hash(dir.as_os_str().as_encoded_bytes());
    account
        .map(|id| format!("{folder}:{}", hash(id.as_bytes())))
        .unwrap_or(folder)
}

/// Status for one profile folder. `config_dir` is the resolved folder
/// (profile dir, or the default `~/.claude` / `~/.codex`).
pub fn read_status(agent_id: &str, config_dir: &Path) -> AccountStatus {
    let mut status = credential_status(agent_id, config_dir);
    status.metadata.identity = Some(profile_identity(agent_id, config_dir));
    let file = if agent_id == "claude-code" {
        ".credentials.json"
    } else {
        "auth.json"
    };
    status.metadata.revision = fs::metadata(config_dir.join(file))
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos().to_string());
    if agent_id == "codex"
        && status.state == LoginState::Connected
        && status.plan.as_deref() != Some("API key")
    {
        let since = fs::metadata(config_dir.join("auth.json"))
            .and_then(|m| m.modified())
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64);
        if let Some((usage, plan)) = since.and_then(|ts| newest_usage(config_dir, ts, now_ms())) {
            status.usage = Some(usage);
            status.plan = status.plan.or(plan);
        }
    }
    status
}

#[cfg(test)]
mod tests {
    use super::*;

    /// SWA-123 finding 6: the gate in `get_account_status`.
    #[test]
    fn live_usage_needs_the_flag_claude_and_unlocked_pools() {
        assert!(live_usage_allowed(Some(true), "claude-code", false));
        assert!(!live_usage_allowed(Some(true), "claude-code", true));
        assert!(!live_usage_allowed(Some(false), "claude-code", false));
        assert!(!live_usage_allowed(None, "claude-code", false));
        assert!(!live_usage_allowed(Some(true), "codex", false));
    }

    /// The usage request goes to the fixed host and path, token as bearer.
    #[test]
    fn usage_request_targets_the_fixed_endpoint() {
        let r = usage_request(&usage_client().unwrap(), "tok").unwrap();
        assert_eq!(r.method(), reqwest::Method::GET);
        assert_eq!(r.url().scheme(), "https");
        assert_eq!(r.url().host_str(), Some("api.anthropic.com"));
        assert_eq!(r.url().path(), "/api/oauth/usage");
        assert_eq!(r.headers()["authorization"], "Bearer tok");
        assert_eq!(r.headers()["anthropic-beta"], "oauth-2025-04-20");
    }

    /// The usage client never follows a redirect (loopback only, no network).
    #[tokio::test]
    async fn usage_client_does_not_follow_redirects() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        // Non-blocking accept with a deadline: a client that never connects
        // fails the test instead of hanging it.
        listener.set_nonblocking(true).unwrap();
        let server = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            let mut accepted = 0;
            let mut answered_at = None;
            while std::time::Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut c, _)) => {
                        c.set_nonblocking(false).unwrap();
                        let mut buf = [0u8; 2048];
                        let _ = c.read(&mut buf);
                        let _ = c.write_all(
                            format!(
                                "HTTP/1.1 302 Found\r\nLocation: http://{addr}/next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            )
                            .as_bytes(),
                        );
                        accepted += 1;
                        answered_at = Some(std::time::Instant::now());
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        // After the first answer, wait briefly for a follow-up
                        // request that a redirect-following client would send.
                        if answered_at.is_some_and(|t: std::time::Instant| {
                            t.elapsed() > std::time::Duration::from_secs(1)
                        }) {
                            break;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(20));
                    }
                    Err(_) => break,
                }
            }
            accepted
        });
        let response = usage_client_builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(format!("http://{addr}/start"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::FOUND);
        assert_eq!(server.join().unwrap(), 1);
    }

    fn b64url(bytes: &[u8]) -> String {
        const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let n = chunk
                .iter()
                .enumerate()
                .fold(0u32, |a, (i, b)| a | (*b as u32) << (16 - 8 * i));
            for i in 0..=chunk.len() {
                out.push(A[(n >> (18 - 6 * i) & 63) as usize] as char);
            }
        }
        out
    }

    fn jwt(claims: &Value) -> String {
        format!(
            "{}.{}.sig",
            b64url(b"{}"),
            b64url(claims.to_string().as_bytes())
        )
    }

    #[test]
    fn claude_connected_with_plan_even_when_access_token_expired() {
        let raw = serde_json::json!({ "claudeAiOauth": {
            "accessToken": "a", "refreshToken": "r", "expiresAt": 1,
            "refreshTokenExpiresAt": 5_000, "subscriptionType": "max" } });
        let s = parse_claude_credentials(raw.to_string().as_bytes(), 2_000);
        assert_eq!(s.state, LoginState::Connected);
        assert_eq!(s.plan.as_deref(), Some("max"));
        let s = parse_claude_credentials(raw.to_string().as_bytes(), 9_000);
        assert_eq!(s.state, LoginState::Expired);
    }

    #[test]
    fn claude_missing_or_garbage_is_logged_out() {
        assert_eq!(
            parse_claude_credentials(b"nope", 0).state,
            LoginState::LoggedOut
        );
        assert_eq!(
            parse_claude_credentials(b"{}", 0).state,
            LoginState::LoggedOut
        );
    }

    #[test]
    fn codex_reads_plan_and_email_from_id_token() {
        let id = jwt(&serde_json::json!({ "email": "a@b.c",
            "https://api.openai.com/auth": { "chatgpt_plan_type": "plus" } }));
        let raw = serde_json::json!({ "tokens": { "id_token": id, "refresh_token": "r" } });
        let s = parse_codex_auth(raw.to_string().as_bytes());
        assert_eq!(s.state, LoginState::Connected);
        assert_eq!(s.plan.as_deref(), Some("plus"));
        assert_eq!(s.email.as_deref(), Some("a@b.c"));
        let serialised = serde_json::to_string(&s).unwrap();
        assert!(!serialised.contains("refresh"));
    }

    #[test]
    fn codex_api_key_mode_and_empty_file() {
        let s = parse_codex_auth(br#"{"OPENAI_API_KEY":"sk-x","tokens":null}"#);
        assert_eq!(s.plan.as_deref(), Some("API key"));
        assert_eq!(
            parse_codex_auth(br#"{"OPENAI_API_KEY":null}"#).state,
            LoginState::LoggedOut
        );
    }

    #[test]
    fn rollout_tail_takes_last_sample_and_matches_windows_by_length() {
        let line = |pct: u32, ts: &str| {
            serde_json::json!({ "timestamp": ts, "type": "event_msg",
            "payload": { "type": "token_count", "rate_limits": {
                "primary": { "used_percent": 35, "window_minutes": 10080, "resets_at": 9 },
                "secondary": { "used_percent": pct, "window_minutes": 300 },
                "plan_type": "plus" } } })
            .to_string()
        };
        let text = format!(
            "{}\n{}\n{{broken",
            line(10, "2026-10-12T14:00:00Z"),
            line(89, "2026-10-12T14:50:01.597Z")
        );
        let (usage, plan) = parse_codex_rollout_tail(&text).unwrap();
        assert_eq!(
            usage.five_hour,
            Some(UsageWindow {
                pct: 89.0,
                resets_at: None
            })
        );
        assert_eq!(
            usage.seven_day,
            Some(UsageWindow {
                pct: 35.0,
                resets_at: Some(9)
            })
        );
        assert_eq!(usage.at, 1_791_816_601_597);
        assert_eq!(plan.as_deref(), Some("plus"));
        assert!(parse_codex_rollout_tail("{}\n").is_none());
    }

    #[test]
    fn resumed_codex_usage_excludes_imported_prefix_and_secondary_buckets() {
        let dir = tempfile::tempdir().unwrap();
        let id = "018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f";
        let header = serde_json::json!({"type":"session_meta","payload":{"id":id}});
        let line = |minute: u8, bucket: &str| {
            serde_json::json!({
                "timestamp":format!("2099-01-01T00:{minute:02}:00Z"),"type":"event_msg",
                "payload":{"type":"token_count","rate_limits":{"limit_id":bucket,"primary":{"used_percent":minute,"window_minutes":300}}}
            })
        };
        let make = |day: &str, minute: u8| {
            let folder = dir.path().join("sessions/2026/12").join(day);
            fs::create_dir_all(&folder).unwrap();
            let path = folder.join(format!("rollout-x-{id}.jsonl"));
            fs::write(&path, format!("{header}\n{}\n", line(minute, "codex"))).unwrap();
            path
        };
        let old = make("01", 50);
        mark_copied_rollout(&old, fs::metadata(&old).unwrap().len()).unwrap();
        assert!(newest_usage(dir.path(), 0, u64::MAX).is_none());
        let mut data = fs::read_to_string(&old).unwrap();
        data.push_str(&format!(
            "{}\n{}\n",
            line(42, "codex"),
            line(45, "codex_other")
        ));
        fs::write(&old, data).unwrap();
        make("02", 21);
        let usage = newest_usage(dir.path(), 0, u64::MAX).unwrap().0;
        assert_eq!(usage.at, parse_rfc3339_ms("2099-01-01T00:42:00Z").unwrap());
        assert!(newest_usage(dir.path(), usage.at + 1, u64::MAX).is_none());
    }

    #[test]
    fn rfc3339_accepts_offsets_and_microseconds() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:01Z"), Some(1_000));
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:01.5Z"), Some(1_500));
        assert_eq!(
            parse_rfc3339_ms("1970-01-01T01:00:01.943648+01:00"),
            Some(1_943)
        );
        assert_eq!(
            parse_rfc3339_ms("1970-01-01T00:00:00-00:30"),
            Some(1_800_000)
        );
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00"), None);
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00.x+00:00"), None);
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00+0000"), None);
        assert_eq!(parse_rfc3339_ms("1970-+1-01T00:00:00Z"), None);
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00+-1:00"), None);
    }

    #[test]
    fn rejects_invalid_instants_and_impossible_resets() {
        for s in [
            "2026-02-29T15:00:00Z",
            "2024-02-31T12:00:00Z",
            "2026-04-31T12:00:00Z",
            "2024-02-29T27:88:99Z",
            "2024-02-29T00:00:00+24:60",
            "2026-02X01T01:00:00Z",
        ] {
            assert_eq!(parse_rfc3339_ms(s), None);
        }
        assert!(parse_rfc3339_ms("2024-02-29T12:00:00Z").is_some());
        let usage = br#"{"five_hour":{"utilization":89.5,"resets_at":"2030-01-01T00:00:00Z"}}"#;
        assert!(parse_claude_oauth_usage(usage, 0).is_none());
    }

    #[test]
    fn identity_distinguishes_organizations_in_large_claude_config() {
        let dir = tempfile::tempdir().unwrap();
        let login = |org| {
            let config = serde_json::json!({"oauthAccount":{"accountUuid":"A","organizationUuid":org},
                "history": "x".repeat(MAX_CREDENTIAL_BYTES as usize)});
            fs::write(dir.path().join(".claude.json"), config.to_string()).unwrap();
            profile_identity("claude-code", dir.path())
        };
        assert_ne!(login("one"), login("two"));
    }

    #[test]
    fn identity_distinguishes_folders_and_logins_without_exposing_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join(".claude.json");
        fs::write(&config, br#"{"oauthAccount":{"accountUuid":"example-a"}}"#).unwrap();
        let a = profile_identity("claude-code", dir.path());
        assert!(!a.contains("example"));
        fs::write(
            dir.path().join(".credentials.json"),
            br#"{"claudeAiOauth":{"refreshToken":"refresh"}}"#,
        )
        .unwrap();
        let status = read_status("claude-code", dir.path());
        assert_eq!(status.metadata.identity.as_ref(), Some(&a));
        assert!(!serde_json::to_string(&status).unwrap().contains("refresh"));
        fs::write(&config, br#"{"oauthAccount":{"accountUuid":"example-b"}}"#).unwrap();
        assert_ne!(profile_identity("claude-code", dir.path()), a);
        assert_ne!(
            profile_identity("claude-code", &dir.path().join("another")),
            a
        );
    }

    #[test]
    fn claude_oauth_usage_reads_both_windows() {
        let body = serde_json::json!({
            "five_hour": { "utilization": 91.4, "resets_at": "1970-01-01T05:00:00.5+00:00" },
            "seven_day": { "utilization": 12.0, "resets_at": null },
            "seven_day_opus": null });
        let u = parse_claude_oauth_usage(body.to_string().as_bytes(), 42).unwrap();
        assert_eq!(
            u.five_hour,
            Some(UsageWindow {
                pct: 91.4,
                resets_at: Some(18_000)
            })
        );
        assert_eq!(
            u.seven_day,
            Some(UsageWindow {
                pct: 12.0,
                resets_at: None
            })
        );
        assert_eq!(u.at, 42);
    }

    #[test]
    fn claude_oauth_usage_without_valid_window_is_none() {
        for body in [
            r#"{"five_hour":null,"seven_day":null}"#,
            r#"{"five_hour":{"utilization":150},"seven_day":{"utilization":null}}"#,
            r#"{"error":{"type":"rate_limit_error"}}"#,
            "not json",
        ] {
            assert_eq!(parse_claude_oauth_usage(body.as_bytes(), 1), None, "{body}");
        }
    }

    #[test]
    fn claude_access_token_only_while_fresh() {
        let raw = |exp: u64| {
            serde_json::json!({ "claudeAiOauth": { "accessToken": "tok", "expiresAt": exp } })
                .to_string()
        };
        assert_eq!(
            claude_access_token(raw(200_000).as_bytes(), 100_000).as_deref(),
            Some("tok")
        );
        assert_eq!(claude_access_token(raw(120_000).as_bytes(), 100_000), None);
        let bad = r#"{"claudeAiOauth":{"accessToken":"a b"}}"#;
        assert_eq!(claude_access_token(bad.as_bytes(), 0), None);
        assert_eq!(claude_access_token(b"{}", 0), None);
        assert_eq!(
            claude_access_token(br#"{"claudeAiOauth":{"accessToken":"x"}}"#, 0),
            None
        );
        assert_eq!(
            claude_access_token(
                br#"{"claudeAiOauth":{"accessToken":"x","expiresAt":"later"}}"#,
                0
            ),
            None
        );
    }
}
