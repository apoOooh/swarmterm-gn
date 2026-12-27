//! Per-generation task tools. A request never approves execution.
use crate::{mcp::server::SwarmtermMcpServer, task_guidance};
use rmcp::handler::server::tool::Extension;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::{schemars, tool, tool_router};
use tauri::Manager;

#[derive(Debug, serde::Deserialize, serde::Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct NoArgs {}

#[derive(Debug, serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Build,
    Test,
}

#[derive(Debug, Default, serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
enum Priority {
    #[default]
    Idle,
    BelowNormal,
}

fn wait_default() -> u16 {
    180
}
fn lines_default() -> u16 {
    20
}

#[derive(serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Execute {
    /// New ASCII letters, digits, hyphens or underscores for each logical request.
    #[schemars(length(min = 1, max = 64))]
    request_id: String,
    kind: Kind,
    /// One printable line for cmd.exe, at most 4096 UTF-8 bytes.
    #[schemars(length(min = 1, max = 4096))]
    command: String,
    /// Short action and target, no secrets. Up to 80 graphemes and 320 UTF-8 bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[schemars(range(min = 1, max = 120))]
    max_run_minutes: u16,
    #[serde(default = "wait_default")]
    #[schemars(range(min = 1, max = 360))]
    wait_minutes: u16,
    #[serde(default)]
    priority: Priority,
    /// Only with explicit lead authorization.
    #[serde(default)]
    urgent: bool,
    /// Fixed performance cores for benchmarks.
    #[serde(default)]
    no_rebalance: bool,
    /// Ignored compatibility hint. Does not limit memory.
    #[serde(default, rename = "memGB", skip_serializing_if = "Option::is_none")]
    mem_gb: Option<f64>,
    /// Relative subdirectory of this pane's configured startup folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cwd: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskRef {
    /// Opaque ID returned by tasks.execute. Do not send a PID.
    #[schemars(length(min = 1, max = 64))]
    task_id: String,
}

#[derive(serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct History {
    #[serde(default = "lines_default")]
    #[schemars(range(min = 1, max = 100))]
    lines: u16,
}

fn valid_key(key: &str) -> bool {
    (1..=64).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn printable(text: &str) -> bool {
    !text.trim().is_empty()
        && text.len() <= 4096
        && !text
            .chars()
            .any(|c| c.is_control() || crate::hook::is_format_char(c))
}

// Lexical screen only. The desktop validates the resolved directory and its
// identity separately, including redirects such as Windows junctions.
fn relative(value: &str) -> bool {
    printable(value)
        && !value.contains([':', '*', '?', '"', '<', '>', '|'])
        && !value.starts_with(['/', '\\'])
        && value
            .split(['/', '\\'])
            .all(|part| part == "." || !part.ends_with(['.', ' ']))
}

trait Input: serde::Serialize {
    fn valid(&self) -> bool;
}

impl Input for NoArgs {
    fn valid(&self) -> bool {
        true
    }
}
impl Input for History {
    fn valid(&self) -> bool {
        (1..=100).contains(&self.lines)
    }
}
impl Input for TaskRef {
    fn valid(&self) -> bool {
        valid_key(&self.task_id)
    }
}
impl Input for Execute {
    fn valid(&self) -> bool {
        valid_key(&self.request_id)
            && printable(&self.command)
            && self.title.as_deref().is_none_or(|s| {
                #[cfg(windows)]
                {
                    swarmterm_task::capture::valid_title(s)
                }
                #[cfg(not(windows))]
                {
                    printable(s) && s.len() <= 320
                }
            })
            && (1..=120).contains(&self.max_run_minutes)
            && (1..=360).contains(&self.wait_minutes)
            && self.mem_gb.is_none_or(f64::is_finite)
            && self.cwd.as_deref().is_none_or(relative)
    }
}

impl SwarmtermMcpServer {
    async fn task_call(
        &self,
        parts: &axum::http::request::Parts,
        op: &'static str,
        input: impl Input,
    ) -> Result<String, rmcp::ErrorData> {
        let caller = self.caller(parts)?;
        #[cfg(not(windows))]
        {
            let _ = (caller, op, input);
            Err(rmcp::ErrorData::invalid_request(
                "Task service unavailable",
                None,
            ))
        }
        #[cfg(windows)]
        {
            let state = self.app.state::<crate::pty::AppState>();
            let owner =
                task_guidance::owner(&state, &caller.0, &parts.headers).ok_or_else(|| {
                    rmcp::ErrorData::invalid_request("Task service unavailable", None)
                })?;
            let invalid = || rmcp::ErrorData::invalid_params("Invalid task parameters", None);
            if !input.valid() {
                return Err(invalid());
            }
            let body = serde_json::to_value(input).map_err(|_| invalid())?;
            // A slow filesystem or a control waiting for confirmation must not
            // fill the app's entire blocking worker pool.
            static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
            let permit = SLOTS
                .try_acquire()
                .map_err(|_| rmcp::ErrorData::internal_error("Task service busy", None))?;
            let app = self.app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _permit = permit;
                if !task_guidance::valid_owner(&app, &owner) {
                    return Err("Task service unavailable".into());
                }
                crate::task_api::call(&app, owner, op, body)
            })
            .await
            .map_err(|_| rmcp::ErrorData::internal_error("Task service unavailable", None))?
            .map_err(|m| rmcp::ErrorData::invalid_request(m, None))
        }
    }
}

