//! Account metadata only: credentials stay in the CLIs' config directories.
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};
use tauri::{AppHandle, Manager};

/// Also guards `account-pools.json` (`account_pools.rs`): one lock, so a
/// deleted profile leaves every pool in the same critical section.
pub(crate) static STORE_LOCK: Mutex<()> = Mutex::new(());
pub static CONFIG_WRITE: Mutex<()> = Mutex::new(());
pub static STATUSLINE_ENABLED: AtomicBool = AtomicBool::new(false);

pub fn credential_overrides(agent_id: &str) -> &'static [&'static str] {
    match agent_id {
        "claude-code" => &[
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
        ],
        "codex" => &["OPENAI_API_KEY", "CODEX_API_KEY"],
        _ => &[],
    }
}

pub fn apply_environment(env: &mut crate::terminal_env::EnvPlan, account: &AgentAccount) {
    // The default account never calls this helper, preserving its inherited env.
    for key in credential_overrides(&account.agent_id) {
        env.remove(key);
    }
    env.set(
        if account.agent_id == "claude-code" {
            "CLAUDE_CONFIG_DIR"
        } else {
            "CODEX_HOME"
        },
        account.config_dir.clone(),
    );
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentAccount {
    pub id: String,
    pub agent_id: String,
    pub name: String,
    pub config_dir: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountInput {
    pub id: Option<String>,
    pub agent_id: String,
    pub name: String,
    pub config_dir: Option<String>,
}

fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join("agent-accounts.json"))
        .map_err(|e| e.to_string())
}

pub fn read(path: &Path) -> Result<Vec<AgentAccount>, String> {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("Cannot read account profiles: {e}")),
    };
    if raw.len() > 1024 * 1024 {
        return Err("Account profile file is too large".into());
    }
    let accounts: Vec<AgentAccount> =
        serde_json::from_slice(&raw).map_err(|_| "Invalid account profile file")?;
    if accounts.len() > 128 {
        return Err("Too many account profiles".into());
    }
    let mut ids = std::collections::HashSet::new();
    for account in &accounts {
        validate(account)?;
        if !ids.insert(&account.id) {
            return Err("Duplicate account profile id".into());
        }
    }
    Ok(accounts)
}

fn validate(account: &AgentAccount) -> Result<(), String> {
    if uuid::Uuid::parse_str(&account.id).is_err()
        || !matches!(account.agent_id.as_str(), "claude-code" | "codex")
        || account.name.trim().is_empty()
        || account.name.len() > 120
        || account.name.chars().any(char::is_control)
        || account.config_dir.len() > 32768
        || account.config_dir.contains('\0')
        || !Path::new(&account.config_dir).is_absolute()
    {
        return Err("Invalid account profile".into());
    }
    Ok(())
}

fn write(path: &Path, accounts: &[AgentAccount]) -> Result<(), String> {
    write_json(
        path,
        accounts,
        1024 * 1024,
        "Account profile file is too large",
    )
}

/// Atomic write (temp file + rename) shared by the account metadata files.
fn write_json<T: Serialize + ?Sized>(
    path: &Path,
    value: &T,
    max: usize,
    too_large: &str,
) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid account store path")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let content = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    if content.len() > max {
        return Err(too_large.into());
    }
    fs::write(&tmp, content).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

/// User-chosen labels for each agent's default profile (no stored record of
/// its own). Names only; an absent entry shows as "Default".
pub type DefaultNames = std::collections::BTreeMap<String, String>;

fn default_names_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join("default-account-names.json"))
        .map_err(|e| e.to_string())
}

const DEFAULT_NAMES_MAX: usize = 16 * 1024;

fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && name.len() <= 120 && !name.chars().any(char::is_control)
}

fn known_agent(agent_id: &str) -> bool {
    matches!(agent_id, "claude-code" | "codex")
}

pub fn read_default_names(path: &Path) -> Result<DefaultNames, String> {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(DefaultNames::new()),
        Err(e) => return Err(format!("Cannot read default account names: {e}")),
    };
    if raw.len() > DEFAULT_NAMES_MAX {
        return Err("Default account names file is too large".into());
    }
    let names: DefaultNames =
        serde_json::from_slice(&raw).map_err(|_| "Invalid default account names file")?;
    if names
        .iter()
        .any(|(agent, name)| !known_agent(agent) || !valid_name(name) || name.trim() != name)
    {
        return Err("Invalid default account names file".into());
    }
    Ok(names)
}

