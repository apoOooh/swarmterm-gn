//! Account pools (SWA-111/112): ordered lists of Claude account profiles a
//! pane rotates through near the usage limit, plus a per-account block after
//! a confirmed hard limit. Metadata only — ids, names, thresholds and times;
//! credentials stay in the CLIs' config directories like for `accounts.rs`.
//!
//! The file sits next to `agent-accounts.json` and shares its lock
//! (`accounts::STORE_LOCK`): deleting a profile removes it from every pool in
//! the same critical section, and saving a pool validates its members against
//! the profiles without a second lock to order.
use crate::accounts::{self, AgentAccount};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

pub const FILE_NAME: &str = "account-pools.json";
const MAX_BYTES: usize = 1024 * 1024;
const MAX_POOLS: usize = 32;
const MAX_MEMBERS: usize = 32;
const MAX_NAME: usize = 64;
/// A block never reaches further than the weekly window plus slack: a later
/// time can only come from a bad clock or a bad caller.
const MAX_BLOCK_AHEAD_MS: u64 = 8 * 24 * 60 * 60 * 1000;
/// Phase 1 is Claude only (SWA-111); the provider is stored so phase 2 needs
/// no migration.
const PROVIDERS: &[&str] = &["claude-code"];
const WHEN_EXHAUSTED: &[&str] = &["resume", "notify"];
pub const DEFAULT_THRESHOLD: u8 = 85;

