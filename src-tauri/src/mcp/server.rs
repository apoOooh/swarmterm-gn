//! The MCP server surface. One struct = the whole tool set; tool groups are
//! added as additional `impl SwarmtermMcpServer` blocks in dedicated files
//! (e.g. `mcp/tools/browser.rs`). Each such block gets its own
//! `#[tool_router(router = tool_router_<group>)]` (rmcp's macro emits a
//! generated fn per `impl` block, so every group needs a distinct name to
//! avoid colliding on the default `tool_router`); `SwarmtermMcpServer::new`
//! below merges every group's router with `ToolRouter`'s `+` into the single
//! `tool_router` field `#[tool_handler]` reads from.
//!
//! Adding a tool later:
//! 1. Add `pub mod <group>;` in `mcp/tools/mod.rs`.
//! 2. Write an `impl SwarmtermMcpServer` block in `mcp/tools/<group>.rs`
//!    annotated `#[tool_router(router = tool_router_<group>, vis = "pub")]`
//!    (see `mcp/tools/browser.rs`) with `#[tool]` methods, importing
//!    `use rmcp::{tool, tool_router};` (the macros must be in scope
//!    unqualified — invoking them via a fully-qualified `rmcp::tool_router`
//!    path does not expand correctly with this rmcp version).
//! 3. Register that block's router in `SwarmtermMcpServer::new` below via
//!    `Self::tool_router_<group>()`, merged into the `tool_router` field with
//!    `+` if more than one group exists.
//!
//! rmcp 2.1 API notes (verified via context7 / docs.rs, since the plan was
//! written against a hypothetical 0.7 shape that does not match this pin):
//! - `#[tool_router]` on an `impl Self` block collects `#[tool]` methods into
//!   a `ToolRouter<Self>` returned by a generated fn (default name
//!   `tool_router`); `#[tool_handler(router = self.tool_router)]` on
//!   `impl ServerHandler for Self` wires whatever `ToolRouter` is stored in
//!   that field into `ServerHandler::call_tool`/`list_tools` automatically.
//! - A tool method can take `rmcp::handler::server::tool::Extension<http::request::Parts>`
//!   as a parameter to read the raw HTTP request (headers etc.) — the
//!   Streamable-HTTP transport stashes `Parts` in the request extensions
//!   before consuming the body, and `Extension<T>` (like arguments structs)
//!   is extracted via rmcp's `FromContextPart`, so it composes with a
//!   `Parameters<Args>` parameter on the same method.
//! - `rmcp::transport::streamable_http_server::tower::StreamableHttpService::new`
//!   takes `(service_factory: impl Fn() -> Result<S, io::Error>, session_manager: Arc<M>, config: StreamableHttpServerConfig)`.
//!   `StreamableHttpService` implements `tower_service::Service` and is
//!   `Clone`, so it mounts directly via `axum::Router::route_service`.
//! - `rmcp::ErrorData::{invalid_request, invalid_params, internal_error}(message, data: Option<Value>)`
//!   are the constructors used to map auth/validation failures to
//!   JSON-RPC-shaped protocol errors (the MCP client renders these as 4xx-ish
//!   failures, distinct from a tool-level `CallToolResult::error`).
//! - `ServerConfig` (formerly `ServerInfo`, `= InitializeResult`) and `Implementation` are both
//!   `#[non_exhaustive]`, so `get_info` below builds them via their `new`/
//!   `with_*` builder methods rather than a struct literal.

use std::sync::Arc;

use rmcp::handler::server::router::tool::ToolRouter;
use rmcp::model::{Implementation, ProtocolVersion, ServerCapabilities, ServerConfig};
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::tower::{
    StreamableHttpServerConfig, StreamableHttpService,
};
use rmcp::{tool_handler, ServerHandler};
use tauri::{AppHandle, Manager};

