//! Carrying the default profile's hooks and permission guards into a named
//! account profile (SWA-45).
//!
//! A profile runs with its own `CLAUDE_CONFIG_DIR`, so Claude Code never reads
//! the default `settings.json`: the user's hooks (a data-masking guard, a
//! lint, a notifier) and their `permissions.deny`/`ask` rules silently do not
//! apply there. Sessions under a profile would run with fewer safeguards than
//! the user's normal Claude Code — the one direction that must not happen.
//!
//! Deliberately NOT a copy of the whole file. Only `hooks` and the two
//! restricting permission lists travel; `permissions.allow` never does (a
//! profile must not be allowed more than the user granted it), nor does any
//! other key. Our own hook groups are skipped: `install::write_hooks_to_file`
//! writes those with the profile's exe path.
//!
//! The merge is additive and the profile's own entries are never removed.
//! What we added is remembered in a sidecar beside the profile's settings, so
//! an entry the user later changed or dropped in the default (a guard moved
//! from `src/` to `bin/`) is retired instead of piling up next to its
//! successor. An entry identical to one the profile already had is the
//! user's, not ours, and is never recorded — so it is never retired either.
//!
//! Steady state is zero writes (`Value` equality), and a real write keeps the
//! file's key order and indent (`json_style`), like the other writers here.
//!
//! Hook groups are also compared by what they run (`same_hook_group`: matcher
//! plus each hook's type, argv and options, ignoring only `shell`, `timeout`
//! and `statusMessage`, string and exec form alike). Other writers put the same guard into
//! a profile in their own shape (the agent-base installer writes into account
//! profiles directly; a user adds `"shell": "powershell"` by hand). Exact
//! equality alone would add the default's shape next to theirs, so the guard
//! ran twice. A foreign group of the same hook therefore counts as present and
//! is left as written; a group we added earlier in an older shape is replaced
//! where it stands.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::install::{group_is_ours, is_ours_hook};

/// The permission lists that only ever restrict. `allow` is absent on purpose.
const GUARD_LISTS: [&str; 2] = ["deny", "ask"];

/// Sidecar file name inside the profile directory. Swarmterm's, not Claude
/// Code's: keeping it out of `settings.json` leaves that file purely the
/// user's schema.
pub const RECORD_FILE: &str = ".swarmterm-adopted.json";

/// What we added to a profile on earlier runs.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Adopted {
    pub hooks: BTreeMap<String, Vec<Value>>,
    pub permissions: BTreeMap<String, Vec<String>>,
}

#[derive(Debug)]
pub struct Merge {
    /// New `settings.json` contents, `None` when already current.
    pub settings: Option<String>,
    pub adopted: Adopted,
}

/// Merge the default profile's hooks and guard lists into a profile's
/// `settings.json`. `previously` is what an earlier run added.
pub fn merge(profile: Option<&str>, default: &str, previously: &Adopted) -> Result<Merge, String> {
    let before = parse(profile)?;
    let source = parse(Some(default))?;
    let mut root = before.clone();
    let obj = root.as_object_mut().unwrap();
    let mut adopted = Adopted::default();

    let wanted = source
        .get("hooks")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut events: Vec<String> = wanted.keys().cloned().collect();
    events.extend(
        previously
            .hooks
            .keys()
            .filter(|e| !wanted.contains_key(*e))
            .cloned(),
    );
    for event in events {
        let want: Vec<Value> = wanted
            .get(&event)
            .and_then(Value::as_array)
            .map(|groups| {
                groups
                    .iter()
                    .filter(|g| !group_is_ours(g, is_ours_hook))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let had = previously
            .hooks
            .get(&event)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let hooks = child_object(obj, "hooks")?;
        let ours = sync_list(
            hooks,
            &event,
            &want,
            had,
            "hooks",
            is_swarmterm_group,
            same_hook_group,
        )?;
        if hooks.is_empty() {
            obj.shift_remove("hooks");
        }
        if !ours.is_empty() {
            adopted.hooks.insert(event, ours);
        }
    }

    for list in GUARD_LISTS {
        let want: Vec<Value> = source
            .pointer(&format!("/permissions/{list}"))
            .and_then(Value::as_array)
            .map(|rules| rules.iter().filter(|r| r.is_string()).cloned().collect())
            .unwrap_or_default();
        let had: Vec<Value> = previously
            .permissions
            .get(list)
            .map(|rules| rules.iter().map(|r| json!(r)).collect())
            .unwrap_or_default();
        let permissions = child_object(obj, "permissions")?;
        let ours = sync_list(
            permissions,
            list,
            &want,
            &had,
            "permissions",
            |_| false,
            |_, _| false,
        )?;
        if permissions.is_empty() {
            obj.shift_remove("permissions");
        }
        if !ours.is_empty() {
            let rules = ours.iter().filter_map(|r| r.as_str().map(str::to_owned));
            adopted.permissions.insert(list.to_owned(), rules.collect());
        }
    }

    let settings = if root == before {
        None
    } else {
        Some(crate::json_style::JsonStyle::detect(profile).render(&root)?)
    };
    Ok(Merge { settings, adopted })
}

fn parse(text: Option<&str>) -> Result<Value, String> {
    let value = match text.map(str::trim).filter(|s| !s.is_empty()) {
        None => json!({}),
        Some(s) => serde_json::from_str(s).map_err(|e| format!("parse: {e}"))?,
    };
    if !value.is_object() {
        return Err("root is not a JSON object".into());
    }
    Ok(value)
}

/// `entry` appends a missing key at the end and leaves an existing one in
/// place, so the user's key order survives.
fn child_object<'a>(
    obj: &'a mut Map<String, Value>,
    key: &str,
) -> Result<&'a mut Map<String, Value>, String> {
    match obj.entry(key).or_insert_with(|| json!({})) {
        Value::Object(m) => Ok(m),
        _ => Err(format!("`{key}` is not a JSON object")),
    }
}

