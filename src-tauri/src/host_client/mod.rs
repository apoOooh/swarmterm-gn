//! The app as client of the terminal host (SWA-55, ADR 0001 phase 2).
//!
//! Behind Settings → Terminal (`settings.rs`, default off). When on, new
//! panes spawn in `swarmterm-host.exe` instead of in-process; running panes
//! keep the backend they started with, so the switch is safe mid-session.
//!
//! The app's `AppState.terminals` map stays the one registry every liveness
//! check reads (MCP bearer auth, War Room, voice pins, `/hook`): a hosted
//! pane is a `ManagedTerminal` whose I/O goes to the pipe (`pty::TerminalIo`).
//! The host's events keep that mirror in step — `spawned` inserts, `removed`
//! drops the entry (the waiter's job in-process), `exit` runs the same
//! cleanup as `read_loop` (`pty::finish_generation`) — so "a token
//! authorises only while its PTY is live" holds unchanged.
//!
//! A lost connection ends every hosted pane like a PTY exit; the next create
//! reconnects (and starts a host if none runs).
//!
//! Reattach (SWA-56, phase 3): at boot the app connects to a host that is
//! already running and takes its panes as `detached` (fixed set, see
//! `detached.rs`). `create_terminal` for such an id attaches instead of
//! spawning; the renderer's `keep` decides what can never be shown again.
//! The MCP port rides along in the host's app state, so surviving panes'
//! `SWARMTERM_MCP_URL` keeps working when the port is free again.
//!
//! Versioned hosts (SWA-82, `launch.rs`): new panes always go to the host of
//! this build (`client`). Hosts of other builds that still run after an
//! update are connected at boot as `legacy`: their panes are detached like
//! any survivor and attach over that host's connection, but nothing new
//! spawns there. Once a legacy host holds no pane the app shows or may still
//! attach, its connection is closed (`retire_idle`), so it idles out and its
//! directory is pruned later.

pub mod detached;
pub mod routes;
pub mod settings;

#[cfg(windows)]
pub mod conn;
#[cfg(windows)]
pub mod launch;

use std::sync::{Condvar, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use settings::HostSettings;

/// Boot discovery decisions do not own any desktop handles or webviews.
#[cfg(windows)]
#[derive(Default)]
pub(crate) struct Discovery {
    /// Hosts that still run but whose panes are unknown, with the reason.
    unreachable: Mutex<Vec<(std::path::PathBuf, String, std::time::Instant)>>,
}

#[cfg(windows)]
type WorkerListResult<T> = Result<T, (Option<std::path::PathBuf>, String)>;

/// Closes the host in the given directory.
#[cfg(windows)]
type EndHost<'a> = &'a dyn Fn(&std::path::Path) -> Result<(), String>;

#[cfg(windows)]
impl Discovery {
    fn record_discovery_failure(&self, dir: &std::path::Path, error: &str) {
        let mut list = self.unreachable.lock().unwrap();
        list.retain(|(d, ..)| d != dir);
        list.push((dir.to_owned(), error.to_owned(), std::time::Instant::now()));
    }

    /// Whether this host failed to answer after `asked`.
    fn failed_since(&self, dir: &std::path::Path, asked: std::time::Instant) -> bool {
        let list = self.unreachable.lock().unwrap();
        list.iter().any(|(d, _, at)| d == dir && *at >= asked)
    }

    fn forget(&self, dir: &std::path::Path) {
        self.unreachable.lock().unwrap().retain(|(d, ..)| d != dir);
    }

    /// Only the pre-login worker's own host can hide a session it started.
    /// Failures of other hosts remain diagnostic.
    fn hidden_workers(&self) -> Vec<std::path::PathBuf> {
        let list = self.unreachable.lock().unwrap();
        list.iter()
            .map(|(dir, ..)| dir)
            .filter(|dir| launch::is_boot_dir(dir))
            .cloned()
            .collect()
    }

    /// Give every hidden worker host another chance. `reach` connects and
    /// adopts, and says why it could not; `end` closes a host that stays out
    /// of reach, so that a forced start cannot run its sessions twice.
    fn settle(
        &self,
        reach: impl Fn(&std::path::Path) -> Result<(), String>,
        end: Option<EndHost>,
    ) -> Result<(), String> {
        for dir in self.hidden_workers() {
            if let Err(reason) = reach(&dir) {
                self.record_discovery_failure(&dir, &reason);
                let Some(end) = end else { continue };
                end(&dir)?;
            }
            self.forget(&dir);
        }
        Ok(())
    }

    fn check_generations(
        panes: &[detached::DetachedPane],
        expected: &[(String, String)],
    ) -> Result<(), &'static str> {
        for (id, spawn) in expected {
            if panes
                .iter()
                .any(|p| &p.terminal_id == id && &p.spawn_id != spawn)
            {
                return Err("host-generation");
            }
        }
        Ok(())
    }

    fn settle_takeover(
        &self,
        before: Option<Vec<detached::DetachedPane>>,
        expected: &[(String, String)],
        reach: impl Fn(&std::path::Path) -> Result<(), String>,
    ) -> Result<(), &'static str> {
        // Hidden hosts can be reached again, but their old list must not
        // be overwritten before checking for a replacement generation.
        Self::check_generations(&before.ok_or("host-busy")?, expected)?;
        self.settle(reach, None).map_err(|_| "host-settle")?;
        if !self.hidden_workers().is_empty() {
            return Err("host-settle");
        }
        Ok(())
    }

    fn list_failure(error: &str, retry: bool) -> &'static str {
        match (error, retry) {
            ("host-timeout", false) => "host-list-timeout",
            ("host-timeout", true) => "host-retry-timeout",
            ("target-gone" | "host-lost", false) => "host-list-lost",
            ("target-gone" | "host-lost", true) => "host-retry-lost",
            (_, false) => "host-list",
            (_, true) => "host-retry-list",
        }
    }

    /// The reader marks a connection dead and wakes list waiters before
    /// lost() can acquire the client slot. We still hold that slot. Recover
    /// that one connection here, once, before verifying any generations.
    fn worker_list<T>(
        &self,
        list: impl Fn() -> WorkerListResult<T>,
        reach: impl Fn(&std::path::Path) -> Result<(), String>,
    ) -> Result<T, &'static str> {
        if !self.hidden_workers().is_empty() {
            return Err("host-hidden");
        }
        let (dir, error) = match list() {
            Ok(panes) => return Ok(panes),
            Err(failure) => failure,
        };
        let Some(dir) = dir.filter(|_| matches!(error.as_str(), "host-lost" | "target-gone"))
        else {
            return Err(Self::list_failure(&error, false));
        };
        if let Err(reason) = reach(&dir) {
            self.record_discovery_failure(&dir, &reason);
            return Err("host-reconnect");
        }
        list().map_err(|(_, error)| Self::list_failure(&error, true))
    }

    /// The worker's panes that still run. A reported pane that is not listed
    /// has ended, because every running worker host was asked. One that runs
    /// as another generation was replaced, which nobody else may do.
    pub(crate) fn verified(
        &self,
        done: bool,
        panes: Vec<detached::DetachedPane>,
        expected: &[(String, String)],
    ) -> Result<Vec<(String, String)>, &'static str> {
        if !done {
            return Err("host-discovery-timeout");
        }
        if !self.hidden_workers().is_empty() {
            return Err("host-hidden");
        }
        Self::check_generations(&panes, expected)?;
        Ok(panes
            .into_iter()
            .filter(|p| p.meta.get("bootIdentity").is_some())
            .map(|p| (p.terminal_id, p.spawn_id))
            .collect())
    }
}

/// Lock order: `client` → `legacy` → `terminals` (`reap` checks the map
/// while `for_spawn` or `reconnect_for_cleanup` hold the slot), and
/// `detached` → a sink's `routes` (`retire_idle`). Nothing takes `client` or
/// `legacy` while holding `terminals`: `tray::quit_blocking` drains the map
/// first, `kill_terminal` never touches the hub.
#[derive(Default)]
pub struct HostHub {
    settings: Mutex<HostSettings>,
    #[cfg(windows)]
    client: Mutex<Option<Client>>,
    /// Hosts of other builds that still hold panes (SWA-82).
    #[cfg(windows)]
    legacy: Mutex<Vec<Client>>,
    #[cfg(windows)]
    discovery: Discovery,
    /// Where this build's host lives; computed once (hashes the binary).
    #[cfg(windows)]
    location: std::sync::OnceLock<Result<launch::HostDir, String>>,
    last_error: Mutex<Option<String>>,
    detached: Mutex<detached::Detached>,
    /// Set once the boot connection attempt finished (either way).
    booted: Mutex<bool>,
    booted_cv: Condvar,
    /// Port this app's MCP server bound; every connection stores it.
    mcp_port: Mutex<Option<u16>>,
}