// Older stores only have 'threshold'. Keep that choice for five hours.
fn default_weekly_threshold() -> u8 {
    95
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountPool {
    pub id: String,
    pub name: String,
    pub provider: String,
    /// Profile ids in rotation order; `None` = the agent's default profile.
    pub members: Vec<Option<String>>,
    /// Percent of the five-hour window at which the pane prepares to move.
    pub threshold: u8,
    #[serde(default = "default_weekly_threshold")]
    pub weekly_threshold: u8,
    pub when_exhausted: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PoolStore {
    #[serde(default)]
    pub pools: Vec<AccountPool>,
    /// Account key (`""` = default profile) → blocked until (epoch ms).
    #[serde(default)]
    pub blocks: BTreeMap<String, u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PoolInput {
    pub id: Option<String>,
    pub name: String,
    pub provider: String,
    pub members: Vec<Option<String>>,
    pub threshold: Option<u8>,
    pub weekly_threshold: Option<u8>,
    pub when_exhausted: Option<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join(FILE_NAME))
        .map_err(|e| e.to_string())
}

/// The pool file that belongs to an account store path.
pub fn beside(accounts_path: &Path) -> PathBuf {
    accounts_path.with_file_name(FILE_NAME)
}

fn valid_structure(pool: &AccountPool) -> bool {
    let name = pool.name.trim();
    uuid::Uuid::parse_str(&pool.id).is_ok()
        && PROVIDERS.contains(&pool.provider.as_str())
        && WHEN_EXHAUSTED.contains(&pool.when_exhausted.as_str())
        && (50..=99).contains(&pool.threshold)
        && (50..=99).contains(&pool.weekly_threshold)
        && !name.is_empty()
        && name.chars().count() <= MAX_NAME
        && !pool.name.chars().any(char::is_control)
        && pool.members.len() <= MAX_MEMBERS
        && pool
            .members
            .iter()
            .flatten()
            .all(|id| uuid::Uuid::parse_str(id).is_ok())
        && pool
            .members
            .iter()
            .enumerate()
            .all(|(i, m)| !pool.members[..i].contains(m))
}

fn valid_block_key(key: &str) -> bool {
    key.is_empty() || uuid::Uuid::parse_str(key).is_ok()
}

/// Reads the store; a missing file is an empty store, a corrupt or foreign
/// one an error (never silently replaced, like the account file). Expired
/// blocks are dropped.
pub fn read(path: &Path, now: u64) -> Result<PoolStore, String> {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(PoolStore::default()),
        Err(e) => return Err(format!("Cannot read account pools: {e}")),
    };
    if raw.len() > MAX_BYTES {
        return Err("Account pool file is too large".into());
    }
    let mut store: PoolStore =
        serde_json::from_slice(&raw).map_err(|_| "Invalid account pool file")?;
    if store.pools.len() > MAX_POOLS {
        return Err("Too many account pools".into());
    }
    let mut ids = std::collections::HashSet::new();
    for pool in &store.pools {
        if !valid_structure(pool) {
            return Err("Invalid account pool file".into());
        }
        if !ids.insert(&pool.id) {
            return Err("Duplicate account pool id".into());
        }
    }
    if store.blocks.keys().any(|k| !valid_block_key(k)) {
        return Err("Invalid account pool file".into());
    }
    store
        .blocks
        .retain(|_, until| *until > now && *until <= now.saturating_add(MAX_BLOCK_AHEAD_MS));
    Ok(store)
}

fn write(path: &Path, store: &impl Serialize) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid account pool path")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let content = serde_json::to_vec_pretty(store).map_err(|e| e.to_string())?;
    if content.len() > MAX_BYTES {
        return Err("Account pool file is too large".into());
    }
    fs::write(&tmp, content).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

/// A member must be the default profile or an existing profile of the
/// pool's agent: a Codex profile in a Claude pool could never resume.
fn check_members(pool: &AccountPool, profiles: &[AgentAccount]) -> Result<(), String> {
    if pool.members.is_empty() {
        return Err("A pool needs at least one account".into());
    }
    for id in pool.members.iter().flatten() {
        if profiles
            .iter()
            .any(|p| &p.id == id && accounts::aliases_default(p))
        {
            return Err("This profile uses the default account folder. Choose Default.".into());
        }
        if !profiles
            .iter()
            .any(|p| &p.id == id && p.agent_id == pool.provider)
        {
            return Err("A pool member is not an account of this agent".into());
        }
    }
    Ok(())
}

pub fn save_at(
    path: &Path,
    profiles: &[AgentAccount],
    input: PoolInput,
    now: u64,
) -> Result<AccountPool, String> {
    let mut store = read(path, now)?;
    let id = input.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let existing = store.pools.iter().position(|p| p.id == id);
    if existing.is_none() && store.pools.len() >= MAX_POOLS {
        return Err("Too many account pools".into());
    }
    let pool = AccountPool {
        id,
        name: input.name.trim().into(),
        provider: input.provider,
        members: input.members,
        // Omitted settings keep the stored ones; defaults are for new pools.
        threshold: input
            .threshold
            .or(existing.map(|i| store.pools[i].threshold))
            .unwrap_or(DEFAULT_THRESHOLD),
        weekly_threshold: input
            .weekly_threshold
            .or(existing.map(|i| store.pools[i].weekly_threshold))
            .unwrap_or_else(default_weekly_threshold),
        when_exhausted: input
            .when_exhausted
            .or_else(|| existing.map(|i| store.pools[i].when_exhausted.clone()))
            .unwrap_or_else(|| "resume".into()),
    };
    if !valid_structure(&pool) {
        return Err("Invalid account pool".into());
    }
    check_members(&pool, profiles)?;
    if let Some(index) = existing {
        if store.pools[index].provider != pool.provider {
            return Err("An existing pool's agent cannot be changed".into());
        }
        store.pools[index] = pool.clone();
    } else {
        store.pools.push(pool.clone());
    }
    write(path, &store)?;
    Ok(pool)
}

pub fn delete_at(path: &Path, id: &str, now: u64) -> Result<(), String> {
    let mut store = read(path, now)?;
    let before = store.pools.len();
    store.pools.retain(|p| p.id != id);
    if store.pools.len() == before {
        return Ok(());
    }
    write(path, &store)
}

// The pool file denies unknown fields in older releases. Keep the optional
// login bindings alongside it, paired with the exact block expiry. A missing
// or stale binding cannot release a block.
type BlockBindings = BTreeMap<String, (u64, String)>;

fn bindings(path: &Path) -> BlockBindings {
    let file = path.with_extension("bindings.json");
    fs::metadata(&file)
        .ok()
        .filter(|m| m.is_file() && m.len() <= MAX_BYTES as u64)
        .and_then(|_| fs::read(file).ok())
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default()
}

fn block_identity(profiles: &[AgentAccount], key: &str) -> Option<String> {
    let dir = if key.is_empty() {
        crate::sessions::share::default_base("claude-code")?
    } else {
        PathBuf::from(&profiles.iter().find(|p| p.id == key)?.config_dir)
    };
    Some(crate::account_status::profile_identity("claude-code", &dir))
}

fn same_login(old: &str, new: &str) -> bool {
    // When the provider id is temporarily unavailable, continue holding
    // the same folder. A credential rewrite is routine during token renewal.
    match (old.split_once(':'), new.split_once(':')) {
        (Some((folder, _)), None) => folder == new,
        (None, Some((folder, _))) => folder == old,
        _ => old == new,
    }
}

fn reconcile_bindings(path: &Path, profiles: &[AgentAccount], store: &mut PoolStore) {
    let old = bindings(path);
    store.blocks.retain(|key, until| {
        let Some((expiry, login)) = old.get(key) else {
            return true;
        };
        *expiry != *until
            || block_identity(profiles, key).is_none_or(|current| same_login(login, &current))
    });
}

/// Sets (`until` = Some) or clears the block of one account. `account_id`
/// `None` = the default profile.
pub fn set_block_at(
    path: &Path,
    profiles: &[AgentAccount],
    account_id: Option<&str>,
    until: Option<u64>,
    now: u64,
) -> Result<(), String> {
    if let Some(id) = account_id {
        if !profiles
            .iter()
            .any(|p| p.id == id && PROVIDERS.contains(&p.agent_id.as_str()))
        {
            return Err("Unknown account profile".into());
        }
    }
    if let Some(until) = until {
        if until <= now || until > now.saturating_add(MAX_BLOCK_AHEAD_MS) {
            return Err("Invalid block time".into());
        }
    }
    let mut store = read(path, now)?;
    let key = account_id.unwrap_or_default().to_owned();
    match until {
        Some(until) => {
            store
                .blocks
                .entry(key)
                .and_modify(|old| *old = (*old).max(until))
                .or_insert(until);
        }
        None => {
            if store.blocks.remove(&key).is_none() {
                return Ok(());
            }
        }
    }
    write(path, &store)
}

/// Drops a deleted profile from every pool and its block. A missing pool
/// file stays missing. Pools left empty are kept: the user sees them and
/// decides (they are never picked from).
pub fn remove_account_at(path: &Path, id: &str, now: u64) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let mut store = read(path, now)?;
    let mut bound = bindings(path);
    if bound.remove(id).is_some() {
        write(&path.with_extension("bindings.json"), &bound)?;
    }
    let target = Some(id.to_owned());
    let mut changed = store.blocks.remove(id).is_some();
    for pool in &mut store.pools {
        let before = pool.members.len();
        pool.members.retain(|m| m != &target);
        changed |= pool.members.len() != before;
    }
    if changed {
        write(path, &store)?;
    }
    Ok(())
}