use axum::extract::RawQuery;
use axum::extract::State as AxumState;
use axum::http::{header::AUTHORIZATION, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Json;

use crate::mcp::auth::{self, AuthError, TerminalId};
use crate::mcp::context_usage::{self, AgentContextEvent};
use crate::mcp::gate;
use crate::mcp::rate_limits::{self, AgentUsageEvent};
use crate::pty::AppState;

#[derive(Clone)]
pub struct SwarmtermMcpServer {
    pub app: AppHandle,
    tool_router: ToolRouter<Self>,
}

impl SwarmtermMcpServer {
    fn new(app: AppHandle) -> Self {
        // Merge every tool group's router. `+` combines `ToolRouter`s so
        // `#[tool_handler]` sees the union of both groups' `#[tool]` methods.
        let tool_router = Self::tool_router_browser()
            + Self::tool_router_worktree()
            + Self::tool_router_warroom()
            + Self::tool_router_peers()
            + Self::tool_router_tasks();
        #[cfg(not(feature = "corp"))]
        let tool_router = tool_router + Self::tool_router_admin();
        Self { app, tool_router }
    }

    /// Resolve the caller's terminal from the bearer header. Returns an rmcp
    /// protocol error (surfaced to the caller roughly as a 401) on failure.
    pub(crate) fn caller(
        &self,
        parts: &axum::http::request::Parts,
    ) -> Result<TerminalId, rmcp::ErrorData> {
        let header = parts
            .headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .unwrap_or("");
        let token = auth::bearer(header);
        let state = self.app.state::<AppState>();
        auth::resolve(token, |t| state.live_session_owner(t)).map_err(|e| match e {
            AuthError::Missing => rmcp::ErrorData::invalid_request("missing bearer token", None),
            AuthError::Unknown => rmcp::ErrorData::invalid_request("unknown session", None),
        })
    }

    /// `caller` for every `war_room.*` tool: refused outright while the
    /// `DisableWarRoom` policy is set, before the bearer is even resolved.
    pub(crate) fn war_room_caller(
        &self,
        parts: &axum::http::request::Parts,
    ) -> Result<TerminalId, rmcp::ErrorData> {
        self.app
            .state::<AppState>()
            .admin_policy
            .check(crate::policy::Lock::WarRoom)
            .map_err(|m| rmcp::ErrorData::invalid_request(m, None))?;
        self.caller(parts)
    }

    /// Gate + context for worktree tools: the calling terminal must belong to
    /// a workspace created with worktree isolation on. Returns the workspace's
    /// repo folder recorded at spawn time.
    pub(crate) fn worktree_ctx(&self, terminal: &TerminalId) -> Result<String, rmcp::ErrorData> {
        let state = self.app.state::<AppState>();
        let terminals = state
            .terminals
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let t = terminals
            .get(&terminal.0)
            .ok_or_else(|| rmcp::ErrorData::invalid_request("unknown session", None))?;
        if !t.worktree_mode {
            return Err(rmcp::ErrorData::invalid_request(
                "worktree isolation is not enabled for this workspace — enable \
                 \"Isolate features in git worktrees\" when creating the workspace",
                None,
            ));
        }
        t.repo_root.clone().ok_or_else(|| {
            rmcp::ErrorData::invalid_request(
                "no repository folder recorded for this terminal",
                None,
            )
        })
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for SwarmtermMcpServer {
    fn get_info(&self) -> ServerConfig {
        // `ServerConfig` (formerly `ServerInfo`, aka `InitializeResult`) is `#[non_exhaustive]`, so a
        // field literal is rejected even naming every field — use its builder
        // methods instead.
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_protocol_version(ProtocolVersion::LATEST)
            .with_server_info(
                Implementation::new("swarmterm", env!("CARGO_PKG_VERSION")).with_title("Swarmterm"),
            )
            // The delegation guidance below is what makes agents reach for
            // worktree.spawn unprompted — MCP clients (Claude Code et al.)
            // surface server instructions to the model at session start, so
            // this is the one place the hint lands in every repo without
            // per-project CLAUDE.md edits. Instructions are server-wide and
            // static; the tools themselves stay gated per-workspace, hence
            // the "when the workspace enables them" hedge.
            .with_instructions(format!(
                "Swarmterm in-app tools: control the desktop terminal app from an agent \
                 running inside one of its panes. Because this server is connected, the \
                 user is working inside Swarmterm, which has a built-in web-preview column \
                 beside each terminal. Whenever you start a local dev server or otherwise \
                 produce a viewable http(s) URL, call browser.open_preview with that URL so \
                 the page opens right next to your pane — prefer this over only printing the \
                 URL for the user to copy. When the workspace enables the worktree \
                 tools: given several independent tasks, or one task worth isolating from \
                 the current checkout, prefer delegating each to a parallel agent via \
                 worktree.spawn (one branch per task) instead of editing in place — the \
                 spawned agent starts inside its own git worktree, so parallel work never \
                 collides. If your pane already runs inside a swarm/* worktree, \
                 you may rename that branch to match your actual task (git branch -m \
                 <new-name>) — but never move or rename the worktree DIRECTORY (session \
                 state is keyed by its path). Use worktree.remove to clean up after a branch \
                 is merged. When the user has dragged panes into the War Room (right panel), the \
                 war_room.* tools connect the agents in those panes: list_peers shows who is \
                 present, send carries a message (mode \"probe\") or hands a peer a prompt to \
                 run (mode \"execute\"), read_inbox fetches what peers sent you — read it and \
                 reply promptly when nudged. After handing a peer a prompt with mode \"execute\", \
                 call war_room.wait_peer (afterChange true) to block until it needs input or \
                 finishes instead of polling; war_room.read_peer shows the last lines of a \
                 peer's screen. For builds and tests, tasks.help checks whether this pane \
                 has local queue guidance.\n\n{}",
                crate::hook::IMAGE_GUIDANCE,
            ))
    }

    // `#[rmcp::tool_handler]` wires `call_tool`/`list_tools` to `self.tool_router`
    // — the field name must be `tool_router` (rmcp's macro convention).
}

/// Build the axum router that hosts the MCP server on `POST /mcp`.
///
/// Stateless-session config: each HTTP call is independent (no `Mcp-Session-Id`
/// continuity required across requests). Swarmterm's tools are one-shot
/// (open a preview, etc.) and the bearer token — not an MCP session — is what
/// scopes a call to a terminal, so `LocalSessionManager`'s in-memory session
/// bookkeeping is used purely to satisfy the transport's type, not to persist
/// caller state across calls.
pub fn axum_router(app: AppHandle, port: u16) -> axum::Router {
    let session_manager = Arc::new(LocalSessionManager::default());
    let service = StreamableHttpService::new(
        {
            let app = app.clone();
            move || Ok(SwarmtermMcpServer::new(app.clone()))
        },
        session_manager,
        StreamableHttpServerConfig::default(),
    );
    axum::Router::new()
        .route_service("/mcp", service)
        // Record every inbound MCP request's bearer BEFORE rmcp consumes the
        // body. This layer — not `SwarmtermMcpServer::caller` — is what makes
        // `initialize` count, and `initialize` is the request that proves the
        // client actually loaded our config. Peeking the JSON-RPC body would
        // mean buffering it; the header is enough.
        //
        // `layer` applies to routes registered ABOVE it only, which is why
        // `/status` is added afterwards: the status probe is Swarmterm asking
        // itself a question, and must never be able to manufacture the
        // `connected` verdict it is about to read. `/hook` sits below the
        // layer for the same reason: a hook POST is Swarmterm's own
        // `--hook` CLI talking to itself, not an MCP client, so it must
        // never stamp `connected` either.
        //
        // SWA-86: the same layer is the gate — Host, browser and a live bearer
        // are checked here, so `initialize`/`tools/list` without a token never
        // reach rmcp.
        .layer(axum::middleware::from_fn_with_state(
            (app.clone(), port),
            mcp_gate,
        ))
        .route("/status", get(status_handler))
        .route("/hook", post(hook_handler))
        // SWA-88: below the layer like `/hook` (data-shield's guard, not an
        // MCP client). JSON escapes may double the text, hence 2x.
        .route(
            "/resubmit",
            post(resubmit_handler).layer(axum::extract::DefaultBodyLimit::max(
                2 * crate::resubmit::MAX_TEXT + 1024,
            )),
        )
        // Outermost: DNS rebinding reaches the side routes as well, and they
        // only check their bearer. A rebound page sends its own Host.
        .layer(axum::middleware::from_fn(
            move |req: axum::extract::Request, next: axum::middleware::Next| async move {
                if gate::host_ok(req.headers(), port) {
                    next.run(req).await
                } else {
                    gate::Reject::Host.status().into_response()
                }
            },
        ))
        .with_state(app)
}

/// Middleware: refuse anything but a live pane's bearer (SWA-86), then stamp
/// the caller's pane id into `AppState.mcp_clients`.
async fn mcp_gate(
    AxumState((app, port)): AxumState<(AppHandle, u16)>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let state = app.state::<AppState>();
    let id = match gate::check_mcp(req.headers(), port, |t| state.live_session_owner(t)) {
        Ok(id) => id,
        Err(reject) => {
            let status = reject.status();
            return if status == StatusCode::UNAUTHORIZED {
                (status, [(axum::http::header::WWW_AUTHENTICATE, "Bearer")]).into_response()
            } else {
                status.into_response()
            };
        }
    };
    // Keyed by pane id (never the secret); `seen` is pruned per PTY.
    let first = state
        .mcp_clients
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .touch(&id);
    // A client reaching us (usually `initialize`) is the handshake: a member
    // dragged in earlier flips to connected without first having to call a
    // war_room tool (SWA-30).
    if first {
        crate::commands::connect_war_room_member(&app, &id);
    }
    next.run(req).await
}

/// The bearer gate shared by the loopback side routes (`/status`, `/hook`):
/// resolve the header's token to a LIVE terminal id, or `None`. Auth goes
/// through `auth::resolve`, so a killed pane's token stops answering the
/// instant its PTY dies — the same revocation rule the MCP tools use.
fn live_caller(app: &AppHandle, headers: &HeaderMap) -> Option<String> {
    let token = auth::bearer(bearer_header(headers));
    let state = app.state::<AppState>();
    auth::resolve(token, |t| state.live_session_owner(t))
        .ok()
        .map(|TerminalId(id)| id)
}

fn bearer_header(headers: &HeaderMap) -> &str {
    headers
        .get(AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("")
}

/// SWA-88 `POST /resubmit` body, sent by data-shield's UserPromptSubmit guard
/// after it blocked a prompt. `text` is the masked prompt; without it the
/// POST only reports the block (masking failed, or the masked form still
/// had a finding).
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResubmitBody {
    session_id: String,
    prompt_id: String,
    /// Length + SHA-256 of the ORIGINAL (blocked) prompt, matched against
    /// the one our `--hook` sent with the edge.
    fingerprint: crate::voice::completion::Fingerprint,
    #[serde(default)]
    text: Option<String>,
}

/// To the main webview only (`src/tauri/prompt-resubmit.ts`). The one event
/// that carries prompt text: masked, and never logged or forwarded.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ResubmitEvent {
    terminal_id: String,
    spawn_id: String,
    text: String,
    send: bool,
    /// The blocked prompt's fingerprint, matched above: the renderer
    /// compares it with the draft Claude restored before it touches the box
    /// (SWA-88 hardening). Same rules as the text: main webview only, never
    /// logged.
    asked: crate::voice::completion::Fingerprint,
}

/// The guard waits for this answer (≈1 s budget): `accepted` = the masked
/// prompt goes back into the pane, so the guard skips its clipboard copy.
fn resubmit_answer(accepted: bool) -> Response {
    (
        StatusCode::ACCEPTED,
        [(axum::http::header::CONNECTION, "close")],
        Json(serde_json::json!({ "accepted": accepted })),
    )
        .into_response()
}

async fn resubmit_handler(
    AxumState(app): AxumState<AppHandle>,
    headers: HeaderMap,
    Json(body): Json<ResubmitBody>,
) -> Response {
    use std::time::{Duration, Instant};
    use tauri::Emitter;
    if gate::from_browser(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(terminal_id) = live_caller(&app, &headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !crate::sessions::is_uuid(&body.session_id)
        || !crate::sessions::is_uuid(&body.prompt_id)
        || !body.fingerprint.is_valid()
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let state = app.state::<crate::pty::AppState>();
    let spawn_id = {
        let terminals = state
            .terminals
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        terminals
            .get(&terminal_id)
            .filter(|t| t.agent_id.as_deref() == Some("claude-code"))
            .map(|t| t.spawn_id.clone())
    };
    let Some(spawn_id) = spawn_id else {
        return StatusCode::FORBIDDEN.into_response();
    };
    // The block is reported whatever the setting: a prompt that never ran
    // must not be announced as done.
    let edge_here = state
        .resubmit
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .block(
            &terminal_id,
            &spawn_id,
            &body.prompt_id,
            &body.fingerprint,
            Instant::now(),
        );
    if edge_here {
        crate::voice::blocked_turn(&app, &terminal_id, &spawn_id, &body.prompt_id);
        let _ = app.emit(
            "agent:prompt-blocked",
            &serde_json::json!({ "terminalId": terminal_id, "atMs": crate::warroom::now_ms() }),
        );
    }
    let mode = state.agent_policy_snapshot().prompt_resubmit;
    let Some(text) = body.text.filter(|t| {
        mode != crate::resubmit::ResubmitMode::Off && crate::resubmit::is_masked_prompt(t)
    }) else {
        return resubmit_answer(false);
    };
    // Both hooks run in parallel; ours is usually first, but a slow
    // `--hook` start can let the guard overtake it.
    let deadline = Instant::now() + crate::resubmit::EDGE_WAIT;
    loop {
        let verdict = state
            .resubmit
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .check(
                &terminal_id,
                &spawn_id,
                &body.session_id,
                &body.prompt_id,
                &body.fingerprint,
                Instant::now(),
            );
        use crate::resubmit::Refusal;
        match verdict {
            Ok(()) => break,
            Err(Refusal::NoEdge | Refusal::NotTheEdge) if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(_) => return resubmit_answer(false),
        }
    }
    let delivered = app
        .emit_to(
            "main",
            "prompt:resubmit",
            &ResubmitEvent {
                terminal_id,
                spawn_id,
                text,
                send: mode == crate::resubmit::ResubmitMode::Send,
                asked: body.fingerprint,
            },
        )
        .is_ok();
    resubmit_answer(delivered)
}

/// Record one context-usage sample for a pane and emit `agent:context` only
/// if the ROUNDED value changed (`ContextUsage::record` is the dedupe). The
/// lock is statement-scoped on purpose: `emit` fans out to every webview and
/// must never run under a mutex that `/status` contends for every render.
fn publish_context(app: &AppHandle, terminal_id: &str, pct: Option<f64>) {
    let change = app
        .state::<AppState>()
        .context_usage
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .record(terminal_id, pct);
    if let Some(pct) = change {
        use tauri::Emitter;
        let _ = app.emit(
            "agent:context",
            &AgentContextEvent {
                terminal_id: terminal_id.to_owned(),
                pct,
                at_ms: crate::warroom::now_ms(),
            },
        );
    }
}

// Pin observations before emitting across IPC. Login changes need not
// restart the CLI. Keep config IO off both the terminal lock and Tokio.
async fn observed_login(profile: Option<std::path::PathBuf>) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = profile.or_else(|| crate::sessions::share::default_base("claude-code"))?;
        Some(crate::account_status::profile_identity(
            "claude-code",
            &path,
        ))
    })
    .await
    .ok()
    .flatten()
}

/// Record one rate-limit sample for a pane and emit `agent:usage` on change.
/// Same lock discipline as `publish_context`.
async fn publish_usage(
    app: &AppHandle,
    terminal_id: &str,
    spawn_id: &str,
    profile: Option<std::path::PathBuf>,
    limits: rate_limits::RateLimits,
) {
    let at_ms = crate::warroom::now_ms();
    let change = app
        .state::<AppState>()
        .rate_limit_usage
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .record(terminal_id, spawn_id, profile.clone(), limits);
    if let Some(limits) = change {
        let Some(identity) = observed_login(profile).await else {
            return;
        };
        use tauri::Emitter;
        let _ = app.emit(
            "agent:usage",
            &AgentUsageEvent {
                spawn_id: spawn_id.to_owned(),
                terminal_id: terminal_id.to_owned(),
                limits,
                identity,
                at_ms,
            },
        );
    }
}

/// Match a settled secret to its exact PTY, even when a respawn has
/// already reused the public terminal id. Never nest the two locks.
fn caller_spawn(app: &AppHandle, headers: &HeaderMap, id: &str) -> Option<String> {
    let token = auth::bearer(bearer_header(headers));
    app.state::<AppState>()
        .with_session_tokens(|t| t.generation(token, id))
}

#[cfg(test)]
#[test]
fn usage_only_does_not_clear_context() {
    assert!(!reports_context(Some("rl5=42&rl5r=9")));
    assert!(!reports_context(Some("rl7=0")));
    assert!(reports_context(Some("ctx=30&rl5=42")));
    assert!(reports_context(None));
}

fn reports_context(query: Option<&str>) -> bool {
    let Some(q) = query else { return true };
    let has = |key| {
        q.split('&')
            .any(|kv| kv.split_once('=').is_some_and(|(k, _)| k == key))
    };
    has("ctx") || !(has("rl5") || has("rl7"))
}

/// `GET /status` — the status line's only backend call. Loopback-only (the
/// listener binds `127.0.0.1:0`); it reveals nothing beyond one boolean about
/// the caller's own pane, and records the caller's own context % when the
/// probe rides it in as `?ctx=` (the response body is unchanged — the probe's
/// parser must not care).
async fn status_handler(
    AxumState(app): AxumState<AppHandle>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    let Some(terminal_id) = live_caller(&app, &headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let Some(spawn_id) = caller_spawn(&app, &headers, &terminal_id) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let claude = app
        .state::<AppState>()
        .terminals
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&terminal_id)
        .filter(|t| t.spawn_id == spawn_id)
        .map(|t| {
            (
                t.agent_id.as_deref() == Some("claude-code"),
                t.profile_dir.clone(),
            )
        });
    let Some((claude, profile)) = claude else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if reports_context(query.as_deref()) {
        publish_context(
            &app,
            &terminal_id,
            context_usage::parse_ctx_query(query.as_deref()),
        );
    }
    if claude {
        publish_usage(
            &app,
            &terminal_id,
            &spawn_id,
            profile,
            rate_limits::parse_query(query.as_deref()),
        )
        .await;
    }
    let connected = app
        .state::<AppState>()
        .mcp_clients
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .has_seen(&terminal_id);
    (
        StatusCode::OK,
        // The probe reads to EOF rather than implementing keep-alive framing.
        [(axum::http::header::CONNECTION, "close")],
        Json(serde_json::json!({ "mcp": { "connected": connected } })),
    )
        .into_response()
}

/// Payload of `media:detected` (camelCase, lockstep with
/// `src/tauri/files.ts::MediaDetectedEvent`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDetectedEvent {
    pub terminal_id: String,
    pub path: String,
    /// File stamp from the same lookup, so a file overwritten in place reads
    /// as news while a repeated Read of an unchanged one does not.
    pub mtime_ms: u64,
    pub size: u64,
}

/// Resolve a hook-reported media path off the executor (disk work) and, if
/// it is an existing image/video, tell the renderer. Not awaited by `/hook`:
/// the CLI's 300 ms budget belongs to the status signal.
fn spawn_media_detected(app: AppHandle, terminal_id: String, media: String) {
    // Bounded: a Read loop (or a token holder flooding /hook) cannot queue
    // unlimited blocking jobs; a dropped check only loses one gallery name.
    use std::sync::atomic::{AtomicUsize, Ordering};
    static IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);
    const MAX_IN_FLIGHT: usize = 8;
    if IN_FLIGHT.fetch_add(1, Ordering::AcqRel) >= MAX_IN_FLIGHT {
        IN_FLIGHT.fetch_sub(1, Ordering::AcqRel);
        return;
    }
    struct Release;
    impl Drop for Release {
        fn drop(&mut self) {
            IN_FLIGHT.fetch_sub(1, Ordering::AcqRel);
        }
    }
    let release = Release;
    let Some(service) = app
        .try_state::<Arc<crate::files::FileService>>()
        .map(|s| s.inner().clone())
    else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let _release = release;
        let found = tauri::async_runtime::spawn_blocking(move || {
            // Absolute by `valid_media_path`, so no cwd is involved.
            service
                .check_detected_media(&[media], std::path::Path::new(""))
                .into_iter()
                .next()
                .flatten()
        })
        .await
        .ok()
        .flatten();
        if let Some(hit) = found {
            use tauri::Emitter;
            let _ = app.emit(
                "media:detected",
                &MediaDetectedEvent {
                    terminal_id,
                    path: crate::files::path::display(&hit.path),
                    mtime_ms: hit.mtime_ms,
                    size: hit.size,
                },
            );
        }
    });
}