/// An empty (after trim) name clears the label.
pub fn set_default_name_at(
    path: &Path,
    agent_id: &str,
    name: &str,
) -> Result<DefaultNames, String> {
    if !known_agent(agent_id) {
        return Err("Unknown agent".into());
    }
    let name = name.trim();
    let mut names = read_default_names(path)?;
    if name.is_empty() {
        names.remove(agent_id);
    } else {
        if !valid_name(name) {
            return Err("Invalid account name".into());
        }
        names.insert(agent_id.into(), name.into());
    }
    write_json(
        path,
        &names,
        DEFAULT_NAMES_MAX,
        "Default account names file is too large",
    )?;
    Ok(names)
}

pub fn default_names(app: &AppHandle) -> Result<DefaultNames, String> {
    let _lock = STORE_LOCK.lock().map_err(|e| e.to_string())?;
    read_default_names(&default_names_path(app)?)
}

pub fn set_default_name(
    app: &AppHandle,
    agent_id: &str,
    name: &str,
) -> Result<DefaultNames, String> {
    let _lock = STORE_LOCK.lock().map_err(|e| e.to_string())?;
    set_default_name_at(&default_names_path(app)?, agent_id, name)
}

pub fn list(app: &AppHandle) -> Result<Vec<AgentAccount>, String> {
    let _lock = STORE_LOCK.lock().map_err(|e| e.to_string())?;
    read(&store_path(app)?)
}

#[cfg(test)]
pub fn save_at(path: &Path, input: AccountInput) -> Result<AgentAccount, String> {
    save_at_with(path, input, |_| Ok(()))
}

fn save_at_with(
    path: &Path,
    input: AccountInput,
    prepare: impl FnOnce(&AgentAccount) -> Result<(), String>,
) -> Result<AgentAccount, String> {
    let mut accounts = read(path)?;
    let id = input.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let existing = accounts.iter().position(|a| a.id == id);
    if existing.is_none() && accounts.len() >= 128 {
        return Err("Too many account profiles".into());
    }
    let config_dir = input
        .config_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| path.parent().unwrap().join("accounts").join(&id));
    let account = AgentAccount {
        id,
        agent_id: input.agent_id,
        name: input.name.trim().into(),
        config_dir: config_dir.to_string_lossy().into_owned(),
    };
    validate(&account)?;
    if let Some(index) = existing {
        if accounts[index].agent_id != account.agent_id
            || accounts[index].config_dir != account.config_dir
        {
            return Err(
                "An existing profile's agent and config directory cannot be changed".into(),
            );
        }
    }
    if accounts
        .iter()
        .any(|a| a.id != account.id && same_dir(&a.config_dir, &account.config_dir))
    {
        return Err("This config directory already belongs to another profile".into());
    }
    fs::create_dir_all(&config_dir).map_err(|e| format!("Cannot create account directory: {e}"))?;
    // Enrollment can fail on a user's malformed or unwritable config. The UI
    // must not report failure after silently committing a new/renamed profile.
    // CLI config changes remain additive; credentials/directories are never
    // rolled back or deleted if a later metadata write fails.
    prepare(&account)?;
    match existing {
        Some(index) => accounts[index] = account.clone(),
        None => accounts.push(account.clone()),
    }
    write(path, &accounts)?;
    Ok(account)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedAccount {
    #[serde(flatten)]
    profile: AgentAccount,
    aliases_default: bool,
}

pub fn aliases_default(profile: &AgentAccount) -> bool {
    crate::sessions::share::default_base(&profile.agent_id)
        .is_none_or(|dir| same_dir(&profile.config_dir, &dir.to_string_lossy()))
}

pub fn listed(app: &AppHandle) -> Result<Vec<ListedAccount>, String> {
    Ok(list(app)?
        .into_iter()
        .map(|profile| ListedAccount {
            aliases_default: aliases_default(&profile),
            profile,
        })
        .collect())
}

pub(crate) fn same_dir(a: &str, b: &str) -> bool {
    if let (Ok(a), Ok(b)) = (fs::canonicalize(a), fs::canonicalize(b)) {
        return a == b;
    }
    let normalized = |value: &str| {
        let value = value.replace('\\', "/").trim_end_matches('/').to_owned();
        if cfg!(windows) {
            value.to_lowercase()
        } else {
            value
        }
    };
    normalized(a) == normalized(b)
}

