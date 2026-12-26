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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub pct: u8,
    pub resets_at: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub five_hour: Option<UsageWindow>,
    pub seven_day: Option<UsageWindow>,
    /// When the CLI recorded the sample (epoch ms).
    pub at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    pub state: LoginState,
    pub plan: Option<String>,
    pub email: Option<String>,
    pub usage: Option<Usage>,
}

const MAX_CREDENTIAL_BYTES: u64 = 256 * 1024;
const ROLLOUT_TAIL_BYTES: u64 = 512 * 1024;

fn read_small(path: &Path) -> Option<Vec<u8>> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_CREDENTIAL_BYTES {
        return None;
    }
    fs::read(path).ok()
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
        pct: pct.round() as u8,
        resets_at: v.get("resets_at").and_then(Value::as_u64),
    })
}

/// `YYYY-MM-DDTHH:MM:SS[.fff…](Z|±HH:MM)`: Codex writes `Z`, Anthropic's
/// usage endpoint `+00:00` with microseconds. Anything else yields `None`.
pub(crate) fn parse_rfc3339_ms(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let digits = |t: &str| {
        (!t.is_empty() && t.bytes().all(|c| c.is_ascii_digit())).then(|| t.parse::<i64>().ok())?
    };
    let num = |r: std::ops::Range<usize>| digits(s.get(r)?);
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hh, mm, ss) = (num(11..13)?, num(14..16)?, num(17..19)?);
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
        let secs = part(1..3)? * 3600 + part(4..6)? * 60;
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
        .is_none_or(|t| t > now_ms + 60_000);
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
        Some(UsageWindow {
            pct: pct.round() as u8,
            resets_at: w
                .get("resets_at")
                .and_then(Value::as_str)
                .and_then(parse_rfc3339_ms)
                .map(|ms| ms / 1000),
        })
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

/// Live 5 h / 7 d usage of one Claude profile, or `None` on any failure
/// (no fresh token, network, HTTP status, body). Errors are not logged:
/// they could echo request details, and unknown is the honest result.
pub async fn fetch_claude_usage(config_dir: PathBuf) -> Option<Usage> {
    let token = tauri::async_runtime::spawn_blocking(move || {
        read_small(&config_dir.join(".credentials.json"))
            .and_then(|raw| claude_access_token(&raw, now_ms()))
    })
    .await
    .ok()??;
    let client = usage_client()?;
    let response = client.execute(usage_request(&client, &token)?).await.ok()?;
    drop(token);
    if !response.status().is_success() {
        return None;
    }
    let body = response.bytes().await.ok()?;
    if body.len() as u64 > MAX_CREDENTIAL_BYTES {
        return None;
    }
    parse_claude_oauth_usage(&body, now_ms())
}

/// Newest `rollout-*.jsonl` under `sessions/YYYY/MM/DD`, walking the date
/// folders newest-first so a long history is not scanned.
fn newest_rollout(codex_home: &Path) -> Option<PathBuf> {
    let sorted_dirs = |dir: &Path| -> Vec<PathBuf> {
        let mut v: Vec<PathBuf> = fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        v.sort();
        v.reverse();
        v
    };
    for year in sorted_dirs(&codex_home.join("sessions")) {
        for month in sorted_dirs(&year) {
            for day in sorted_dirs(&month) {
                let newest = fs::read_dir(&day)
                    .into_iter()
                    .flatten()
                    .flatten()
                    .filter(|e| e.file_name().to_string_lossy().ends_with(".jsonl"))
                    .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
                    .max_by_key(|(t, _)| *t);
                if let Some((_, path)) = newest {
                    return Some(path);
                }
            }
        }
    }
    None
}

fn read_tail(path: &Path) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(ROLLOUT_TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    file.take(ROLLOUT_TAIL_BYTES).read_to_end(&mut buf).ok()?;
    // The cut may land mid-line or mid-codepoint; the parser skips bad lines.
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Status for one profile folder. `config_dir` is the resolved folder
/// (profile dir, or the default `~/.claude` / `~/.codex`).
pub fn read_status(agent_id: &str, config_dir: &Path) -> AccountStatus {
    match agent_id {
        "claude-code" => read_small(&config_dir.join(".credentials.json"))
            .map(|raw| parse_claude_credentials(&raw, now_ms()))
            .unwrap_or(AccountStatus {
                state: LoginState::LoggedOut,
                plan: None,
                email: None,
                usage: None,
            }),
        _ => {
            let mut status = read_small(&config_dir.join("auth.json"))
                .map(|raw| parse_codex_auth(&raw))
                .unwrap_or(AccountStatus {
                    state: LoginState::LoggedOut,
                    plan: None,
                    email: None,
                    usage: None,
                });
            if status.state != LoginState::LoggedOut {
                if let Some((usage, plan)) = newest_rollout(config_dir)
                    .and_then(|p| read_tail(&p))
                    .and_then(|t| parse_codex_rollout_tail(&t))
                {
                    status.usage = Some(usage);
                    status.plan = status.plan.or(plan);
                }
            }
            status
        }
    }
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
                pct: 89,
                resets_at: None
            })
        );
        assert_eq!(
            usage.seven_day,
            Some(UsageWindow {
                pct: 35,
                resets_at: Some(9)
            })
        );
        assert_eq!(usage.at, 1_791_816_601_597);
        assert_eq!(plan.as_deref(), Some("plus"));
        assert!(parse_codex_rollout_tail("{}\n").is_none());
    }

    #[test]
    fn newest_rollout_walks_date_folders() {
        let dir = tempfile::tempdir().unwrap();
        for d in ["2026/09/30", "2026/10/12"] {
            let p = dir.path().join("sessions").join(d);
            fs::create_dir_all(&p).unwrap();
            fs::write(p.join("rollout-x.jsonl"), d).unwrap();
        }
        let found = newest_rollout(dir.path()).unwrap();
        assert!(found
            .to_string_lossy()
            .replace('\\', "/")
            .contains("2026/10/12"));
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
    fn claude_oauth_usage_reads_both_windows() {
        let body = serde_json::json!({
            "five_hour": { "utilization": 91.4, "resets_at": "1970-01-01T05:00:00.5+00:00" },
            "seven_day": { "utilization": 12.0, "resets_at": null },
            "seven_day_opus": null });
        let u = parse_claude_oauth_usage(body.to_string().as_bytes(), 42).unwrap();
        assert_eq!(
            u.five_hour,
            Some(UsageWindow {
                pct: 91,
                resets_at: Some(18_000)
            })
        );
        assert_eq!(
            u.seven_day,
            Some(UsageWindow {
                pct: 12,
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
    }
}