/// How long the renderer has to report `keep` after the boot connection.
#[cfg(windows)]
const KEEP_DEADLINE: std::time::Duration = std::time::Duration::from_secs(120);
/// How long boot-dependent calls wait for the boot connection.
const BOOT_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

#[cfg(windows)]
#[derive(Clone)]
pub struct Client {
    pub conn: std::sync::Arc<conn::Conn>,
    pub sink: std::sync::Arc<AppSink>,
    /// The host's data dir: which host this is (`DetachedPane::host`).
    pub dir: std::path::PathBuf,
}

/// Held while a detached pane is being attached (`take_detached` until
/// `attach_hosted` returns): the pane has left the detached set but its
/// route is not bound yet, and `retire_idle` must not close that host's
/// connection in between.
#[cfg(windows)]
pub struct AttachTicket(std::sync::Arc<AppSink>, String);

#[cfg(windows)]
impl Drop for AttachTicket {
    fn drop(&mut self) {
        use std::sync::atomic::Ordering;
        if let Some(hub) = self.0.app.try_state::<HostHub>() {
            hub.detached.lock().unwrap().end_attach(&self.1);
        }
        if self.0.attaching.fetch_sub(1, Ordering::AcqRel) == 1 {
            // A failed attach may have been the host's last pane.
            if let Some(hub) = self.0.app.try_state::<HostHub>() {
                hub.retire_idle();
            }
        }
    }
}

/// Which slot a lost connection held.
#[cfg(windows)]
enum Held {
    Current,
    Legacy(std::path::PathBuf),
    /// Already replaced or retired: someone else cleaned up.
    Neither,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostStatus {
    pub enabled: bool,
    pub supported: bool,
    pub connected: bool,
    pub host_version: Option<String>,
    pub error: Option<String>,
    /// Why new panes run in-process although the host is on: the running
    /// host predates process priority (ADR 0005) and would run them
    /// unlimited. Shown under Settings → Terminal → Process priority.
    pub priority_unsupported: Option<String>,
    /// Hosts of an earlier build that still run panes (SWA-82), or could
    /// not be reached. Shown under the host status line.
    pub older_hosts: Option<String>,
}

impl HostHub {
    pub fn enabled(&self) -> bool {
        self.settings.lock().unwrap().enabled
    }

    /// The connection a new pane should use, connecting (and starting the
    /// host) on demand. `None` = spawn in-process: the switch is off, or the
    /// host is unavailable — then the reason is kept for Settings and the
    /// pane still opens, because a terminal app that cannot open terminals
    /// is the worse failure.
    #[cfg(windows)]
    pub fn for_spawn(&self, app: &AppHandle) -> Option<Client> {
        if !self.enabled() {
            return None;
        }
        let mut slot = crate::prof::lock("lock.host_hub.client", &self.client);
        if let Some(c) = slot.as_ref().filter(|c| c.conn.is_alive()) {
            return Self::enforced(c.clone());
        }
        match self
            .location(app)
            .and_then(|host| connect(app, &host, true, false))
        {
            Ok(c) => {
                *slot = Some(c.clone());
                *self.last_error.lock().unwrap() = None;
                Self::enforced(c)
            }
            Err(e) => {
                eprintln!("[host] falling back to in-process terminals: {e}");
                *self.last_error.lock().unwrap() = Some(e);
                None
            }
        }
    }

    /// A host adopted after an update may predate ADR 0005: it ignores
    /// `set_priority` and its new panes would run unlimited. Those spawn
    /// in-process, where the job limits are enforced; the host keeps its
    /// own panes until it idles out, and the next host is current.
    #[cfg(windows)]
    fn enforced(c: Client) -> Option<Client> {
        spawn_on_host(c.conn.priority, &c.conn.host_version).then_some(c)
    }

    #[cfg(not(windows))]
    pub fn for_spawn(&self, _app: &AppHandle) -> Option<()> {
        None
    }

    /// Where this build's host lives (`launch::locate`), computed once.
    #[cfg(windows)]
    fn location(&self, app: &AppHandle) -> Result<launch::HostDir, String> {
        self.location
            .get_or_init(|| {
                let local = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
                let version = app.package_info().version.to_string();
                launch::locate(
                    &local,
                    &version,
                    &launch::bundled_exe()?,
                    launch::versioned_layout(),
                )
            })
            .clone()
    }

    /// The connection to this build's host, if open.
    #[cfg(windows)]
    pub fn current(&self) -> Option<Client> {
        self.client
            .lock()
            .unwrap()
            .clone()
            .filter(|c| c.conn.is_alive())
    }

    /// Every connection still open (this build's host first), for quit's
    /// flush and settings every host must hear.
    #[cfg(windows)]
    pub fn all(&self) -> Vec<Client> {
        let mut out: Vec<Client> = self.current().into_iter().collect();
        out.extend(
            self.legacy
                .lock()
                .unwrap()
                .iter()
                .filter(|c| c.conn.is_alive())
                .cloned(),
        );
        out
    }

    /// Clear the slot that still holds `conn`.
    #[cfg(windows)]
    fn forget(&self, conn: &std::sync::Arc<conn::Conn>) -> Held {
        let same = |c: &Client| std::sync::Arc::ptr_eq(&c.conn, conn);
        {
            let mut slot = self.client.lock().unwrap();
            if slot.as_ref().is_some_and(same) {
                *slot = None;
                return Held::Current;
            }
        }
        let mut legacy = self.legacy.lock().unwrap();
        match legacy.iter().position(same) {
            Some(i) => Held::Legacy(legacy.remove(i).dir),
            None => Held::Neither,
        }
    }

    /// Close the connection of every legacy host that holds nothing the
    /// app shows or may still attach: no detached pane, no attach in
    /// flight, no live or pending route. The host then has no client and,
    /// once its last PTY is gone, idles out. Checked under the `detached`
    /// lock, which `take_detached` also holds while it counts an attach, so
    /// a pane can never be between the two. A dead connection is only hung
    /// up: `lost` still needs its entry to clean up the host. Its reader may
    /// be alive if just the writer failed, and would keep the host busy.
    #[cfg(windows)]
    pub fn retire_idle(&self) {
        let legacy = self.legacy.lock().unwrap().clone();
        if legacy.is_empty() {
            return;
        }
        let idle: Vec<Client> = {
            let detached = self.detached.lock().unwrap();
            legacy
                .into_iter()
                .filter(|c| {
                    !detached.any_on(&c.dir)
                        && c.sink.attaching.load(std::sync::atomic::Ordering::Acquire) == 0
                        && c.sink.routes.lock().unwrap().is_empty()
                })
                .collect()
        };
        for c in idle {
            if !c.conn.is_alive() {
                c.conn.close();
                continue;
            }
            self.legacy
                .lock()
                .unwrap()
                .retain(|x| !std::sync::Arc::ptr_eq(&x.conn, &c.conn));
            eprintln!(
                "[host] older host {} holds no pane any more; disconnecting",
                c.dir.display()
            );
            c.conn.close();
        }
    }

    /// Cleanup-only reconnect after `lost`. Runs under the slot lock like
    /// `for_spawn`, and gives up if the slot already holds a live
    /// connection: a hello replaces the host's client, so connecting next to
    /// a live one would kick it, its `lost` would kick us back, and so on.
    /// Serialised, the two paths never race, and `reap` cannot see a pane
    /// whose `create` is still pending.
    #[cfg(windows)]
    fn reconnect_for_cleanup(&self, app: &AppHandle) {
        let mut slot = self.client.lock().unwrap();
        if slot.as_ref().is_some_and(|c| c.conn.is_alive()) {
            return;
        }
        if let Ok(c) = self
            .location(app)
            .and_then(|host| connect(app, &host, false, false))
        {
            *slot = Some(c);
        }
    }

