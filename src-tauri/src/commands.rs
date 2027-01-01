use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::pty::{AppState, CreateTerminalOptions, CreateTerminalResult, PtyOut};

fn files_main_only(webview: &tauri::Webview) -> Result<(), String> {
    if webview.label() == "main" {
        Ok(())
    } else {
        Err("Files are available only in the main application".into())
    }
}

#[cfg(windows)]
#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum TaskAction {
    Control {
        id: String,
        action: swarmterm_task::Control,
    },
    History,
    Settings,
    Configure {
        policy: swarmterm_task::Policy,
    },
    Enroll {
        directory: String,
        script: String,
        confirmed: bool,
    },
    Disable,
}

#[tauri::command]
pub async fn tasks_manage(
    webview: tauri::Webview,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    if webview.label() != "main" {
        return Err("Task controls require the main window".into());
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            use serde_json::json;
            use swarmterm_task as tasks;
            use tasks::legacy;
            match serde_json::from_value(request).map_err(|e| e.to_string())? {
                TaskAction::Control { id, action } => {
                    tasks::control(&id, action).map_err(|e| e.to_string())?;
                }
                TaskAction::History => return Ok(json!(tasks::history(100)?)),
                TaskAction::Settings => {
                    return Ok(json!({
                        "location": tasks::location()?,
                        "policy": tasks::policy()?,
                        "binding": legacy::status()?,
                        "pool": tasks::pool_report()?,
                    }))
                }
                TaskAction::Configure { policy } => {
                    tasks::configure(policy)?;
                }
                TaskAction::Enroll {
                    directory,
                    script,
                    confirmed,
                } => {
                    legacy::enroll(directory.as_ref(), script.as_ref(), confirmed)?;
                }
                TaskAction::Disable => legacy::disable()?,
            }
            Ok(serde_json::Value::Null)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = request;
        Err("Task controls require Windows".into())
    }
}

