//! Per-generation authority for agent guidance and separately approved MCP requests.
use crate::{hook::SessionMetadata, pty::AppState};

pub const HINT: &str =
    "Swarmterm provides a local queue for builds, test suites, renders and benchmarks. \
Follow project wrappers first. Otherwise use SWARMTERM_TASK_RUNNER in your normal shell with \
-Kind build or test, -MaxRunMinutes 1–120 and -Run. Use -Title (MCP title) for a short action and target without private details. Use -Status for progress and -Help for syntax. \
Keep short commands direct. MCP tasks.execute needs separate desktop approval outside the CLI sandbox. \
Never nest queues, bypass approvals or retry by another route after refusal.";

pub const DETAILS: &str = r#"
Tasker captures commands and console output automatically. Keep credentials out of commands. For a separate local log, prefer -LogFile with a new filename and leave stdout and stderr connected. Avoid redirecting individual commands in a pipeline.

For MCP execution, submit one tasks.execute request per command only when appropriate. Use a unique requestId. Await explicit desktop approval and poll tasks.status with the returned taskId. A pending request has not run. Approved tasks run as the desktop user outside the CLI sandbox with no interactive input or output. The working directory starts at this pane’s configured folder or a relative subfolder. Use tasks.list, tasks.history and tasks.resources for inspection. Use tasks.cancel before a start or tasks.abort to stop a running task you own. Never switch controls after a state conflict.

PowerShell example
& $env:SWARMTERM_TASK_RUNNER -Kind test -Cwd . -MaxRunMinutes 10 -Run 'npm test > tests.log 2>&1'
Git Bash example
MSYS2_ARG_CONV_EXCL='*' "$SWARMTERM_TASK_RUNNER" -Kind test -Cwd . -MaxRunMinutes 10 -Run 'npm test > tests.log 2>&1'
cmd.exe example
"%SWARMTERM_TASK_RUNNER%" -Kind test -Cwd . -MaxRunMinutes 10 -Run "npm test > tests.log 2>&1"

-Run is one cmd.exe command. Wait up to -WaitMinutes 1–360 (default 180), then run synchronously. For background work use your shell tool's background option and check the redirected log. Use -NoRebalance for fixed benchmarks and -Urgent only for explicitly authorized critical fixes. Do not generate synthetic CPU load.
A completed command returns its exit code. Check the outcome too. Runner outcomes include 96 aborted, 97 cancelled before start, 98 run timeout and 99 wait expired. On access denial stop and report it. Request approval only for the exact command and arguments this time, never a standing approval."#;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(crate) use windows::{prepare, restore, Pane};

/// The loopback gate and ordinary caller check have already run. Validate the
/// exact token again on both sides of the terminal snapshot, without nesting
/// the locks. No profile, filesystem or queue reads on the hook path.
pub fn eligible(
    state: &AppState,
    id: &str,
    headers: &axum::http::HeaderMap,
    hook: Option<&SessionMetadata>,
) -> bool {
    #[cfg(not(windows))]
    {
        let _ = (state, id, headers, hook);
        false
    }
    #[cfg(windows)]
    {
        let Some(generation) = bearer_generation(state, id, headers) else {
            return false;
        };
        snapshot(state, id, &generation, hook).is_some_and(|(p, _)| p.enabled(state))
            && bearer_generation(state, id, headers).as_ref() == Some(&generation)
    }
}

/// Called from MCP after the ordinary bearer gate. Take the configured
/// startup directory only. A hook's cwd is agent-reported and untrusted.
#[cfg(windows)]
pub(crate) fn owner(
    state: &AppState,
    id: &str,
    headers: &axum::http::HeaderMap,
) -> Option<crate::task_api::Owner> {
    let generation = bearer_generation(state, id, headers)?;
    let (pane, cwd) = snapshot(state, id, &generation, None)?;
    if !pane.enabled(state) || bearer_generation(state, id, headers)? != generation {
        return None;
    }
    Some(pane.owner(id, generation, cwd))
}

#[cfg(windows)]
fn bearer_generation(
    state: &AppState,
    id: &str,
    headers: &axum::http::HeaderMap,
) -> Option<String> {
    let token = crate::mcp::auth::bearer(
        headers
            .get(axum::http::header::AUTHORIZATION)?
            .to_str()
            .ok()?,
    );
    state.with_session_tokens(|t| t.generation(token, id))
}

#[cfg(windows)]
fn snapshot(
    state: &AppState,
    id: &str,
    generation: &str,
    hook: Option<&SessionMetadata>,
) -> Option<(Pane, std::path::PathBuf)> {
    let map = state.terminals.lock().unwrap_or_else(|e| e.into_inner());
    let t = map.get(id)?;
    let task = t.task.as_ref()?;
    if t.spawn_id != generation
        || t.agent_id.as_deref() != Some(task.record.agent.as_str())
        || hook.is_some_and(|s| !s.matches(&t.spawn_id, t.agent_id.as_deref()))
    {
        return None;
    }
    Some((task.clone(), t.cwd.clone()))
}

/// Blocking worker only. Re-open the profile, re-hash the executable and
/// verify the queue outside both locks. Recheck liveness after disk work.
#[cfg(windows)]
pub(crate) fn valid_owner(app: &tauri::AppHandle, owner: &crate::task_api::Owner) -> bool {
    use tauri::Manager;
    let state = app.state::<AppState>();
    let settled = || state.with_session_tokens(|t| t.settled(&owner.pane, &owner.generation));
    let live = || {
        snapshot(&state, &owner.pane, &owner.generation, None)
            .filter(|(p, cwd)| *cwd == owner.cwd && p.matches(owner) && p.enabled(&state))
    };
    settled() && live().is_some_and(|(p, _)| p.verified(app)) && live().is_some() && settled()
}

#[cfg(windows)]
pub(crate) fn owner_live(app: &tauri::AppHandle, owner: &crate::task_api::Owner) -> bool {
    use tauri::Manager;
    let state = app.state::<AppState>();
    snapshot(&state, &owner.pane, &owner.generation, None)
        .is_some_and(|(p, cwd)| cwd == owner.cwd && p.matches(owner))
        && state.with_session_tokens(|t| t.settled(&owner.pane, &owner.generation))
}