    /// `reconnect_for_cleanup` for a lost legacy connection: reap what no
    /// window shows, and keep the connection only while detached panes of
    /// that host may still be attached. False: a worker's host still runs
    /// but did not answer, so its sessions need another try.
    #[cfg(windows)]
    fn reconnect_legacy(
        &self,
        app: &AppHandle,
        dir: &std::path::Path,
        asked: std::time::Instant,
    ) -> bool {
        let _slot = self.client.lock().unwrap();
        // Every pane waiting for this host asks. While one attempt ran into
        // its timeout the others queued for the slot, and share its result.
        if self.discovery.failed_since(dir, asked) {
            return false;
        }
        // The map is empty by now, so the reap would close the panes a quit
        // leaves running (SWA-57).
        if quitting(app) {
            return true;
        }
        let mut clients = self.legacy.lock().unwrap().clone();
        clients.retain(|c| c.dir == dir);
        // Someone else was first. A second connection would kick that one.
        if clients.iter().any(|c| c.conn.is_alive()) {
            return true;
        }
        // `lost` may not have run yet. Its panes must be off the map, or the
        // reap below would take them for shown and leave them running.
        for c in &clients {
            c.sink.end_panes();
        }
        let worker = launch::is_boot_dir(dir);
        // Nobody has seen its list, so the reap would close every session.
        // `settle` takes the list.
        if worker && !self.detached.lock().unwrap().knows(dir) {
            return true;
        }
        let host = launch::HostDir::found(dir.to_owned());
        match connect(app, &host, false, false) {
            Ok(c) => self.legacy.lock().unwrap().push(c),
            Err(e) if worker && launch::endpoint_may_be_live(&host) => {
                self.discovery.record_discovery_failure(dir, &e);
                return false;
            }
            Err(_) => return true,
        }
        self.discovery.forget(dir);
        self.retire_idle();
        true
    }

    fn mark_booted(&self) {
        *self.booted.lock().unwrap() = true;
        self.booted_cv.notify_all();
    }

    /// Whether the boot connection finished. A cold start may take long.
    #[cfg(windows)]
    fn discovered(&self) -> bool {
        let (done, _) = self
            .booted_cv
            .wait_timeout_while(
                self.booted.lock().unwrap(),
                std::time::Duration::from_secs(30),
                |done| !*done,
            )
            .unwrap();
        *done
    }

    /// The worker's panes, asking a host that did not answer before again:
    /// the user's "Try again" has to be able to succeed.
    #[cfg(windows)]
    pub(crate) fn adopted_worker_panes(
        &self,
        app: &AppHandle,
        expected: &[(String, String)],
    ) -> Result<Vec<(String, String)>, &'static str> {
        if !self.discovered() {
            return Err("host-discovery-timeout");
        }
        let _slot = self.client.lock().unwrap();
        self.note_unconnected_workers(app)
            .map_err(|_| "host-note")?;
        let snapshot = self.detached.lock().unwrap().list_at_rest();
        self.discovery
            .settle_takeover(snapshot, expected, |dir| self.readopt(app, dir, false))?;
        // A disconnected pipe must never mask an already visible
        // replacement generation by overwriting its detached list.
        let before = self
            .detached
            .lock()
            .unwrap()
            .list_at_rest()
            .ok_or("host-busy")?;
        self.discovery.verified(true, before, expected)?;
        // Off the detached list does not mean ended: an attach may have
        // failed. Only the hosts know, so ask them as well.
        let unseen = self.discovery.worker_list(
            || self.unseen_worker_panes(app),
            |dir| self.readopt(app, dir, true),
        )?;
        let mut panes = self
            .detached
            .lock()
            .unwrap()
            .list_at_rest()
            .ok_or("host-busy")?;
        for (_, pane) in unseen {
            if !panes.iter().any(|p| p.terminal_id == pane.terminal_id) {
                panes.push(pane);
            }
        }
        self.discovery.verified(true, panes, expected)
    }

    /// A connection may have been lost since the boot connection. Without it
    /// "not listed" would not mean "ended".
    #[cfg(windows)]
    fn note_unconnected_workers(&self, app: &AppHandle) -> Result<(), String> {
        let local = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
        let running = launch::running(&local, std::path::Path::new(""));
        for dir in running.map_err(|e| e.to_string())? {
            let connected = |c: &Client| c.dir == dir && c.conn.is_alive();
            if launch::is_boot_dir(&dir) && !self.legacy.lock().unwrap().iter().any(connected) {
                self.discovery
                    .record_discovery_failure(&dir, "not connected");
            }
        }
        Ok(())
    }

    /// What the worker hosts still run without this app showing or awaiting
    /// it, with the connection of each. An error if one cannot be asked.
    /// Called with the `client` slot held, so it must not use `all`. The app
    /// only attaches to worker hosts, so the slot never holds one.
    #[cfg(windows)]
    fn unseen_worker_panes(
        &self,
        app: &AppHandle,
    ) -> WorkerListResult<Vec<(Client, detached::DetachedPane)>> {
        let workers = self.legacy.lock().unwrap().clone().into_iter();
        let mut out = Vec::new();
        // One that has ended runs nothing. Its connection may still be listed.
        let running = |c: &Client| {
            c.conn.is_alive()
                || launch::endpoint_may_be_live(&launch::HostDir::found(c.dir.clone()))
        };
        for client in workers.filter(|c| launch::is_boot_dir(&c.dir) && running(c)) {
            let unseen = self.unseen_on(app, &client).map_err(|error| {
                let lost = (!client.conn.is_alive()).then(|| client.dir.clone());
                (lost, error)
            })?;
            out.extend(unseen.into_iter().map(|p| (client.clone(), p)));
        }
        Ok(out)
    }

    /// `detached::unseen` for one host.
    #[cfg(windows)]
    fn unseen_on(
        &self,
        app: &AppHandle,
        client: &Client,
    ) -> Result<Vec<detached::DetachedPane>, String> {
        let state = app
            .try_state::<crate::pty::AppState>()
            .ok_or("not started")?;
        let listed = client.conn.list(conn::REQUEST_TIMEOUT)?;
        // In this order: a pane is wanted until it appears in the map. Not
        // nested, because `reap` takes these two locks the other way round.
        let waiting = self.detached.lock().unwrap().wanted();
        let shown = {
            let terminals = state.terminals.lock().unwrap();
            let panes = terminals.iter();
            panes
                .map(|(id, t)| (id.clone(), t.spawn_id.clone()))
                .collect()
        };
        Ok(detached::unseen(&listed, &client.dir, &waiting, &shown))
    }

    /// Before the user starts without a verified takeover: no worker host
    /// may keep running sessions this app cannot see, or opening them here
    /// would run them twice.
    #[cfg(windows)]
    pub(crate) fn end_hidden_workers(&self, app: &AppHandle) -> Result<(), String> {
        if !self.discovered() {
            return Err("Terminal host discovery still runs".into());
        }
        let _slot = self.client.lock().unwrap();
        self.note_unconnected_workers(app)?;
        self.discovery.settle(
            |dir| self.readopt(app, dir, false),
            Some(&|dir| {
                eprintln!("[host] ending unreachable worker host {}", dir.display());
                launch::end(&launch::HostDir::found(dir.to_owned()))
            }),
        )?;
        for (client, pane) in self.unseen_worker_panes(app).map_err(|(_, e)| e)? {
            eprintln!("[host] closing {}, which no window shows", pane.terminal_id);
            client.conn.kill(&pane.terminal_id);
            client.conn.flush(conn::REQUEST_TIMEOUT)?;
        }
        Ok(())
    }

    /// Connect to a worker host again and take its panes as at boot. Called
    /// with the `client` slot held, like every other connect.
    #[cfg(windows)]
    fn readopt(
        &self,
        app: &AppHandle,
        dir: &std::path::Path,
        require_reply: bool,
    ) -> Result<(), String> {
        let host = launch::HostDir::found(dir.to_owned());
        // Out of the list first, so that losing it on purpose does not
        // start a cleanup that would close the panes.
        self.legacy.lock().unwrap().retain(|c| {
            if c.dir == dir {
                c.sink.end_panes();
                c.conn.close();
            }
            c.dir != dir
        });
        if !require_reply && !launch::endpoint_may_be_live(&host) {
            self.detached.lock().unwrap().drop_host(dir);
            return Ok(());
        }
        // Until the new list is there the old entries stay. They keep an
        // opened pane from starting its session a second time.
        let client = connect_once(app, &host, false)?;
        // Dropping a client does not hang up.
        adopt(app, &client).inspect_err(|_| client.conn.close())?;
        greet(app, &client);
        self.legacy.lock().unwrap().push(client);
        Ok(())
    }

    fn wait_booted(&self) {
        let guard = self.booted.lock().unwrap();
        let _ = self
            .booted_cv
            .wait_timeout_while(guard, BOOT_WAIT, |done| !*done);
    }

