//! Root on a server of the user, granted by the user (`crate::admin`). A tool
//! names a label and gives a reason. It can never name a target, a port, a
//! key or a command, and no answer ever carries what the user typed.
use rmcp::handler::server::tool::Extension;
use rmcp::handler::server::wrapper::{Json, Parameters};
use rmcp::{schemars, tool, tool_router};
use tauri::Manager;

use crate::admin::{self, AgentView, IDLE_DEFAULT, IDLE_RANGE};
use crate::mcp::{auth, server::SwarmtermMcpServer};

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdminRequest {
    /// Label of a server the user has added (see admin.status), never an address.
    #[schemars(length(min = 1, max = 32))]
    host: String,
    /// One short line for the user: which steps need root. No secrets.
    #[schemars(length(min = 1, max = 200))]
    reason: String,
    /// Close the session after this many minutes without a root command. Default 120.
    #[serde(default)]
    #[schemars(range(min = 5, max = 240))]
    idle_minutes: Option<u32>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AdminNoArgs {}

impl SwarmtermMcpServer {
    /// The pane and the process generation that owns the bearer.
    fn admin_caller(
        &self,
        parts: &axum::http::request::Parts,
    ) -> Result<(String, String), rmcp::ErrorData> {
        let pane = self.caller(parts)?.0;
        let token = parts
            .headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .map(auth::bearer)
            .unwrap_or_default();
        let generation = self
            .app
            .state::<crate::pty::AppState>()
            .with_session_tokens(|t| t.generation(token, &pane))
            .ok_or_else(|| rmcp::ErrorData::invalid_request("unknown session", None))?;
        Ok((pane, generation))
    }
}

fn refuse(message: String) -> rmcp::ErrorData {
    rmcp::ErrorData::invalid_request(message, None)
}

#[tool_router(router = tool_router_admin, vis = "pub")]
impl SwarmtermMcpServer {
    #[tool(
        name = "admin.request",
        description = "Ask the user for a root session on one of their Linux servers whose sudo needs a password. The user answers on their phone or PC. Returns at once: poll admin.status every 10 seconds or so until the state is open. Then run root commands with ~/.sudo-session/sudo-run on that server over your usual SSH. Ask once, early, with a clear reason, and call admin.end when the work is done. After a refusal do not ask again or look for another way to root. Never ask for or handle the password yourself.",
        annotations(
            read_only_hint = false,
            destructive_hint = true,
            open_world_hint = true
        )
    )]
    pub async fn admin_request(
        &self,
        Extension(parts): Extension<axum::http::request::Parts>,
        Parameters(args): Parameters<AdminRequest>,
    ) -> Result<Json<AgentView>, rmcp::ErrorData> {
        let (pane, generation) = self.admin_caller(&parts)?;
        let idle = args.idle_minutes.unwrap_or(IDLE_DEFAULT);
        if !IDLE_RANGE.contains(&idle) {
            return Err(rmcp::ErrorData::invalid_params(
                "idleMinutes must be 5 to 240",
                None,
            ));
        }
        admin::request(&self.app, pane, generation, &args.host, &args.reason, idle)
            .map(Json)
            .map_err(refuse)
    }

    #[tool(
        name = "admin.status",
        description = "State of this pane's admin request or of the open root session, and the server labels admin.request accepts. States: none, off, waiting, connecting, open, ending, or how the latest one ended (denied, expired, cancelled, wrong, failed, stop, idle, max, lost).",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            open_world_hint = false
        )
    )]
    pub async fn admin_status(
        &self,
        Extension(parts): Extension<axum::http::request::Parts>,
        Parameters(_): Parameters<AdminNoArgs>,
    ) -> Result<Json<AgentView>, rmcp::ErrorData> {
        let (pane, _) = self.admin_caller(&parts)?;
        admin::status(&self.app, &pane).map(Json).map_err(refuse)
    }

    #[tool(
        name = "admin.end",
        description = "Close the root session this pane asked for, or take back its waiting request. Call it as the last step, also after a failure.",
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            open_world_hint = true
        )
    )]
    pub async fn admin_end(
        &self,
        Extension(parts): Extension<axum::http::request::Parts>,
        Parameters(_): Parameters<AdminNoArgs>,
    ) -> Result<Json<AgentView>, rmcp::ErrorData> {
        let (pane, generation) = self.admin_caller(&parts)?;
        admin::end(&self.app, pane, generation)
            .map(Json)
            .map_err(refuse)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_request_names_a_label_and_nothing_that_decides_where_or_what() {
        let tool = SwarmtermMcpServer::admin_request_tool_attr();
        let properties = tool.input_schema.get("properties").unwrap();
        let mut names: Vec<_> = properties.as_object().unwrap().keys().cloned().collect();
        names.sort();
        assert_eq!(names, ["host", "idleMinutes", "reason"]);
        for extra in ["port", "user", "target", "command", "hostKey", "password"] {
            let mut args = json!({"host": "box", "reason": "x"});
            args[extra] = json!("x");
            assert!(serde_json::from_value::<AdminRequest>(args).is_err());
        }
        assert!(serde_json::from_value::<AdminNoArgs>(json!({"id": "x"})).is_err());
    }
}
