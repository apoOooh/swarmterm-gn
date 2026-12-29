//! The Corp edition has no admin sessions (docs/editions.md). The commands
//! stay registered so `generate_handler!` is one list, and always refuse.
//! There are no MCP tools, no broker and no server list in the binary.

#[derive(Default)]
pub struct Admin {}

pub fn init(_app: &tauri::AppHandle) {}
pub fn shutdown(_app: &tauri::AppHandle) {}

macro_rules! refused {
    ($($name:ident)*) => {$(
        #[tauri::command]
        pub async fn $name() -> Result<(), String> {
            Err("Not available in this edition.".into())
        }
    )*};
}

refused!(admin_state admin_answer admin_deny admin_end admin_enable admin_probe
    admin_server_add admin_server_remove);