    /// Close detached panes, each over its own host's connection.
    #[cfg(windows)]
    fn close(&self, panes: &[detached::DetachedPane]) {
        if !panes.is_empty() {
            let clients = self.all();
            for p in panes {
                if let Some(c) = clients.iter().find(|c| c.dir == p.host) {
                    c.conn.kill(&p.terminal_id);
                }
            }
        }
        self.retire_idle();
    }

    /// A detached pane `create_terminal` may attach to, with the connection
    /// of the host that runs it. Single use (`Detached::take`); the ticket
    /// must live until the attach is answered. An error means that the
    /// worker's host still runs but cannot be reached: the pane stays
    /// detached, and a new process would run its session twice.
    #[cfg(windows)]
    #[allow(clippy::type_complexity)]
    pub fn take_detached(
        &self,
        app: &AppHandle,
        id: &str,
    ) -> Result<Option<(detached::DetachedPane, Client, AttachTicket)>, String> {
        let Some(host) = self.detached.lock().unwrap().host(id) else {
            return Ok(None);
        };
        // Before `all`, which waits for the slot as well.
        let asked = std::time::Instant::now();
        let connected = || self.all().into_iter().find(|c| c.dir == host);
        let mut client = connected();
        if client.is_none()
            && launch::is_boot_dir(&host)
            && launch::endpoint_may_be_live(&launch::HostDir::found(host.clone()))
        {
            // The connection was lost a moment ago. Waits for the reconnect
            // that is under way, or does it.
            self.reconnect_legacy(app, &host, asked);
            client = Some(connected().ok_or("the worker's host does not answer")?);
        }
        let mut detached = self.detached.lock().unwrap();
        let Some(pane) = detached.take(id) else {
            return Ok(None);
        };
        let Some(client) = client else {
            return Ok(None);
        };
        client
            .sink
            .attaching
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        detached.begin_attach(id, &host);
        drop(detached);
        let ticket = AttachTicket(client.sink.clone(), id.to_string());
        Ok(Some((pane, client, ticket)))
    }

    /// The attach was not answered with ok. True if only the connection to
    /// the worker's host broke: the pane still runs there and waits again.
    #[cfg(windows)]
    pub fn put_back(&self, client: &Client, pane: detached::DetachedPane) -> bool {
        let broken = launch::is_boot_dir(&client.dir) && !client.conn.is_alive();
        if broken {
            self.detached.lock().unwrap().put_back(pane);
        }
        broken
    }

    pub fn status(&self) -> HostStatus {
        #[cfg(windows)]
        let (connected, host_version, priority_unsupported) = match self.current() {
            Some(c) => (
                true,
                Some(c.conn.host_version.clone()),
                (!c.conn.priority).then(|| {
                    format!(
                        "The running terminal host ({}) predates process priority: panes already \
                         running on it stay unlimited until that host exits, and new panes run \
                         in-process (limited) meanwhile.",
                        c.conn.host_version
                    )
                }),
            ),
            None => (false, None, None),
        };
        #[cfg(not(windows))]
        let (connected, host_version, priority_unsupported) = (false, None, None);
        #[cfg(windows)]
        let older_hosts = {
            let legacy: Vec<String> = self
                .legacy
                .lock()
                .unwrap()
                .iter()
                .filter(|c| c.conn.is_alive())
                .map(|c| build_label(&c.dir))
                .collect();
            let unreachable: Vec<String> = self
                .discovery
                .unreachable
                .lock()
                .unwrap()
                .iter()
                .map(|(_, reason, _)| reason.clone())
                .collect();
            older_hosts_note(&legacy, &unreachable)
        };
        #[cfg(not(windows))]
        let older_hosts = None;
        HostStatus {
            enabled: self.enabled(),
            supported: cfg!(windows),
            connected,
            host_version,
            error: self.last_error.lock().unwrap().clone(),
            priority_unsupported,
            older_hosts,
        }
    }
}

/// Attempts per connect: covers a host that decided to idle out while we
/// connected (its pipe name lingers, a new host exits with code 3, and the
/// next attempt finds the file gone or the successor running).
#[cfg(windows)]
const CONNECT_ATTEMPTS: u32 = 3;
#[cfg(windows)]
const CONNECT_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(300);

/// Connect to the host of `host`, starting one when `start` is set (only
/// ever for this build's host). `adopt` (boot only): the host's panes join
/// the detached set instead of being reaped. Blocking: runs on
/// `create_terminal`'s blocking thread or a plain thread.
#[cfg(windows)]
fn connect(
    app: &AppHandle,
    host: &launch::HostDir,
    start: bool,
    adopt: bool,
) -> Result<Client, String> {
    let mut last = String::from("terminal host unavailable");
    for attempt in 0..CONNECT_ATTEMPTS {
        if attempt > 0 {
            std::thread::sleep(CONNECT_RETRY_DELAY);
        }
        match connect_once(app, host, start) {
            Ok(c) => {
                if !adopt {
                    // Dropping a client does not hang up.
                    reap(app, &c).inspect_err(|_| c.conn.close())?;
                } else if let Err(e) = self::adopt(app, &c) {
                    app.state::<HostHub>()
                        .discovery
                        .record_discovery_failure(&c.dir, &e);
                    eprintln!("[host] could not list surviving panes: {e}");
                }
                greet(app, &c);
                return Ok(c);
            }
            Err(e) if start => last = e,
            // Cleanup-only reconnect: no host, nothing to clean.
            Err(e) => return Err(e),
        }
    }
    Err(last)
}

/// Settings every connection starts with. Before any create on it (requests
/// are FIFO), so new hosted panes are born with the user's settings.
#[cfg(windows)]
fn greet(app: &AppHandle, c: &Client) {
    c.conn.set_priority(
        &app.state::<crate::child_priority::ChildPriority>()
            .settings(),
    );
    if let Some(port) = *app.state::<HostHub>().mcp_port.lock().unwrap() {
        c.conn.set_app_state(serde_json::json!({ "mcpPort": port }));
    }
}

#[cfg(windows)]
fn connect_once(app: &AppHandle, host: &launch::HostDir, start: bool) -> Result<Client, String> {
    let data_dir = host.data_dir.as_path();
    let sink = std::sync::Arc::new(AppSink {
        app: app.clone(),
        routes: Mutex::default(),
        conn: std::sync::OnceLock::new(),
        replays: PendingReplays::default(),
        attaching: std::sync::atomic::AtomicUsize::new(0),
        ending: Mutex::new(()),
    });
    let try_connect = |ep: &launch::Endpoint| {
        tauri::async_runtime::block_on(conn::Conn::connect(&ep.pipe, &ep.token, sink.clone()))
    };
    let existing = launch::read_endpoint(data_dir);
    let conn = match existing.as_ref().map(try_connect) {
        Some(Ok(c)) => c,
        // No file, or a stale one (host gone, pipe missing): start a host.
        Some(Err(e)) if !start => return Err(e),
        _ if !start => return Err("no terminal host running".into()),
        _ => {
            let ep = launch::start(host, existing.as_ref())?;
            prune(app, data_dir);
            try_connect(&ep)?
        }
    };
    let _ = sink.conn.set(conn.clone());
    Ok(Client {
        conn,
        sink,
        dir: data_dir.to_path_buf(),
    })
}

/// Remove the directories of host builds that no longer run (`current` is
/// this build's data dir and stays).
#[cfg(windows)]
fn prune(app: &AppHandle, current: &std::path::Path) {
    let Ok(local) = app.path().app_local_data_dir() else {
        return;
    };
    for dir in launch::prune(&local, current) {
        eprintln!("[host] removed unused host directory {}", dir.display());
    }
}

/// A host's build as users can tell it apart: the version directory's name
/// (`1.26.0-ab12…`); the crate's `hostVersion` does not change per release.
#[cfg(windows)]
fn build_label(dir: &std::path::Path) -> String {
    let versioned = dir
        .parent()
        .and_then(|p| p.file_name())
        .is_some_and(|n| n == launch::HOSTS_DIR);
    match dir.file_name() {
        Some(name) if versioned => name.to_string_lossy().into_owned(),
        _ => "of an unversioned build".to_string(),
    }
}

