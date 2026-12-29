//! Admin session: an agent asks for root on a server the user has added, the
//! user answers with the sudo password on the paired phone or on this PC
//! (docs/plans/remote-admin-and-push.md, docs/security-model.md).
//!
//! Rust owns every decision. The renderer shows `admin_state` and relays the
//! password as a raw IPC body, which never becomes a serde value, an event or
//! a log line. Nothing here is compiled into the Corp edition
//! (`admin_corp.rs`), and `DisableRemoteControl` locks it.

mod config;
mod hub;
mod session;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::policy::{AdminPolicy, Lock};
use crate::pty::AppState;
use config::{Config, Server};
pub(crate) use hub::AgentView;
use hub::{Hub, Outcome, Pane, RequestView, SessionView};
use session::{Limits, Script, Secret};

const PROBE_LIMIT: Duration = Duration::from_secs(20);
const PROBE_VALID: Duration = Duration::from_secs(10 * 60);
/// As `startRemote` in src/remote/desktop.ts.
const LOAD_RETRY: Duration = Duration::from_secs(5);
const LOAD_RETRY_MAX: Duration = Duration::from_secs(300);
pub(crate) const IDLE_DEFAULT: u32 = 120;
pub(crate) const IDLE_RANGE: std::ops::RangeInclusive<u32> = 5..=240;

const REFUSED: &str = "Admin settings refused.";

#[derive(Default)]
pub struct Admin {
    hub: Mutex<Hub>,
    /// The latest host key shown in Settings. Only this one can be pinned.
    probe: Mutex<Option<(Server, Instant)>>,
    /// One reader or writer at a time, so memory and file agree.
    saving: Mutex<()>,
    /// The file was read. Until then nothing is written and nobody can ask.
    loaded: AtomicBool,
    sweeping: AtomicBool,
}

impl Admin {
    /// Never held together with `terminals`.
    fn hub(&self) -> MutexGuard<'_, Hub> {
        self.hub.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn load(&self, dir: &Path) -> Result<(), String> {
        let _one = self.saving.lock().unwrap_or_else(|e| e.into_inner());
        self.load_once(dir)
    }

    /// With `saving` held.
    fn load_once(&self, dir: &Path) -> Result<(), String> {
        if !self.loaded.load(Ordering::SeqCst) {
            let config = config::load(dir)?;
            self.hub().configure(config, Instant::now());
            self.loaded.store(true, Ordering::SeqCst);
        }
        Ok(())
    }

    /// Save first, then apply: what is on disk is never looser than memory.
    fn change(
        &self,
        dir: &Path,
        change: impl FnOnce(&mut Config) -> Result<(), String>,
    ) -> Result<(), String> {
        let _one = self.saving.lock().unwrap_or_else(|e| e.into_inner());
        self.load_once(dir)?;
        let mut next = self.hub().config.clone();
        change(&mut next)?;
        config::store(dir, &next)?;
        self.hub().configure(next, Instant::now());
        Ok(())
    }

    /// The server of the last probe, if `fingerprint` is the key it showed.
    fn probed(&self, fingerprint: &str, now: Instant) -> Result<Server, String> {
        self.probe
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|(s, at)| s.fingerprint == fingerprint && now.duration_since(*at) < PROBE_VALID)
            .map(|(s, _)| s.clone())
            .ok_or_else(|| "Read the host key again.".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    locked: bool,
    loaded: bool,
    enabled: bool,
    servers: Vec<ServerView>,
    request: Option<RequestView>,
    session: Option<SessionView>,
    outcome: Option<Outcome>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerView {
    label: String,
    target: String,
    fingerprint: String,
    plink: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    fingerprint: String,
    plink: String,
}

fn allowed(app: &AppHandle) -> Result<(), String> {
    app.state::<AppState>()
        .admin_policy
        .check(Lock::RemoteControl)
}

fn permitted(window: &str, policy: &AdminPolicy) -> Result<(), String> {
    if window != "main" {
        return Err(REFUSED.into());
    }
    policy.check(Lock::RemoteControl)
}

fn main_only(webview: &tauri::Webview) -> Result<(), String> {
    permitted(webview.label(), &webview.state::<AppState>().admin_policy)
}

fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_local_data_dir().map_err(|_| REFUSED.into())
}

/// No payload: the main window asks for the state itself.
fn changed(app: &AppHandle) {
    let _ = app.emit_to("main", "admin:changed", ());
}

/// Off the UI thread. Until it has read the file the feature is off. A busy
/// disk or profile at sign-in must not switch it off for the whole session.
pub fn init(app: &AppHandle) {
    if allowed(app).is_err() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let Ok(dir) = dir(&app) else { return };
        let admin = app.state::<Admin>();
        let mut pause = LOAD_RETRY;
        while admin.load(&dir).is_err() {
            changed(&app);
            std::thread::sleep(pause);
            pause = (pause * 2).min(LOAD_RETRY_MAX);
        }
        changed(&app);
    });
}