/// What the renderer may see: nothing while the admin lock
/// `DisableAccountPool` (or the Corp edition) is on, so no pane starts or
/// keeps rotating. The file itself stays untouched, and the pools come back
/// unchanged once the lock is lifted.
pub fn visible(store: PoolStore, locked: bool) -> PoolStore {
    if locked {
        PoolStore::default()
    } else {
        store
    }
}

// A locked build leaves the file untouched. Reconcile deleted profiles on
// the next unlocked read. Never substitute Default for an unavailable member.
fn reconcile(path: &Path, profiles: &[AgentAccount]) -> Result<PoolStore, String> {
    let mut store = read(path, now_ms())?;
    let known = |id: &str| {
        profiles
            .iter()
            .any(|a| a.id == id && a.agent_id == "claude-code")
    };
    let before = store.clone();
    store.blocks.retain(|id, _| id.is_empty() || known(id));
    reconcile_bindings(path, profiles, &mut store);
    for pool in &mut store.pools {
        pool.members.retain(|id| id.as_deref().is_none_or(known));
    }
    if before != store {
        write(path, &store)?;
    }
    // A changed default directory may make an old named profile an alias.
    // Hide it from rotation without rewriting its persisted membership.
    for pool in &mut store.pools {
        pool.members.retain(|id| {
            !profiles
                .iter()
                .any(|a| Some(&a.id) == id.as_ref() && accounts::aliases_default(a))
        });
    }
    Ok(store)
}

