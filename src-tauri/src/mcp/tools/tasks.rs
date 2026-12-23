//! Fixed help only. Execution and permissions belong to the agent's own shell.
use crate::{mcp::server::SwarmtermMcpServer, task_guidance};
use rmcp::handler::server::tool::Extension;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::{schemars, tool, tool_router};
use tauri::Manager;

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct NoArgs {}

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
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn help_accepts_no_inputs() {
        assert!(serde_json::from_str::<NoArgs>("{}").is_ok());
        for key in ["agent", "profile", "command", "cwd", "token"] {
            assert!(serde_json::from_value::<NoArgs>(serde_json::json!({key: "x"})).is_err());
        }
    }
}