pub fn save(app: &AppHandle, input: AccountInput) -> Result<AgentAccount, String> {
    let _lock = STORE_LOCK.lock().map_err(|e| e.to_string())?;
    save_at_with(&store_path(app)?, input, enroll)
}

/// Profiles without taking `STORE_LOCK`, for callers that already hold it.
pub(crate) fn read_unlocked(app: &AppHandle) -> Result<Vec<AgentAccount>, String> {
    read(&store_path(app)?)
}

pub fn delete_at(path: &Path, id: &str, pools_locked: bool) -> Result<(), String> {
    let mut accounts = read(path)?;
    accounts.retain(|a| a.id != id);
    write(path, &accounts)?;
    if pools_locked {
        return Ok(());
    }
    // The profile is gone either way; a pool file we cannot clean keeps a
    // dangling member, which pool selection skips (it matches no profile).
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if let Err(e) =
        crate::account_pools::remove_account_at(&crate::account_pools::beside(path), id, now)
    {
        eprintln!("accounts: cannot remove deleted profile from account pools: {e}");
    }
    Ok(())
}

pub fn delete(app: &AppHandle, id: &str, pools_locked: bool) -> Result<(), String> {
    let _lock = STORE_LOCK.lock().map_err(|e| e.to_string())?;
    delete_at(&store_path(app)?, id, pools_locked)
}

pub fn resolve(app: &AppHandle, id: &str, agent_id: Option<&str>) -> Result<AgentAccount, String> {
    let account = list(app)?
        .into_iter()
        .find(|a| a.id == id)
        .ok_or("Account profile no longer exists")?;
    if agent_id != Some(account.agent_id.as_str()) {
        return Err("Account profile does not match this agent".into());
    }
    if !Path::new(&account.config_dir).is_dir() {
        return Err("Account config directory is unavailable".into());
    }
    Ok(account)
}

pub fn enroll(account: &AgentAccount) -> Result<(), String> {
    // Before the write lock: the first call may run `claude --version`
    // (bounded, cached per binary), and no other writer should wait on it.
    let exec = account.agent_id == "claude-code" && crate::hook::claude_version::exec_hooks();
    if account.agent_id == "codex" {
        crate::hook::codex_statusline::prepare_version();
    }
    // Concurrent pane starts may enroll the same profile. Serialize the entire
    // read/merge/rename sequence so a second writer cannot consume our temp file.
    let _lock = CONFIG_WRITE.lock().map_err(|e| e.to_string())?;
    let dir = Path::new(&account.config_dir);
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = exe.to_string_lossy();
    let mcp_on = crate::mcp::toggle::is_enabled(&account.agent_id, Some(&account.id));
    match account.agent_id.as_str() {
        "claude-code" => {
            if mcp_on {
                crate::mcp::config::write_mcp_config_to_file(&dir.join(".claude.json"))?;
            }
            // Without Git Bash our hook and status-line commands fail on
            // every event (Claude Code falls back to PowerShell), so they
            // are taken out until Bash is there (SWA-83). MCP needs no shell.
            let bash = !crate::git_bash::REQUIRED || crate::git_bash::find(Some(dir)).is_some();
            // Exec-form hooks run without any shell (SWA-83 1c-ii); only
            // the shell form of an older Claude Code still needs Bash.
            let hook = (exec || bash)
                .then(|| crate::hook::install::claude_hook_entry(&exe, cfg!(windows), exec));
            crate::hook::install::write_hooks_to_file(&dir.join("settings.json"), hook.as_ref())?;
            adopt_default_claude_config(dir);
            crate::sessions::share::ensure_profile(dir);
            let command = (bash && STATUSLINE_ENABLED.load(Ordering::Relaxed))
                .then(|| crate::statusline::install::format_command(&exe, cfg!(windows)));
            // A foreign status line remains owned by the user.
            crate::statusline::install::tolerate_foreign(
                crate::statusline::install::write_settings_to_file(
                    &dir.join("settings.json"),
                    command.as_deref(),
                ),
            )?;
        }
        "codex" => {
            crate::hook::codex_statusline::enroll(dir)?;
            // The stdio entry carries no port (SWA-83 1b); a dev build leaves
            // a live installed app's entry alone (`mcp::entry`).
            if mcp_on {
                crate::mcp::config::write_codex_config_to_file(&dir.join("config.toml"))?;
            }
            // Same rule as the default profile: a dev build must not swap the
            // exe path under the installed app's hook and trigger re-trust.
            if crate::hook::codex::supported()
                && !(cfg!(debug_assertions) && crate::hook::codex::has_ours(dir))
            {
                crate::hook::codex::install(
                    dir,
                    &crate::hook::codex::format_command(&exe, cfg!(windows)),
                )?;
            }
        }
        _ => return Err("Unsupported account agent".into()),
    }
    Ok(())
}