fn check_edit(
    store: &PoolStore,
    id: Option<&str>,
    expected: Option<&AccountPool>,
) -> Result<(), String> {
    match (id, expected) {
        (None, None) => Ok(()),
        (Some(id), Some(pool)) if pool.id == id && store.pools.contains(pool) => Ok(()),
        _ => Err("The pool changed. Reopen it before making changes.".into()),
    }
}

fn member_can_poll(
    store: &PoolStore,
    profiles: &[AgentAccount],
    account: Option<&str>,
    dir: &Path,
) -> bool {
    if let Some(id) = account {
        if !profiles.iter().any(|a| {
            a.id == id
                && a.agent_id == "claude-code"
                && Path::new(&a.config_dir) == dir
                && !accounts::aliases_default(a)
        }) {
            return false;
        }
    }
    store.pools.iter().any(|p| {
        p.provider == "claude-code" && p.members.iter().any(|member| member.as_deref() == account)
    })
}

/// Check membership and the resolved directory in one local snapshot.
/// The caller performs network I/O only after the lock is released.
pub(crate) fn polling_allowed(
    app: &AppHandle,
    account: Option<&str>,
    dir: &Path,
) -> Result<bool, String> {
    let _lock = accounts::STORE_LOCK.lock().map_err(|e| e.to_string())?;
    let profiles = accounts::read_unlocked(app)?;
    let store = read(&store_path(app)?, now_ms())?;
    Ok(member_can_poll(&store, &profiles, account, dir))
}

pub fn list(app: &AppHandle) -> Result<PoolStore, String> {
    let _lock = accounts::STORE_LOCK.lock().map_err(|e| e.to_string())?;
    list_unlocked(app, &accounts::read_unlocked(app)?)
}

/// A tool hook can beat the renderer's disarm after a pool edit. Read
/// the committed file under the same lock as the editor, only for an
/// otherwise matching slot. Do not fetch provider data on the hook path.
pub(crate) fn wrapup_current(app: &AppHandle, pool: &AccountPool, source: &Option<String>) -> bool {
    let Ok(_lock) = accounts::STORE_LOCK.lock() else {
        return false;
    };
    store_path(app)
        .and_then(|path| read(&path, now_ms()))
        .is_ok_and(|store| wrapup_matches(&store, pool, source))
}

fn wrapup_matches(store: &PoolStore, pool: &AccountPool, source: &Option<String>) -> bool {
    let blocked = |id: &Option<String>| store.blocks.contains_key(id.as_deref().unwrap_or(""));
    pool.provider == "claude-code"
        && store.pools.contains(pool)
        && pool.members.contains(source)
        && !blocked(source)
        && pool.members.iter().any(|m| m != source && !blocked(m))
}

/// Caller holds accounts::STORE_LOCK for the complete operation.
pub(crate) fn list_unlocked(
    app: &AppHandle,
    profiles: &[AgentAccount],
) -> Result<PoolStore, String> {
    reconcile(&store_path(app)?, profiles)
}

pub fn save(
    app: &AppHandle,
    input: PoolInput,
    expected: Option<AccountPool>,
) -> Result<AccountPool, String> {
    let _lock = accounts::STORE_LOCK.lock().map_err(|e| e.to_string())?;
    let profiles = accounts::read_unlocked(app)?;
    let path = store_path(app)?;
    check_edit(
        &reconcile(&path, &profiles)?,
        input.id.as_deref(),
        expected.as_ref(),
    )?;
    save_at(&path, &profiles, input, now_ms())
}

pub fn delete(app: &AppHandle, id: &str, expected: AccountPool) -> Result<(), String> {
    let _lock = accounts::STORE_LOCK.lock().map_err(|e| e.to_string())?;
    let path = store_path(app)?;
    check_edit(
        &reconcile(&path, &accounts::read_unlocked(app)?)?,
        Some(id),
        Some(&expected),
    )?;
    delete_at(&path, id, now_ms())
}

pub fn set_block(
    app: &AppHandle,
    account_id: Option<&str>,
    until: Option<u64>,
    expected_identity: Option<&str>,
) -> Result<(), String> {
    let _lock = accounts::STORE_LOCK.lock().map_err(|e| e.to_string())?;
    let profiles = accounts::read_unlocked(app)?;
    let path = store_path(app)?;
    set_bound_block(&path, &profiles, account_id, until, expected_identity)
}