/// The status line's note on hosts of earlier builds.
#[cfg_attr(not(windows), allow(dead_code))]
fn older_hosts_note(legacy: &[String], unreachable: &[String]) -> Option<String> {
    let mut parts = Vec::new();
    if !legacy.is_empty() {
        parts.push(format!(
            "Panes from before the update or sign-in still run on the terminal host {} until \
             they are closed; new panes use the current host.",
            legacy.join(", ")
        ));
    }
    if !unreachable.is_empty() {
        parts.push(format!(
            "Another terminal host could not be reached ({}); its panes cannot be reopened.",
            unreachable.join("; ")
        ));
    }
    (!parts.is_empty()).then(|| parts.join(" "))
}

/// A fresh connection tracks no pane yet, so every host pane neither the
/// app's map nor the detached set holds is an orphan (see
/// `Conn::reap_orphans`): a create whose answer timed out, or the panes of
/// a lost connection. An error if a worker's host did not say what it runs.
#[cfg(windows)]
fn reap(app: &AppHandle, client: &Client) -> Result<(), String> {
    let Some(state) = app.try_state::<crate::pty::AppState>() else {
        return Ok(());
    };
    let hub = app.state::<HostHub>();
    // The desktop starts a session of the worker again on its own host, with
    // the same id. The id alone would keep the old process as well.
    if launch::is_boot_dir(&client.dir) {
        for p in hub.unseen_on(app, client)? {
            eprintln!("[host] closing {}, which no window shows", p.terminal_id);
            client.conn.kill(&p.terminal_id);
        }
        return Ok(());
    }
    let keep = |id: &str| {
        state.terminals.lock().unwrap().contains_key(id)
            || hub.detached.lock().unwrap().contains(id)
    };
    match client.conn.reap_orphans(keep, conn::REQUEST_TIMEOUT) {
        Ok(0) => {}
        Ok(n) => eprintln!("[host] closed {n} pane(s) no window shows"),
        Err(e) => eprintln!("[host] orphan check failed: {e}"),
    }
    Ok(())
}

/// Boot: everything the host runs survived the previous app instance (this
/// one has created nothing yet), so it all becomes the detached set.
#[cfg(windows)]
fn adopt(app: &AppHandle, client: &Client) -> Result<(), String> {
    let list = client.conn.list(conn::REQUEST_TIMEOUT)?;
    let dupes = app
        .state::<HostHub>()
        .detached
        .lock()
        .unwrap()
        .add(&list, &client.dir);
    for id in &dupes {
        client.conn.kill(id);
    }
    let n = list.len() - dupes.len();
    if n > 0 {
        eprintln!(
            "[host] {n} pane(s) on host {} survived the last app instance",
            client.conn.host_version
        );
    }
    Ok(())
}

/// Mirror fields a pane needs once its generation exists; they ride along
/// from `create` to the `spawned` event.
#[cfg(windows)]
pub struct PendingTerminal {
    pub(crate) agent_root: crate::agent_process::AgentRoot,
    pub(crate) task: Option<crate::task_guidance::Pane>,
    pub(crate) token: String,
    pub agent_id: Option<String>,
    pub cwd: std::path::PathBuf,
    pub worktree_mode: bool,
    pub repo_root: Option<String>,
    pub profile_dir: Option<std::path::PathBuf>,
}

/// Host traffic → app state. One per connection, so a reconnect starts with
/// an empty route table.
#[cfg(windows)]
pub struct AppSink {
    app: AppHandle,
    pub routes: Mutex<routes::Routes<PendingTerminal, tauri::ipc::Channel<crate::pty::PtyOut>>>,
    conn: std::sync::OnceLock<std::sync::Arc<conn::Conn>>,
    /// Attached generations whose replay frame has not arrived yet: the
    /// first frame becomes `PtyOut::Replay` with these facts.
    replays: PendingReplays<ReplayFacts>,
    /// Attaches in flight on this connection (`AttachTicket`).
    attaching: std::sync::atomic::AtomicUsize,
    /// Held while the panes of a lost connection are ended.
    ending: Mutex<()>,
}

#[cfg(windows)]
#[derive(Clone, Copy)]
struct ReplayFacts {
    cols: u16,
    rows: u16,
    truncated: bool,
}

#[cfg(windows)]
impl ReplayFacts {
    fn into_out(self, data: String) -> crate::pty::PtyOut {
        crate::pty::PtyOut::Replay {
            data,
            cols: self.cols,
            rows: self.rows,
            truncated: self.truncated,
        }
    }
}

/// Replay facts awaiting each attached generation's first data frame. The
/// flag mirrors "map non-empty" so every live data frame skips the lock and
/// the two key allocations (perf phase 3). Both writers run on the
/// connection's reader task, and the flag is written under the lock, so it
/// cannot miss an insert that precedes the frame it belongs to.
#[cfg_attr(not(windows), allow(dead_code))]
struct PendingReplays<T> {
    map: Mutex<std::collections::HashMap<(String, String), T>>,
    has_pending_replay: std::sync::atomic::AtomicBool,
}