#[tool_router(router = tool_router_tasks, vis = "pub")]
impl SwarmtermMcpServer {
    #[tool(
        name = "tasks.help",
        description = "Check whether this pane has local queue guidance for builds and tests.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            open_world_hint = false
        )
    )]
    pub async fn tasks_help(
        &self,
        Extension(parts): Extension<axum::http::request::Parts>,
        Parameters(_args): Parameters<NoArgs>,
    ) -> Result<String, rmcp::ErrorData> {
        let caller = self.caller(&parts)?;
        let state = self.app.state::<crate::pty::AppState>();
        if !task_guidance::eligible(&state, &caller.0, &parts.headers, None) {
            return Ok("Task guidance unavailable.".into());
        }
        Ok(format!(
            "{}\n{}",
            task_guidance::HINT,
            task_guidance::DETAILS
        ))
    }

    #[tool(
        name = "tasks.execute",
        description = "Request one human-approved cmd.exe job outside the agent sandbox. Follow project wrappers first. Show the user the approval requirement, then poll tasks.status using the returned taskId. A pending request has not run. Reuse the requestId only for an identical retry. Never bypass denial by another route.",
        annotations(
            read_only_hint = false,
            destructive_hint = true,
            open_world_hint = true
        )
    )]
    pub async fn tasks_execute(
        &self,
        Extension(parts): Extension<axum::http::request::Parts>,
        Parameters(args): Parameters<Execute>,
    ) -> Result<String, rmcp::ErrorData> {
        self.task_call(&parts, "execute", args).await
    }

    #[tool(
        name = "tasks.status",
        description = "Check a task requested by this pane generation, including approval state, outcome and exit code. No command output.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            open_world_hint = false
        )
    )]
    pub async fn tasks_status(
        &self,
        Extension(parts): Extension<axum::http::request::Parts>,
        Parameters(args): Parameters<TaskRef>,
    ) -> Result<String, rmcp::ErrorData> {
        self.task_call(&parts, "status", args).await
    }

    #[tool(
        name = "tasks.list",
        description = "List this pane generation's MCP tasks only, without arguments or paths.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            open_world_hint = false
        )
    )]
    pub async fn tasks_list(
        &self,
        Extension(parts): Extension<axum::http::request::Parts>,
        Parameters(args): Parameters<NoArgs>,
    ) -> Result<String, rmcp::ErrorData> {
        self.task_call(&parts, "list", args).await
    }

    #[tool(
        name = "tasks.history",
        description = "Show recent MCP task outcomes for this pane generation. Defaults to 20 lines.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            open_world_hint = false
        )
    )]
    pub async fn tasks_history(
        &self,
        Extension(parts): Extension<axum::http::request::Parts>,
        Parameters(args): Parameters<History>,
    ) -> Result<String, rmcp::ErrorData> {
        self.task_call(&parts, "history", args).await
    }

    #[tool(
        name = "tasks.resources",
        description = "Read aggregate PC CPU, memory and runner capacity without processes or task details.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            open_world_hint = false
        )
    )]
    pub async fn tasks_resources(
        &self,
        Extension(parts): Extension<axum::http::request::Parts>,
        Parameters(args): Parameters<NoArgs>,
    ) -> Result<String, rmcp::ErrorData> {
        self.task_call(&parts, "resources", args).await
    }

    #[tool(
        name = "tasks.cancel",
        description = "Cancel this pane's pending approval or queued MCP task only. Never stops a running command.",
        annotations(
            read_only_hint = false,
            destructive_hint = true,
            open_world_hint = false
        )
    )]
    pub async fn tasks_cancel(
        &self,
        Extension(parts): Extension<axum::http::request::Parts>,
        Parameters(args): Parameters<TaskRef>,
    ) -> Result<String, rmcp::ErrorData> {
        self.task_call(&parts, "cancel", args).await
    }

    #[tool(
        name = "tasks.abort",
        description = "Stop this pane's running MCP task and its job tree. Do not retry by PID or change control operations automatically.",
        annotations(
            read_only_hint = false,
            destructive_hint = true,
            open_world_hint = false
        )
    )]
    pub async fn tasks_abort(
        &self,
        Extension(parts): Extension<axum::http::request::Parts>,
        Parameters(args): Parameters<TaskRef>,
    ) -> Result<String, rmcp::ErrorData> {
        self.task_call(&parts, "abort", args).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[test]
    fn only_execution_and_controls_are_mutating_and_no_route_accepts_approval() {
        // A live router also links the GUI's dialog handlers into this test
        // executable. Only the desktop binary has the common-controls manifest.
        use SwarmtermMcpServer as Server;
        for (tool, name, writes) in [
            (Server::tasks_help_tool_attr(), "help", false),
            (Server::tasks_list_tool_attr(), "list", false),
            (Server::tasks_resources_tool_attr(), "resources", false),
            (Server::tasks_status_tool_attr(), "status", false),
            (Server::tasks_history_tool_attr(), "history", false),
            (Server::tasks_execute_tool_attr(), "execute", true),
            (Server::tasks_cancel_tool_attr(), "cancel", true),
            (Server::tasks_abort_tool_attr(), "abort", true),
        ] {
            assert_eq!(tool.name.as_ref(), format!("tasks.{name}"));
            let flags = tool.annotations.as_ref().unwrap();
            assert_eq!(flags.read_only_hint, Some(!writes));
            assert_eq!(flags.destructive_hint, Some(writes));
            for field in [
                "pid",
                "agent",
                "owner",
                "generation",
                "shell",
                "approval",
                "approved",
                "environment",
            ] {
                assert!(tool
                    .input_schema
                    .get("properties")
                    .and_then(|props| props.get(field))
                    .is_none());
            }
        }
    }

    fn base() -> Value {
        json!({"requestId": "step_1-2", "kind": "test", "command": "npm test", "maxRunMinutes": 10})
    }

    fn accepts(key: &str, value: Value) -> bool {
        let mut v = base();
        v[key] = value;
        serde_json::from_value::<Execute>(v).is_ok_and(|r| r.valid())
    }

    #[test]
    fn execute_applies_explicit_defaults_and_preserves_user_options() {
        let request: Execute = serde_json::from_value(base()).unwrap();
        assert!(request.valid());
        assert_eq!(
            serde_json::to_value(request).unwrap(),
            json!({
                "requestId": "step_1-2", "kind": "test", "command": "npm test",
                "maxRunMinutes": 10, "waitMinutes": 180, "priority": "Idle",
                "urgent": false, "noRebalance": false
            })
        );
        let full = json!({
            "requestId": "build1", "kind": "build", "command": "npm run build > out 2>&1",
            "maxRunMinutes": 120, "waitMinutes": 360, "priority": "BelowNormal",
            "urgent": true, "noRebalance": true, "memGB": 4.25, "cwd": "test dir/日本語"
        });
        let request: Execute = serde_json::from_value(full.clone()).unwrap();
        assert!(request.valid());
        assert_eq!(serde_json::to_value(request).unwrap(), full);
    }

    #[test]
    fn no_impersonation_approval_or_hidden_commands() {
        for key in [
            "agent", "owner", "pid", "profile", "shell", "env", "approved", "taskId",
        ] {
            assert!(!accepts(key, json!("forged")));
        }
        for command in [
            "",
            "  ",
            "echo a\rdir",
            "echo\nb",
            "\u{202e}echo",
            "echo\u{ad}",
            "x\u{2066}",
            "a\u{0}",
        ] {
            assert!(!accepts("command", json!(command)));
        }
        assert!(!accepts("command", json!("ä".repeat(2049))));
        assert!(accepts("command", json!("ä".repeat(2048))));
        for cwd in [
            r"C:\root",
            "C:local",
            "/tmp",
            r"\\server\share",
            "a/..",
            "../b",
            r"a\..\b",
            "a/.. /b",
            "a/. ",
            "a:\u{0000}",
        ] {
            assert!(!accepts("cwd", json!(cwd)), "{cwd}");
        }
        for arg in ["kind", "priority", "requestId"] {
            assert!(!accepts(arg, json!("wrong value")));
        }
        for (name, high) in [("maxRunMinutes", 120), ("waitMinutes", 360)] {
            for n in [-1, 0, high + 1] {
                assert!(!accepts(name, json!(n)));
            }
        }
        assert!(!accepts("requestId", json!("x".repeat(65))));
    }

    #[test]
    fn controls_accept_one_opaque_id_and_history_is_bounded() {
        for value in [
            json!({"pid": 42}),
            json!({"taskId": "../ticket"}),
            json!({"taskId":"ok", "owner":"other"}),
        ] {
            assert!(!serde_json::from_value::<TaskRef>(value).is_ok_and(|r| r.valid()));
        }
        assert!(
            serde_json::from_value::<TaskRef>(json!({"taskId": "abc_123"}))
                .unwrap()
                .valid()
        );
        assert_eq!(
            serde_json::from_value::<History>(json!({})).unwrap().lines,
            20
        );
        for lines in [0, 101] {
            assert!(!serde_json::from_value::<History>(json!({"lines":lines}))
                .unwrap()
                .valid());
        }
    }

    #[test]
    fn help_accepts_no_inputs() {
        assert!(serde_json::from_str::<NoArgs>("{}").is_ok());
        for key in ["agent", "profile", "command", "cwd", "token"] {
            assert!(serde_json::from_value::<NoArgs>(serde_json::json!({key: "x"})).is_err());
        }
    }
}