fn set_bound_block(
    path: &Path,
    profiles: &[AgentAccount],
    account_id: Option<&str>,
    until: Option<u64>,
    expected_identity: Option<&str>,
) -> Result<(), String> {
    let before = reconcile(path, profiles)?;
    let key = account_id.unwrap_or_default();
    // Read under the profile lock and persist that exact binding. A login
    // change during the write is then caught by the next reconciliation.
    let identity = block_identity(profiles, key);
    if expected_identity.is_some() && identity.as_deref() != expected_identity {
        return Err("Account login changed".into());
    }
    set_block_at(path, profiles, account_id, until, now_ms())?;
    let mut bound = bindings(path);
    bound.retain(|id, (expiry, _)| before.blocks.get(id) == Some(expiry));
    if let Some(until) = until {
        if until >= before.blocks.get(key).copied().unwrap_or_default() {
            if let Some(identity) = identity {
                bound.insert(key.to_owned(), (until, identity));
            }
        }
    } else {
        bound.remove(key);
    }
    write(&path.with_extension("bindings.json"), &bound)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_800_000_000_000;

    fn profile(agent: &str) -> AgentAccount {
        AgentAccount {
            id: uuid::Uuid::new_v4().to_string(),
            agent_id: agent.into(),
            name: "P".into(),
            config_dir: "C:/p".into(),
        }
    }

    fn input(members: Vec<Option<String>>) -> PoolInput {
        PoolInput {
            id: None,
            name: " Work ".into(),
            provider: "claude-code".into(),
            members,
            threshold: None,
            weekly_threshold: None,
            when_exhausted: None,
        }
    }

    #[test]
    fn account_pools_wrapup_requires_the_original_source_and_unblocked_destination() {
        let target = Some("b".to_string());
        let pool = AccountPool {
            id: "p".into(),
            name: "test".into(),
            provider: "claude-code".into(),
            members: vec![None, target.clone()],
            threshold: 80,
            weekly_threshold: 95,
            when_exhausted: "resume".into(),
        };
        let mut store = PoolStore {
            pools: vec![pool.clone()],
            ..Default::default()
        };
        assert!(wrapup_matches(&store, &pool, &None));
        assert!(!wrapup_matches(&store, &pool, &Some("other".into())));
        store.blocks.insert("b".into(), NOW);
        assert!(!wrapup_matches(&store, &pool, &None));
        store.blocks.clear();
        store.pools[0].threshold = 99;
        assert!(!wrapup_matches(&store, &pool, &None));
        store.pools.clear();
        assert!(!wrapup_matches(&store, &pool, &target));
    }

    #[test]
    fn account_pools_visible_hides_everything_while_locked() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let profiles = vec![profile("claude-code")];
        save_at(&path, &profiles, input(vec![None]), NOW).unwrap();
        let before = std::fs::read(&path).unwrap();
        let store = read(&path, NOW).unwrap();
        assert_eq!(visible(store.clone(), false), store);
        assert_eq!(visible(store, true), PoolStore::default());
        // The lock hides the pools; it never rewrites the file.
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn round_trips_with_defaults_and_keeps_order() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let (a, b) = (profile("claude-code"), profile("claude-code"));
        let members = vec![Some(b.id.clone()), None, Some(a.id.clone())];
        let pool = save_at(&path, &[a, b], input(members.clone()), NOW).unwrap();
        assert_eq!(pool.name, "Work");
        assert_eq!((pool.threshold, pool.weekly_threshold), (85, 95));
        assert_eq!(pool.when_exhausted, "resume");
        let store = read(&path, NOW).unwrap();
        assert_eq!(store.pools, vec![pool]);
        assert_eq!(store.pools[0].members, members);
    }

    #[test]
    fn existing_pools_keep_their_five_hour_threshold_and_gain_a_weekly_default() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let legacy = serde_json::json!({ "pools": [{
            "id": uuid::Uuid::new_v4().to_string(), "name": "Legacy", "members": [null],
            "provider": "claude-code", "threshold": 71, "whenExhausted": "resume"
        }] });
        fs::write(&path, legacy.to_string()).unwrap();
        let store = read(&path, NOW).unwrap();
        let pool = &store.pools[0];
        assert_eq!((pool.threshold, pool.weekly_threshold), (71, 95));
        let mut change = input(vec![None]);
        change.id = Some(pool.id.clone());
        change.weekly_threshold = Some(88);
        save_at(&path, &[], change, NOW).unwrap();
        let mut rename = input(vec![None]);
        rename.id = Some(pool.id.clone());
        save_at(&path, &[], rename, NOW).unwrap();
        let saved = &read(&path, NOW).unwrap().pools[0];
        assert_eq!((saved.threshold, saved.weekly_threshold), (71, 88));
    }

    #[test]
    fn rejects_foreign_agents_unknown_members_duplicates_and_bad_values() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let claude = profile("claude-code");
        let codex = profile("codex");
        let profiles = [claude.clone(), codex.clone()];
        assert!(save_at(&path, &profiles, input(vec![Some(codex.id.clone())]), NOW).is_err());
        let ghost = uuid::Uuid::new_v4().to_string();
        assert!(save_at(&path, &profiles, input(vec![Some(ghost)]), NOW).is_err());
        assert!(save_at(&path, &profiles, input(vec![None, None]), NOW).is_err());
        assert!(save_at(&path, &profiles, input(vec![]), NOW).is_err());
        let mut codex_pool = input(vec![None]);
        codex_pool.provider = "codex".into();
        assert!(save_at(&path, &profiles, codex_pool, NOW).is_err());
        for threshold in [49, 100] {
            let mut bad = input(vec![None]);
            bad.threshold = Some(threshold);
            assert!(save_at(&path, &profiles, bad, NOW).is_err());
            let mut bad = input(vec![None]);
            bad.weekly_threshold = Some(threshold);
            assert!(save_at(&path, &profiles, bad, NOW).is_err());
        }
        let mut bad = input(vec![None]);
        bad.when_exhausted = Some("retry".into());
        assert!(save_at(&path, &profiles, bad, NOW).is_err());
        let mut bad = input(vec![None]);
        bad.name = "x".repeat(65);
        assert!(save_at(&path, &profiles, bad, NOW).is_err());
        assert!(!path.exists());
        // One account may sit in several pools.
        save_at(&path, &profiles, input(vec![Some(claude.id.clone())]), NOW).unwrap();
        save_at(&path, &profiles, input(vec![Some(claude.id), None]), NOW).unwrap();
        assert_eq!(read(&path, NOW).unwrap().pools.len(), 2);
    }

    #[test]
    fn updates_in_place_and_caps_the_pool_count() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let pool = save_at(&path, &[], input(vec![None]), NOW).unwrap();
        let mut change = input(vec![None]);
        change.id = Some(pool.id.clone());
        change.threshold = Some(80);
        save_at(&path, &[], change, NOW).unwrap();
        let store = read(&path, NOW).unwrap();
        assert_eq!(store.pools.len(), 1);
        assert_eq!(store.pools[0].threshold, 80);
        // A save without the settings (rename) keeps them.
        let mut rename = input(vec![None]);
        rename.id = Some(pool.id.clone());
        rename.name = "Renamed".into();
        rename.when_exhausted = None;
        save_at(&path, &[], rename, NOW).unwrap();
        let store = read(&path, NOW).unwrap();
        assert_eq!(
            (store.pools[0].threshold, store.pools[0].name.as_str()),
            (80, "Renamed")
        );
        for _ in 1..MAX_POOLS {
            save_at(&path, &[], input(vec![None]), NOW).unwrap();
        }
        assert!(save_at(&path, &[], input(vec![None]), NOW).is_err());
        delete_at(&path, &pool.id, NOW).unwrap();
        assert_eq!(read(&path, NOW).unwrap().pools.len(), MAX_POOLS - 1);
    }

    #[test]
    fn refuses_queued_blocks_and_clears_after_a_login_change() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let mut a = profile("claude-code");
        a.config_dir = dir.path().to_string_lossy().into_owned();
        let profiles = [a.clone()];
        let config = dir.path().join(".claude.json");
        fs::write(&config, br#"{"oauthAccount":{"accountUuid":"A"}}"#).unwrap();
        let first = block_identity(&profiles, &a.id).unwrap();
        fs::write(&config, br#"{"oauthAccount":{"accountUuid":"B"}}"#).unwrap();
        let second = block_identity(&profiles, &a.id).unwrap();
        let until = now_ms() + 60_000;
        let apply = |time, identity: &str| {
            set_bound_block(&path, &profiles, Some(&a.id), time, Some(identity))
        };
        assert!(apply(Some(until), &first).is_err());
        assert!(read(&path, now_ms()).unwrap().blocks.is_empty());
        apply(Some(until), &second).unwrap();
        assert!(apply(None, &first).is_err());
        assert_eq!(
            reconcile(&path, &profiles).unwrap().blocks.get(&a.id),
            Some(&until)
        );
        assert_eq!(bindings(&path).get(&a.id), Some(&(until, second)));
    }

    #[test]
    fn holds_through_token_refresh_but_releases_on_changed_login() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let mut a = profile("claude-code");
        a.config_dir = dir.path().to_string_lossy().into_owned();
        let profiles = [a.clone()];
        let config = dir.path().join(".claude.json");
        fs::write(&config, br#"{"oauthAccount":{"accountUuid":"A"}}"#).unwrap();
        let until = now_ms() + 60_000;
        set_block_at(&path, &profiles, Some(&a.id), Some(until), now_ms()).unwrap();
        let bound = BlockBindings::from([(
            a.id.clone(),
            (until, block_identity(&profiles, &a.id).unwrap()),
        )]);
        write(&path.with_extension("bindings.json"), &bound).unwrap();
        fs::write(&config, b"{}").unwrap();
        assert_eq!(
            reconcile(&path, &profiles).unwrap().blocks.get(&a.id),
            Some(&until)
        );
        fs::write(&config, br#"{"oauthAccount":{"accountUuid":"B"}}"#).unwrap();
        assert!(reconcile(&path, &profiles).unwrap().blocks.is_empty());
    }

    #[test]
    fn polling_needs_a_current_member_and_its_own_directory() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let a = profile("claude-code");
        let profiles = [a.clone()];
        let folder = Path::new(&a.config_dir);
        let saved = save_at(&path, &profiles, input(vec![Some(a.id.clone())]), NOW).unwrap();
        let store = read(&path, NOW).unwrap();
        assert!(member_can_poll(&store, &profiles, Some(&a.id), folder));
        assert!(!member_can_poll(&store, &profiles, None, folder));
        assert!(!member_can_poll(&store, &[], Some(&a.id), folder));
        assert!(!member_can_poll(&store, &profiles, Some(&a.id), dir.path()));
        delete_at(&path, &saved.id, NOW).unwrap();
        assert!(!member_can_poll(
            &read(&path, NOW).unwrap(),
            &profiles,
            Some(&a.id),
            folder
        ));
    }

    #[test]
    fn blocks_are_bounded_and_expire() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let a = profile("claude-code");
        let profiles = [a.clone(), profile("codex")];
        assert!(set_block_at(&path, &profiles, Some(&a.id), Some(NOW), NOW).is_err());
        assert!(set_block_at(
            &path,
            &profiles,
            Some(&a.id),
            Some(NOW + MAX_BLOCK_AHEAD_MS + 1),
            NOW
        )
        .is_err());
        assert!(set_block_at(
            &path,
            &profiles,
            Some(&profiles[1].id),
            Some(NOW + 1000),
            NOW
        )
        .is_err());
        set_block_at(&path, &profiles, Some(&a.id), Some(NOW + 1000), NOW).unwrap();
        set_block_at(&path, &profiles, None, Some(NOW + 5000), NOW).unwrap();
        set_block_at(&path, &profiles, None, Some(NOW + 100), NOW).unwrap();
        let store = read(&path, NOW).unwrap();
        assert_eq!(store.blocks.get(&a.id), Some(&(NOW + 1000)));
        assert_eq!(store.blocks.get(""), Some(&(NOW + 5000)));
        let later = read(&path, NOW + 2000).unwrap();
        assert!(!later.blocks.contains_key(&a.id));
        set_block_at(&path, &profiles, None, None, NOW).unwrap();
        assert!(!read(&path, NOW).unwrap().blocks.contains_key(""));
        let mut tampered = store;
        tampered
            .blocks
            .insert(String::new(), NOW + MAX_BLOCK_AHEAD_MS + 1);
        write(&path, &tampered).unwrap();
        assert!(!read(&path, NOW).unwrap().blocks.contains_key(""));
    }

    #[test]
    fn deleting_a_profile_removes_it_from_pools_and_blocks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let (a, b) = (profile("claude-code"), profile("claude-code"));
        let profiles = [a.clone(), b.clone()];
        save_at(
            &path,
            &profiles,
            input(vec![Some(a.id.clone()), Some(b.id.clone())]),
            NOW,
        )
        .unwrap();
        save_at(&path, &profiles, input(vec![Some(a.id.clone())]), NOW).unwrap();
        set_block_at(&path, &profiles, Some(&a.id), Some(NOW + 1000), NOW).unwrap();
        remove_account_at(&path, &a.id, NOW).unwrap();
        let store = read(&path, NOW).unwrap();
        assert_eq!(store.pools[0].members, vec![Some(b.id)]);
        assert!(store.pools[1].members.is_empty(), "an emptied pool is kept");
        assert!(store.blocks.is_empty());
        let missing = dir.path().join("none").join(FILE_NAME);
        remove_account_at(&missing, &a.id, NOW).unwrap();
        assert!(!missing.exists());
    }

    #[test]
    fn account_delete_cleans_the_pool_file_beside_it() {
        let dir = tempfile::tempdir().unwrap();
        let accounts_path = dir.path().join("agent-accounts.json");
        let account = accounts::save_at(
            &accounts_path,
            accounts::AccountInput {
                id: None,
                agent_id: "claude-code".into(),
                name: "Work".into(),
                config_dir: None,
            },
        )
        .unwrap();
        let pools = beside(&accounts_path);
        let members = vec![Some(account.id.clone()), None];
        save_at(
            &pools,
            std::slice::from_ref(&account),
            input(members),
            now_ms(),
        )
        .unwrap();
        let before = fs::read(&pools).unwrap();
        accounts::delete_at(&accounts_path, &account.id, true).unwrap();
        assert_eq!(fs::read(&pools).unwrap(), before);
        assert_eq!(reconcile(&pools, &[]).unwrap().pools[0].members, vec![None]);
        assert_eq!(read(&pools, now_ms()).unwrap().pools[0].members, vec![None]);
    }

    #[test]
    fn reject_stale_edits_and_default_aliases() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let mut alias = profile("claude-code");
        alias.config_dir = crate::sessions::share::default_base("claude-code")
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let draft = input(vec![Some(alias.id.clone())]);
        assert!(save_at(&path, &[alias], draft, NOW).is_err());
        let pool = save_at(&path, &[], input(vec![None]), NOW).unwrap();
        let store = read(&path, NOW).unwrap();
        let mut stale = pool.clone();
        stale.threshold -= 1;
        assert!(check_edit(&store, Some(&pool.id), Some(&pool)).is_ok());
        assert!(check_edit(&store, Some(&pool.id), Some(&stale)).is_err());
        assert!(check_edit(&PoolStore::default(), Some(&pool.id), Some(&pool)).is_err());
    }

    #[test]
    fn corrupt_or_foreign_files_are_errors_and_stay_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let pool = save_at(&path, &[], input(vec![None]), NOW).unwrap();
        let mut foreign = serde_json::to_value(read(&path, NOW).unwrap()).unwrap();
        foreign["pools"][0]["token"] = serde_json::json!("secret");
        let mut bad_key = serde_json::to_value(read(&path, NOW).unwrap()).unwrap();
        bad_key["blocks"] = serde_json::json!({ "../x": NOW + 1 });
        let mut bad_member = serde_json::to_value(read(&path, NOW).unwrap()).unwrap();
        bad_member["pools"][0]["members"] = serde_json::json!(["not-a-uuid"]);
        for contents in [
            "garbage".to_owned(),
            foreign.to_string(),
            bad_key.to_string(),
            bad_member.to_string(),
        ] {
            fs::write(&path, &contents).unwrap();
            assert!(read(&path, NOW).is_err());
            assert!(save_at(&path, &[], input(vec![None]), NOW).is_err());
            assert!(remove_account_at(&path, &pool.id, NOW).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), contents);
        }
    }
}