/// Closing the app ends the session. plink is in a kill-on-close job, so it
/// goes even if there is no time for a proper goodbye.
pub fn shutdown(app: &AppHandle) {
    app.state::<Admin>().hub().stop_all(Instant::now());
}

fn generation(app: &AppHandle, pane: &str) -> Option<String> {
    app.state::<AppState>()
        .terminals
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(pane)
        .map(|t| t.spawn_id.clone())
}

/// The generation of every open pane. Taken before the hub's lock.
fn panes(app: &AppHandle) -> HashMap<String, String> {
    app.state::<AppState>()
        .terminals
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .map(|(id, t)| (id.clone(), t.spawn_id.clone()))
        .collect()
}

/// Expiry and closed panes, while there is anything to watch.
fn watch(app: &AppHandle) {
    if app.state::<Admin>().sweeping.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        let admin = app.state::<Admin>();
        let panes = panes(&app);
        let mut hub = admin.hub();
        let news = hub.sweep(Instant::now(), |id| panes.get(id).cloned());
        let done = !hub.busy();
        if done {
            // Still under the lock: a new request starts a new watcher.
            admin.sweeping.store(false, Ordering::SeqCst);
        }
        drop(hub);
        if news {
            changed(&app);
        }
        if done {
            return;
        }
    });
}

// --- for the MCP tools ---

pub(crate) fn request(
    app: &AppHandle,
    pane: String,
    generation_of_caller: String,
    host: &str,
    reason: &str,
    idle: u32,
) -> Result<AgentView, String> {
    allowed(app)?;
    if generation(app, &pane).as_ref() != Some(&generation_of_caller) {
        return Err("unknown session".into());
    }
    let admin = app.state::<Admin>();
    let caller = Pane {
        id: pane,
        generation: generation_of_caller,
    };
    let view = {
        let mut hub = admin.hub();
        hub.ask(caller.clone(), host, reason, idle, Instant::now())?;
        hub.agent_view(&caller.id)
    };
    watch(app);
    changed(app);
    Ok(view)
}

pub(crate) fn status(app: &AppHandle, pane: &str) -> Result<AgentView, String> {
    allowed(app)?;
    Ok(app.state::<Admin>().hub().agent_view(pane))
}

pub(crate) fn end(app: &AppHandle, pane: String, generation: String) -> Result<AgentView, String> {
    allowed(app)?;
    let view = {
        let admin = app.state::<Admin>();
        let mut hub = admin.hub();
        let caller = Pane {
            id: pane,
            generation,
        };
        if !hub.withdraw(&caller, Instant::now()) && !hub.end(None, Some(&caller.id)) {
            return Err("This pane has no admin request or session.".into());
        }
        hub.agent_view(&caller.id)
    };
    changed(app);
    Ok(view)
}

// --- for the main window ---

#[tauri::command]
pub async fn admin_state(
    webview: tauri::Webview,
    admin: State<'_, Admin>,
) -> Result<Snapshot, String> {
    if webview.label() != "main" {
        return Err(REFUSED.into());
    }
    let locked = allowed(webview.app_handle()).is_err();
    let hub = admin.hub();
    Ok(Snapshot {
        locked,
        loaded: admin.loaded.load(Ordering::SeqCst),
        enabled: hub.config.enabled && !locked,
        servers: hub
            .config
            .servers
            .iter()
            .map(|s| ServerView {
                label: s.label.clone(),
                target: s.target(),
                fingerprint: s.fingerprint.clone(),
                plink: s.plink.clone(),
            })
            .collect(),
        request: hub.request_view(),
        session: hub.session_view(),
        outcome: hub.outcome(),
    })
}