fn is_swarmterm_group(group: &Value) -> bool {
    group_is_ours(group, is_ours_hook)
}

/// Matcher and other group keys, then per hook its type, its remaining
/// options and normalised argv.
type HookIdentity = (String, Options, Vec<(String, Options, Vec<String>)>);
type Options = BTreeMap<String, String>;

/// Hook keys that change how a hook is launched, not what it decides.
const SHAPE_ONLY: [&str; 3] = ["shell", "timeout", "statusMessage"];

/// Every key of `obj` except `skip`, values as JSON text, key order ignored.
fn options(obj: &Map<String, Value>, skip: &[&str]) -> Options {
    obj.iter()
        .filter(|(k, _)| !skip.contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.to_string()))
        .collect()
}

/// What a hook group runs, independent of its shape: the matcher plus, per
/// hook, its type, argv and every option except `SHAPE_ONLY`. Options such as
/// `onFailure`, `async` or `if` count: a copy without `"block"`, running
/// async or only for some commands would let a profile fail open where the
/// default fails closed, so it never stands in for the default's hook. Only
/// `shell`, `timeout` and `statusMessage` are shape. String form is split
/// like a command line, exec form is `command` as one token followed by
/// `args`. Only the program and path-like tokens are normalised (`/` for `\`,
/// repeated separators collapsed, case-folded: Windows paths); other
/// arguments compare exactly, so `-v` and `-V` stay different hooks. `None`
/// when a hook has no string `command` or an `args` entry is not a string —
/// such groups only ever compare exactly.
fn hook_identity(group: &Value) -> Option<HookIdentity> {
    // Claude Code treats a missing, empty and `*` matcher alike: every tool.
    let matcher = match group.get("matcher").and_then(Value::as_str) {
        None | Some("") | Some("*") => "*".to_owned(),
        Some(m) => m.to_owned(),
    };
    let group_options = options(group.as_object()?, &["matcher", "hooks"]);
    let hooks = group.get("hooks")?.as_array()?;
    let mut out = Vec::with_capacity(hooks.len());
    for hook in hooks {
        let kind = hook
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let command = hook.get("command")?.as_str()?;
        let argv = match hook.get("args") {
            None => split_command_line(command)?,
            Some(Value::Array(args)) => {
                let mut argv = vec![command.to_owned()];
                for a in args {
                    argv.push(a.as_str()?.to_owned());
                }
                argv
            }
            Some(_) => return None,
        };
        let argv = argv
            .into_iter()
            .enumerate()
            .map(|(i, t)| {
                if i == 0 || is_path_like(&t) {
                    normalise_path(&t)
                } else {
                    t
                }
            })
            .collect();
        let mut skip = vec!["type", "command", "args"];
        skip.extend(SHAPE_ONLY);
        out.push((kind, options(hook.as_object()?, &skip), argv));
    }
    Some((matcher, group_options, out))
}

