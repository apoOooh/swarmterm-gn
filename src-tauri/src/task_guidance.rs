//! Fixed, informational guidance only. The shell still owns every submission.
use crate::{hook::SessionMetadata, pty::AppState};

pub const HINT: &str =
    "Swarmterm provides a local queue for builds, test suites, renders and benchmarks. \
Follow project wrappers first. Otherwise use SWARMTERM_TASK_RUNNER in your normal shell with \
-Kind build or test, -MaxRunMinutes 1–120 and -Run. Use -Status for progress and -Help for syntax. \
Keep short commands direct. Never nest queues, bypass approvals or retry outside the queue.";

pub const DETAILS: &str = r#"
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
        let token = crate::mcp::auth::bearer(
            headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|h| h.to_str().ok())
                .unwrap_or_default(),
        );
        let settled = || state.with_session_tokens(|t| t.generation(token, id));
        let Some(generation) = settled() else {
            return false;
        };
        let pane = {
            let map = state.terminals.lock().unwrap_or_else(|e| e.into_inner());
            map.get(id)
                .filter(|t| {
                    t.spawn_id == generation
                        && hook.is_none_or(|s| s.matches(&t.spawn_id, t.agent_id.as_deref()))
                })
                .and_then(|t| t.task.clone())
        };
        pane.is_some_and(|p| p.enabled(state)) && settled().as_ref() == Some(&generation)
    }
}