impl<T> Default for PendingReplays<T> {
    fn default() -> Self {
        PendingReplays {
            map: Mutex::default(),
            has_pending_replay: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
impl<T> PendingReplays<T> {
    fn insert(&self, terminal_id: &str, spawn_id: &str, facts: T) {
        let mut map = self.map.lock().unwrap();
        map.insert((terminal_id.to_string(), spawn_id.to_string()), facts);
        self.has_pending_replay
            .store(true, std::sync::atomic::Ordering::Release);
    }

    fn take(&self, terminal_id: &str, spawn_id: &str) -> Option<T> {
        use std::sync::atomic::Ordering;
        if !self.has_pending_replay.load(Ordering::Acquire) {
            return None;
        }
        let mut map = self.map.lock().unwrap();
        let facts = map.remove(&(terminal_id.to_string(), spawn_id.to_string()));
        if map.is_empty() {
            self.has_pending_replay.store(false, Ordering::Release);
        }
        facts
    }

    #[cfg(test)]
    fn flagged(&self) -> bool {
        self.has_pending_replay
            .load(std::sync::atomic::Ordering::Acquire)
    }
}

#[cfg(windows)]
fn quitting(app: &AppHandle) -> bool {
    app.try_state::<crate::pty::AppState>()
        .is_some_and(|s| s.quitting.load(std::sync::atomic::Ordering::SeqCst))
}

#[cfg(windows)]
impl AppSink {
    /// The connection is gone, so every pane shown over it ends. Returns
    /// only once they are off the map, also if another thread got here first.
    fn end_panes(&self) {
        let _ending = self.ending.lock().unwrap();
        let ended = self.routes.lock().unwrap().drain();
        for (terminal_id, spawn_id, channel) in ended {
            crate::pty::finish_generation(&self.app, &terminal_id, &spawn_id, -1, &channel);
        }
    }
}

#[cfg(windows)]
impl conn::Sink for AppSink {
    fn spawned(&self, terminal_id: &str, spawn_id: &str, pid: Option<u32>) {
        let pending = self
            .routes
            .lock()
            .unwrap()
            .on_spawned(terminal_id, spawn_id);
        let Some(conn) = self.conn.get() else {
            return;
        };
        match pending {
            Some(p) => {
                crate::pty::register_hosted(&self.app, terminal_id, spawn_id, pid, p, conn.clone())
            }
            // Nobody waits for it any more (its `create` timed out): until
            // phase 3 can attach, it would run invisibly in the host.
            None => {
                eprintln!("[host] closing unrequested pane {terminal_id}");
                conn.kill(terminal_id);
            }
        }
    }

    fn attached(&self, terminal_id: &str, facts: &serde_json::Value) {
        let spawn_id = facts["spawnId"].as_str().unwrap_or("");
        let pending = self
            .routes
            .lock()
            .unwrap()
            .on_spawned(terminal_id, spawn_id);
        let Some(conn) = self.conn.get() else {
            return;
        };
        let Some(p) = pending else {
            // Its `create_terminal` gave up (timeout). The pane already left
            // the detached set (`take`), so nothing could attach it again,
            // and a live connection never reaps: it would run unseen and
            // keep the host from idling out. Same rule as `spawned`.
            eprintln!("[host] closing unclaimed attach {terminal_id}");
            conn.kill(terminal_id);
            return;
        };
        let pid = facts["pid"].as_u64().map(|p| p as u32);
        crate::pty::register_hosted(&self.app, terminal_id, spawn_id, pid, p, conn.clone());
        let replay = ReplayFacts {
            cols: facts["cols"].as_u64().unwrap_or(80) as u16,
            rows: facts["rows"].as_u64().unwrap_or(24) as u16,
            truncated: facts["truncated"].as_bool().unwrap_or(false),
        };
        if facts["replayBytes"].as_u64().unwrap_or(0) > 0 {
            self.replays.insert(terminal_id, spawn_id, replay);
        } else if let Some(channel) = self.routes.lock().unwrap().route(terminal_id, spawn_id) {
            // Nothing to replay; the renderer still learns the size.
            let _ = channel.send(replay.into_out(String::new()));
        }
    }

    fn data(&self, terminal_id: &str, spawn_id: &str, bytes: Vec<u8>) {
        let Some(channel) = self
            .routes
            .lock()
            .unwrap()
            .route(terminal_id, spawn_id)
            .cloned()
        else {
            return;
        };
        // The host's flusher only emits whole UTF-8 strings (SWA-54
        // `take_valid_utf8`), so this never splits a character and takes
        // the frame's buffer as is. The fallback is practically
        // unreachable; it keeps the byte length, so the renderer (which
        // acks the UTF-8 length it received) acks exactly what the host's
        // gate counted. Logged.
        let text = String::from_utf8(bytes).unwrap_or_else(|e| {
            eprintln!("[host] non-UTF-8 output frame for {terminal_id}, decoded lossily");
            decode_same_len(e.as_bytes())
        });
        let replay = self.replays.take(terminal_id, spawn_id);
        match replay {
            Some(r) => {
                crate::pty::deliver_replay(&self.app, terminal_id, r.into_out(text), &channel)
            }
            None => crate::pty::deliver_output(&self.app, terminal_id, text, &channel),
        }
    }

    fn removed(&self, terminal_id: &str, spawn_id: &str) {
        if let Some(hub) = self.app.try_state::<HostHub>() {
            hub.detached.lock().unwrap().gone(terminal_id, spawn_id);
        }
        crate::pty::drop_generation(&self.app, terminal_id, spawn_id);
    }

    fn exit(&self, terminal_id: &str, spawn_id: &str, exit_code: i32) {
        if let Some(hub) = self.app.try_state::<HostHub>() {
            hub.detached.lock().unwrap().gone(terminal_id, spawn_id);
        }
        let channel = self.routes.lock().unwrap().take(terminal_id, spawn_id);
        if let Some(channel) = channel {
            crate::pty::finish_generation(&self.app, terminal_id, spawn_id, exit_code, &channel);
        }
        // The last pane of an older host may just have ended.
        if let Some(hub) = self.app.try_state::<HostHub>() {
            hub.retire_idle();
        }
    }

    fn input_dropped(&self, terminal_id: &str) {
        use tauri::Emitter;
        let _ = self.app.emit("pty:input-dropped", terminal_id);
    }

    fn lost(&self) {
        // First, so that whoever finds the connection gone from the hub also
        // finds its panes ended.
        self.end_panes();
        let held = match (self.app.try_state::<HostHub>(), self.conn.get()) {
            (Some(hub), Some(conn)) => hub.forget(conn),
            _ => Held::Neither,
        };
        // The host may live on (a write deadline, a kick): its PTYs for the
        // panes just ended would keep running and keep it from idling out.
        // Reconnect to clean up, without starting a host; off the reader
        // task, because connecting blocks. Only for the slot's connection: a
        // replaced one was kicked by its successor, which reaped on connect,
        // and a retired one was closed on purpose.
        if matches!(held, Held::Neither) {
            return;
        }
        // Quitting: the cleanup reconnect would reap the panes a "keep
        // terminals running" quit leaves in the host (SWA-57), and a
        // closing quit already flushed its kills.
        if quitting(&self.app) {
            return;
        }
        let app = self.app.clone();
        std::thread::spawn(move || {
            if let Some(hub) = app.try_state::<HostHub>() {
                match held {
                    Held::Current => hub.reconnect_for_cleanup(&app),
                    Held::Legacy(dir) => {
                        // Ends with the host at the latest.
                        let mut pause = std::time::Duration::from_secs(1);
                        let now = std::time::Instant::now;
                        while !hub.reconnect_legacy(&app, &dir, now()) {
                            std::thread::sleep(pause);
                            pause = (pause * 2).min(std::time::Duration::from_secs(60));
                        }
                    }
                    Held::Neither => {}
                }
            }
        });
    }
}

fn settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join("terminal-host.json"))
        .map_err(|e| e.to_string())
}

/// Boot: load the switch. A host that is already running (it outlived the
/// previous app instance) is connected right away, in the background, so
/// its panes can be reattached; otherwise the host starts lazily with the
/// first pane. With the switch off, a surviving host is swept instead.
pub fn init(app: &AppHandle) {
    let hub = app.state::<HostHub>();
    if let Ok(path) = settings_path(app) {
        *hub.settings.lock().unwrap() = settings::load(&path);
    }
    #[cfg(windows)]
    {
        let app = app.clone();
        if hub.enabled() {
            crate::prof::spawn_named("host-boot", move || boot(&app));
        } else {
            crate::prof::spawn_named("host-sweep", move || sweep(&app));
        }
    }
    #[cfg(not(windows))]
    hub.mark_booted();
}

/// The switch is off, but the previous instance may have crashed with it
/// on: its host then still runs those panes, and with nothing to attach
/// them it would never idle out, so the shells would live until logout.
/// Close them all and hang up (never start a host for this). Under the
/// slot lock like `reconnect_for_cleanup`, so a pane created right after
/// the user turns the switch on cannot be reaped.
#[cfg(windows)]
fn sweep(app: &AppHandle) {
    let hub = app.state::<HostHub>();
    {
        let _slot = hub.client.lock().unwrap();
        for host in every_host(app, &hub) {
            if let Ok(c) = connect(app, &host, false, false) {
                let _ = c.conn.flush(conn::REQUEST_TIMEOUT);
                c.conn.close();
            }
        }
    }
    hub.mark_booted();
}

/// This build's host (if it can be located) and every other host found on
/// disk, this build's first.
#[cfg(windows)]
fn every_host(app: &AppHandle, hub: &HostHub) -> Vec<launch::HostDir> {
    let current = hub.location(app).ok();
    let Ok(local) = app.path().app_local_data_dir() else {
        return current.into_iter().collect();
    };
    let current_dir = current
        .as_ref()
        .map_or_else(|| local.clone(), |h| h.data_dir.clone());
    let others = launch::others(&local, &current_dir)
        .into_iter()
        .map(launch::HostDir::found);
    current.into_iter().chain(others).collect()
}

#[cfg(windows)]
fn boot(app: &AppHandle) {
    let hub = app.state::<HostHub>();
    {
        let mut slot = hub.client.lock().unwrap();
        let current = hub.location(app).ok();
        for host in every_host(app, &hub) {
            let this_build = current.as_ref() == Some(&host);
            match connect(app, &host, false, true) {
                Ok(c) if this_build => *slot = Some(c),
                Ok(c) => hub.legacy.lock().unwrap().push(c),
                Err(_) if this_build => {}
                // A discovery file whose host is gone is pruned below; one
                // that runs but refuses us (a protocol we no longer speak)
                // keeps its panes out of reach, which Settings says.
                Err(e) if launch::endpoint_may_be_live(&host) => {
                    eprintln!(
                        "[host] host at {} unreachable: {e}",
                        host.data_dir.display()
                    );
                    hub.discovery.record_discovery_failure(&host.data_dir, &e);
                }
                Err(_) => {}
            }
        }
        if let Some(current) = &current {
            prune(app, &current.data_dir);
        }
    }
    hub.retire_idle();
    hub.mark_booted();
    // The renderer reports `keep` once it loaded the saved workspaces; if
    // it never does, detached panes would run unseen and keep the host
    // from idling out.
    if !hub.detached.lock().unwrap().list().is_empty() {
        let app = app.clone();
        std::thread::spawn(move || {
            let began = std::time::Instant::now();
            loop {
                let left = app
                    .try_state::<crate::remote_boot::Handoff>()
                    .map_or(KEEP_DEADLINE.saturating_sub(began.elapsed()), |h| {
                        h.keep_left(began, KEEP_DEADLINE)
                    });
                if left.is_zero() {
                    break;
                }
                std::thread::sleep(left);
            }
            let hub = app.state::<HostHub>();
            let expired = hub.detached.lock().unwrap().expire();
            if !expired.is_empty() {
                eprintln!(
                    "[host] no keep report; closing {} detached pane(s)",
                    expired.len()
                );
                hub.close(&expired);
            }
        });
    }
}

/// The MCP port the previous app instance used, if the host remembers one:
/// binding it again keeps the surviving panes' `SWARMTERM_MCP_URL` valid.
pub fn preferred_mcp_port(app: &AppHandle) -> Option<u16> {
    #[cfg(windows)]
    {
        let hub = app.state::<HostHub>();
        hub.wait_booted();
        // Every host the previous instance used stored the same port; this
        // build's host first, an older one if only that survived.
        hub.all().iter().find_map(|c| {
            c.conn.app_state["mcpPort"]
                .as_u64()
                .and_then(|p| u16::try_from(p).ok())
        })
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        None
    }
}

/// Remember the bound MCP port and store it in the host (now and on every
/// later connection).
pub async fn publish_mcp_port(app: &AppHandle, port: u16) {
    *app.state::<HostHub>().mcp_port.lock().unwrap() = Some(port);
    #[cfg(windows)]
    {
        let app = app.clone();
        publish_to_hosts(port, move || app.state::<HostHub>().all()).await;
    }
}

/// all() waits for the slot that takeover holds until its pipe tasks
/// answer. Leave the runtime free to run them, even on one CPU.
#[cfg(windows)]
async fn publish_to_hosts(port: u16, clients: impl FnOnce() -> Vec<Client> + Send + 'static) {
    if let Ok(connected) = tokio::task::spawn_blocking(clients).await {
        for c in connected {
            c.conn.set_app_state(serde_json::json!({ "mcpPort": port }));
        }
    }
}

/// Panes that survived the last app instance and wait for their workspace.
#[tauri::command]
pub async fn terminal_host_detached(app: AppHandle) -> Vec<detached::DetachedPane> {
    tauri::async_runtime::spawn_blocking(move || {
        let hub = app.state::<HostHub>();
        hub.wait_booted();
        let mut list = hub.detached.lock().unwrap().list();
        if !list.is_empty() {
            let profiles = crate::accounts::list(&app).unwrap_or_default();
            for pane in &mut list {
                pane.for_renderer(&profiles);
            }
        }
        list
    })
    .await
    .unwrap_or_default()
}

/// The renderer loaded the saved workspaces: `ids` are every pane id they
/// reference. Detached panes outside it can never be shown and are closed.
///
/// Synchronous commands run on the UI thread (SWA-85). The `detached` set is
/// updated inline, so the order against a following `create_terminal`
/// attach is the IPC order, but the close goes to its own thread: it
/// waits on the `client` slot, which a connect (host start, `list`/`reap`
/// with `REQUEST_TIMEOUT`) can hold for seconds.
#[tauri::command]
pub fn terminal_host_keep(app: AppHandle, ids: Vec<String>) {
    let ids: std::collections::HashSet<String> = ids.into_iter().collect();
    let close = app.state::<HostHub>().detached.lock().unwrap().keep(&ids);
    close_off_thread(app, close);
}

/// A saved workspace was forgotten: close its detached panes. Off the UI
/// thread like `terminal_host_keep`.
#[tauri::command]
pub fn terminal_host_release(app: AppHandle, ids: Vec<String>) {
    let close = app
        .state::<HostHub>()
        .detached
        .lock()
        .unwrap()
        .release(&ids);
    close_off_thread(app, close);
}

#[cfg(windows)]
fn close_off_thread(app: AppHandle, close: Vec<detached::DetachedPane>) {
    if close.is_empty() {
        // `close` would only run `retire_idle`, which takes short locks.
        app.state::<HostHub>().retire_idle();
        return;
    }
    std::thread::spawn(move || app.state::<HostHub>().close(&close));
}

#[cfg(not(windows))]
fn close_off_thread(_: AppHandle, close: Vec<detached::DetachedPane>) {
    drop(close);
}

#[tauri::command]
pub fn terminal_host_get_settings(hub: tauri::State<'_, HostHub>) -> HostSettings {
    hub.settings.lock().unwrap().clone()
}

#[tauri::command]
pub fn terminal_host_set_settings(
    app: AppHandle,
    settings: HostSettings,
) -> Result<HostSettings, String> {
    settings::save(&settings_path(&app)?, &settings)?;
    let hub = app.state::<HostHub>();
    *hub.settings.lock().unwrap() = settings.clone();
    if !settings.enabled {
        *hub.last_error.lock().unwrap() = None;
    }
    Ok(settings)
}

/// Async, so it runs off the main thread: Settings polls it while open,
/// and `status` waits on the client lock, which a connect can hold for
/// seconds (host start, retries).
#[tauri::command]
pub async fn terminal_host_status(app: AppHandle) -> Result<HostStatus, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<HostHub>().status())
        .await
        .map_err(|e| e.to_string())
}