fn is_path_like(token: &str) -> bool {
    let b = token.as_bytes();
    let drive =
        b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'/' | b'\\');
    drive
        || token.starts_with('/')
        || token.starts_with('\\')
        || token.starts_with("./")
        || token.starts_with("../")
        || token.starts_with(".\\")
        || token.starts_with("..\\")
        || token.starts_with("~/")
}

fn normalise_path(token: &str) -> String {
    let mut out = String::with_capacity(token.len());
    for c in token.chars() {
        let c = if c == '\\' { '/' } else { c };
        if c == '/' && out.ends_with('/') {
            continue;
        }
        out.push(c);
    }
    out.to_lowercase()
}

/// Quote-aware split for comparing only, never for running: double and single
/// quotes group, whitespace separates. An unquoted backslash gives `None`:
/// Claude Code runs string-form hooks through Git Bash on Windows, which eats
/// it, so `node C:\x\g.mjs` may not run what its exec-form twin runs — and a
/// broken copy must never stand in for a working guard.
fn split_command_line(line: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut in_token = false;
    for c in line.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                in_token = true;
            }
            None if c == '\\' => return None,
            None if c.is_whitespace() => {
                if in_token {
                    out.push(std::mem::take(&mut cur));
                    in_token = false;
                }
            }
            None => {
                cur.push(c);
                in_token = true;
            }
        }
    }
    if in_token {
        out.push(cur);
    }
    Some(out)
}

fn same_hook_group(a: &Value, b: &Value) -> bool {
    match (hook_identity(a), hook_identity(b)) {
        (Some(x), Some(y)) => x == y,
        _ => false,
    }
}

/// Bring `parent[key]` in line with `want`: retire what we added earlier that
/// is no longer wanted, add what is missing. New entries go in front of the
/// first `keep_last` entry: `install::merge_hooks` always moves Swarmterm's
/// own group to the end, so appending after it would make the two writers
/// swap places once on the next pane start. Returns the entries that are
/// ours after this run — the ones added now plus the ones we added before and
/// still want.
///
/// `same` says two entries are one thing in different shapes (see
/// `same_hook_group`). A foreign entry of the same thing makes ours
/// unnecessary: the wanted shape is neither added nor recorded, and a copy we
/// added earlier next to it is retired (that heals profiles doubled before
/// this rule existed). An entry of ours in an outdated shape is replaced in
/// place.
fn sync_list(
    parent: &mut Map<String, Value>,
    key: &str,
    want: &[Value],
    had: &[Value],
    path: &str,
    keep_last: fn(&Value) -> bool,
    same: fn(&Value, &Value) -> bool,
) -> Result<Vec<Value>, String> {
    let mut ours = Vec::new();
    if want.is_empty() && !parent.contains_key(key) {
        return Ok(ours);
    }
    let parent_had_key = parent.contains_key(key);
    let list = match parent.entry(key).or_insert_with(|| json!([])) {
        Value::Array(a) => a,
        _ => return Err(format!("`{path}.{key}` is not a JSON array")),
    };
    let original = list.clone();
    let mut reshaped: Vec<Value> = Vec::new();
    let mut retired = false;
    let mut kept = Vec::with_capacity(list.len());
    let foreign_twin = |item: &Value| {
        original
            .iter()
            .any(|x| !had.contains(x) && x != item && same(x, item))
    };
    for item in list.drain(..) {
        if !had.contains(&item) {
            kept.push(item);
            continue;
        }
        if foreign_twin(&item) {
            retired = true;
            continue;
        }
        if want.contains(&item) {
            kept.push(item);
            continue;
        }
        retired = true;
        let successor = want
            .iter()
            .find(|w| same(w, &item) && !original.contains(w) && !reshaped.contains(w));
        if let Some(next) = successor {
            kept.push(next.clone());
            reshaped.push(next.clone());
        }
    }
    *list = kept;
    for item in want {
        if list.contains(item) {
            if had.contains(item) || reshaped.contains(item) {
                ours.push(item.clone());
            }
        } else if !list.iter().any(|x| {
            !had.contains(x) && !reshaped.contains(x) && !ours.contains(x) && same(x, item)
        }) {
            let at = list.iter().position(keep_last).unwrap_or(list.len());
            list.insert(at, item.clone());
            ours.push(item.clone());
        }
    }
    // Only a list we emptied is dropped; a user's own `[]` stays as written.
    if list.is_empty() && (retired || !parent_had_key) {
        parent.shift_remove(key);
    }
    Ok(ours)
}

