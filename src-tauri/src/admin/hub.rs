//! Who may ask, what is waiting and what is open. Pure rules, no I/O: the
//! caller passes the time and which panes are alive. One request and one
//! session at a time per PC. The password never passes through here.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::config::{Config, Server};
use super::session::{End, Event};

pub const WAIT: Duration = Duration::from_secs(5 * 60);
pub const ATTEMPTS: u8 = 3;
/// After a refusal or no answer, and after three failed attempts.
const COOL_DOWN: Duration = Duration::from_secs(5 * 60);
const LONG_COOL_DOWN: Duration = Duration::from_secs(15 * 60);
/// After the pane went away, so a restarting pane cannot ask in a loop.
const SHORT_COOL_DOWN: Duration = Duration::from_secs(60);
/// After an agent took back its own request, by how often it did so before.
/// Otherwise asking and withdrawing would notify the phone once a minute, forever.
const WITHDRAWN: [Duration; 3] = [SHORT_COOL_DOWN, COOL_DOWN, LONG_COOL_DOWN];
/// Forgets earlier withdrawals. Four times the longest pause, so a loop never
/// gets here, while one more change of mind hours later is not punished.
const WITHDRAWN_KEPT: Duration = Duration::from_secs(60 * 60);
/// A pane that restarts is briefly gone. Its session survives that.
const PANE_GONE: Duration = Duration::from_secs(60);
const MAX_REASON: usize = 200;
const MAX_LAST: usize = 64;

/// A pane and the process generation in it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pane {
    pub id: String,
    pub generation: String,
}

struct Request {
    id: String,
    /// Names one attempt. `None` while an answer is being tried.
    ticket: Option<String>,
    server: Server,
    pane: Pane,
    reason: String,
    idle: u32,
    expires: Instant,
    attempts: u8,
    problem: Option<&'static str>,
    stop: Arc<AtomicBool>,
}

struct Session {
    id: String,
    server: Server,
    pane: String,
    idle: u32,
    opened_ms: u64,
    jobs: u32,
    stop: Arc<AtomicBool>,
    gone: Option<Instant>,
}

/// What the desktop shows and passes on to the phone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestView {
    pub id: String,
    pub ticket: Option<String>,
    pub label: String,
    pub target: String,
    pub fingerprint: String,
    pub reason: String,
    pub pane: String,
    pub idle_minutes: u32,
    pub attempts: u8,
    pub problem: Option<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub id: String,
    pub label: String,
    pub target: String,
    pub pane: String,
    pub idle_minutes: u32,
    pub opened_ms: u64,
    pub jobs: u32,
    pub ending: bool,
}

/// How the latest request or session ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub id: String,
    pub label: String,
    pub code: &'static str,
}

/// What an agent may know. Labels and fixed words only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentView {
    /// waiting, connecting, open, or how the latest request of this pane ended.
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// Labels accepted by admin.request.
    pub hosts: Vec<String>,
}
use rmcp::schemars;