/// The media path and cwd of a `/hook` body that pass the CLI's rules. The
/// CLI applies the same rules; a field that fails them here (rules drifted,
/// or not our CLI) is dropped so the status signal still lands.
pub(crate) fn hook_media_and_cwd(body: &crate::hook::HookBody) -> (Option<String>, Option<&str>) {
    let media = body
        .media
        .clone()
        .filter(|m| crate::hook::valid_media_path(m));
    let cwd = body.cwd.as_deref().filter(|c| crate::hook::valid_cwd(c));
    (media, cwd)
}

/// Whether a `/hook` body re-emits `agent:session`: only a body with a
/// `session` (start, prompt; a Stop names it but changes nothing). A
/// SWA-113 `tool_session` never does — it only addresses a wrap-up notice.
pub(crate) fn emits_agent_session(body: &crate::hook::HookBody) -> bool {
    body.session.is_some()
        && body
            .turn
            .as_ref()
            .is_none_or(|t| t.edge == crate::hook::TurnEdge::Prompt)
}

/// Whether a `/hook` body proves a tool ran (SWA-88 `Gate::tool_ran`):
/// Claude's session-less PostToolUse, with or without a `tool_session`.
pub(crate) fn notes_tool_ran(body: &crate::hook::HookBody) -> bool {
    body.session.is_none() && matches!(body.signal, crate::hook::Signal::Working)
}