/// Whether new panes may go to a host that announced (or not) the
/// `priority` capability: an older host would run them unlimited.
#[cfg(windows)]
fn spawn_on_host(priority: bool, host_version: &str) -> bool {
    if !priority {
        eprintln!("[host] host {host_version} lacks process priority: new panes run in-process");
    }
    priority
}

#[cfg(all(test, windows))]
mod capability_tests {
    use super::{conn::has_cap, spawn_on_host};
    use serde_json::json;

    /// A host from before ADR 0005: `for_spawn` falls back to in-process.
    #[test]
    fn old_host_without_priority_is_not_used_for_new_panes() {
        let old = json!({"ok": true, "hostVersion": "1.24.2", "capabilities": ["flow-control"]});
        let p = has_cap(&old, swarmterm_host::protocol::PRIORITY);
        assert!(!p);
        assert!(!spawn_on_host(p, "1.24.2"));
        let none = json!({"ok": true, "hostVersion": "1.0.0"});
        assert!(!spawn_on_host(
            has_cap(&none, swarmterm_host::protocol::PRIORITY),
            "1.0.0"
        ));
        let new = json!({"ok": true, "capabilities": ["flow-control", swarmterm_host::protocol::PRIORITY]});
        assert!(spawn_on_host(
            has_cap(&new, swarmterm_host::protocol::PRIORITY),
            "x"
        ));
    }
}

/// Decodes `bytes` replacing every invalid byte with one `?`, so the result
/// has exactly `bytes.len()` UTF-8 bytes. `from_utf8_lossy` would put a
/// 3-byte U+FFFD per invalid sequence and the renderer would ack more than
/// the host's flow gate counted.
fn decode_same_len(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    for chunk in bytes.utf8_chunks() {
        out.push_str(chunk.valid());
        out.extend(std::iter::repeat_n('?', chunk.invalid().len()));
    }
    out
}

#[cfg(test)]
mod older_hosts_tests {
    use super::older_hosts_note;