/// Read-only, local UI inspection. Disk contention and checking the owners
/// of queue entries must never stall the webview thread.
#[tauri::command]
pub async fn tasks_snapshot(webview: tauri::Webview) -> Result<serde_json::Value, String> {
    if webview.label() != "main" {
        return Err("Tasks are available only in the main window".into());
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(|| {
            let mut view =
                serde_json::to_value(swarmterm_task::snapshot()?).map_err(|e| e.to_string())?;
            view["stagingFailed"] = crate::task_install::staging_failed().into();
            Ok(view)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    Err("Tasks require Windows x64".into())
}

/// The renderer's one-time "boot finished, show the window" (App mount and
/// the boot guard). How it appears is decided in Rust (`dev_window`): release
/// = plain show, debug = without focus behind the active window, debug with
/// `SWARMTERM_DEV_HIDDEN=1` = not at all.
#[tauri::command]
pub fn window_reveal(webview: tauri::Webview) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("window_reveal is available only in the main window".into());
    }
    crate::dev_window::reveal(&webview.window())
}

#[tauri::command]
pub fn confirm_quit(
    webview: tauri::Webview,
    app: AppHandle,
    keep_terminals: Option<bool>,
) -> Result<(), String> {
    files_main_only(&webview)?;
    crate::tray::quit(&app, keep_terminals.unwrap_or(false));
    Ok(())
}

/// How many panes would survive a quit with "keep terminals running": only
/// hosted ones can, in-process panes always close. The renderer asks before
/// quitting and shows the choice only when this is non-zero (SWA-57).
#[tauri::command]
pub fn quit_hosted_count(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    files_main_only(&webview)?;
    let map = state.terminals.lock().map_err(|e| e.to_string())?;
    Ok(map.values().filter(|t| t.is_hosted()).count())
}

#[tauri::command]
pub async fn files_open_context(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    service: State<'_, std::sync::Arc<crate::files::FileService>>,
    terminal_id: String,
    expected_cwd: Option<String>,
) -> Result<crate::files::FileContext, String> {
    files_main_only(&webview)?;
    let cwd = state
        .terminals
        .lock()
        .map_err(|e| e.to_string())?
        .get(&terminal_id)
        .map(|t| t.cwd.clone())
        .ok_or("Terminal is not ready; try again when its shell has started")?;
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service.open_for_terminal(&cwd, expected_cwd.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn files_request(
    webview: tauri::Webview,
    app: AppHandle,
    service: State<'_, std::sync::Arc<crate::files::FileService>>,
    request: crate::files::FileRequest,
) -> Result<serde_json::Value, String> {
    files_main_only(&webview)?;
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.request(request, Some(&app)))
        .await
        .map_err(|e| e.to_string())?
}

/// Passive media detection: the renderer found image/video paths in a pane's
/// output. Relative paths resolve against that terminal's spawn cwd, then the
/// agent's last hook-reported cwd (agents `cd` away from it); the answer has
/// one entry per input (canonical display path of an existing media file with
/// its mtime and size, or null). Validation only, nothing is allow-listed here (see
/// `FileService::check_detected_media`). Disk work runs off the async executor.
#[tauri::command]
pub async fn media_check_detected(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    service: State<'_, std::sync::Arc<crate::files::FileService>>,
    terminal_id: String,
    paths: Vec<String>,
) -> Result<Vec<Option<serde_json::Value>>, String> {
    files_main_only(&webview)?;
    let (cwd, agent_cwd) = state
        .terminals
        .lock()
        .map_err(|e| e.to_string())?
        .get(&terminal_id)
        .map(|t| (t.cwd.clone(), t.agent_cwd.clone()))
        .ok_or("unknown terminal")?;
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service
            .check_detected_media_in(&paths, &cwd, agent_cwd.as_deref())
            .iter()
            .map(|hit| {
                hit.as_ref().map(|d| {
                    serde_json::json!({
                        "path": crate::files::path::display(&d.path),
                        "mtimeMs": d.mtime_ms,
                        "size": d.size,
                    })
                })
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

/// The user opened a media item (gallery/overlay/badge click, Ctrl+click on a
/// printed path): allow-list that one absolute file for the unrooted route.
/// Returns the canonical display path.
#[tauri::command]
pub async fn media_open(
    webview: tauri::Webview,
    service: State<'_, std::sync::Arc<crate::files::FileService>>,
    path: String,
) -> Result<String, String> {
    files_main_only(&webview)?;
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service
            .register_user_media(&path)
            .map(|p| crate::files::path::display(&p))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Media viewer → Annotate: the opened image's bytes for the flatten canvas
/// (raw IPC response; see `files::media::read_registered_image`).
#[tauri::command]
pub async fn media_read_opened_image(
    webview: tauri::Webview,
    service: State<'_, std::sync::Arc<crate::files::FileService>>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    files_main_only(&webview)?;
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::files::media::read_registered_image(&service, &path).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The desktop resolves the paired phone's opaque reference to the current
/// gallery item. Neither disk errors nor paths belong in the response.
#[tauri::command]
pub async fn media_read_remote_chunk(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    service: State<'_, std::sync::Arc<crate::files::FileService>>,
    path: String,
    offset: u64,
    version: Option<String>,
    length: Option<u64>,
) -> Result<crate::files::media::remote::Chunk, String> {
    files_main_only(&webview)?;
    state
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::files::media::remote::read_chunk(&service, &path, offset, version.as_deref(), length)
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| "Media unavailable".to_owned())
}

/// Same checks as for a chunk. The bytes stay in this renderer, which sends
/// the phone only a small preview made from them.
#[tauri::command]
pub async fn media_read_remote_image(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    service: State<'_, std::sync::Arc<crate::files::FileService>>,
    path: String,
    version: String,
) -> Result<tauri::ipc::Response, String> {
    files_main_only(&webview)?;
    state
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::files::media::remote::read_image(&service, &path, &version)
            .map(tauri::ipc::Response::new)
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| "Media unavailable".to_owned())
}

/// Media viewer → Annotate → save: the renderer sends the flattened PNG as the
/// raw IPC body (no JSON number array for megabytes). We write it as a NEW
/// file in our temp store (`marked_media`) and allow-list it like a clipboard
/// image. Main webview only and no MCP counterpart: user-originated only.
#[tauri::command]
pub async fn media_save_marked(
    webview: tauri::Webview,
    app: AppHandle,
    service: State<'_, std::sync::Arc<crate::files::FileService>>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    files_main_only(&webview)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected the PNG as a raw body".into());
    };
    // Reject before the copy below (the body is borrowed from the request,
    // and the blocking task needs its own copy of up to MAX_PNG_BYTES).
    crate::marked_media::validate_png(bytes)?;
    let bytes = bytes.clone();
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        app.state::<crate::marked_media::MarkedMedia>()
            .save(&service, &bytes)
            .map(|p| crate::files::path::display(&p))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Settings → Media → Clipboard images (opt-in). Idempotent; the renderer
/// calls it at startup and on every toggle. Thread start/stop; switching off
/// also deletes the saved PNGs (a few small files).
#[tauri::command]
pub fn clipboard_media_set_enabled(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<(), String> {
    files_main_only(&webview)?;
    #[cfg(windows)]
    {
        use tauri::Manager;
        app.state::<crate::clipboard_media::ClipboardMedia>()
            .set_enabled(&app, enabled)
    }
    #[cfg(not(windows))]
    {
        let _ = (app, enabled);
        Err("clipboard images are Windows-only".into())
    }
}

#[tauri::command]
pub async fn files_watch(
    webview: tauri::Webview,
    app: AppHandle,
    service: State<'_, std::sync::Arc<crate::files::FileService>>,
    context_id: String,
    paths: Vec<String>,
) -> Result<(), String> {
    files_main_only(&webview)?;
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.watch(&context_id, paths, app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn files_unwatch(
    webview: tauri::Webview,
    service: State<'_, std::sync::Arc<crate::files::FileService>>,
    context_id: String,
) -> Result<(), String> {
    files_main_only(&webview)?;
    service.unwatch(&context_id);
    Ok(())
}

/// Ids whose `create_terminal` is in flight (see there).
static SPAWNING: std::sync::Mutex<Option<std::collections::HashSet<String>>> =
    std::sync::Mutex::new(None);

/// Signalled whenever a reservation is released.
static SPAWN_DONE: std::sync::Condvar = std::sync::Condvar::new();

struct SpawnReservation(String);

/// How long a create waits for an in-flight create of the same id. A healthy
/// spawn finishes well inside the host's create request timeout; twice that
/// means the first one hung, and the later create fails instead of blocking
/// a pool thread forever.
const SPAWN_RESERVE_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(2 * crate::host_client::conn::REQUEST_TIMEOUT.as_secs());

impl SpawnReservation {
    /// Reserve `id`, waiting while another create of the SAME id is in
    /// flight (the old global SPAWN_LOCK made it wait too). After the wait
    /// the caller sees the finished spawn, so a duplicate still gets the
    /// usual "already exists" from `spawn_terminal`, and a create retried
    /// after a failed one simply proceeds. Creates of different ids never
    /// wait on each other. Runs on the blocking pool, never the main thread.
    fn take(id: &str) -> Result<Self, String> {
        Self::take_within(id, SPAWN_RESERVE_TIMEOUT)
    }

    fn take_within(id: &str, timeout: std::time::Duration) -> Result<Self, String> {
        let deadline = std::time::Instant::now() + timeout;
        let mut set = SPAWNING.lock().unwrap_or_else(|e| e.into_inner());
        while set.get_or_insert_with(Default::default).contains(id) {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                return Err(format!(
                    "Terminal {id} is still being created by an earlier request (waited {}s)",
                    timeout.as_secs()
                ));
            }
            set = SPAWN_DONE
                .wait_timeout(set, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        set.get_or_insert_with(Default::default)
            .insert(id.to_string());
        Ok(SpawnReservation(id.to_string()))
    }
}

impl Drop for SpawnReservation {
    fn drop(&mut self) {
        let mut set = SPAWNING.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(set) = set.as_mut() {
            set.remove(&self.0);
        }
        SPAWN_DONE.notify_all();
    }
}

#[cfg(test)]
mod spawn_reservation_tests {
    use super::SpawnReservation;
    use std::time::{Duration, Instant};

    #[test]
    fn same_id_waits_for_the_first_create() {
        let first = SpawnReservation::take("res-test-a").unwrap();
        // Timed from before the spawn: a thread that starts late on a busy
        // machine must not shorten the measured wait.
        let t0 = Instant::now();
        let t = std::thread::spawn(move || {
            let _second = SpawnReservation::take("res-test-a").unwrap();
            t0.elapsed()
        });
        std::thread::sleep(Duration::from_millis(100));
        drop(first);
        assert!(t.join().unwrap() >= Duration::from_millis(100));
    }

    #[test]
    fn different_ids_do_not_wait() {
        let _a = SpawnReservation::take("res-test-b").unwrap();
        let t0 = Instant::now();
        let _b = SpawnReservation::take("res-test-c").unwrap();
        assert!(t0.elapsed() < Duration::from_millis(50));
    }

    #[test]
    fn hung_same_id_create_times_out_with_an_error() {
        let _hung = SpawnReservation::take("res-test-d").unwrap();
        let t0 = Instant::now();
        let err = SpawnReservation::take_within("res-test-d", Duration::from_millis(100))
            .err()
            .expect("second create must give up");
        assert!(t0.elapsed() >= Duration::from_millis(90));
        assert!(err.contains("res-test-d"), "{err}");
        // The id is still reserved by the hung create, not by the loser.
        drop(_hung);
        assert!(SpawnReservation::take_within("res-test-d", Duration::from_millis(100)).is_ok());
    }
}

#[tauri::command]
pub async fn create_terminal(
    app: AppHandle,
    id: String,
    options: CreateTerminalOptions,
    on_data: Channel<PtyOut>,
) -> CreateTerminalResult {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Only the id is reserved, not the whole spawn: config reads, profile
        // enrollment and the OS process start of different panes overlap, so
        // a workspace of N agents no longer starts them one after another.
        // Two creates of the SAME id still serialise: the second waits for
        // the first and then behaves exactly as it did behind SPAWN_LOCK.
        let _span = crate::prof::span("cmd.create_terminal");
        let t0 = crate::prof::now();
        let _reservation = match SpawnReservation::take(&id) {
            Ok(r) => r,
            Err(e) => return CreateTerminalResult::err(e),
        };
        crate::prof::since("spawn.reserve", t0);
        let state = app.state::<AppState>();
        crate::pty::spawn_terminal(&app, &state, id, options, on_data)
    })
    .await
    .unwrap_or_else(|_| CreateTerminalResult::err("Terminal creation interrupted"))
}

#[tauri::command]
pub fn write_terminal(state: State<'_, AppState>, id: String, data: String) -> Result<(), String> {
    // Enqueue only — the blocking pty write runs on the terminal's writer
    // thread (pty::PtyInput), so a full input pipe can't freeze the UI. An
    // unknown id stays a silent no-op (a pane racing its own close); a full
    // queue is returned so the renderer can tell the user input was dropped.
    let _span = crate::prof::span("cmd.write_terminal");
    match crate::prof::lock("lock.terminals.write", &state.terminals).get(&id) {
        Some(t) => t.send(data.as_bytes()).inspect_err(|e| {
            eprintln!("[pty] write to {id} dropped: {e}");
        }),
        None => Ok(()),
    }
}

/// Write that only lands in the PTY generation the caller pinned. Voice
/// dictation resolves its target long before the bytes arrive; a same-id
/// respawn (agent/cwd switch) in between must reject, not type into the new
/// shell. The check AND the enqueue run under the `terminals` lock, and the
/// queue belongs to that generation, so no respawn can slip between check and
/// write. The `Result` ACKs the enqueue: once queued the bytes either reach
/// this generation's pty or are dropped with it as it dies. Kept synchronous
/// (an awaited write-completion ACK would need an async command, which loses
/// ordering against plain `write_terminal` keystrokes).
#[tauri::command]
pub fn write_terminal_checked(
    state: State<'_, AppState>,
    id: String,
    expected_spawn_id: String,
    data: String,
) -> Result<(), String> {
    let terminals = state.terminals.lock().map_err(|e| e.to_string())?;
    let t = terminals.get(&id).ok_or("target-gone")?;
    t.send_checked(&expected_spawn_id, data.as_bytes())
}

/// Clone the pane's I/O handle; the `terminals` lock is held only for the
/// lookup, never across the gate or the PTY call (perf step C).
fn io_handle(state: &AppState, lock_name: &'static str, id: &str) -> Option<crate::pty::IoHandle> {
    crate::prof::lock(lock_name, &state.terminals)
        .get(id)
        .map(|t| t.handle())
}

/// The renderer's xterm parsed `bytes` more of generation `spawn_id`'s
/// output (perf phase 2 flow control; batched, ACK_CHUNK per call). `async`:
/// a plain command runs on the main thread, which also serves the IPC of
/// every pane's output, so thousands of acks under a flood queued there.
/// Acks are additive and the gate saturates, so pool reordering is harmless.
#[tauri::command(async)]
pub fn ack_output(state: State<'_, AppState>, id: String, spawn_id: String, bytes: u64) {
    let _span = crate::prof::span("cmd.ack_output");
    if let Some(h) = io_handle(&state, "lock.terminals.ack", &id) {
        h.ack(&spawn_id, bytes);
    }
}

/// The renderer disposed generation `spawn_id`'s xterm: open its flow gate
/// now rather than after the no-ack timeout. Off the main thread like acks.
#[tauri::command(async)]
pub fn release_output(state: State<'_, AppState>, id: String, spawn_id: String) {
    if let Some(h) = io_handle(&state, "lock.terminals.release", &id) {
        h.release_output(&spawn_id);
    }
}

/// Stays a main-thread command on purpose: it is now O(1) (the resize worker
/// applies the size), and running resizes on the async pool could reorder
/// them, so an older size could win.
#[tauri::command]
pub fn resize_terminal(state: State<'_, AppState>, id: String, cols: u16, rows: u16) {
    let _span = crate::prof::span("cmd.resize_terminal");
    if let Some(h) = io_handle(&state, "lock.terminals.resize", &id) {
        h.resize(cols, rows);
    }
}

#[tauri::command]
pub fn kill_terminal(app: AppHandle, state: State<'_, AppState>, id: String) {
    // Take the terminal OUT of the map so its master PTY handle is dropped here,
    // rather than lingering until the reader thread cleans up. This makes the
    // reader observe EOF promptly on every platform:
    //   - Windows (ConPTY): killing the child does NOT close the output pipe while
    //     the master handle lives, so the reader would park on read() forever.
    //     Dropping the master runs ClosePseudoConsole, which closes the pipe.
    //   - Unix (macOS/Linux): the child's death already closes the slave, so the
    //     reader's own dup'd fd sees EOF regardless; dropping this master fd early
    //     is harmless.
    // Either way the reader then breaks, read_loop emits Exit and frees the id —
    // which a same-id respawn (agent/cwd/shell switch) waits for before spawning.
    //
    // The `let` binding releases the map lock BEFORE the kill/drop, so the reader
    // thread can re-lock the map to clear the id without deadlocking.
    let _span = crate::prof::span("cmd.kill_terminal");
    let removed = crate::prof::lock("lock.terminals.kill", &state.terminals).remove(&id);
    if let Some(t) = removed {
        // Closes the master PTY (forcing the reader's EOF) and lets the tree
        // exit cleanly before terminating it; the deadline runs off-thread.
        let _ = t.shutdown();
    }
    // A dead pane must not linger as a War Room ghost: peers would still see
    // it in list_peers and queue messages for a terminal that can never read
    // them. leave_everywhere() is idempotent, so racing read_loop's cleanup
    // is harmless.
    let left = state
        .war_rooms
        .lock()
        .unwrap()
        .leave_everywhere(&id, crate::warroom::now_ms());
    if let Some((room_id, event)) = left {
        let _ = app.emit("warroom:event", &crate::warroom::scoped(&room_id, event));
    }
    // A pinned dictation must not type into (or show its pill on) a dead or
    // respawned shell. Idempotent with read_loop, like the War Room leave.
    crate::voice::drop_terminal(&app, &id);
    // SWA-88: a respawned pane answers no resubmit for its predecessor.
    state.resubmit.lock().unwrap().forget(&id);
    // SWA-113: idempotent with read_loop, like the War Room leave.
    state.wrap_up.lock().unwrap().forget(&id);
    // A dead pane's preview must not linger as an orphaned native webview
    // painting over nothing. Idempotent with the renderer's GC sweep and with
    // read_loop below — whoever runs second finds the label gone.
    //
    // Closing the webview here is a Rust-side event the renderer's own
    // setup/cleanup effects never see (this can fire on a same-id respawn or
    // an agent/cwd/shell switch, not just a pane close), so emit preview:closed
    // to fold it into browser-store — otherwise the address bar shows a stale
    // preview and the next preview_open recreates the webview hidden with no
    // effect re-run left to show it.
    crate::preview::close_for_dead_pane(&app, &id);
    // A respawned pane reuses its id, so a stale `connected` verdict would
    // survive into the new shell and hide the very failure the status line
    // exists to show. Drop it here and in `read_loop`, mirroring the two
    // places the terminal leaves `AppState.terminals`.
    state.mcp_clients.lock().unwrap().forget(&id);
    state.forget_session_token(&id);
    // The context chip too: a respawned Claude must not inherit the old %.
    state.context_usage.lock().unwrap().forget(&id);
    state.rate_limit_usage.lock().unwrap().forget(&id);
    // Same for the agent-state mirror + screen tail: a respawn must start
    // from `unknown`, and a `wait_peer` sleeper on this id must wake now to
    // see the peer gone rather than run out its timeout.
    state.peer_states.lock().unwrap().forget(&id);
    state.peer_wake.notify_waiters();
}

/// Settings → Terminal "Environment" (what panes and command routines
/// inherit from the app). Takes effect for the next spawn; running panes keep
/// the environment they started with.
#[tauri::command]
pub fn env_policy_set(state: State<'_, AppState>, policy: crate::terminal_env::EnvPolicy) {
    crate::terminal_env::persist(&policy);
    state.set_env_policy(policy);
}

/// Settings → Terminal → Agent safety (War Room execute between agents). Checked per MCP call,
/// so a change applies to the next call without restarting any pane.
/// SWA-90: the renderer's "Pane N · Workspace" labels for `war_room.list_peers`.
/// Replaces the whole map, so closed panes drop out with the next push.
#[tauri::command]
pub fn war_room_pane_labels_set(
    state: State<'_, AppState>,
    labels: std::collections::HashMap<String, String>,
) {
    *state.war_room_pane_labels.lock().unwrap() = crate::warroom::sanitize_pane_labels(labels);
}

#[tauri::command]
pub fn agent_policy_set(state: State<'_, AppState>, policy: crate::agent_policy::AgentPolicy) {
    *state
        .agent_policy
        .write()
        .unwrap_or_else(|e| e.into_inner()) = policy;
}

/// Admin policy for the renderer: greys out locked controls. Display only —
/// every lock is enforced again at its point of action in Rust.
#[tauri::command]
pub fn policy_get(state: State<'_, AppState>) -> crate::policy::PolicyView {
    state.admin_policy.view()
}

/// Settings → Terminal "Process priority" plus the per-workspace opt-outs,
/// flattened by the renderer into the exempt panes' terminal ids (ADR 0005).
/// Applied to the in-process panes' jobs at once and forwarded to the
/// terminal host on a worker thread.
#[tauri::command]
pub fn child_priority_set(
    app: AppHandle,
    state: State<'_, crate::child_priority::ChildPriority>,
    settings: crate::child_priority::Settings,
) {
    state.set(settings);
    // Off the main thread: the host client lock may be held by a connect.
    #[cfg(windows)]
    crate::child_priority::forward_to_host(app);
    #[cfg(not(windows))]
    let _ = app;
}

/// Screen-independent proof that the pane's agent CLI is still running: a
/// process matching its agent id lives below the pane's shell or is the
/// verified root of a direct launch before sign-in. Used by the
/// handoff delivery right before paste and before Enter. Any doubt (unknown
/// pane, no pid, snapshot failure, non-Windows) answers `false`.
///
/// Async + blocking pool: the process snapshot costs tens of ms on Windows and
/// a sync command would run it on the main (UI) thread.
#[tauri::command]
pub async fn terminal_agent_alive(app: AppHandle, id: String) -> bool {
    // Copy what we need and drop the lock before the (slower) OS snapshot.
    let state = app.state::<AppState>();
    let (pid, agent_id, spawn, direct) = {
        let terminals = state.terminals.lock().unwrap();
        let Some(t) = terminals.get(&id) else {
            return false;
        };
        let Some(pid) = t.pid else { return false };
        if !t.agent_root.matches(pid, &t.spawn_id, t.is_hosted()) {
            return false;
        }
        (
            pid,
            t.agent_id.clone(),
            t.spawn_id.clone(),
            !matches!(t.agent_root, crate::agent_process::AgentRoot::Shell),
        )
    };
    let alive =
        tauri::async_runtime::spawn_blocking(move || match crate::agent_process::snapshot() {
            Some(procs) => crate::agent_process::live_agent(
                &procs,
                pid,
                agent_id.as_deref(),
                direct,
                crate::agent_process::command_line,
            ),
            None => false,
        })
        .await
        .unwrap_or(false);
    // A disconnect or same-id respawn during the snapshot invalidates it.
    let terminals = state.terminals.lock().unwrap();
    alive
        && terminals.get(&id).is_some_and(|t| {
            t.spawn_id == spawn && t.pid == Some(pid) && (!direct || t.is_hosted())
        })
}

/// Still the process the renderer asked about, and a Claude Code pane.
fn live_pane_matches(spawn: &str, agent: Option<&str>, asked: &str) -> bool {
    spawn == asked && agent == Some("claude-code")
}

/// Does the pane run under the asked account's profile folder? The default
/// account has none recorded.
fn live_profile_matches(
    pane: Option<&std::path::Path>,
    account: Option<&str>,
    base: &std::path::Path,
) -> bool {
    pane == account.map(|_| base)
}

#[cfg(test)]
mod live_session_tests {
    use super::{live_pane_matches, live_profile_matches};
    use std::path::Path;

    #[test]
    fn only_the_asked_claude_process_counts() {
        assert!(live_pane_matches("s", Some("claude-code"), "s"));
        assert!(!live_pane_matches("new", Some("claude-code"), "s"));
        assert!(!live_pane_matches("s", Some("codex"), "s"));
        assert!(!live_pane_matches("s", None, "s"));
    }

    #[test]
    fn only_the_asked_profile_counts() {
        let (a, b) = (Path::new("/a"), Path::new("/b"));
        assert!(live_profile_matches(Some(a), Some("a"), a));
        assert!(live_profile_matches(None, None, a));
        assert!(!live_profile_matches(Some(b), Some("a"), a));
        assert!(!live_profile_matches(None, Some("a"), a));
        assert!(!live_profile_matches(Some(a), None, a));
    }
}

fn live_claude_pane(
    app: &AppHandle,
    id: &str,
    spawn_id: &str,
) -> Option<(u32, Option<std::path::PathBuf>)> {
    let state = app.state::<AppState>();
    let terminals = state.terminals.lock().ok()?;
    let t = terminals.get(id)?;
    let pid = t.pid?;
    (live_pane_matches(&t.spawn_id, t.agent_id.as_deref(), spawn_id)
        && t.agent_root.matches(pid, &t.spawn_id, t.is_hosted()))
    .then(|| (pid, t.profile_dir.clone()))
}

// The job check also covers Codex before a desktop handoff. Keep the
// separate Claude-only live session proof restricted to Claude.
fn work_root(app: &AppHandle, id: &str, spawn: &str) -> Option<(u32, String)> {
    let state = app.state::<AppState>();
    let terminals = state.terminals.lock().ok()?;
    let t = terminals.get(id)?;
    let pid = t.pid?;
    let agent = t.agent_id.as_deref()?;
    (t.spawn_id == spawn
        && matches!(agent, "claude-code" | "codex")
        && t.agent_root.matches(pid, spawn, t.is_hosted()))
    .then(|| (pid, agent.to_owned()))
}

/// Empty when clear, opaque revision when busy, None on an uncertain
/// snapshot. No lock is held during the process tree walk.
#[tauri::command]
pub async fn terminal_background_work(
    webview: tauri::Webview,
    app: AppHandle,
    id: String,
    spawn_id: String,
) -> Result<Option<String>, String> {
    files_main_only(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let before = work_root(&app, &id, &spawn_id)?;
        #[cfg(windows)]
        let started = crate::task_origins::creation;
        #[cfg(not(windows))]
        let started = |_: u32| None;
        let commands = crate::sessions::live::background_commands(
            &crate::agent_process::snapshot()?,
            before.0,
            &before.1,
            started,
            crate::agent_process::command_line,
        )?;
        #[cfg(windows)]
        let tasks = crate::task_api::active_for_pane(&id, &spawn_id)?;
        #[cfg(not(windows))]
        let tasks = Vec::<String>::new();
        if work_root(&app, &id, &spawn_id)? != before {
            return None;
        }
        if commands.is_empty() && tasks.is_empty() {
            return Some(String::new());
        }
        let mut revision = DefaultHasher::new();
        (spawn_id, commands, tasks).hash(&mut revision);
        Some(format!("{:016x}", revision.finish()))
    })
    .await
    .map_err(|e| e.to_string())
}

/// The conversation the Claude Code in this pane has open, by its own live
/// record (`sessions::live`). For a pane reattached after an app restart,
/// whose launch metadata no longer proves it. `None` on any doubt, also when
/// the pane runs under another profile than `account_id`.
#[tauri::command]
pub async fn terminal_live_session(
    webview: tauri::Webview,
    app: AppHandle,
    id: String,
    spawn_id: String,
    account_id: Option<String>,
) -> Result<Option<String>, String> {
    files_main_only(&webview)?;
    let pane = move |app: &AppHandle| live_claude_pane(app, &id, &spawn_id);
    tauri::async_runtime::spawn_blocking(move || {
        let Some(before) = pane(&app) else {
            return Ok(None);
        };
        let accounts = {
            let _lock = crate::accounts::STORE_LOCK
                .lock()
                .map_err(|e| e.to_string())?;
            crate::accounts::read_unlocked(&app)?
        };
        let account = account_id.as_deref();
        let Ok((base, _)) = crate::sessions::share::transfer_bases(
            &accounts,
            "claude-code",
            account,
            account,
            None,
        ) else {
            return Ok(None);
        };
        // The renderer cannot tell an unknown owner from the default profile.
        if !live_profile_matches(before.1.as_deref(), account, &base) {
            return Ok(None);
        }
        #[cfg(windows)]
        let started = crate::task_origins::creation;
        #[cfg(not(windows))]
        let started = |_: u32| None;
        let found = crate::agent_process::snapshot().and_then(|procs| {
            crate::sessions::live::session(
                &procs,
                before.0,
                &base,
                started,
                crate::agent_process::command_line,
            )
        });
        // A respawn during the lookup invalidates it.
        Ok(found.filter(|_| pane(&app).as_ref() == Some(&before)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Renderer → Rust mirror of a pane's agent display state (`working` /
/// `blocked` / `idle` / `done` / `unknown`), fed by `lib/agent-state-mirror`.
/// Rust cannot derive this itself (the heuristics run over xterm's buffer in
/// the renderer), and the M2 `war_room.wait_peer` / `read_peer` verbs must
/// answer without a renderer round-trip — see `mcp::peer_state`.
#[tauri::command]
pub fn report_agent_state(state: State<'_, AppState>, id: String, display: String) {
    // Only live terminals may be written. A report can race a kill (the
    // store's diff fires after `kill_terminal` already ran `forget`), and
    // accepting it would resurrect a row for a dead pty that nothing will
    // ever clean up again. The two locks are taken SEQUENTIALLY — check
    // `terminals`, drop it, then lock `peer_states` — never nested, per the
    // own-lock rule on `AppState`.
    let live = state.terminals.lock().unwrap().contains_key(&id);
    if !live {
        return;
    }
    let changed =
        state
            .peer_states
            .lock()
            .unwrap()
            .set_state(&id, &display, crate::warroom::now_ms());
    if changed {
        state.peer_wake.notify_waiters();
    }
}

/// Async: the first call probes PATH for shells; keep that off the UI thread.
#[tauri::command]
pub async fn list_available_shells() -> Vec<crate::shell::ShellEntry> {
    tauri::async_runtime::spawn_blocking(crate::shell::list_shells)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub fn windows_build_number() -> Option<u32> {
    crate::shell::windows_build_number()
}

/// Async: walks PATH × PATHEXT per agent and, on first call, spawns `codex`
/// to probe hook support (up to 3 s) — a sync command froze the UI for that.
#[tauri::command]
pub async fn list_available_agents() -> Vec<crate::agents::AgentEntry> {
    tauri::async_runtime::spawn_blocking(crate::agents::list_agents)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn list_agent_sessions(
    app: AppHandle,
    folder: String,
    account_id: Option<String>,
) -> Vec<crate::remote_catalog::picker::DesktopEntry> {
    crate::sessions::list_all(
        folder,
        accounts_blocking(app).await.unwrap_or_default(),
        account_id,
    )
    .await
}

#[tauri::command]
pub async fn list_resume_catalog(
    webview: tauri::Webview,
    folder: String,
    profiles: Vec<crate::remote_catalog::picker::Profile>,
    cursor: Option<String>,
    remote: bool,
) -> Result<crate::remote_catalog::picker::PageResult, String> {
    files_main_only(&webview)?;
    if remote {
        webview
            .state::<AppState>()
            .admin_policy
            .check(crate::policy::Lock::RemoteControl)?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let accounts = crate::accounts::list(webview.app_handle()).ok()?;
        crate::remote_catalog::picker::list(&folder, profiles, cursor.as_deref(), &accounts)
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| "Session catalog unavailable".into())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResumeTransfer {
    account_id: Option<String>,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn verify_resume_session(
    webview: tauri::Webview,
    folder: String,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
    revision: Option<String>,
    history_id: Option<String>,
    transfer: Option<ResumeTransfer>,
    remote: bool,
) -> Result<bool, String> {
    use crate::remote_catalog::picker::{check, Proof};
    files_main_only(&webview)?;
    if remote {
        webview
            .state::<AppState>()
            .admin_policy
            .check(crate::policy::Lock::RemoteControl)?;
    }
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let Ok(accounts) = crate::accounts::list(webview.app_handle()) else {
            return false;
        };
        let proof = match (&revision, &history_id, &transfer) {
            (Some(rev), None, None) => Proof::Revision(rev),
            (None, Some(digest), None) => Proof::Copy(digest),
            (Some(rev), None, Some(to)) if !remote => {
                Proof::Transfer(rev, to.account_id.as_deref())
            }
            _ => return false,
        };
        check(
            &accounts,
            &folder,
            &agent_id,
            &session_id,
            crate::remote::pages::Request {
                account: account_id.as_deref(),
                ..Default::default()
            },
            proof,
            remote,
        )
        .is_some()
    })
    .await
    .unwrap_or(false))
}

#[tauri::command]
pub async fn confirm_session_transfer(
    webview: tauri::Webview,
    ticket: String,
    allowed: bool,
) -> Result<(), String> {
    files_main_only(&webview)?;
    crate::transfer_approval::confirm(&ticket, allowed)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferRequest {
    revision: Option<String>,
    joining: bool,
    expected_pool: Option<crate::account_pools::AccountPool>,
    from_identity: Option<String>,
    to_identity: Option<String>,
    agent_id: String,
    session_id: String,
    from_account_id: Option<String>,
    to_account_id: Option<String>,
    approved: Option<crate::sessions::share::TransferProfiles>,
    cwd: String,
    pool_id: Option<String>,
}

/// Copy one session into another subscription's store so it can be resumed
/// there (a fork; the source stays). `None` is the default profile.
/// `false` when the session has no transcript yet, so nothing was copied.
#[tauri::command]
pub async fn transfer_agent_session(
    ready: Channel<String>,
    webview: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    request: TransferRequest,
) -> Result<bool, String> {
    let TransferRequest {
        revision,
        joining,
        expected_pool,
        from_identity,
        to_identity,
        agent_id,
        session_id,
        from_account_id,
        to_account_id,
        approved,
        cwd,
        pool_id,
    } = request;
    files_main_only(&webview)?;
    if revision.as_deref().is_some_and(|r| r.starts_with("full:")) {
        state
            .admin_policy
            .check(crate::policy::Lock::RemoteControl)?;
    }
    if pool_id.is_some() {
        crate::pool_wrapup::pool_allowed(&state.admin_policy)?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        // Validate before reading the session and again before publication.
        // Keep the store lock through publication only, never while staging.
        let resolve = || -> Result<_, String> {
            let profiles = crate::accounts::read_unlocked(&app)?;
            if let Some(id) = &pool_id {
                let pools = crate::account_pools::list_unlocked(&app, &profiles)?;
                if !pools.pools.iter().any(|p| {
                    Some(p) == expected_pool.as_ref()
                        && p.id == *id
                        && p.provider == agent_id
                        && !pools
                            .blocks
                            .contains_key(to_account_id.as_deref().unwrap_or(""))
                        && p.members.contains(&to_account_id)
                        && (joining || p.members.contains(&from_account_id))
                }) {
                    return Err("The destination is no longer a member of this pool".into());
                }
            }
            let paths = crate::sessions::share::transfer_bases(
                &profiles,
                &agent_id,
                from_account_id.as_deref(),
                to_account_id.as_deref(),
                approved.as_ref(),
            )?;
            let source = crate::account_status::profile_identity(&agent_id, &paths.0);
            let target = crate::account_status::profile_identity(&agent_id, &paths.1);
            if from_identity.as_ref().is_some_and(|id| id != &source)
                || to_identity.as_ref().is_some_and(|id| id != &target)
            {
                return Err("The login changed. Review the selected accounts.".into());
            }
            if pool_id.is_some()
                && crate::account_status::credential_status(&agent_id, &paths.1).state
                    != crate::account_status::LoginState::Connected
            {
                return Err("The destination login is no longer available.".into());
            }
            Ok((paths.0, paths.1, source, target))
        };
        let bases = {
            let _lock = crate::accounts::STORE_LOCK
                .lock()
                .map_err(|e| e.to_string())?;
            resolve()?
        };
        crate::sessions::share::transfer(&agent_id, &session_id, &bases.0, &bases.1, &cwd, || {
            // Revalidate the exact source after staging. Native transfer
            // checks its staged bytes against that source again at publish.
            if let Some(revision) = &revision {
                let profiles = crate::accounts::list(&app)?;
                let proof = crate::remote_catalog::picker::Proof::Revision(revision);
                let request = crate::remote::pages::Request {
                    account: from_account_id.as_deref(),
                    ..Default::default()
                };
                crate::remote_catalog::picker::check(
                    &profiles,
                    &cwd,
                    &agent_id,
                    &session_id,
                    request,
                    proof,
                    revision.starts_with("full:"),
                )
                .ok_or("The conversation changed while preparing the transfer")?;
            }
            // Do not hold the account store lock while waiting for the UI.
            crate::transfer_approval::request(|ticket| ready.send(ticket).is_ok())?;
            let lock = crate::accounts::STORE_LOCK
                .lock()
                .map_err(|e| e.to_string())?;
            if resolve()? != bases {
                return Err("Account profile changed".into());
            }
            Ok(lock)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn matches_claude_recipient(
    webview: tauri::Webview,
    app: AppHandle,
    account_id: Option<String>,
    expected: String,
    target: String,
) -> Result<bool, String> {
    files_main_only(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        let dir = account_config_dir(&app, "claude-code", account_id.as_deref())?;
        let path = if account_id.is_some() {
            dir.join(".claude.json")
        } else {
            let cfg = std::env::var("CLAUDE_CONFIG_DIR").ok();
            let Some(home) = crate::sessions::home_dir() else {
                return Ok(false);
            };
            crate::mcp::config::resolve_global_config_path(&home, cfg.as_deref())
        };
        Ok(crate::sessions::share::matches_recipient(
            &path, &dir, &expected, &target,
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn get_session_share() -> crate::sessions::share::ShareSettings {
    crate::sessions::share::load()
}

/// Switch "share sessions between all subscriptions". Moves folders, so it
/// runs off the UI thread; errors name each profile that could not follow.
#[tauri::command]
pub async fn set_session_share(
    app: AppHandle,
    settings: crate::sessions::share::ShareSettings,
) -> Result<crate::sessions::share::ShareSettings, String> {
    let accounts = accounts_blocking(app).await?;
    tauri::async_runtime::spawn_blocking(move || crate::sessions::share::apply(&accounts, settings))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn remote_session_titles(
    webview: tauri::Webview,
    targets: Vec<crate::remote_titles::Target>,
) -> Result<Vec<Option<String>>, String> {
    files_main_only(&webview)?;
    crate::remote_titles::query(webview, targets).await
}

#[tauri::command]
pub async fn remote_secret(
    webview: tauri::Webview,
    save: Option<String>,
) -> Result<String, String> {
    files_main_only(&webview)?;
    crate::remote::secret(webview, save).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn remote_catalog(
    webview: tauri::Webview,
    folder: String,
    agent_id: String,
    account_id: Option<String>,
    session_id: Option<String>,
    before: Option<String>,
    detail: Option<String>,
    revision: Option<String>,
) -> Result<crate::remote_catalog::Response, String> {
    files_main_only(&webview)?;
    crate::remote_catalog::query(
        webview, folder, agent_id, account_id, session_id, before, detail, revision,
    )
    .await
}

#[tauri::command]
pub async fn remote_tool_detail(
    webview: tauri::Webview,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
    detail: String,
) -> Result<crate::remote::pages::ToolDetail, String> {
    files_main_only(&webview)?;
    crate::remote::remote_tool_detail(webview, agent_id, session_id, account_id, detail).await
}

#[tauri::command]
pub async fn remote_agent_tree(
    webview: tauri::Webview,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
    branch: Option<String>,
    before: Option<String>,
) -> Result<crate::remote::agents::Tree, String> {
    files_main_only(&webview)?;
    crate::remote::agents::load(webview, agent_id, session_id, account_id, branch, before).await
}

#[tauri::command]
pub async fn remote_thread_update(
    webview: tauri::Webview,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
    previous: Option<String>,
    before: Option<String>,
) -> Result<crate::remote::Update, String> {
    files_main_only(&webview)?;
    crate::remote::remote_thread_update(webview, agent_id, session_id, account_id, previous, before)
        .await
}

/// Local rollout events for an active Codex pane. No network request.
#[tauri::command]
pub async fn remote_codex_usage(
    webview: tauri::Webview,
    session_id: String,
    account_id: Option<String>,
    previous: Option<String>,
) -> Result<Option<crate::remote::model::BoundSample>, String> {
    files_main_only(&webview)?;
    crate::remote::model::usage(webview, session_id, account_id, previous).await
}

/// Current model and effort of a live conversation, from its own transcript.
#[tauri::command]
pub async fn remote_model(
    webview: tauri::Webview,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
    previous: Option<String>,
    watched: Option<bool>,
) -> Result<Option<crate::remote::model::Header>, String> {
    files_main_only(&webview)?;
    crate::remote::model::query(
        webview,
        agent_id,
        session_id,
        account_id,
        previous,
        watched.unwrap_or(false),
    )
    .await
}

/// Commands, skills and models the installed CLI reports for this pane's
/// folder and account. Starts the CLI without a prompt (`remote_commands`).
#[tauri::command]
pub async fn remote_commands(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    terminal_id: String,
    spawn_id: String,
    expected_cwd: String,
    agent_id: String,
    account_id: Option<String>,
) -> Result<Option<crate::remote_commands::Catalog>, String> {
    files_main_only(&webview)?;
    let app = webview.app_handle().clone();
    let cwd = remote_project(&state, &terminal_id, &spawn_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        checked_project(&cwd, &expected_cwd)?;
        let account = account_id
            .map(|id| crate::accounts::resolve(&app, &id, Some(&agent_id)))
            .transpose()?;
        Ok(crate::remote_commands::query(
            &agent_id,
            &cwd,
            account.as_ref(),
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Read-only conversation of one agent session (SWA-25). Fail-open: a missing
/// or unreadable file is `found: false`, never an error.
#[tauri::command]
pub async fn read_agent_thread(
    app: AppHandle,
    agent_id: String,
    session_id: String,
    account_id: Option<String>,
) -> crate::sessions::thread::Thread {
    crate::sessions::read_thread(
        agent_id,
        session_id,
        accounts_blocking(app).await.unwrap_or_default(),
        account_id,
    )
    .await
}

#[tauri::command]
pub async fn inspect_saved_workspace(
    app: AppHandle,
    webview: tauri::Webview,
    cwd: String,
    panes: Vec<crate::sessions::SavedPane>,
) -> Result<crate::sessions::SavedInspection, String> {
    files_main_only(&webview)?;
    // A broken/unreadable account store is not evidence of deleted accounts.
    // Refuse restoration instead of clearing valid profile/session references.
    crate::sessions::inspect_saved(cwd, panes, accounts_blocking(app).await?).await
}

/// `accounts::list` does file IO under a std mutex; run it on the blocking
/// pool instead of an async worker.
async fn accounts_blocking(app: AppHandle) -> Result<Vec<crate::accounts::AgentAccount>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::accounts::list(&app))
        .await
        .map_err(|e| e.to_string())?
}

/// Last outcome of each agent integration (hooks, MCP entry, status line).
/// Never probes or writes; `setup_recheck` does.
#[tauri::command]
pub fn setup_status() -> crate::setup::SetupStatus {
    crate::setup::status()
}

/// Re-run the integration checks (Welcome mount, Settings → Setup): a CLI
/// installed while the app runs gets its entries without a restart. Blocking
/// worker: the first Codex check runs `codex --help` (up to 3 s).
#[tauri::command]
pub async fn setup_recheck(app: AppHandle) -> Result<crate::setup::SetupStatus, String> {
    tauri::async_runtime::spawn_blocking(move || crate::setup::recheck(&app))
        .await
        .map_err(|_| "Setup check interrupted".to_string())
}

/// Install or remove Claude Code's `statusLine` entry. Driven from the renderer
/// (on boot and on toggle) rather than from Rust's `setup`, because the
/// preference lives in localStorage and only the renderer can read it. That
/// ordering is fine: the status line only matters once a Claude pane exists,
/// which is strictly after the renderer has mounted.
#[tauri::command]
pub async fn set_claude_statusline(app: AppHandle, enabled: bool) -> Result<(), String> {
    crate::accounts::STATUSLINE_ENABLED.store(enabled, std::sync::atomic::Ordering::Relaxed);
    tauri::async_runtime::spawn_blocking(move || {
        // Blocking tasks may start out of order when the preference is toggled
        // quickly. Each serialized update applies the latest requested value.
        static STATUSLINE_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = STATUSLINE_WRITE
            .lock()
            .map_err(|_| "Status line configuration update interrupted")?;
        let enabled =
            crate::accounts::STATUSLINE_ENABLED.load(std::sync::atomic::Ordering::Relaxed);
        // Without Claude Code there is no default profile to configure
        // (SWA-83); `setup::ensure_claude` applies the preference once the
        // CLI turns up. A custom status line in the default profile is the
        // user's and stays; it must not stop the profiles below from
        // following the switch.
        let default = if crate::setup::status_line_requested(&app) {
            // `settings.json` also holds the hooks `setup::ensure_claude`
            // writes; the shared config lock keeps either from losing the other.
            // Without Git Bash the command would fail on every render; it is
            // removed instead and the status says why (SWA-83).
            let bash = crate::setup::git_bash_ok(&app);
            let result = {
                let _lock = crate::accounts::CONFIG_WRITE
                    .lock()
                    .map_err(|_| "Status line configuration update interrupted")?;
                crate::statusline::install::apply(&app, enabled && bash)
            };
            crate::setup::record_status_line(&app, enabled, bash, &result);
            crate::statusline::install::tolerate_foreign(result)
        } else {
            Ok(())
        };
        // One broken profile must not leave the others on the old setting:
        // enroll all, then report the first failure.
        let mut first_err = default.err();
        for account in crate::accounts::list(&app)? {
            if account.agent_id == "claude-code" {
                if let Err(e) = crate::accounts::enroll(&account) {
                    eprintln!(
                        "statusline: cannot update account profile {}: {e}",
                        account.id
                    );
                    first_err.get_or_insert(e);
                }
            }
        }
        first_err.map_or(Ok(()), Err)
    })
    .await
    .map_err(|_| "Status line configuration update interrupted")?
}

#[tauri::command]
pub async fn git_list_worktrees(
    app: AppHandle,
    cwd: String,
) -> Result<Vec<crate::git::WorktreeInfo>, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| format!("no home dir: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::git::list_worktrees(std::path::Path::new(&cwd), &home)
    })
    .await
    .map_err(|e| format!("git task failed: {e}"))?
}

#[tauri::command]
pub async fn git_get_changed_files(
    worktree_path: String,
) -> Result<Vec<crate::git::ChangedFile>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::git::get_changed_files(std::path::Path::new(&worktree_path))
    })
    .await
    .map_err(|e| format!("git task failed: {e}"))?
}

#[tauri::command]
pub async fn git_get_file_diff(worktree_path: String, file: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::git::get_file_diff(std::path::Path::new(&worktree_path), &file)
    })
    .await
    .map_err(|e| format!("git task failed: {e}"))?
}

#[tauri::command]
pub async fn git_get_commit_info(worktree_path: String) -> Result<crate::git::CommitInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::git::get_commit_info(std::path::Path::new(&worktree_path))
    })
    .await
    .map_err(|e| format!("git task failed: {e}"))?
}

#[tauri::command]
pub async fn git_branch_unmerged_count(repo_root: String, branch: String) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::git::branch_unmerged_count(std::path::Path::new(&repo_root), &branch)
    })
    .await
    .map_err(|e| format!("git task failed: {e}"))?
}

#[tauri::command]
pub async fn git_merge_readiness(
    repo_root: String,
    branch: String,
) -> Result<crate::git::MergeReadiness, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::git::merge_readiness(std::path::Path::new(&repo_root), &branch)
    })
    .await
    .map_err(|e| format!("git task failed: {e}"))?
}

#[tauri::command]
pub async fn git_create_worktree(
    repo_root: String,
    branch: String,
) -> Result<crate::git::CreatedWorktree, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::git::create_worktree(std::path::Path::new(&repo_root), &branch)
    })
    .await
    .map_err(|e| format!("git task failed: {e}"))?
}

#[tauri::command]
pub async fn git_clear_worktree(
    repo_root: String,
    worktree_path: String,
    branch: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::git::clear_worktree(
            std::path::Path::new(&repo_root),
            std::path::Path::new(&worktree_path),
            &branch,
        )
    })
    .await
    .map_err(|e| format!("git task failed: {e}"))?
}

/// Ensure a directory is a git repository with at least one commit.
/// Frontend calls this during workspace creation when isolate=true and the
/// folder is not yet a git repo. `home` is resolved here (like git_list_worktrees)
/// so the backend can ignore a repo that merely contains the folder.
#[tauri::command]
pub async fn ensure_repo_with_commit(app: AppHandle, path: String) -> Result<(), String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| format!("no home dir: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::git::ensure_repo_with_commit(std::path::Path::new(&path), &home)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Resolve a path candidate the renderer found in terminal output. Returns the
/// canonical path as a string, or `None` when it does not name an existing file
/// — in which case the renderer does not draw a link.
///
/// Async: `canonicalize` can take long on network drives / under AV hooks, and
/// it runs per link candidate the renderer finds.
#[tauri::command]
pub async fn resolve_path_link(
    app: AppHandle,
    terminal_id: String,
    cwd: String,
    candidate: String,
) -> Option<String> {
    let start = pane_start_folder(&app, &terminal_id);
    tauri::async_runtime::spawn_blocking(move || {
        crate::links::resolve_candidate(&start, std::path::Path::new(&cwd), &candidate)
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .ok()
    .flatten()
}

/// Folder counterpart of [`resolve_path_link`]: canonical path of an existing
/// directory, or `None`.
#[tauri::command]
pub async fn resolve_dir_link(
    app: AppHandle,
    terminal_id: String,
    cwd: String,
    candidate: String,
) -> Option<String> {
    let start = pane_start_folder(&app, &terminal_id);
    tauri::async_runtime::spawn_blocking(move || {
        crate::links::resolve_dir_candidate(&start, std::path::Path::new(&cwd), &candidate)
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .ok()
    .flatten()
}

/// Folder the backend started this pane in: what decides which network share
/// its links may reach (`pane_paths`). Empty for an unknown pane, which then
/// reaches none.
fn pane_start_folder(app: &AppHandle, terminal_id: &str) -> std::path::PathBuf {
    app.state::<AppState>()
        .terminals
        .lock()
        .ok()
        .and_then(|map| map.get(terminal_id).map(|t| t.cwd.clone()))
        .unwrap_or_default()
}

/// Whether a folder a pane reported (OSC 7) may become its live cwd. The
/// renderer asks only for folders that are not plainly local.
#[tauri::command]
pub async fn reported_cwd_allowed(app: AppHandle, terminal_id: String, dir: String) -> bool {
    let start = pane_start_folder(&app, &terminal_id);
    tauri::async_runtime::spawn_blocking(move || crate::pane_paths::permitted(&start, &dir))
        .await
        .unwrap_or(false)
}

/// One level of subfolders for the in-app folder picker; `""` lists drive
/// roots. Async so a slow network drive never stalls the main thread.
#[tauri::command]
pub async fn list_folders(path: String) -> Result<crate::folder_list::FolderListing, String> {
    crate::folder_list::list_folders_blocking(path).await
}

/// First of `candidates` (an allowlisted editor id) found on PATH. The renderer
/// asks once and caches; `None` means fall back to revealing in the file manager.
/// Async (SWA-85): stats PATH × PATHEXT for every candidate, off the UI thread.
#[tauri::command]
pub async fn find_available_editor(candidates: Vec<String>) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || find_available_editor_blocking(candidates))
        .await
        .ok()
        .flatten()
}

fn find_available_editor_blocking(candidates: Vec<String>) -> Option<String> {
    let allowed: Vec<String> = candidates
        .into_iter()
        .filter(|c| crate::links::is_allowed_editor(c))
        .collect();
    let path_var = std::env::var("PATH").unwrap_or_default();
    crate::links::find_editor(&path_var, &allowed)
}

/// Launch an editor by argv. Never goes through a shell, so nothing in `args`
/// can be reinterpreted as shell syntax, and `bin` is re-checked against the
/// allowlist because the renderer is not a trust boundary.
/// Async (SWA-85): CreateProcess can take seconds under load and must not
/// stall the UI thread.
#[tauri::command]
pub async fn open_in_editor(
    app: AppHandle,
    terminal_id: String,
    bin: String,
    args: Vec<String>,
) -> Result<(), String> {
    let start = pane_start_folder(&app, &terminal_id);
    tauri::async_runtime::spawn_blocking(move || {
        if !args.iter().all(|a| crate::pane_paths::permitted(&start, a)) {
            return Err("network path not allowed for this pane".into());
        }
        open_in_editor_blocking(bin, args)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn open_in_editor_blocking(bin: String, args: Vec<String>) -> Result<(), String> {
    if !crate::links::is_allowed_editor(&bin) {
        return Err(format!("editor not allowed: {bin}"));
    }
    // Filtered like a pane: an editor is a GUI app, but its extensions and
    // integrated terminals inherit what we pass, and nothing it needs lives
    // only in the app's secrets (users allow-list what an editor needs).
    crate::terminal_env::command(&bin)
        .args(&args)
        .spawn()
        .map(|mut child| {
            // Reap it off-thread: an un-waited child stays a zombie on Unix.
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        })
        .map_err(|e| e.to_string())
}

/// Show the file in the OS file manager. Used when no allowlisted editor is on
/// PATH. Reveal-only: the file is selected, never opened, so this can't execute
/// anything.
/// Async like `open_in_editor` (spawns explorer.exe). `terminal_id` is set when
/// the path came from a pane, whose network rule then applies; without it the
/// path is the app's own (an account's folder in Settings).
#[tauri::command]
pub async fn reveal_in_file_manager(
    app: AppHandle,
    path: String,
    terminal_id: Option<String>,
) -> Result<(), String> {
    let start = terminal_id.map(|id| pane_start_folder(&app, &id));
    tauri::async_runtime::spawn_blocking(move || {
        if start.is_some_and(|s| !crate::pane_paths::permitted(&s, &path)) {
            return Err("network path not allowed for this pane".into());
        }
        crate::links::reveal_in_file_manager(&path)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Frontend drags a pane into one room's drop zone. Metadata is a frontend
/// snapshot: the leaf's explicit agentId and the registry's live cwd — the
/// Rust terminal map deliberately stores neither. Joining room X while
/// already a member of room Y moves it: `WarRooms::join` leaves Y first.
#[tauri::command]
pub fn war_room_join(
    app: AppHandle,
    state: State<'_, AppState>,
    room_id: String,
    terminal_id: String,
    agent_id: Option<String>,
    cwd: String,
    display_name: String,
) -> Result<(), String> {
    state.admin_policy.check(crate::policy::Lock::WarRoom)?;
    let joined_id = terminal_id.clone();
    // TOCTOU: this liveness check and the `war_rooms.join` insert below take
    // two separate mutexes with no lock held across both, so a pane that dies
    // in the gap between them still gets inserted as a member. Accepted: it's
    // recoverable via the chip's ✕ / leave, and the alternative (a single
    // lock spanning both maps) isn't worth the coupling for a rare, low-cost
    // race — leaves a ghost member, not a stuck or corrupted state.
    if !state.terminals.lock().unwrap().contains_key(&terminal_id) {
        return Err(format!("terminal \"{terminal_id}\" is not live"));
    }
    // Without the MCP server the room's tools are unreachable — joining would
    // look successful while nothing works. Fail loudly instead (spec §failure
    // modes); the renderer logs it and the pane simply doesn't join.
    if state.mcp_url.get().is_none() {
        return Err("MCP server failed to start this run — War Room is unavailable".into());
    }
    let outcome = join_war_room(&state, &room_id, terminal_id, agent_id, cwd, display_name)?;
    // Old room's Leave first, then the Join — the renderer's queue cleanup
    // must run before the new membership appears.
    if let Some((old_room, ev)) = outcome.left {
        let _ = app.emit("warroom:event", &crate::warroom::scoped(&old_room, ev));
    }
    let _ = app.emit(
        "warroom:event",
        &crate::warroom::scoped(&room_id, outcome.joined),
    );
    // The agent's MCP client usually connected long before the drag — then the
    // pane is ready the moment it joins, no first tool call needed.
    if state.mcp_clients.lock().unwrap().has_seen(&joined_id) {
        connect_war_room_member(&app, &joined_id);
    }
    Ok(())
}

// Membership mutations wake every `wait_peer` sleeper (`peer_wake`, see
// mcp/tools/peers.rs): a peer that leaves, moves or loses its room must be
// reported as gone at once, not after the stall/deadline timer. The
// `war_rooms` lock is released before the wake. The pty death paths
// (`kill_terminal`, `read_loop`) wake on their own.
pub(crate) fn join_war_room(
    state: &AppState,
    room_id: &str,
    terminal_id: String,
    agent_id: Option<String>,
    cwd: String,
    display_name: String,
) -> Result<crate::warroom::JoinOutcome, String> {
    let outcome = state.war_rooms.lock().unwrap().join(
        room_id,
        terminal_id,
        agent_id,
        cwd,
        display_name,
        crate::warroom::now_ms(),
    )?;
    state.peer_wake.notify_waiters();
    Ok(outcome)
}

pub(crate) fn leave_war_rooms(
    state: &AppState,
    terminal_id: &str,
) -> Option<(String, crate::warroom::WarRoomEvent)> {
    let left = state
        .war_rooms
        .lock()
        .unwrap()
        .leave_everywhere(terminal_id, crate::warroom::now_ms());
    if left.is_some() {
        state.peer_wake.notify_waiters();
    }
    left
}

pub(crate) fn delete_war_room(
    state: &AppState,
    room_id: &str,
) -> Result<
    (
        Vec<crate::warroom::WarRoomEvent>,
        Vec<crate::warroom::RoomMeta>,
    ),
    String,
> {
    let (leaves, rooms) = {
        let mut reg = state.war_rooms.lock().unwrap();
        let leaves = reg.delete(room_id, crate::warroom::now_ms())?;
        (leaves, reg.rooms_meta())
    };
    if !leaves.is_empty() {
        state.peer_wake.notify_waiters();
    }
    Ok((leaves, rooms))
}

#[cfg(test)]
mod war_room_wake_tests {
    use super::*;
    use std::time::Duration;

    // True when a waiter that started listening before `f` is woken by it.
    async fn wakes(state: &AppState, f: impl FnOnce(&AppState)) -> bool {
        let mut n = std::pin::pin!(state.peer_wake.notified());
        n.as_mut().enable();
        f(state);
        tokio::time::timeout(Duration::from_millis(50), n)
            .await
            .is_ok()
    }

    fn room(state: &AppState) -> String {
        state.war_rooms.lock().unwrap().rooms_meta()[0]
            .room_id
            .clone()
    }

    fn join(state: &AppState, room: &str, id: &str) {
        join_war_room(
            state,
            room,
            id.into(),
            Some("claude-code".into()),
            "C:/".into(),
            id.into(),
        )
        .unwrap();
    }

    #[tokio::test]
    async fn join_wakes_waiters() {
        let s = AppState::default();
        let r = room(&s);
        assert!(wakes(&s, |s| join(s, &r, "t1")).await);
    }

    #[tokio::test]
    async fn move_between_rooms_wakes_waiters() {
        let s = AppState::default();
        let r1 = room(&s);
        let r2 = s
            .war_rooms
            .lock()
            .unwrap()
            .create("Second")
            .unwrap()
            .room_id;
        join(&s, &r1, "t1");
        assert!(wakes(&s, |s| join(s, &r2, "t1")).await);
    }

    #[tokio::test]
    async fn leave_wakes_waiters_only_when_a_member_left() {
        let s = AppState::default();
        let r = room(&s);
        join(&s, &r, "t1");
        assert!(wakes(&s, |s| assert!(leave_war_rooms(s, "t1").is_some())).await);
        assert!(!wakes(&s, |s| assert!(leave_war_rooms(s, "t1").is_none())).await);
    }

    #[tokio::test]
    async fn delete_with_members_wakes_waiters() {
        let s = AppState::default();
        let r2 = s
            .war_rooms
            .lock()
            .unwrap()
            .create("Second")
            .unwrap()
            .room_id;
        join(&s, &r2, "t1");
        assert!(
            wakes(&s, |s| assert_eq!(
                delete_war_room(s, &r2).unwrap().0.len(),
                1
            ))
            .await
        );
    }
}

/// Flip a room member to connected and emit the transcript event on the
/// false→true edge. No-op for non-members and already-connected members.
/// Lock order: `war_rooms` alone, released before emitting.
pub(crate) fn connect_war_room_member(app: &AppHandle, terminal_id: &str) {
    let scoped = {
        let state = app.state::<AppState>();
        let mut rooms = state.war_rooms.lock().unwrap();
        rooms.find_room_of(terminal_id).and_then(|entry| {
            let id = entry.id.clone();
            entry
                .room
                .mark_connected(terminal_id, crate::warroom::now_ms())
                .map(|ev| crate::warroom::scoped(&id, ev))
        })
    };
    if let Some(ev) = scoped {
        let _ = app.emit("warroom:event", &ev);
    }
}

/// Full rooms snapshot for renderer hydration (boot / dev reload).
#[tauri::command]
pub fn war_room_rooms(state: State<'_, AppState>) -> Vec<crate::warroom::RoomInfo> {
    state.war_rooms.lock().unwrap().rooms_info()
}

#[tauri::command]
pub fn war_room_leave(app: AppHandle, state: State<'_, AppState>, terminal_id: String) {
    let left = leave_war_rooms(&state, &terminal_id);
    if let Some((room_id, event)) = left {
        let _ = app.emit("warroom:event", &crate::warroom::scoped(&room_id, event));
    }
}

#[tauri::command]
pub fn war_room_create(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
) -> Result<crate::warroom::RoomMeta, String> {
    let (meta, rooms) = {
        let mut reg = state.war_rooms.lock().unwrap();
        let meta = reg.create(&name)?;
        (meta, reg.rooms_meta())
    };
    let _ = app.emit("warroom:rooms", &rooms);
    Ok(meta)
}

#[tauri::command]
pub fn war_room_rename(
    app: AppHandle,
    state: State<'_, AppState>,
    room_id: String,
    name: String,
) -> Result<(), String> {
    let rooms = {
        let mut reg = state.war_rooms.lock().unwrap();
        reg.rename(&room_id, &name)?;
        reg.rooms_meta()
    };
    let _ = app.emit("warroom:rooms", &rooms);
    Ok(())
}

#[tauri::command]
pub fn war_room_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    room_id: String,
) -> Result<(), String> {
    let (leaves, rooms) = delete_war_room(&state, &room_id)?;
    // Leaves first (queue/held cleanup per member), snapshot last (tab strip).
    for ev in leaves {
        let _ = app.emit("warroom:event", &crate::warroom::scoped(&room_id, ev));
    }
    let _ = app.emit("warroom:rooms", &rooms);
    Ok(())
}

/// The user speaking as the Moderator of ONE room, from that room's composer.
/// Same lock-then-emit discipline; error strings surface inline in the composer.
#[tauri::command]
pub fn war_room_moderator_send(
    app: AppHandle,
    state: State<'_, AppState>,
    room_id: String,
    to: Option<String>,
    content: String,
    mode: Option<String>,
) -> Result<usize, String> {
    state.admin_policy.check(crate::policy::Lock::WarRoom)?;
    let mode = crate::warroom::MessageMode::parse(mode.as_deref())?;
    let (event, deliveries) = {
        let mut reg = state.war_rooms.lock().unwrap();
        let entry = reg
            .get(&room_id)
            .ok_or_else(|| format!("no such room \"{room_id}\""))?;
        let out = entry.room.send(
            crate::warroom::MODERATOR_ID,
            to.as_deref(),
            &content,
            mode,
            crate::warroom::now_ms(),
        )?;
        (out.event, out.deliveries)
    };
    let delivered = deliveries.len();
    let _ = app.emit("warroom:event", &crate::warroom::scoped(&room_id, event));
    for d in deliveries {
        let _ = app.emit("warroom:deliver", &d);
    }
    Ok(delivered)
}

/// Save a clipboard screenshot to a temp PNG and return its path (`None` when
/// the clipboard holds no image). Off the main thread: encoding a 4K capture
/// to PNG takes long enough to stall the UI.
#[tauri::command]
pub async fn save_clipboard_image() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(crate::paste_image::save_clipboard_image)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_agent_accounts(
    webview: tauri::Webview,
    app: AppHandle,
) -> Result<Vec<crate::accounts::ListedAccount>, String> {
    files_main_only(&webview)?;
    tauri::async_runtime::spawn_blocking(move || crate::accounts::listed(&app))
        .await
        .map_err(|_| "Account profile listing interrupted")?
}
#[tauri::command]
pub async fn save_agent_account(
    webview: tauri::Webview,
    app: AppHandle,
    account: crate::accounts::AccountInput,
) -> Result<crate::accounts::AgentAccount, String> {
    files_main_only(&webview)?;
    tauri::async_runtime::spawn_blocking(move || crate::accounts::save(&app, account))
        .await
        .map_err(|_| "Account profile save interrupted")?
}
#[tauri::command]
pub async fn get_default_account_names(
    webview: tauri::Webview,
    app: AppHandle,
) -> Result<crate::accounts::DefaultNames, String> {
    files_main_only(&webview)?;
    tauri::async_runtime::spawn_blocking(move || crate::accounts::default_names(&app))
        .await
        .map_err(|_| "Default account names read interrupted")?
}
#[tauri::command]
pub async fn set_default_account_name(
    webview: tauri::Webview,
    app: AppHandle,
    agent_id: String,
    name: String,
) -> Result<crate::accounts::DefaultNames, String> {
    files_main_only(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::accounts::set_default_name(&app, &agent_id, &name)
    })
    .await
    .map_err(|_| "Default account rename interrupted")?
}
#[tauri::command]
pub async fn delete_agent_account(
    state: State<'_, AppState>,
    webview: tauri::Webview,
    app: AppHandle,
    id: String,
) -> Result<(), String> {
    files_main_only(&webview)?;
    let locked = state
        .admin_policy
        .is_locked(crate::policy::Lock::AccountPool);
    tauri::async_runtime::spawn_blocking(move || crate::accounts::delete(&app, &id, locked))
        .await
        .map_err(|_| "Account profile deletion interrupted")?
}

/// Account pools (SWA-112): ordered Claude profiles plus per-account blocks.
/// Same file lock as the profiles, off the UI thread.
#[tauri::command]
pub async fn list_account_pools(
    webview: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<crate::account_pools::PoolStore, String> {
    files_main_only(&webview)?;
    // SWA-116: a locked build lists no pools (empty, not an error, so the
    // boot read and Settings simply show none).
    let locked = state
        .admin_policy
        .is_locked(crate::policy::Lock::AccountPool);
    if locked {
        return Ok(Default::default());
    }
    let store = tauri::async_runtime::spawn_blocking(move || crate::account_pools::list(&app))
        .await
        .map_err(|_| "Account pool listing interrupted")??;
    Ok(crate::account_pools::visible(store, locked))
}
#[tauri::command]
pub async fn save_account_pool(
    expected: Option<crate::account_pools::AccountPool>,
    webview: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    pool: crate::account_pools::PoolInput,
) -> Result<crate::account_pools::AccountPool, String> {
    files_main_only(&webview)?;
    state.admin_policy.check(crate::policy::Lock::AccountPool)?;
    tauri::async_runtime::spawn_blocking(move || crate::account_pools::save(&app, pool, expected))
        .await
        .map_err(|_| "Account pool save interrupted")?
}
#[tauri::command]
pub async fn delete_account_pool(
    expected: crate::account_pools::AccountPool,
    webview: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    files_main_only(&webview)?;
    state.admin_policy.check(crate::policy::Lock::AccountPool)?;
    tauri::async_runtime::spawn_blocking(move || crate::account_pools::delete(&app, &id, expected))
        .await
        .map_err(|_| "Account pool deletion interrupted")?
}
/// `accountId` absent = the default profile; `until` absent clears the block.
#[tauri::command]
pub async fn set_account_block(
    webview: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: Option<String>,
    until: Option<u64>,
    expected_identity: Option<String>,
) -> Result<(), String> {
    files_main_only(&webview)?;
    state.admin_policy.check(crate::policy::Lock::AccountPool)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::account_pools::set_block(
            &app,
            account_id.as_deref(),
            until,
            expected_identity.as_deref(),
        )
    })
    .await
    .map_err(|_| "Account block update interrupted")?
}

/// SWA-113: whether `terminal_id` is a live Claude Code pane of generation
/// `spawn_id`. The `terminals` lock is released before the caller locks
/// `wrap_up` (never both at once).
fn live_claude_generation(state: &AppState, terminal_id: &str, spawn_id: &str) -> bool {
    state
        .terminals
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(terminal_id)
        .is_some_and(|t| t.spawn_id == spawn_id && t.agent_id.as_deref() == Some("claude-code"))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArmRequest {
    terminal_id: String,
    spawn_id: String,
    session_id: String,
    cycle_key: String,
    pool: crate::account_pools::AccountPool,
    source: Option<String>,
}

/// SWA-113: arms the pane's wrap-up notice. Rust builds the handoff folder
/// (`<local data>/handoffs/<session>`) itself — the renderer never sends a
/// path — and runs the 14-day cleanup first (armed sessions are kept).
#[tauri::command]
pub async fn pool_wrapup_arm(
    webview: tauri::Webview,
    app: AppHandle,
    request: ArmRequest,
) -> Result<crate::pool_wrapup::ArmResult, String> {
    let ArmRequest {
        terminal_id,
        spawn_id,
        session_id,
        cycle_key,
        pool,
        source,
    } = request;
    files_main_only(&webview)?;
    let state = app.state::<AppState>();
    crate::pool_wrapup::pool_allowed(&state.admin_policy)?;
    if !crate::sessions::is_uuid(&session_id) {
        return Err("invalid session id".into());
    }
    if !crate::pool_wrapup::valid_cycle_key(&cycle_key) {
        return Err("invalid cycle key".into());
    }
    if !live_claude_generation(&state, &terminal_id, &spawn_id) {
        return Err("the pane no longer runs that Claude Code session".into());
    }
    let root = crate::pool_wrapup::handoffs_root(&app)?;
    // SWA-119: registered until the slot is armed (or the call fails), so a
    // concurrent arm's cleanup keeps this session's folder.
    let _preparing = crate::pool_wrapup::PrepareGuard::new(&session_id);
    let token = state
        .wrap_up
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .begin_arm(&terminal_id);
    let session = session_id.clone();
    let worker_app = app.clone();
    let dir = tauri::async_runtime::spawn_blocking(move || {
        let _fs = crate::pool_wrapup::folder_lock();
        // Order matters: in-flight first, armed second. A session leaves the
        // in-flight set only after it is armed, so it is in one of them.
        let mut keep = crate::pool_wrapup::preparing().snapshot();
        keep.extend(
            worker_app
                .state::<AppState>()
                .wrap_up
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .armed_sessions(),
        );
        crate::pool_wrapup::cleanup(&root, &keep, std::time::SystemTime::now());
        crate::pool_wrapup::prepare_dir(&root, &session)
    })
    .await
    .map_err(|_| "Handoff folder setup interrupted")??;
    let dir = crate::files::path::display(&dir);
    // Same check as the hook CLI before it prints: never arm a slot whose
    // hook delivery would be dropped there.
    crate::pool_wrapup::deliverable_dir(&dir, &session_id)?;
    // The pane may have respawned while the folder was prepared: a slot for
    // a dead generation could never be taken, so refuse instead.
    if !live_claude_generation(&state, &terminal_id, &spawn_id) {
        return Err("the pane no longer runs that Claude Code session".into());
    }
    state
        .wrap_up
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .finish_arm(
            &terminal_id,
            token,
            crate::pool_wrapup::Slot {
                pool,
                source,
                spawn_id,
                session_id,
                cycle_key,
                dir: dir.clone(),
            },
        )?;
    Ok(crate::pool_wrapup::ArmResult { handoff_dir: dir })
}

/// SWA-113: the prompt path takes the armed notice (full text, built in
/// Rust). `None` = the hook already delivered it, or the slot is gone: the
/// renderer then writes nothing.
#[tauri::command]
pub async fn pool_wrapup_claim(
    webview: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    terminal_id: String,
    spawn_id: String,
    session_id: String,
    cycle_key: String,
) -> Result<Option<String>, String> {
    files_main_only(&webview)?;
    crate::pool_wrapup::pool_allowed(&state.admin_policy)?;
    if !live_claude_generation(&state, &terminal_id, &spawn_id) {
        return Ok(None);
    }
    let slot = state
        .wrap_up
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .claim(&terminal_id, &spawn_id, &session_id, &cycle_key);
    Ok(slot
        .filter(|s| s.current(&app))
        .map(|s| crate::pool_wrapup::instruction(&s.dir)))
}

#[tauri::command]
pub async fn pool_handoffs_current(
    webview: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    notice_ms: u64,
) -> Result<Option<String>, String> {
    files_main_only(&webview)?;
    crate::pool_wrapup::pool_allowed(&state.admin_policy)?;
    let root = crate::pool_wrapup::handoffs_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _fs = crate::pool_wrapup::folder_lock();
        crate::pool_wrapup::current_handoffs(&root, &session_id, notice_ms)
    })
    .await
    .map_err(|e| e.to_string())
}

/// SWA-113: the renderer gave the notice up (pane left the pool, cycle over).
#[tauri::command]
pub async fn pool_wrapup_disarm(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    terminal_id: String,
) -> Result<(), String> {
    files_main_only(&webview)?;
    state
        .wrap_up
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .forget(&terminal_id);
    Ok(())
}

/// Login state, plan and rate limits for one profile (`accountId` absent =
/// the agent's default login). Metadata only — see `account_status.rs`.
/// `liveUsage` (account pools, SWA-123) also asks Claude's usage endpoint;
/// refused silently (no usage) while account pools are locked, so the Corp
/// edition makes no such call.
#[tauri::command]
pub async fn get_account_status(
    webview: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    agent_id: String,
    account_id: Option<String>,
    live_usage: Option<bool>,
) -> Result<crate::account_status::AccountStatus, String> {
    files_main_only(&webview)?;
    let live = crate::account_status::live_usage_allowed(
        live_usage,
        &agent_id,
        state
            .admin_policy
            .is_locked(crate::policy::Lock::AccountPool),
    );
    let (mut status, dir, live, app, account_id) =
        tauri::async_runtime::spawn_blocking(move || {
            let dir = account_config_dir(&app, &agent_id, account_id.as_deref())?;
            let status = crate::account_status::read_status(&agent_id, &dir);
            let live = live
                && status.state == crate::account_status::LoginState::Connected
                && crate::account_pools::polling_allowed(&app, account_id.as_deref(), &dir)?;
            Ok::<_, String>((status, dir, live, app, account_id))
        })
        .await
        .map_err(|_| "Account status check interrupted")??;
    if live {
        let result =
            crate::account_status::fetch_claude_usage(dir.clone(), &mut status.metadata).await;
        // A login, removal, or pool edit can complete during the network call.
        let profile = account_id.as_ref().map(|_| dir.clone());
        let (current, allowed) = tauri::async_runtime::spawn_blocking(move || {
            let current = crate::account_status::read_status("claude-code", &dir);
            let allowed = crate::account_pools::polling_allowed(&app, account_id.as_deref(), &dir)?;
            Ok::<_, String>((current, allowed))
        })
        .await
        .map_err(|_| "Account status check interrupted")??;
        if !allowed
            || current.state != status.state
            || current.metadata.identity != status.metadata.identity
            || current.metadata.revision != status.metadata.revision
        {
            return Ok(current);
        }
        match result {
            Ok(usage) => {
                state
                    .rate_limit_usage
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .polled(&profile);
                status.usage = Some(usage);
            }
            Err(kind) => status.metadata.usage_error = Some(kind),
        }
    }
    Ok(status)
}

/// The CLI's config folder for a profile, with the same env/home fallback the
/// CLIs themselves use for the default login.
fn account_config_dir(
    app: &AppHandle,
    agent_id: &str,
    account_id: Option<&str>,
) -> Result<std::path::PathBuf, String> {
    if !matches!(agent_id, "claude-code" | "codex") {
        return Err("Account status supports Claude and Codex profiles".into());
    }
    if let Some(id) = account_id {
        let account = crate::accounts::list(app)?
            .into_iter()
            .find(|a| a.id == id && a.agent_id == agent_id)
            .ok_or("Account profile no longer exists")?;
        return Ok(account.config_dir.into());
    }
    let (var, fallback) = if agent_id == "codex" {
        ("CODEX_HOME", ".codex")
    } else {
        ("CLAUDE_CONFIG_DIR", ".claude")
    };
    if let Some(dir) = std::env::var(var).ok().filter(|v| !v.trim().is_empty()) {
        return Ok(dir.into());
    }
    app.path()
        .home_dir()
        .map(|home| home.join(fallback))
        .map_err(|_| "Cannot resolve default account directory".into())
}

fn account_mcp_path(
    app: &AppHandle,
    agent_id: &str,
    account_id: Option<&str>,
) -> Result<std::path::PathBuf, String> {
    if !matches!(agent_id, "claude-code" | "codex") {
        return Err("MCP catalogue supports Claude and Codex profiles".into());
    }
    if let Some(id) = account_id {
        let account = crate::accounts::resolve(app, id, Some(agent_id))?;
        return Ok(
            std::path::Path::new(&account.config_dir).join(if agent_id == "codex" {
                "config.toml"
            } else {
                ".claude.json"
            }),
        );
    }
    let home = app
        .path()
        .home_dir()
        .map_err(|_| "Cannot resolve default account directory")?;
    if agent_id == "codex" {
        let config_dir = std::env::var("CODEX_HOME").ok();
        Ok(crate::mcp::config::resolve_codex_config_path(
            &home,
            config_dir.as_deref(),
        ))
    } else {
        let config_dir = std::env::var("CLAUDE_CONFIG_DIR").ok();
        Ok(crate::mcp::config::resolve_global_config_path(
            &home,
            config_dir.as_deref(),
        ))
    }
}

#[tauri::command]
pub async fn configure_account_mcp(
    webview: tauri::Webview,
    app: AppHandle,
    agent_id: String,
    account_id: Option<String>,
    entry_id: String,
    directories: Vec<String>,
) -> Result<(), String> {
    files_main_only(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = account_mcp_path(&app, &agent_id, account_id.as_deref())?;
        crate::mcp::catalog::configure_catalog(&path, &agent_id, &entry_id, &directories)
    })
    .await
    .map_err(|_| "MCP configuration update interrupted")?
}

#[tauri::command]
pub async fn inspect_account_mcp(
    webview: tauri::Webview,
    app: AppHandle,
    agent_id: String,
    account_id: Option<String>,
) -> Result<crate::mcp::catalog::CatalogStatus, String> {
    files_main_only(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = account_mcp_path(&app, &agent_id, account_id.as_deref())?;
        crate::mcp::catalog::inspect_catalog(&path, &agent_id)
    })
    .await
    .map_err(|_| "MCP configuration inspection interrupted")?
}

/// One row of Settings → MCP's Swarmterm switch list.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmtermMcpProfile {
    agent_id: String,
    account_id: Option<String>,
    account_name: Option<String>,
    enabled: bool,
    entry: crate::mcp::toggle::EntryState,
    config_path: String,
    url: Option<String>,
    /// The agent's CLI is found (refreshed PATH). Settings says "Not
    /// installed" instead of "On" otherwise (SWA-83 V5).
    installed: bool,
}

fn swarmterm_mcp_path(
    app: &AppHandle,
    agent_id: &str,
    account_id: Option<&str>,
) -> Result<std::path::PathBuf, String> {
    if agent_id != "qwen" {
        return account_mcp_path(app, agent_id, account_id);
    }
    let home = app
        .path()
        .home_dir()
        .map_err(|_| "Cannot resolve home directory")?;
    let qwen_home = std::env::var("QWEN_HOME").ok();
    Ok(crate::mcp::config::resolve_qwen_settings_path(
        &home,
        qwen_home.as_deref(),
    ))
}

#[tauri::command]
pub async fn swarmterm_mcp_profiles(
    webview: tauri::Webview,
    app: AppHandle,
) -> Result<Vec<SwarmtermMcpProfile>, String> {
    files_main_only(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        let url = app.state::<AppState>().mcp_url.get().map(|u| u.to_string());
        let mut rows: Vec<(String, Option<String>, Option<String>)> = vec![
            ("claude-code".into(), None, None),
            ("codex".into(), None, None),
        ];
        if crate::agents::find_agent_binary("qwen").is_some() {
            rows.push(("qwen".into(), None, None));
        }
        if crate::agents::find_agent_binary("opencode").is_some() {
            rows.push(("opencode".into(), None, None));
        }
        for a in crate::accounts::list(&app)? {
            rows.push((a.agent_id, Some(a.id), Some(a.name)));
        }
        let claude = crate::agents::find_agent_binary("claude").is_some();
        let codex = crate::agents::find_agent_binary("codex").is_some();
        // qwen and opencode rows exist only when their CLI was found.
        let installed = |agent: &str| match agent {
            "claude-code" => claude,
            "codex" => codex,
            _ => true,
        };
        rows.into_iter()
            .map(|(agent_id, account_id, account_name)| {
                let installed = installed(&agent_id);
                if agent_id == "opencode" {
                    return Ok(SwarmtermMcpProfile {
                        enabled: crate::mcp::toggle::is_enabled("opencode", None),
                        entry: crate::mcp::toggle::EntryState::PerPane,
                        config_path: "OPENCODE_CONFIG_CONTENT (per pane)".into(),
                        url: url.clone(),
                        installed,
                        agent_id,
                        account_id,
                        account_name,
                    });
                }
                let path = swarmterm_mcp_path(&app, &agent_id, account_id.as_deref())?;
                Ok(SwarmtermMcpProfile {
                    enabled: crate::mcp::toggle::is_enabled(&agent_id, account_id.as_deref()),
                    entry: crate::mcp::toggle::entry_state_of_file(&path, agent_id == "codex"),
                    config_path: path.to_string_lossy().into_owned(),
                    url: url.clone(),
                    installed,
                    agent_id,
                    account_id,
                    account_name,
                })
            })
            .collect()
    })
    .await
    .map_err(|_| "MCP profile inspection interrupted")?
}

/// Switch Swarmterm's own MCP entry for one profile. Off removes only our
/// entry (a user's own `swarmterm` server survives); on writes it back now,
/// so the next pane of that profile connects without a restart.
#[tauri::command]
pub async fn set_swarmterm_mcp(
    webview: tauri::Webview,
    app: AppHandle,
    agent_id: String,
    account_id: Option<String>,
    enabled: bool,
) -> Result<(), String> {
    files_main_only(&webview)?;
    // Switching on under DisableMcp is refused here with the policy message;
    // `toggle::set_enabled` refuses it again as the backstop.
    if enabled {
        app.state::<AppState>()
            .admin_policy
            .check(crate::policy::Lock::Mcp)?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(id) = account_id.as_deref() {
            crate::accounts::resolve(&app, id, Some(&agent_id))?;
        } else if agent_id == "opencode" {
            // Nothing on disk: the flag alone gates the per-pane env.
            return crate::mcp::toggle::set_enabled("opencode", None, enabled);
        } else if !matches!(agent_id.as_str(), "claude-code" | "codex" | "qwen") {
            return Err("Unsupported agent".into());
        }
        let path = swarmterm_mcp_path(&app, &agent_id, account_id.as_deref())?;
        crate::mcp::toggle::set_enabled(&agent_id, account_id.as_deref(), enabled)?;
        let _lock = crate::accounts::CONFIG_WRITE
            .lock()
            .map_err(|e| e.to_string())?;
        if !enabled {
            return crate::mcp::toggle::remove_from_file(&path, agent_id == "codex");
        }
        match agent_id.as_str() {
            "claude-code" => crate::mcp::config::write_mcp_config_to_file(&path),
            "qwen" => crate::mcp::config::write_qwen_settings_to_file(&path),
            _ => crate::mcp::config::write_codex_config_to_file(&path),
        }
    })
    .await
    .map_err(|_| "MCP switch interrupted")?
}

/// Command routines (SWA-67): one shell line from the user's routine list,
/// run without a pane. Main webview only — a preview page must never reach it.
#[tauri::command]
pub async fn run_routine_command(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    command: String,
    cwd: String,
    timeout_secs: u64,
) -> Result<crate::routine_cmd::CommandOutcome, String> {
    if webview.label() != "main" {
        return Err("Routines are available only in the main application".into());
    }
    state
        .admin_policy
        .check(crate::policy::Lock::RoutineCommands)?;
    crate::routine_cmd::validate(&command, &cwd, timeout_secs)?;
    let mut env = state.env_policy_snapshot().inherited();
    // Same PATH trim as a pane's (SWA-108): the line runs through cmd.exe.
    if let Some(path) = env.get("PATH").map(crate::runtime_path::for_children) {
        env.set("PATH", path);
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::routine_cmd::run(
            &command,
            &cwd,
            std::time::Duration::from_secs(timeout_secs),
            &env,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `statusline.json` of this app instance (SWA-92). The `--statusline`
/// process of the same build reads it from the same place
/// (`statusline::settings::path`, identifier compiled in by `build.rs`).
fn statusline_settings_file(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    app.path()
        .app_data_dir()
        .map(|d| d.join(crate::statusline::settings::FILE))
        .map_err(|e| e.to_string())
}

static STATUSLINE_SETTINGS_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[tauri::command]
pub async fn codex_statusline_apply(
    app: AppHandle,
    preset: crate::statusline::settings::Preset,
    use_colors: bool,
    enabled: bool,
    // SWA-93: the Custom list; absent = keep the saved one.
    items: Option<Vec<crate::statusline::settings::Slot<String>>>,
) -> Result<Vec<crate::hook::codex_statusline::Status>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = STATUSLINE_SETTINGS_WRITE
            .lock()
            .map_err(|e| e.to_string())?;
        let file = statusline_settings_file(&app)?;
        let mut settings = crate::statusline::settings::load(&file);
        settings.codex = Some(preset);
        settings.codex_use_colors = use_colors;
        settings.codex_enabled = enabled;
        if let Some(items) = items {
            // Same rules as the file parser: a renderer payload is input too.
            settings.codex_items = crate::statusline::settings::normalize_codex_items(&items);
        }
        crate::statusline::settings::save(&file, &settings).map_err(|e| e.to_string())?;
        crate::hook::codex_statusline::update(
            &app,
            Some((preset, &settings.codex_items, use_colors, enabled)),
            true,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn codex_statusline_status(
    app: AppHandle,
) -> Result<Vec<crate::hook::codex_statusline::Status>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::hook::codex_statusline::update(&app, None, false)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn codex_statusline_release(
    app: AppHandle,
) -> Result<Vec<crate::hook::codex_statusline::Status>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = STATUSLINE_SETTINGS_WRITE
            .lock()
            .map_err(|e| e.to_string())?;
        let file = statusline_settings_file(&app)?;
        let mut settings = crate::statusline::settings::load(&file);
        settings.codex = None;
        crate::statusline::settings::save(&file, &settings).map_err(|e| e.to_string())?;
        crate::hook::codex_statusline::update(&app, None, true)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The saved status line template, scheme, vibrance and animation.
#[tauri::command]
pub async fn statusline_settings_get(
    app: AppHandle,
) -> Result<crate::statusline::settings::StatuslineSettings, String> {
    let file = statusline_settings_file(&app)?;
    tauri::async_runtime::spawn_blocking(move || crate::statusline::settings::load(&file))
        .await
        .map_err(|e| e.to_string())
}

/// Store the status line settings. Applies on the next render of every
/// Claude pane; `settings.json` is not touched (its entry stays
/// `<exe> --statusline`). The Codex fields are owned by
/// `codex_statusline_apply`/`_release` (they also rewrite Codex's config), so
/// they are kept from disk here: a Claude save that raced a Codex change
/// must not write the renderer's older Codex state back.
#[tauri::command]
pub async fn statusline_settings_set(
    app: AppHandle,
    settings: crate::statusline::settings::StatuslineSettings,
) -> Result<(), String> {
    let file = statusline_settings_file(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = STATUSLINE_SETTINGS_WRITE
            .lock()
            .map_err(|e| e.to_string())?;
        let on_disk = crate::statusline::settings::load(&file);
        let merged = crate::statusline::settings::with_codex_of(settings, &on_disk);
        crate::statusline::settings::save(&file, &merged).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Example rows (ANSI) for the template picker, rendered by the real
/// renderer at `columns` terminal columns.
#[tauri::command]
pub async fn statusline_preview(
    settings: crate::statusline::settings::StatuslineSettings,
    columns: usize,
) -> Result<Vec<String>, String> {
    Ok(crate::statusline::preview::rows(
        &settings,
        columns.clamp(20, 400),
    ))
}

fn remote_project(
    state: &AppState,
    terminal_id: &str,
    spawn_id: &str,
) -> Result<std::path::PathBuf, String> {
    state
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    state
        .terminals
        .lock()
        .map_err(|e| e.to_string())?
        .get(terminal_id)
        .filter(|t| {
            t.spawn_id == spawn_id && matches!(t.agent_id.as_deref(), Some("codex" | "claude-code"))
        })
        .map(|t| t.cwd.clone())
        .ok_or_else(|| "Unavailable terminal".into())
}

fn checked_project(cwd: &std::path::Path, expected: &str) -> Result<std::path::PathBuf, String> {
    use crate::files::path::canonical;
    let _guard = crate::remote_catalog::guard(cwd).ok_or("Unavailable project")?;
    let root = canonical(cwd)?;
    if root != canonical(std::path::Path::new(expected))? || !root.is_dir() {
        return Err("Project changed".into());
    }
    Ok(root)
}

#[tauri::command]
pub async fn remote_file_search(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    terminal_id: String,
    spawn_id: String,
    expected_cwd: String,
    query: String,
) -> Result<Vec<crate::remote_files::FileMatch>, String> {
    files_main_only(&webview)?;
    let cwd = remote_project(&state, &terminal_id, &spawn_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::remote_files::search(&checked_project(&cwd, &expected_cwd)?, &query)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn attachment_dir(webview: &tauri::Webview) -> Result<std::path::PathBuf, String> {
    webview
        .path()
        .app_local_data_dir()
        .map(|dir| dir.join("swarmterm-phone-files"))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remote_attachment_panes(
    webview: tauri::Webview,
    panes: Vec<String>,
) -> Result<(), String> {
    files_main_only(&webview)?;
    let base = attachment_dir(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "Clock unavailable")?
            .as_secs();
        crate::remote_files::collect(&base, panes.into_iter().collect(), now)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn remote_attachment_image(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    pane_id: String,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    files_main_only(&webview)?;
    state
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    let base = attachment_dir(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::remote_files::image(&base, &pane_id, std::path::Path::new(&path))
            .map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn remote_attachment(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    terminal_id: String,
    spawn_id: String,
    expected_cwd: String,
    pane_id: String,
    file: crate::remote_files::Attachment,
) -> Result<String, String> {
    files_main_only(&webview)?;
    // The renderer turns exactly this text into its own notice.
    let base = attachment_dir(&webview)?;
    let moved = |_| "attachment-target".to_owned();
    let cwd = remote_project(&state, &terminal_id, &spawn_id).map_err(moved)?;
    tauri::async_runtime::spawn_blocking(move || {
        let project = checked_project(&cwd, &expected_cwd).map_err(moved)?;
        crate::remote_files::save(&base, &project, pane_id, file)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The signed-in owner can always inspect and remove a previous installation.
#[tauri::command]
pub async fn remote_boot_manage(
    webview: tauri::Webview,
    action: String,
) -> Result<serde_json::Value, String> {
    files_main_only(&webview)?;
    #[cfg(all(windows, not(feature = "corp")))]
    if webview.config().identifier == "com.apooooh.swarmterm.gn" {
        let permitted = webview
            .state::<AppState>()
            .admin_policy
            .check(crate::policy::Lock::RemoteControl)
            .is_ok();
        return crate::remote_boot::manage::manage(&action, permitted).await;
    }
    let _ = action;
    Err("Remote before sign-in requires the standard Windows installation.".into())
}

/// The window runs. Without it for ten minutes the app gives the phone's
/// connection back (`remote_boot/desktop.rs`). Answers whether Remote before
/// sign-in is set up here.
#[tauri::command]
pub async fn remote_boot_pulse(webview: tauri::Webview) -> Result<bool, String> {
    files_main_only(&webview)?;
    #[cfg(windows)]
    return Ok(crate::remote_boot::pulse(webview.app_handle()));
    #[cfg(not(windows))]
    Ok(false)
}

/// Codes of what would not work at the next restart, empty if all is well.
#[tauri::command]
pub async fn remote_boot_report(webview: tauri::Webview) -> Result<Vec<String>, String> {
    files_main_only(&webview)?;
    #[cfg(windows)]
    {
        let app = webview.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || crate::remote_boot::report(&app))
            .await
            .map_err(|_| "Check unavailable".to_owned())
    }
    #[cfg(not(windows))]
    Ok(Vec::new())
}

/// No launch strings, executable paths, or credentials from the WebView.
#[tauri::command]
pub async fn save_boot_panes(
    webview: tauri::Webview,
    panes: serde_json::Value,
) -> Result<(), String> {
    files_main_only(&webview)?;
    #[cfg(windows)]
    {
        if cfg!(feature = "corp") || webview.config().identifier != "com.apooooh.swarmterm.gn" {
            return Ok(());
        }
        let dir = webview
            .path()
            .app_local_data_dir()
            .map_err(|e| e.to_string())?;
        if dir
            .join("remote-boot.json")
            .try_exists()
            .map_err(|_| "Cannot inspect boot configuration")?
        {
            let permitted = webview
                .state::<AppState>()
                .admin_policy
                .check(crate::policy::Lock::RemoteControl)
                .is_ok();
            return tauri::async_runtime::spawn_blocking(move || {
                crate::remote_boot::save_if_allowed(&dir, panes, permitted)
            })
            .await
            .map_err(|_| "Boot snapshot failed".to_owned())?;
        }
    }
    let _ = panes;
    Ok(())
}

#[tauri::command]
pub async fn remote_desktop_ready(
    webview: tauri::Webview,
    complete: bool,
    force: Option<bool>,
) -> Result<Option<Vec<(String, String)>>, String> {
    files_main_only(&webview)?;
    #[cfg(windows)]
    if webview.config().identifier == "com.apooooh.swarmterm.gn" {
        let handle = webview.app_handle().clone();
        return tauri::async_runtime::spawn_blocking(move || {
            crate::remote_boot::ready(&handle, complete, force.unwrap_or(false))
        })
        .await
        .map_err(|_| "Boot handshake failed".to_owned())?;
    }
    let _ = (complete, force);
    Ok(None)
}