/// `POST /hook` — the `swarmterm --hook` / `--codex-session-hook` CLI
/// reporting one Claude Code or Codex hook event for its own pane. The body is a closed enum (`HookBody`), never the
/// hook's stdin: prompt text and file content stay inside the pane. The
/// verdict is re-emitted to the renderer as `agent:hook` (payload in lockstep
/// with `src/tauri/agent-state.ts::AgentHookEvent`); precedence over
/// screen-scrape is decided in the renderer. Hook state Rust keeps: the voice
/// turn ledger (SWA-58), fed by the body's turn mark, and the agent's last
/// cwd on the pane's map entry (2026-11-11, in memory, dies with the PTY).
/// A media path (2026-11-11) is checked like a printed one (existing media
/// file, not allow-listed) and re-emitted as `media:detected`.
async fn hook_handler(
    AxumState(app): AxumState<AppHandle>,
    headers: HeaderMap,
    Json(body): Json<crate::hook::HookBody>,
) -> Response {
    let Some(terminal_id) = live_caller(&app, &headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    use tauri::Emitter;
    let Some(caller_spawn_id) = caller_spawn(&app, &headers, &terminal_id) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if body.turn.as_ref().is_some_and(|t| !t.is_valid()) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let (media, cwd) = hook_media_and_cwd(&body);
    if media.is_none() != body.media.is_none() || cwd.is_none() != body.cwd.is_none() {
        eprintln!("[hook] dropped an invalid media path or cwd from {terminal_id}");
    }
    // Media and cwd count for any post with the pane's bearer, also from a
    // nested agent session inside the pane (decision 2026-11-11): handled
    // before the nested-session checks below, which only gate status.
    if let Some(cwd) = cwd {
        let state = app.state::<AppState>();
        let mut terminals = state
            .terminals
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(t) = terminals.get_mut(&terminal_id) {
            t.agent_cwd = Some(std::path::PathBuf::from(cwd));
        }
    }
    if let Some(media) = media {
        spawn_media_detected(app.clone(), terminal_id.clone(), media);
    }
    // SWA-113: a main-session tool call of the pane's live Claude generation
    // takes an armed wrap-up notice (first path wins; the renderer's prompt
    // path then finds nothing). Status handling below is unchanged.
    // `DisableAccountPool`: no notice handed out and no limit event (the
    // renderer finds no pool either; this keeps a forged edge inert too).
    let pool_on =
        crate::pool_wrapup::pool_allowed(&app.state::<crate::pty::AppState>().admin_policy).is_ok();
    let wrap_up = body
        .tool_session
        .as_ref()
        .filter(|_| pool_on)
        .and_then(|ts| crate::pool_wrapup::take_for_hook(&app, &terminal_id, ts));
    // SWA-58: true asks the hook CLI to hand the agent the `<voice>` instruction.
    let mut voice = false;
    if let Some(session) = &body.session {
        // Generation and profile dir copied out under the lock; the voice
        // side takes its own locks only after this one is released.
        let matched = {
            let state = app.state::<crate::pty::AppState>();
            let terminals = state
                .terminals
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            terminals
                .get(&terminal_id)
                .filter(|t| {
                    t.spawn_id == caller_spawn_id
                        && session.matches(&t.spawn_id, t.agent_id.as_deref())
                })
                .map(|t| (t.spawn_id.clone(), t.profile_dir.clone()))
        };
        let Some((spawn_id, config_dir)) = matched else {
            return StatusCode::NO_CONTENT.into_response();
        };
        if let Some(issue) = body.account_issue.filter(|_| {
            session.agent_id == "claude-code" && matches!(body.signal, crate::hook::Signal::Idle)
        }) {
            let at_ms = crate::warroom::now_ms();
            let identity = observed_login(config_dir.clone()).await;
            let _ = app.emit(
                "agent:account-issue",
                serde_json::json!({
                    "terminalId": terminal_id, "spawnId": spawn_id, "sessionId": session.session_id,
                    "event": issue, "atMs": at_ms, "identity": identity,
                }),
            );
        }
        // SWA-114: a subscription limit of THIS pane's session (matched
        // above, so never a nested agent), Claude Code only. Emitted before
        // the turn checks: a stale Stop drop below must not swallow it. An
        // invalid hint or a non-idle signal is dropped, the signal lands.
        if let Some(limit) = body.limit.filter(|l| {
            pool_on
                && l.is_valid()
                && session.agent_id == "claude-code"
                && matches!(body.signal, crate::hook::Signal::Idle)
        }) {
            let at_ms = crate::warroom::now_ms();
            if let Some(identity) = observed_login(config_dir.clone()).await {
                let _ = app.emit(
                    "agent:limit",
                    &crate::hook::limit::AgentLimitEvent {
                        spawn_id: spawn_id.clone(),
                        session_id: session.session_id.clone(),
                        terminal_id: terminal_id.clone(),
                        window: limit.window,
                        reset: limit.reset,
                        identity,
                        at_ms,
                    },
                );
            }
        }
        // A Stop names the session it belongs to but changes nothing about
        // which one the pane runs; only start and prompt capture it.
        if emits_agent_session(&body) {
            let _ = app.emit(
                "agent:session",
                &crate::hook::AgentSessionEvent {
                    prompt: matches!(body.signal, crate::hook::Signal::Working),
                    spawn_id: spawn_id.clone(),
                    terminal_id: terminal_id.clone(),
                    agent_id: session.agent_id.clone(),
                    session_id: session.session_id.clone(),
                    at_ms: crate::warroom::now_ms(),
                    fresh: body.fresh,
                },
            );
        }
        if let Some(turn) = &body.turn {
            // SWA-88: the edge a `/resubmit` must answer. A prompt the guard
            // already reported as blocked never ran: it opens no turn and
            // drives no "working" (nothing to announce when it runs out).
            if turn.edge == crate::hook::TurnEdge::Prompt
                && session.agent_id == "claude-code"
                && app
                    .state::<crate::pty::AppState>()
                    .resubmit
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .prompt(
                        &terminal_id,
                        &spawn_id,
                        &session.session_id,
                        &turn.prompt_id,
                        turn.asked.as_ref(),
                        std::time::Instant::now(),
                    )
            {
                return StatusCode::NO_CONTENT.into_response();
            }
            // A Stop for a prompt that is already over must not end the turn
            // in progress: no ledger change and no idle edge for the renderer.
            if crate::voice::stale_stop(&app, &terminal_id, &spawn_id, &session.session_id, turn) {
                return StatusCode::NO_CONTENT.into_response();
            }
            voice = crate::voice::hook_turn(
                &app,
                &terminal_id,
                &spawn_id,
                &session.agent_id,
                &session.session_id,
                turn,
                config_dir,
            );
        }
    }
    // SWA-110: subagent edges carry no agent state; they only feed the
    // renderer's per-pane count, which a queued subscription switch waits on.
    // Only Claude Code panes count: a `claude` nested in a Codex pane inherits
    // SWARMTERM_SESSION, and its edges must not hold that pane's switch.
    if let Some(edge) = match body.signal {
        crate::hook::Signal::SubagentStart => Some("start"),
        crate::hook::Signal::SubagentStop => Some("stop"),
        _ => None,
    } {
        let claude_pane = app
            .state::<crate::pty::AppState>()
            .terminals
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&terminal_id)
            .is_some_and(|t| {
                t.spawn_id == caller_spawn_id && t.agent_id.as_deref() == Some("claude-code")
            });
        if !claude_pane {
            return StatusCode::NO_CONTENT.into_response();
        }
        let _ = app.emit(
            "agent:subagent",
            &crate::hook::AgentSubagentEvent {
                spawn_id: caller_spawn_id,
                terminal_id: terminal_id.clone(),
                edge,
                at_ms: crate::warroom::now_ms(),
            },
        );
        return (
            StatusCode::NO_CONTENT,
            [(axum::http::header::CONNECTION, "close")],
        )
            .into_response();
    }
    // SWA-71: Codex edges drive the pane like Claude's do, but every one of
    // them names its session and was matched above. A body without one in a
    // Codex pane comes from something nested — a `claude` started inside it
    // inherits SWARMTERM_SESSION, and its PostToolUse would drive the wrong
    // detector.
    if body.session.is_none() {
        let state = app.state::<crate::pty::AppState>();
        // SWA-88: Claude sends PostToolUse without a session. A tool call
        // after a prompt edge proves that prompt ran, so no resubmit for it.
        if notes_tool_ran(&body) {
            state
                .resubmit
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .tool_ran(&terminal_id);
        }
        let codex_pane = state
            .terminals
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&terminal_id)
            .is_some_and(|t| t.agent_id.as_deref() == Some("codex"));
        if codex_pane {
            return StatusCode::NO_CONTENT.into_response();
        }
    }
    // SessionStart/SessionEnd: whatever turn was open belongs to a
    // conversation that is over.
    if matches!(body.signal, crate::hook::Signal::Forget) {
        crate::voice::forget_turns(&app, &terminal_id);
    }
    let _ = app.emit(
        "agent:hook",
        &crate::hook::AgentHookEvent {
            terminal_id: terminal_id.clone(),
            signal: body.signal,
            at_ms: crate::warroom::now_ms(),
            // SWA-107: re-validated like media and cwd; a bad shape becomes
            // the empty "no dialog" marker (fail closed: it ends any recorded
            // shape) and the blocked signal still lands.
            choice: body.choice.clone().map(|c| {
                if crate::hook::valid_choice(&c) {
                    c
                } else {
                    Vec::new()
                }
            }),
        },
    );
    // SessionEnd must drop the context chip NOW, not at the next launch's
    // first status-line render; and since SessionStart also maps to `Forget`,
    // a relaunched `claude` starts from "no data" even if that render is late.
    if matches!(body.signal, crate::hook::Signal::Forget) {
        publish_context(&app, &terminal_id, None);
    }
    if body.session_start
        && !gate::from_browser(&headers)
        && matches!(body.signal, crate::hook::Signal::Forget)
        && body.turn.is_none()
        && body.tool_session.is_none()
        && body.session.as_ref().is_some_and(|session| {
            crate::task_guidance::eligible(
                &app.state::<AppState>(),
                &terminal_id,
                &headers,
                Some(session),
            )
        })
    {
        return (
            StatusCode::OK,
            [(axum::http::header::CONNECTION, "close")],
            Json(serde_json::json!({ "taskHint": true })),
        )
            .into_response();
    }
    // The CLI reads to EOF with a 300 ms budget; `close` ends it promptly.
    if let Some(dir) = wrap_up {
        return (
            StatusCode::OK,
            [(axum::http::header::CONNECTION, "close")],
            Json(serde_json::json!({ "wrapUp": { "dir": dir } })),
        )
            .into_response();
    }
    if voice {
        return (
            StatusCode::OK,
            [(axum::http::header::CONNECTION, "close")],
            Json(serde_json::json!({ "voice": true })),
        )
            .into_response();
    }
    (
        StatusCode::NO_CONTENT,
        [(axum::http::header::CONNECTION, "close")],
    )
        .into_response()
}
