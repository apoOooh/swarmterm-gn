//! One `POST /hook` to the running Swarmterm, hand-rolled over
//! `std::net::TcpStream`.
//!
//! Same reasoning as `statusline/probe.rs`: this runs inside the `--hook` CLI,
//! a fresh sub-second process that Claude Code spawns per lifecycle event.
//! Booting a tokio runtime (or pulling reqwest) to send ~20 bytes to 127.0.0.1
//! would dwarf the request itself. The framing reuses the probe's `status_addr`
//! (URL → authority) and `parse_http_response` (status + `Content-Length`
//! accumulation) so there is exactly one loopback HTTP/1.1 client in the binary.
//!
//! The server answers `Connection: close` with a `Content-Length`, so there is
//! no chunked or keep-alive case. The result is a bare `bool` — the CLI ignores
//! it (a failed hook is never Claude's problem), it exists so the wire path can
//! be exercised against a real socket in tests.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use crate::hook::{HookBody, Signal};
use crate::statusline::probe::{parse_http_response, status_addr};

/// The raw request bytes. Split out from `post_signal` so the framing can be
/// asserted byte-for-byte without a socket. Host carries the port for the same
/// reason as the probe: the server is on an ephemeral one, and a bare host is a
/// malformed Host header for anything but :80.
pub fn build_request(authority: &str, token: &str, body: &str) -> String {
    format!(
        "POST /hook HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer {token}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

/// `true` iff the server answered 2xx. Every failure (refused, timeout, 401,
/// 4xx, malformed URL, unparseable response) is `false` — the CLI ignores it
/// anyway; the bool exists for tests. Deliberately `let … else` rather than `?`:
/// there is no error to propagate, only "did the signal land".
pub fn post_signal(mcp_url: &str, token: &str, signal: Signal, timeout: Duration) -> bool {
    post_body(
        mcp_url,
        token,
        &HookBody {
            signal,
            session: None,
            turn: None,
            media: None,
            cwd: None,
            choice: None,
            limit: None,
            account_issue: None,
            tool_session: None,
            session_start: false,
            fresh: false,
        },
        timeout,
    )
}

pub fn post_body(mcp_url: &str, token: &str, body: &HookBody, timeout: Duration) -> bool {
    post_body_answer(mcp_url, token, body, timeout).is_some()
}

/// Like `post_body`, but hands back the 2xx answer's body (SWA-58: the app
/// says whether the `<voice>` instruction is wanted for this prompt).
pub fn post_body_answer(
    mcp_url: &str,
    token: &str,
    body: &HookBody,
    timeout: Duration,
) -> Option<Vec<u8>> {
    // A garbage SWARMTERM_MCP_URL is an env problem: bail before any socket work.
    let (_host, authority) = status_addr(mcp_url)?;
    let addr = authority
        .to_socket_addrs()
        .ok()
        .and_then(|mut a| a.next())?;
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return None;
    };
    if stream.set_read_timeout(Some(timeout)).is_err()
        || stream.set_write_timeout(Some(timeout)).is_err()
    {
        return None;
    }

    // Serialising an enum cannot fail, but the contract is "never panic": a
    // panic is a non-zero exit, which Claude Code surfaces as a hook failure.
    let Ok(body) = serde_json::to_string(body) else {
        return None;
    };
    let req = build_request(&authority, token, &body);
    if stream.write_all(req.as_bytes()).is_err() || stream.flush().is_err() {
        return None;
    }

    // Same accumulate loop as the probe: stop as soon as `parse_http_response`
    // has a whole message, the peer closes, or a read times out. Capped so a
    // wedged peer can't grow this unbounded — the real answer is a bare 204.
    let mut buf = Vec::with_capacity(256);
    let mut chunk = [0u8; 512];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if parse_http_response(&buf).is_some() || buf.len() > 8192 {
                    break;
                }
            }
            Err(_) => break,
        }
    }

    match parse_http_response(&buf) {
        Some((code, answer)) if (200..300).contains(&code) => Some(answer.to_vec()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hook::Signal;
    use std::io::{Read, Write};
    use std::time::Duration;

    /// Serve one canned response on a loopback port and hand back its URL plus
    /// the raw request the client sent. Unlike the probe's helper this reads
    /// the head AND `Content-Length` bytes of body: a POST carries the signal
    /// JSON, and that body is exactly what these tests need to see.
    fn serve_once(response: &'static [u8]) -> (String, std::thread::JoinHandle<String>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut req = Vec::new();
            let mut chunk = [0u8; 256];
            loop {
                let n = sock.read(&mut chunk).unwrap_or(0);
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&chunk[..n]);
                let Some(head_end) = req.windows(4).position(|w| w == b"\r\n\r\n") else {
                    continue;
                };
                let head_end = head_end + 4;
                let content_length = std::str::from_utf8(&req[..head_end])
                    .ok()
                    .and_then(|head| {
                        head.split("\r\n").find_map(|l| {
                            let (name, value) = l.split_once(':')?;
                            name.trim()
                                .eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().ok())?
                        })
                    })
                    .unwrap_or(0);
                if req.len() >= head_end + content_length {
                    break;
                }
            }
            sock.write_all(response).unwrap();
            sock.flush().unwrap();
            // Dropping the socket closes the connection, matching the
            // `Connection: close` the server promises.
            String::from_utf8_lossy(&req).into_owned()
        });
        (url, handle)
    }

    #[test]
    fn build_request_is_a_well_formed_post() {
        let req = build_request("127.0.0.1:5", "tok", "{\"signal\":\"idle\"}");
        assert!(
            req.starts_with("POST /hook HTTP/1.1\r\n"),
            "req was {req:?}"
        );
        assert!(req.contains("Host: 127.0.0.1:5\r\n"));
        assert!(req.contains("Authorization: Bearer tok\r\n"));
        assert!(req.contains("Content-Type: application/json\r\n"));
        assert!(req.contains("Content-Length: 17\r\n"));
        assert!(req.contains("Connection: close\r\n"));
        assert!(
            req.ends_with("\r\n\r\n{\"signal\":\"idle\"}"),
            "req was {req:?}"
        );
    }

    #[test]
    fn post_signal_delivers_the_body_and_reads_204() {
        let (url, server) = serve_once(
            b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        assert!(post_signal(
            &url,
            "abc-123",
            Signal::Blocked,
            Duration::from_millis(500)
        ));
        let req = server.join().unwrap();
        assert!(req.contains("POST /hook HTTP/1.1\r\n"), "req was {req:?}");
        assert!(req.contains("Authorization: Bearer abc-123\r\n"));
        assert!(
            req.ends_with("\r\n\r\n{\"signal\":\"blocked\"}"),
            "req was {req:?}"
        );
    }

    #[test]
    fn post_signal_treats_401_as_failure() {
        // A dead pane's token: the server refuses, and the CLI has nothing to
        // do about it — but the wire result must not read as delivered.
        let (url, server) = serve_once(
            b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        assert!(!post_signal(
            &url,
            "ghost",
            Signal::Idle,
            Duration::from_millis(500)
        ));
        server.join().unwrap();
    }

    #[test]
    fn post_signal_is_false_when_nothing_listens() {
        // Port 1 on loopback is reserved and never bound by us; the connect is
        // refused immediately rather than waiting out the timeout.
        assert!(!post_signal(
            "http://127.0.0.1:1/mcp",
            "tok",
            Signal::Idle,
            Duration::from_millis(300)
        ));
    }

    #[test]
    fn post_signal_is_false_on_a_malformed_url() {
        // Must bail before any socket work: a garbage SWARMTERM_MCP_URL is an
        // env problem, not something worth a connect attempt.
        assert!(!post_signal(
            "not a url",
            "tok",
            Signal::Working,
            Duration::from_millis(300)
        ));
    }

    /// Hook replay, synthetic only: the PostToolUse JSON Claude pipes to
    /// `swarmterm --hook` (a main-agent Read and a second post of the same
    /// shape standing in for a subagent Read) -> `hook_body` -> the HTTP body
    /// on the wire -> what `/hook` deserialises and keeps
    /// (`hook_media_and_cwd`) -> the check `media:detected` is emitted on.
    /// Unknown tool-input fields never reach the body; a relative name printed
    /// on screen resolves via the agent cwd the post carried.
    #[test]
    fn post_tool_use_replay_reaches_media_detection_for_an_existing_png() {
        let tmp = tempfile::tempdir().unwrap();
        let png = tmp.path().join("w1.png");
        std::fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
        let cwd = tmp.path().to_str().unwrap().to_string();
        let file = png.to_str().unwrap().to_string();
        let service = crate::files::FileService::new(tmp.path().join("history"));
        for _agent in ["main", "subagent"] {
            let raw = serde_json::json!({
                "session_id": "11111111-2222-4333-8444-555555555555",
                "hook_event_name": "PostToolUse",
                "cwd": cwd,
                "tool_name": "Read",
                "tool_input": {"file_path": file, "content": "x", "extra": "SECRET-FIELD"},
                "tool_response": {"file": {"content": "SECRET-RESPONSE"}}
            })
            .to_string();
            let input: crate::hook::HookInput = serde_json::from_str(&raw).unwrap();
            let body = crate::hook::hook_body("claude-code", &input, Some("7".into())).unwrap();
            let (url, server) = serve_once(
                b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            assert!(post_body_answer(&url, "tok", &body, Duration::from_millis(500)).is_some());
            let req = server.join().unwrap();
            let wire = req.split("\r\n\r\n").nth(1).unwrap();
            assert!(!wire.contains("SECRET"), "{wire}");
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(wire).unwrap(),
                serde_json::json!({
                    "signal": "working", "media": file, "cwd": cwd,
                    // SWA-113: ids only, for the account pool wrap-up notice.
                    "tool_session": {
                        "agentId": "claude-code",
                        "sessionId": "11111111-2222-4333-8444-555555555555",
                        "spawnId": "7"
                    }
                })
            );
            // What the server's `Json<HookBody>` extractor accepts (closed body).
            let got: crate::hook::HookBody = serde_json::from_str(wire).unwrap();
            let (media, agent_cwd) = crate::mcp::server::hook_media_and_cwd(&got);
            assert_eq!(agent_cwd, Some(cwd.as_str()));
            let found = service.check_detected_media(&[media.unwrap()], std::path::Path::new(""));
            let hit = found[0].as_ref().expect("hook media not found");
            assert_eq!(hit.path.file_name().unwrap(), "w1.png");
            // The stamp `media:detected` carries comes from the same lookup.
            assert_eq!(hit.size, 8);
            assert!(hit.mtime_ms > 0);
        }
        // A bare `w1.png` on screen in a pane whose start folder lacks it.
        let elsewhere = tempfile::tempdir().unwrap();
        let names = ["w1.png".to_string()];
        assert!(service.check_detected_media(&names, elsewhere.path())[0].is_none());
        let found = service.check_detected_media_in(
            &names,
            elsewhere.path(),
            Some(std::path::Path::new(&cwd)),
        );
        let hit = found[0]
            .as_ref()
            .expect("relative name not resolved via agent cwd");
        assert_eq!(hit.size, 8);
    }
}