/// The password as the raw body, the attempt it belongs to in two headers.
/// Every error is a fixed text. Returns once the attempt has started.
#[tauri::command]
pub async fn admin_answer(
    webview: tauri::Webview,
    app: AppHandle,
    admin: State<'_, Admin>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    main_only(&webview)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(REFUSED.into());
    };
    let secret = Secret::parse(bytes).ok_or("Invalid password.")?;
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    };
    let (id, ticket) = (header("x-admin-request"), header("x-admin-ticket"));
    let open = panes(&app);
    let attempt = {
        let now = Instant::now();
        let mut hub = admin.hub();
        hub.attempt(&id, &ticket, now, |id| open.get(id).cloned())
    };
    changed(&app);
    let attempt = attempt.ok_or("This request is no longer current.")?;
    std::thread::spawn(move || {
        let script = Script::new(attempt.idle);
        let command = session::connect(&attempt.server, &script);
        let end = session::run(
            command,
            script,
            secret,
            &attempt.stop,
            Limits::default(),
            |event| {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_or(0, |d| d.as_millis() as u64);
                let open = panes(&app);
                let admin = app.state::<Admin>();
                let mut hub = admin.hub();
                hub.event(&attempt.id, event, Instant::now(), now, |id| {
                    open.get(id).cloned()
                });
                drop(hub);
                changed(&app);
            },
        );
        app.state::<Admin>()
            .hub()
            .finished(&attempt.id, end, Instant::now());
        changed(&app);
    });
    Ok(())
}

#[tauri::command]
pub async fn admin_deny(
    webview: tauri::Webview,
    app: AppHandle,
    admin: State<'_, Admin>,
    request: String,
) -> Result<(), String> {
    main_only(&webview)?;
    let known = admin.hub().deny(&request, Instant::now());
    changed(&app);
    known
        .then_some(())
        .ok_or_else(|| "This request is no longer current.".into())
}

#[tauri::command]
pub async fn admin_end(
    webview: tauri::Webview,
    app: AppHandle,
    admin: State<'_, Admin>,
    session: String,
) -> Result<(), String> {
    main_only(&webview)?;
    let known = admin.hub().end(Some(&session), None);
    changed(&app);
    known
        .then_some(())
        .ok_or_else(|| "This session is already closed.".into())
}

async fn configure(
    app: AppHandle,
    change: impl FnOnce(&mut Config) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Admin>().change(&dir(&app)?, change)?;
        changed(&app);
        Ok(())
    })
    .await
    .map_err(|_| REFUSED.to_string())?
}

#[tauri::command]
pub async fn admin_enable(
    webview: tauri::Webview,
    app: AppHandle,
    enabled: bool,
) -> Result<(), String> {
    main_only(&webview)?;
    configure(app, move |config| {
        config.enabled = enabled;
        Ok(())
    })
    .await
}

/// Read the host key of a server the user wants to add.
#[tauri::command]
pub async fn admin_probe(
    webview: tauri::Webview,
    app: AppHandle,
    user: String,
    host: String,
    port: u16,
) -> Result<Probe, String> {
    main_only(&webview)?;
    if !config::valid_address(&user, &host, port) {
        return Err("Check the user, host and port.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut server = Server {
            label: String::new(),
            user,
            host,
            port,
            fingerprint: String::new(),
            plink: config::find_plink().ok_or("plink.exe not found. Install PuTTY first.")?,
        };
        server.fingerprint = session::fingerprint(&server, PROBE_LIMIT).map_err(|p| match p {
            session::Problem::Plink => "plink.exe could not be started.",
            session::Problem::Network | session::Problem::Timeout => {
                "The server did not answer. Check host and port."
            }
            _ => "Could not read the host key of this server.",
        })?;
        let shown = Probe {
            fingerprint: server.fingerprint.clone(),
            plink: server.plink.clone(),
        };
        let admin = app.state::<Admin>();
        *admin.probe.lock().unwrap_or_else(|e| e.into_inner()) = Some((server, Instant::now()));
        Ok(shown)
    })
    .await
    .map_err(|_| REFUSED.to_string())?
}

/// Pin exactly the server and key of the last `admin_probe`.
#[tauri::command]
pub async fn admin_server_add(
    webview: tauri::Webview,
    app: AppHandle,
    admin: State<'_, Admin>,
    label: String,
    fingerprint: String,
) -> Result<(), String> {
    main_only(&webview)?;
    let mut server = admin.probed(&fingerprint, Instant::now())?;
    server.label = label;
    configure(app, move |config| {
        if !server.valid() {
            return Err("Use letters, digits, dot, dash and underscore for the name.".into());
        }
        if config.servers.iter().any(|s| s.label == server.label) {
            return Err("This name is already used.".into());
        }
        if config.servers.len() >= config::MAX_SERVERS {
            return Err("Too many servers.".into());
        }
        config.servers.push(server);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn admin_server_remove(
    webview: tauri::Webview,
    app: AppHandle,
    label: String,
) -> Result<(), String> {
    main_only(&webview)?;
    configure(app, move |config| {
        config.servers.retain(|s| s.label != label);
        Ok(())
    })
    .await
}

#[cfg(test)]
#[path = "mod_tests.rs"]
mod tests;