/// A named profile's own `CLAUDE_CONFIG_DIR` hides the default profile's
/// status line, user-scope MCP servers, hooks and permission guards, so sessions under it look and
/// behave unlike the user's normal Claude Code. Runs on every enrollment
/// (each pane start), which also repairs profiles created before this
/// existed. Convenience only: failures are logged and never block a pane.
fn adopt_default_claude_config(dir: &Path) {
    let Some(home) = crate::sessions::home_dir() else {
        return;
    };
    // Resolved like the default profile's own panes, which inherit this
    // process's environment.
    let cfg = std::env::var("CLAUDE_CONFIG_DIR").ok();
    let settings = crate::statusline::install::resolve_settings_path(&home, cfg.as_deref());
    adopt_default_claude_config_from(
        dir,
        &crate::mcp::config::resolve_global_config_path(&home, cfg.as_deref()),
        &settings,
    );
}

fn adopt_default_claude_config_from(dir: &Path, default_json: &Path, default_settings: &Path) {
    if default_settings
        .parent()
        .is_some_and(|d| same_dir(&d.to_string_lossy(), &dir.to_string_lossy()))
    {
        return;
    }
    if let Err(e) =
        crate::mcp::config::copy_default_user_servers(&dir.join(".claude.json"), default_json)
    {
        eprintln!("accounts: cannot copy default MCP servers into profile: {e}");
    }
    if let Err(e) = crate::statusline::install::adopt_default_status_line_file(
        &dir.join("settings.json"),
        default_settings,
    ) {
        eprintln!("accounts: cannot adopt default status line into profile: {e}");
    }
    if let Err(e) = crate::hook::adopt::adopt_file(dir, default_settings) {
        eprintln!("accounts: cannot adopt default hooks and permission guards into profile: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_names_set_clear_and_validate() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("default-account-names.json");
        assert!(read_default_names(&path).unwrap().is_empty());
        let names = set_default_name_at(&path, "codex", "  Personal ").unwrap();
        assert_eq!(names.get("codex").map(String::as_str), Some("Personal"));
        assert_eq!(read_default_names(&path).unwrap(), names);
        assert!(set_default_name_at(&path, "gemini", "X").is_err());
        assert!(set_default_name_at(&path, "codex", "a\nb").is_err());
        assert!(set_default_name_at(&path, "codex", &"x".repeat(121)).is_err());
        assert_eq!(read_default_names(&path).unwrap()["codex"], "Personal");
        assert!(set_default_name_at(&path, "codex", "   ")
            .unwrap()
            .is_empty());
        assert!(read_default_names(&path).unwrap().is_empty());
    }
    #[test]
    fn default_names_rejects_tampered_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("default-account-names.json");
        for bad in [
            r#"{"gemini":"X"}"#,
            r#"{"codex":""}"#,
            r#"{"codex":"a\u0007"}"#,
            r#"["codex"]"#,
        ] {
            fs::write(&path, bad).unwrap();
            assert!(read_default_names(&path).is_err(), "{bad}");
            assert!(set_default_name_at(&path, "codex", "Y").is_err());
        }
        fs::write(&path, vec![b' '; DEFAULT_NAMES_MAX + 1]).unwrap();
        assert!(read_default_names(&path).is_err());
    }
    fn input() -> AccountInput {
        AccountInput {
            id: None,
            agent_id: "codex".into(),
            name: " Work ".into(),
            config_dir: None,
        }
    }
    #[test]
    fn persists_metadata_and_delete_preserves_cli_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("profiles.json");
        let account = save_at(&path, input()).unwrap();
        fs::write(
            Path::new(&account.config_dir).join("auth.json"),
            "private cli credentials",
        )
        .unwrap();
        assert_eq!(read(&path).unwrap()[0].name, "Work");
        assert!(!fs::read_to_string(&path).unwrap().contains("credentials"));
        delete_at(&path, &account.id, false).unwrap();
        assert!(read(&path).unwrap().is_empty());
        assert!(Path::new(&account.config_dir).join("auth.json").is_file());
    }
    #[test]
    fn rejects_invalid_and_duplicate_directories() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("profiles.json");
        let first = save_at(&path, input()).unwrap();
        let mut duplicate = input();
        duplicate.config_dir = Some(first.config_dir);
        assert!(save_at(&path, duplicate).is_err());
        let mut invalid = input();
        invalid.agent_id = "shell".into();
        assert!(save_at(&path, invalid).is_err());
        let mut invalid = input();
        invalid.config_dir = Some("relative".into());
        assert!(save_at(&path, invalid).is_err());
        assert_eq!(read(&path).unwrap().len(), 1);
    }

    #[test]
    fn failed_enrollment_does_not_commit_metadata_or_rename_existing_profile() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("profiles.json");
        assert!(save_at_with(&path, input(), |_| Err("invalid CLI config".into())).is_err());
        assert!(!path.exists());
        let account = save_at(&path, input()).unwrap();
        let original = fs::read(&path).unwrap();
        let mut change = input();
        change.id = Some(account.id.clone());
        change.name = "New name".into();
        assert!(save_at_with(&path, change, |_| Err("invalid CLI config".into())).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        let mut change = input();
        change.id = Some(account.id);
        change.name = "Renamed".into();
        save_at(&path, change).unwrap();
        assert_eq!(read(&path).unwrap()[0].name, "Renamed");
        assert!(!path.with_extension("json.tmp").exists());
    }

    #[test]
    fn named_profile_environment_isolates_only_its_agent_credentials() {
        let profile = AgentAccount {
            id: uuid::Uuid::new_v4().to_string(),
            agent_id: "codex".into(),
            name: "Test".into(),
            config_dir: "profile-dir".into(),
        };
        let mut env = crate::terminal_env::EnvPlan::from_vars([
            ("OPENAI_API_KEY".to_string(), "parent-private".to_string()),
            ("ANTHROPIC_API_KEY".to_string(), "other-agent".to_string()),
        ]);
        apply_environment(&mut env, &profile);
        assert!(env.get("OPENAI_API_KEY").is_none());
        assert_eq!(env.get("ANTHROPIC_API_KEY"), Some("other-agent"));
        assert_eq!(env.get("CODEX_HOME"), Some("profile-dir"));
    }

    #[test]
    fn profile_adopts_default_status_line_servers_and_guards_but_never_its_own_dir() {
        let home = tempfile::tempdir().unwrap();
        let default_json = home.path().join(".claude.json");
        let default_dir = home.path().join(".claude");
        let default_settings = default_dir.join("settings.json");
        fs::create_dir_all(&default_dir).unwrap();
        fs::write(
            &default_json,
            r#"{"mcpServers":{"board":{"command":"py"}}}"#,
        )
        .unwrap();
        let line = r#"{"statusLine":{"type":"command","command":"node mine.mjs"},"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"node guard.mjs"}]}]},"permissions":{"deny":["Read(**/.env)"]}}"#;
        fs::write(&default_settings, line).unwrap();

        let profile = home.path().join("profile");
        fs::create_dir_all(&profile).unwrap();
        adopt_default_claude_config_from(&profile, &default_json, &default_settings);
        let json = fs::read_to_string(profile.join(".claude.json")).unwrap();
        assert!(json.contains("\"board\""), "{json}");
        let settings = fs::read_to_string(profile.join("settings.json")).unwrap();
        assert!(settings.contains("node mine.mjs"), "{settings}");
        assert!(settings.contains("node guard.mjs"), "{settings}");
        assert!(settings.contains("Read(**/.env)"), "{settings}");

        // A profile pointed at the default directory is the default itself.
        adopt_default_claude_config_from(&default_dir, &default_json, &default_settings);
        assert!(!default_dir.join(".claude.json").exists());
        assert!(!default_dir.join(crate::hook::adopt::RECORD_FILE).exists());
        assert_eq!(fs::read_to_string(&default_settings).unwrap(), line);
    }

    #[test]
    fn corrupt_or_credential_bearing_metadata_is_not_treated_as_an_empty_store() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("profiles.json");
        let profile = save_at(&path, input()).unwrap();
        let mut unsupported = serde_json::to_value(vec![profile]).unwrap();
        unsupported[0]["token"] = serde_json::json!("CLI-owned credential");
        for contents in [
            "malformed metadata".to_owned(),
            serde_json::to_string(&unsupported).unwrap(),
        ] {
            fs::write(&path, &contents).unwrap();
            assert!(read(&path).is_err());
            assert!(save_at(&path, input()).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), contents);
        }
    }
}