/// Read → merge → atomic write of the profile's `settings.json`, then the
/// sidecar. The sidecar is only written after the settings landed, so a
/// failed write never records entries the file does not have. A missing
/// default changes nothing: that is "unknown", not "the user removed it all".
/// A corrupt sidecar counts as empty, which can only add, never retire.
pub fn adopt_file(profile_dir: &Path, default_settings: &Path) -> Result<bool, String> {
    let Some(default) = read_optional(default_settings)? else {
        return Ok(false);
    };
    let settings_path = profile_dir.join("settings.json");
    let record_path = profile_dir.join(RECORD_FILE);
    let previously: Adopted = read_optional(&record_path)?
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let existing = read_optional(&settings_path)?;
    let merged = merge(existing.as_deref(), &default, &previously)?;
    let wrote = merged.settings.is_some();
    if let Some(contents) = merged.settings {
        write_atomic(&settings_path, contents)?;
    }
    if merged.adopted != previously {
        let record = serde_json::to_string_pretty(&merged.adopted).map_err(|e| e.to_string())?;
        write_atomic(&record_path, record)?;
    }
    Ok(wrote)
}

fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("read: {e}")),
    }
}

/// Own tmp suffix so this writer never collides with the status line's or
/// the hook installer's intermediate file.
fn write_atomic(path: &Path, contents: String) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir: {e}"))?;
    }
    let tmp = path.with_extension("adopt.tmp");
    fs::write(&tmp, contents).map_err(|e| format!("write tmp: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename: {e}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const GUARD_OLD: &str =
        r#"{"hooks":[{"type":"command","command":"node data-shield/src/guard/guard.ts"}]}"#;
    const GUARD_NEW: &str =
        r#"{"hooks":[{"type":"command","command":"node data-shield/bin/guard.mjs"}]}"#;
    const OURS: &str = r#"{"hooks":[{"type":"command","command":"\"C:/Swarmterm/swarmterm.exe\" --hook","timeout":5}]}"#;

    fn v(s: &str) -> Value {
        serde_json::from_str(s).unwrap()
    }

    fn default_with(groups: &[&str], deny: &[&str]) -> String {
        let groups: Vec<Value> = groups.iter().map(|g| v(g)).collect();
        json!({
            "hooks": { "PreToolUse": groups },
            "permissions": { "deny": deny, "allow": ["Bash(*)"] },
            "cleanupPeriodDays": 99
        })
        .to_string()
    }

    fn run(profile: Option<&str>, default: &str, previously: &Adopted) -> (Value, Merge) {
        let m = merge(profile, default, previously).unwrap();
        let text = m
            .settings
            .clone()
            .or(profile.map(str::to_owned))
            .unwrap_or("{}".into());
        (v(&text), m)
    }

    #[test]
    fn adopts_hooks_and_guard_lists_but_not_allow_or_other_keys() {
        let default = default_with(&[GUARD_OLD], &["Read(**/.env)"]);
        let (s, m) = run(None, &default, &Adopted::default());
        assert_eq!(s["hooks"]["PreToolUse"], json!([v(GUARD_OLD)]));
        assert_eq!(s["permissions"]["deny"], json!(["Read(**/.env)"]));
        assert!(s["permissions"].get("allow").is_none());
        assert!(s.get("cleanupPeriodDays").is_none());
        assert_eq!(m.adopted.hooks["PreToolUse"], vec![v(GUARD_OLD)]);
        assert_eq!(m.adopted.permissions["deny"], vec!["Read(**/.env)"]);
    }

    #[test]
    fn second_run_is_unchanged() {
        let default = default_with(&[GUARD_OLD], &["Read(**/.env)"]);
        let first = merge(None, &default, &Adopted::default()).unwrap();
        let again = merge(first.settings.as_deref(), &default, &first.adopted).unwrap();
        assert!(again.settings.is_none());
        assert_eq!(again.adopted, first.adopted);
    }

    #[test]
    fn keeps_profile_entries_order_and_skips_swarmterm_groups() {
        let own = r#"{"matcher":"Bash","hooks":[{"type":"command","command":"lint"}]}"#;
        let profile = json!({
            "model": "opus",
            "hooks": { "PreToolUse": [v(own), v(OURS)] },
            "permissions": { "deny": ["Write(/etc/**)"], "allow": ["Read"] }
        })
        .to_string();
        let default = default_with(&[OURS, GUARD_OLD], &["Read(**/.env)", "Write(/etc/**)"]);
        let (s, m) = run(Some(&profile), &default, &Adopted::default());
        assert_eq!(
            s["hooks"]["PreToolUse"],
            json!([v(own), v(GUARD_OLD), v(OURS)])
        );
        assert_eq!(
            s["permissions"]["deny"],
            json!(["Write(/etc/**)", "Read(**/.env)"])
        );
        assert_eq!(s["permissions"]["allow"], json!(["Read"]));
        let keys: Vec<&String> = s.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["model", "hooks", "permissions"]);
        // The rule the profile already had is the user's, not ours.
        assert_eq!(m.adopted.permissions["deny"], vec!["Read(**/.env)"]);
    }

    #[test]
    fn stays_put_alongside_the_hook_installer() {
        use crate::hook::install::{merge_hooks, HooksWrite};
        let cmd = "\"C:/Swarmterm/swarmterm.exe\" --hook";
        let install = |text: &str| match merge_hooks(
            Some(text),
            Some(&serde_json::json!({ "type": "command", "command": cmd })),
        )
        .unwrap()
        {
            HooksWrite::Write(s) => (s, true),
            HooksWrite::Unchanged => (text.to_owned(), false),
        };
        let default = default_with(&[GUARD_OLD], &[]);
        let (text, _) = install("{}");
        let first = merge(Some(&text), &default, &Adopted::default()).unwrap();
        let text = first.settings.unwrap();
        let (text, rewrote) = install(&text);
        assert!(!rewrote, "{text}");
        assert!(merge(Some(&text), &default, &first.adopted)
            .unwrap()
            .settings
            .is_none());
    }

    #[test]
    fn changed_default_entry_replaces_what_we_added_only() {
        let default = default_with(&[GUARD_OLD], &["Read(**/.env)"]);
        let first = merge(None, &default, &Adopted::default()).unwrap();
        let moved = default_with(&[GUARD_NEW], &[]);
        let (s, m) = run(first.settings.as_deref(), &moved, &first.adopted);
        assert_eq!(s["hooks"]["PreToolUse"], json!([v(GUARD_NEW)]));
        assert!(s.get("permissions").is_none());
        assert!(m.adopted.permissions.is_empty());

        // The same entry, already in the profile before we ever ran, stays.
        let profile = json!({ "hooks": { "PreToolUse": [v(GUARD_OLD)] } }).to_string();
        let (s, m) = run(Some(&profile), &moved, &Adopted::default());
        assert_eq!(
            s["hooks"]["PreToolUse"],
            json!([v(GUARD_OLD), v(GUARD_NEW)])
        );
        assert_eq!(m.adopted.hooks["PreToolUse"], vec![v(GUARD_NEW)]);
    }

    const AB_GUARD: &str = r#"{"matcher":"Bash|PowerShell","hooks":[{"type":"command","command":"node \"C:/Users/u/.agent-base/guard.mjs\" claude","timeout":15,"onFailure":"block"}]}"#;
    const AB_GUARD_PS: &str = r#"{"matcher":"Bash|PowerShell","hooks":[{"type":"command","shell":"powershell","command":"node \"C:/Users/u/.agent-base/guard.mjs\" claude","timeout":15,"onFailure":"block"}]}"#;
    const AB_GUARD_EXEC: &str = r#"{"matcher":"Bash|PowerShell","hooks":[{"type":"command","command":"node","args":["C:\\Users\\u\\.agent-base\\guard.mjs","claude"],"timeout":15,"onFailure":"block"}]}"#;

    fn pre(groups: &[&str]) -> String {
        let groups: Vec<Value> = groups.iter().map(|g| v(g)).collect();
        json!({ "hooks": { "PreToolUse": groups } }).to_string()
    }

    fn guard_count(s: &Value) -> usize {
        s["hooks"]["PreToolUse"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g.to_string().contains("agent-base"))
            .count()
    }

    #[test]
    fn identity_ignores_shell_options_and_form() {
        assert!(same_hook_group(&v(AB_GUARD), &v(AB_GUARD_PS)));
        assert!(same_hook_group(&v(AB_GUARD), &v(AB_GUARD_EXEC)));
        assert!(!same_hook_group(&v(GUARD_OLD), &v(GUARD_NEW)));
        let other_matcher = AB_GUARD.replace("Bash|PowerShell", "Bash");
        assert!(!same_hook_group(&v(AB_GUARD), &v(&other_matcher)));
        let other_arg = AB_GUARD.replace(" claude", " codex");
        assert!(!same_hook_group(&v(AB_GUARD), &v(&other_arg)));
        assert_eq!(
            split_command_line(r#"node "C:/a b/g.mjs" 'x y' z"#).unwrap(),
            ["node", "C:/a b/g.mjs", "x y", "z"]
        );
        assert_eq!(
            split_command_line(r#"node "C:\a\g.mjs""#).unwrap(),
            ["node", r"C:\a\g.mjs"]
        );
        assert!(split_command_line(r"node C:\a\g.mjs").is_none());
        let any = r#"{"hooks":[{"type":"command","command":"x"}]}"#;
        let star = r#"{"matcher":"*","hooks":[{"type":"command","command":"x"}]}"#;
        assert!(same_hook_group(&v(any), &v(star)));
    }

    #[test]
    fn foreign_shape_of_the_same_hook_is_not_doubled() {
        // The 2026-12-06 case: the profile's guard carries `shell`, the
        // default's does not.
        for (profile, default) in [
            (AB_GUARD_PS, AB_GUARD),
            (AB_GUARD, AB_GUARD_EXEC),
            (AB_GUARD_EXEC, AB_GUARD),
        ] {
            let profile = pre(&[profile]);
            let (s, m) = run(Some(&profile), &pre(&[default]), &Adopted::default());
            assert!(m.settings.is_none(), "{s}");
            assert_eq!(guard_count(&s), 1);
            assert!(m.adopted.hooks.is_empty());
            // Steady state: still no write.
            assert!(merge(Some(&profile), &pre(&[default]), &m.adopted)
                .unwrap()
                .settings
                .is_none());
        }
    }

    #[test]
    fn our_entry_in_an_old_shape_is_replaced_in_place() {
        let own = r#"{"matcher":"*","hooks":[{"type":"command","command":"lint"}]}"#;
        let first = merge(Some(&pre(&[own])), &pre(&[AB_GUARD]), &Adopted::default()).unwrap();
        let text = first.settings.unwrap();
        // Our guard now sits in front of a later user entry.
        let mut s = v(&text);
        let tail = v(r#"{"matcher":"Edit","hooks":[{"type":"command","command":"fmt"}]}"#);
        s["hooks"]["PreToolUse"]
            .as_array_mut()
            .unwrap()
            .push(tail.clone());
        let (s, m) = run(Some(&s.to_string()), &pre(&[AB_GUARD_EXEC]), &first.adopted);
        assert_eq!(
            s["hooks"]["PreToolUse"],
            json!([v(own), v(AB_GUARD_EXEC), tail])
        );
        assert_eq!(m.adopted.hooks["PreToolUse"], vec![v(AB_GUARD_EXEC)]);
    }

    #[test]
    fn different_matcher_or_args_are_still_adopted() {
        let narrow = AB_GUARD.replace("Bash|PowerShell", "Bash");
        let (s, _) = run(
            Some(&pre(&[&narrow])),
            &pre(&[AB_GUARD]),
            &Adopted::default(),
        );
        assert_eq!(guard_count(&s), 2);
        let codex = AB_GUARD.replace(" claude", " codex");
        let (s, _) = run(
            Some(&pre(&[&codex])),
            &pre(&[AB_GUARD]),
            &Adopted::default(),
        );
        assert_eq!(guard_count(&s), 2);
    }

    #[test]
    fn a_twin_without_on_failure_block_does_not_cover_the_default() {
        let open = AB_GUARD.replace(r#","onFailure":"block""#, "");
        let (s, m) = run(Some(&pre(&[&open])), &pre(&[AB_GUARD]), &Adopted::default());
        assert_eq!(guard_count(&s), 2);
        assert_eq!(m.adopted.hooks["PreToolUse"], vec![v(AB_GUARD)]);
        for extra in [r#","async":true"#, r#","if":"Bash(git *)""#] {
            let narrowed =
                AB_GUARD.replace(r#","timeout":15"#, &format!(r#","timeout":15{extra}"#));
            assert!(!same_hook_group(&v(AB_GUARD), &v(&narrowed)), "{extra}");
        }
        let quiet = AB_GUARD.replace(r#","timeout":15"#, r#","timeout":5,"statusMessage":"x""#);
        assert!(same_hook_group(&v(AB_GUARD), &v(&quiet)));
    }

    #[test]
    fn a_profile_doubled_earlier_is_healed() {
        // The 2026-12-06 file: a hand-made shape plus our recorded copy.
        let had = Adopted {
            hooks: BTreeMap::from([("PreToolUse".into(), vec![v(AB_GUARD)])]),
            ..Adopted::default()
        };
        let profile = pre(&[AB_GUARD_PS, AB_GUARD]);
        let (s, m) = run(Some(&profile), &pre(&[AB_GUARD]), &had);
        assert_eq!(s["hooks"]["PreToolUse"], json!([v(AB_GUARD_PS)]));
        assert!(m.adopted.hooks.is_empty());
        let again = merge(m.settings.as_deref(), &pre(&[AB_GUARD]), &m.adopted).unwrap();
        assert!(again.settings.is_none());
    }

    #[test]
    fn only_paths_are_case_folded() {
        let lower = r#"{"hooks":[{"type":"command","command":"tool check -v"}]}"#;
        let upper = r#"{"hooks":[{"type":"command","command":"Tool check -V"}]}"#;
        assert!(!same_hook_group(&v(lower), &v(upper)));
        let escaped =
            r#"{"hooks":[{"type":"command","command":"node C:\\\\Users\\\\u\\\\g.mjs claude"}]}"#;
        let exec = r#"{"hooks":[{"type":"command","command":"NODE","args":["c:/users/U/g.mjs","claude"]}]}"#;
        // Unquoted backslashes in string form: Git Bash may not run the same
        // path, so it never counts as the exec form's twin.
        assert!(!same_hook_group(&v(escaped), &v(exec)));
        let quoted =
            r#"{"hooks":[{"type":"command","command":"node \"C:\\Users\\u\\\\g.mjs\" claude"}]}"#;
        assert!(same_hook_group(&v(quoted), &v(exec)));
    }

    #[test]
    fn two_shapes_in_the_default_settle_in_one_run() {
        let first = merge(None, &pre(&[AB_GUARD, AB_GUARD_PS]), &Adopted::default()).unwrap();
        let s = v(first.settings.as_deref().unwrap());
        assert_eq!(guard_count(&s), 2);
        let again = merge(
            first.settings.as_deref(),
            &pre(&[AB_GUARD, AB_GUARD_PS]),
            &first.adopted,
        )
        .unwrap();
        assert!(again.settings.is_none());
    }

    #[test]
    fn event_dropped_from_default_retires_our_groups() {
        let first = merge(None, &default_with(&[GUARD_OLD], &[]), &Adopted::default()).unwrap();
        let (s, m) = run(first.settings.as_deref(), r#"{}"#, &first.adopted);
        assert!(s.get("hooks").is_none(), "{s}");
        assert!(m.adopted.hooks.is_empty());
    }

    #[test]
    fn malformed_files_are_errors() {
        let default = default_with(&[GUARD_OLD], &[]);
        assert!(merge(Some("[]"), &default, &Adopted::default()).is_err());
        assert!(merge(Some(r#"{"hooks":[]}"#), &default, &Adopted::default()).is_err());
        assert!(merge(None, "not json", &Adopted::default()).is_err());
    }

    #[test]
    fn file_round_trip_skips_missing_default_and_ignores_corrupt_record() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("profile");
        let default = dir.path().join("default.json");
        assert!(!adopt_file(&profile, &default).unwrap());
        assert!(!profile.join("settings.json").exists());

        fs::write(&default, default_with(&[GUARD_OLD], &[])).unwrap();
        fs::create_dir_all(&profile).unwrap();
        fs::write(profile.join(RECORD_FILE), "garbage").unwrap();
        assert!(adopt_file(&profile, &default).unwrap());
        assert!(!adopt_file(&profile, &default).unwrap());
        let record: Adopted =
            serde_json::from_str(&fs::read_to_string(profile.join(RECORD_FILE)).unwrap()).unwrap();
        assert_eq!(record.hooks["PreToolUse"], vec![v(GUARD_OLD)]);
    }
}