/// Everything one attempt needs, without the password.
pub struct Attempt {
    pub id: String,
    pub server: Server,
    pub idle: u32,
    pub stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct Hub {
    pub config: Config,
    request: Option<Request>,
    session: Option<Session>,
    quiet_until: Option<Instant>,
    /// The latest withdrawal and how many came before it.
    withdrawn: Option<(Instant, usize)>,
    outcome: Option<Outcome>,
    last: HashMap<String, (String, &'static str)>,
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// The agent's words as one line of plain text.
pub fn clean_reason(text: &str) -> String {
    let visible: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .filter(|c| !crate::hook::is_format_char(*c))
        .collect();
    let line = visible.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= MAX_REASON {
        return line;
    }
    line.chars().take(MAX_REASON - 1).chain(['…']).collect()
}

impl Hub {
    pub fn ask(
        &mut self,
        pane: Pane,
        host: &str,
        reason: &str,
        idle: u32,
        now: Instant,
    ) -> Result<(), &'static str> {
        if !self.config.enabled {
            return Err("Admin requests are switched off. Only the user can switch them on, in Settings → Remote control on the PC.");
        }
        let server = self
            .config
            .servers
            .iter()
            .find(|s| s.label == host)
            .cloned()
            .ok_or("Unknown host. Use a label from admin.status. Only the user can add servers, in Settings → Remote control on the PC.")?;
        let reason = clean_reason(reason);
        if reason.is_empty() {
            return Err("Say in one short line why root is needed.");
        }
        if let Some(open) = &self.session {
            return if open.server.label == host && !open.stop.load(Ordering::SeqCst) {
                Ok(())
            } else {
                Err("Another admin session is open or closing. End it first.")
            };
        }
        if let Some(waiting) = &self.request {
            return if waiting.pane == pane && waiting.server.label == host {
                Ok(())
            } else {
                Err("Another admin request is waiting for the user.")
            };
        }
        if self.quiet_until.is_some_and(|until| now < until) {
            return Err("The last admin request was not granted. Do not ask again for now, and do not look for another way to root. Continue with work that needs none, or tell the user.");
        }
        self.outcome = None;
        self.request = Some(Request {
            id: new_id(),
            ticket: Some(new_id()),
            server,
            pane,
            reason,
            idle,
            expires: now + WAIT,
            attempts: ATTEMPTS,
            problem: None,
            stop: Arc::default(),
        });
        Ok(())
    }

    /// Use up `ticket`. A second call with the same one is refused. `alive` as
    /// in `sweep`, which may not have run since the pane went or the request expired.
    pub fn attempt(
        &mut self,
        id: &str,
        ticket: &str,
        now: Instant,
        alive: impl Fn(&str) -> Option<String>,
    ) -> Option<Attempt> {
        self.sweep(now, alive);
        if !self.config.enabled || self.session.is_some() {
            return None;
        }
        let request = self.request.as_mut()?;
        if request.id != id || request.ticket.as_deref() != Some(ticket) {
            return None;
        }
        request.ticket = None;
        request.problem = None;
        request.attempts -= 1;
        Some(Attempt {
            id: request.id.clone(),
            server: request.server.clone(),
            idle: request.idle,
            stop: request.stop.clone(),
        })
    }

    pub fn event(
        &mut self,
        id: &str,
        event: Event,
        now: Instant,
        now_ms: u64,
        alive: impl Fn(&str) -> Option<String>,
    ) {
        self.sweep(now, alive);
        match event {
            Event::Open => {
                let Some(request) = self.request.take_if(|r| r.id == id) else {
                    return;
                };
                self.withdrawn = None;
                self.session = Some(Session {
                    id: request.id,
                    server: request.server,
                    pane: request.pane.id,
                    idle: request.idle,
                    opened_ms: now_ms,
                    jobs: 0,
                    stop: request.stop,
                    gone: None,
                });
            }
            Event::Jobs(n) => {
                if let Some(session) = self.session.as_mut().filter(|s| s.id == id) {
                    session.jobs = n;
                }
            }
        }
    }

    /// The connection of `id` is over.
    pub fn finished(&mut self, id: &str, end: End, now: Instant) {
        if let Some(session) = self.session.take_if(|s| s.id == id) {
            let code = match end {
                End::Closed(why) => why,
                _ => "lost",
            };
            self.settle(&session.id, &session.pane, &session.server.label, code);
            return;
        }
        let Some(request) = self.request.as_mut().filter(|r| r.id == id) else {
            return;
        };
        let problem = match end {
            End::Wrong => "wrong",
            End::Failed(problem) => problem.code(),
            End::Cancelled | End::Closed(_) => "lost",
        };
        if request.attempts == 0 {
            let code = if end == End::Wrong { "wrong" } else { "failed" };
            self.close(code, now, LONG_COOL_DOWN);
            return;
        }
        request.ticket = Some(new_id());
        request.problem = Some(problem);
        request.expires = now + WAIT;
    }

    pub fn deny(&mut self, id: &str, now: Instant) -> bool {
        let known = self.request.as_ref().is_some_and(|r| r.id == id);
        if known {
            self.close("denied", now, COOL_DOWN);
        }
        known
    }

    /// End the open session, by the user (`pane` is `None`) or its own pane.
    pub fn end(&mut self, id: Option<&str>, pane: Option<&str>) -> bool {
        let Some(session) = &self.session else {
            return false;
        };
        let allowed = match (id, pane) {
            (Some(id), None) => session.id == id,
            (None, Some(pane)) => session.pane == pane,
            _ => false,
        };
        if allowed {
            session.stop.store(true, Ordering::SeqCst);
        }
        allowed
    }

    /// The pane takes back its own waiting request.
    pub fn withdraw(&mut self, pane: &Pane, now: Instant) -> bool {
        let own = self.request.as_ref().is_some_and(|r| r.pane == *pane);
        if own {
            let before = self
                .withdrawn
                .filter(|(at, _)| now.duration_since(*at) < WITHDRAWN_KEPT)
                .map_or(0, |(_, before)| before + 1)
                .min(WITHDRAWN.len() - 1);
            self.withdrawn = Some((now, before));
            self.close("cancelled", now, WITHDRAWN[before]);
        }
        own
    }

    /// Everything off, e.g. on exit or when the feature is switched off.
    pub fn stop_all(&mut self, now: Instant) {
        if self.request.is_some() {
            self.close("cancelled", now, SHORT_COOL_DOWN);
        }
        if let Some(session) = &self.session {
            session.stop.store(true, Ordering::SeqCst);
        }
    }

    /// Replace the servers. Whatever uses a removed one ends.
    pub fn configure(&mut self, config: Config, now: Instant) {
        let gone = |server: &Server| !config.enabled || !config.servers.contains(server);
        if self.request.as_ref().is_some_and(|r| gone(&r.server)) {
            self.close("cancelled", now, SHORT_COOL_DOWN);
        }
        if let Some(session) = self.session.as_ref().filter(|s| gone(&s.server)) {
            session.stop.store(true, Ordering::SeqCst);
        }
        self.config = config;
    }

    /// Once a second while something waits or is open. `alive` returns the
    /// current generation of a pane.
    pub fn sweep(&mut self, now: Instant, alive: impl Fn(&str) -> Option<String>) -> bool {
        let mut changed = false;
        if let Some(request) = &self.request {
            if alive(&request.pane.id).as_ref() != Some(&request.pane.generation) {
                self.close("cancelled", now, SHORT_COOL_DOWN);
                changed = true;
            } else if request.ticket.is_some() && now >= request.expires {
                self.close("expired", now, COOL_DOWN);
                changed = true;
            }
        }
        if let Some(session) = &mut self.session {
            if alive(&session.pane).is_some() {
                session.gone = None;
            } else if now.duration_since(*session.gone.get_or_insert(now)) >= PANE_GONE {
                changed |= !session.stop.swap(true, Ordering::SeqCst);
            }
        }
        changed
    }

    pub fn busy(&self) -> bool {
        self.request.is_some() || self.session.is_some()
    }

    fn close(&mut self, code: &'static str, now: Instant, quiet: Duration) {
        let Some(request) = self.request.take() else {
            return;
        };
        // An attempt may be running. It must not open a session any more.
        request.stop.store(true, Ordering::SeqCst);
        let until = now + quiet;
        self.quiet_until = Some(self.quiet_until.map_or(until, |old| old.max(until)));
        self.settle(&request.id, &request.pane.id, &request.server.label, code);
    }

    fn settle(&mut self, id: &str, pane: &str, label: &str, code: &'static str) {
        self.outcome = Some(Outcome {
            id: id.into(),
            label: label.into(),
            code,
        });
        if self.last.len() >= MAX_LAST {
            self.last.clear();
        }
        self.last.insert(pane.into(), (label.into(), code));
    }

    pub fn request_view(&self) -> Option<RequestView> {
        self.request.as_ref().map(|r| RequestView {
            id: r.id.clone(),
            ticket: r.ticket.clone(),
            label: r.server.label.clone(),
            target: r.server.target(),
            fingerprint: r.server.fingerprint.clone(),
            reason: r.reason.clone(),
            pane: r.pane.id.clone(),
            idle_minutes: r.idle,
            attempts: r.attempts,
            problem: r.problem,
        })
    }

    pub fn session_view(&self) -> Option<SessionView> {
        self.session.as_ref().map(|s| SessionView {
            id: s.id.clone(),
            label: s.server.label.clone(),
            target: s.server.target(),
            pane: s.pane.clone(),
            idle_minutes: s.idle,
            opened_ms: s.opened_ms,
            jobs: s.jobs,
            ending: s.stop.load(Ordering::SeqCst),
        })
    }

    pub fn outcome(&self) -> Option<Outcome> {
        self.outcome.clone()
    }

    pub fn agent_view(&self, pane: &str) -> AgentView {
        let hosts = if self.config.enabled {
            self.config
                .servers
                .iter()
                .map(|s| s.label.clone())
                .collect()
        } else {
            Vec::new()
        };
        let (state, host) = if let Some(session) = &self.session {
            let state = if session.stop.load(Ordering::SeqCst) {
                "ending"
            } else {
                "open"
            };
            (state, Some(session.server.label.clone()))
        } else if let Some(request) = self.request.as_ref().filter(|r| r.pane.id == pane) {
            let state = if request.ticket.is_some() {
                "waiting"
            } else {
                "connecting"
            };
            (state, Some(request.server.label.clone()))
        } else if let Some((label, code)) = self.last.get(pane) {
            (*code, Some(label.clone()))
        } else if self.config.enabled {
            ("none", None)
        } else {
            ("off", None)
        };
        AgentView { state, host, hosts }
    }
}

#[cfg(test)]
#[path = "hub_tests.rs"]
mod tests;