    #[cfg(windows)]
    #[test]
    fn takeover_checks_existing_generation_before_rediscovery_can_empty_the_list() {
        use super::{detached::Detached, Discovery};
        use std::cell::RefCell;
        let boot = std::path::Path::new("host/1.0.0-abc-boot");
        let discovery = Discovery::default();
        discovery.record_discovery_failure(boot, "not connected");
        let panes = RefCell::new(Detached::default());
        panes.borrow_mut().add(
            &[serde_json::json!({"terminalId": "pane", "spawnId": "replacement"})],
            boot,
        );
        let rediscover = |dir: &std::path::Path| {
            panes.borrow_mut().add(&[], dir);
            Ok(())
        };
        let snapshot = panes.borrow().list_at_rest();
        let original = [("pane".into(), "original".into())];
        let result = discovery.settle_takeover(snapshot, &original, rediscover);
        assert_eq!(result, Err("host-generation"));
        assert!(panes.borrow().contains("pane"));

        let snapshot = panes.borrow().list_at_rest();
        let matching = [("pane".into(), "replacement".into())];
        discovery
            .settle_takeover(snapshot, &matching, rediscover)
            .unwrap();
        assert!(panes.borrow().list().is_empty());
        assert!(discovery.hidden_workers().is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn takeover_subcodes_exclude_host_details() {
        use super::Discovery;
        let discovery = Discovery::default();
        assert_eq!(
            discovery.settle_takeover(None, &[], |_| unreachable!()),
            Err("host-busy")
        );
        let boot = std::path::Path::new("host/1.0.0-abc-boot");
        discovery.record_discovery_failure(boot, "not connected");
        assert_eq!(
            discovery.settle_takeover(Some(vec![]), &[], |_| Err("private".into())),
            Err("host-settle")
        );
        assert_eq!(Discovery::list_failure("private", true), "host-retry-list");
        assert_eq!(
            Discovery::list_failure("host-timeout", true),
            "host-retry-timeout"
        );
    }

    #[cfg(windows)]
    #[test]
    fn worker_list_recovers_once_only_from_a_lost_connection() {
        use super::Discovery;
        use std::cell::Cell;
        let boot = std::path::PathBuf::from("host/1.0.0-abc-boot");
        for (error, persistent, expected_calls, expected) in [
            ("host-lost", false, 2, Ok(3)),
            ("target-gone", false, 2, Ok(3)),
            ("host-lost", true, 2, Err("host-retry-lost")),
            ("host-timeout", false, 1, Err("host-list-timeout")),
            ("invalid reply", false, 1, Err("host-list")),
        ] {
            let discovery = Discovery::default();
            let calls = Cell::new(0);
            let reconnected = Cell::new(false);
            let result = discovery.worker_list(
                || {
                    calls.set(calls.get() + 1);
                    if !reconnected.get() || persistent {
                        Err((Some(boot.clone()), error.to_string()))
                    } else {
                        Ok(3)
                    }
                },
                |dir| {
                    assert_eq!(dir, boot);
                    assert!(!reconnected.replace(true));
                    Ok(())
                },
            );
            assert_eq!(calls.get(), expected_calls, "{error}");
            assert_eq!(result, expected);
        }
    }

    #[cfg(windows)]
    #[test]
    fn lost_worker_must_answer_and_still_match_the_reported_generation() {
        use super::{detached::Detached, Discovery};
        let boot = std::path::PathBuf::from("host/1.0.0-abc-boot");
        let discovery = Discovery::default();
        let live = || Err::<(), _>((None, "host-lost".to_string()));
        assert_eq!(
            discovery.worker_list(live, |_| unreachable!()),
            Err("host-list-lost")
        );
        let lost = || Err::<(), _>((Some(boot.clone()), "host-lost".to_string()));
        assert_eq!(
            discovery.worker_list(lost, |_| Err("offline".into())),
            Err("host-reconnect")
        );
        assert_eq!(
            discovery.hidden_workers().as_slice(),
            std::slice::from_ref(&boot)
        );
        assert_eq!(
            discovery.worker_list(|| Ok(()), |_| unreachable!()),
            Err("host-hidden")
        );

        let mut panes = Detached::default();
        panes.add(
            &[
                serde_json::json!({"terminalId": "pane", "spawnId": "replacement",
                "meta": {"bootIdentity": "worker"}}),
            ],
            &boot,
        );
        discovery.forget(&boot);
        let expected = [("pane".into(), "original".into())];
        let listed = discovery
            .worker_list(|| Ok(panes.list()), |_| unreachable!())
            .unwrap();
        assert_eq!(
            discovery.verified(true, listed, &expected),
            Err("host-generation")
        );
    }

    #[cfg(windows)]
    #[test]
    fn stale_legacy_endpoint_and_unrelated_failure_do_not_veto_current_handoff() {
        use super::{detached::Detached, launch, Discovery};
        let temp = tempfile::tempdir().unwrap();
        let host = launch::HostDir::found(temp.path().join("host").join("old-version"));
        std::fs::create_dir_all(&host.data_dir).unwrap();
        let endpoint = serde_json::json!({
            "pid": std::process::id(), "token": "stale", "pipe": "unused"
        });
        std::fs::write(
            host.data_dir.join(launch::ENDPOINT_FILE),
            endpoint.to_string(),
        )
        .unwrap();
        assert!(launch::is_running(std::process::id()));
        assert!(!launch::endpoint_may_be_live(&host));

        let discovery = Discovery::default();
        let mut panes = Detached::default();
        discovery.record_discovery_failure(&host.data_dir, "legacy server unreachable");
        assert!(discovery.verified(true, panes.list(), &[]).is_ok());
        let expected = [("pane".to_string(), "generation".to_string())];
        // Every worker host was asked, so a pane that is not listed ended.
        assert_eq!(
            discovery.verified(true, panes.list(), &expected),
            Ok(Vec::new())
        );
        panes.add(
            &[serde_json::json!({"terminalId": "pane", "spawnId": "generation"})],
            &temp.path().join("current"),
        );
        assert_eq!(
            discovery.verified(false, panes.list(), &expected),
            Err("host-discovery-timeout")
        );
        assert!(discovery.verified(true, panes.list(), &expected).is_ok());
        let boot = temp.path().join("host").join("1.0.0-abc-boot");
        discovery.record_discovery_failure(&boot, "worker host list timed out");
        assert!(discovery.verified(true, panes.list(), &[]).is_err());
        assert!(discovery.verified(true, panes.list(), &expected).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn a_hidden_worker_host_is_asked_again_and_ended_only_when_forced() {
        use super::Discovery;
        use std::cell::Cell;
        let dir = std::path::Path::new(r"C:\data\host");
        let (boot, old) = (dir.join("1.0.0-abc-boot"), dir.join("0.9.0-abc"));
        let seen = |d: &Discovery| d.verified(true, Vec::new(), &[]).is_ok();
        let lost = || {
            let d = Discovery::default();
            d.record_discovery_failure(&old, "old protocol");
            d.record_discovery_failure(&boot, "first");
            d.record_discovery_failure(&boot, "again");
            assert_eq!(d.hidden_workers(), std::slice::from_ref(&boot));
            d
        };
        // "Try again" reaches it, or leaves everything as it was.
        let d = lost();
        let asked = std::time::Instant::now();
        assert!(!d.failed_since(&dir.join("other-boot"), asked));
        d.settle(|_| Err("busy".into()), None).unwrap();
        assert!(!seen(&d));
        // Who asked before that attempt shares its result.
        assert!(d.failed_since(&boot, asked));
        let later = std::time::Instant::now() + std::time::Duration::from_millis(1);
        assert!(!d.failed_since(&boot, later));
        d.settle(
            |asked| (asked == boot).then_some(()).ok_or("other".into()),
            None,
        )
        .unwrap();
        assert!(seen(&d));
        assert_eq!(d.unreachable.lock().unwrap().len(), 1);
        // "Start anyway" ends only a host that stays out of reach.
        let d = lost();
        let ended = Cell::new(0);
        let end = |asked: &std::path::Path| {
            assert_eq!(asked, boot);
            ended.set(ended.get() + 1);
            if ended.get() == 1 {
                return Err("access denied".to_string());
            }
            Ok(())
        };
        assert!(d.settle(|_| Err("busy".into()), Some(&end)).is_err());
        assert!(!seen(&d));
        d.settle(|_| Err("busy".into()), Some(&end)).unwrap();
        assert!(seen(&d));
        let d = lost();
        d.settle(|_| Ok(()), Some(&end)).unwrap();
        assert!(seen(&d));
        assert_eq!(ended.get(), 2);
    }

    #[test]
    fn the_note_names_running_and_unreachable_older_hosts() {
        assert_eq!(older_hosts_note(&[], &[]), None);
        let n = older_hosts_note(&["0.1.0".into()], &[]).unwrap();
        assert!(n.contains("0.1.0") && n.contains("new panes use the current host"));
        let n = older_hosts_note(&[], &["unsupported-proto".into()]).unwrap();
        assert!(n.contains("unsupported-proto"));
    }
}

#[cfg(test)]
mod decode_tests {
    use super::decode_same_len;

    #[test]
    fn invalid_bytes_keep_the_byte_count() {
        let cases: [&[u8]; 4] = [
            b"plain",
            b"a\xffb",
            b"\xe2\x82 cut \xf0\x9f\x98",
            "ok \u{1F600}".as_bytes(),
        ];
        for bytes in cases {
            assert_eq!(decode_same_len(bytes).len(), bytes.len(), "{bytes:?}");
        }
        assert_eq!(decode_same_len(b"a\xffb"), "a?b");
        assert_eq!(decode_same_len(b"\xe2\x82x"), "??x");
    }
}

#[cfg(test)]
mod pending_replay_tests {
    use super::PendingReplays;

    #[test]
    fn the_flag_follows_the_map_through_insert_and_take() {
        let p = PendingReplays::<u8>::default();
        assert!(!p.flagged());
        assert_eq!(p.take("t", "g"), None);
        p.insert("t", "g1", 1);
        p.insert("u", "g2", 2);
        assert!(p.flagged());
        // Another generation's frame takes nothing and keeps the flag.
        assert_eq!(p.take("t", "other"), None);
        assert!(p.flagged());
        assert_eq!(p.take("t", "g1"), Some(1));
        assert!(p.flagged());
        assert_eq!(p.take("u", "g2"), Some(2));
        assert!(!p.flagged());
        assert_eq!(p.take("u", "g2"), None);
    }
}
