use super::*;

fn server(label: &str) -> Server {
    Server {
        label: label.into(),
        user: "someone".into(),
        host: "box.example".into(),
        port: 22,
        fingerprint: format!("SHA256:{}", "b".repeat(43)),
        plink: if cfg!(windows) {
            r"C:\PuTTY\plink.exe".into()
        } else {
            "/usr/bin/plink".into()
        },
    }
}

#[test]
fn only_the_main_window_and_only_without_the_policy() {
    let free = AdminPolicy::default();
    let locked = AdminPolicy {
        disable_remote_control: true,
        ..Default::default()
    };
    assert!(permitted("main", &free).is_ok());
    assert_eq!(permitted("preview-1", &free).unwrap_err(), REFUSED);
    let error = permitted("main", &locked).unwrap_err();
    assert!(error.contains("DisableRemoteControl"));
}

/// The commands and the functions behind the MCP tools take Tauri's real app
/// handle, which a test cannot build. So check that the gate comes first.
#[test]
fn every_command_and_tool_starts_with_its_gate() {
    fn first_guard(function: &syn::ItemFn) -> Option<String> {
        let syn::Stmt::Expr(syn::Expr::Try(first), _) = function.block.stmts.first()? else {
            return None;
        };
        let syn::Expr::Call(call) = &*first.expr else {
            return None;
        };
        let syn::Expr::Path(path) = &*call.func else {
            return None;
        };
        Some(path.path.get_ident()?.to_string())
    }
    let file = syn::parse_file(include_str!("mod.rs")).unwrap();
    let (mut commands, mut tools) = (Vec::new(), Vec::new());
    for item in &file.items {
        let syn::Item::Fn(function) = item else {
            continue;
        };
        let name = function.sig.ident.to_string();
        let command = function.attrs.iter().any(|a| {
            a.path()
                .segments
                .last()
                .is_some_and(|s| s.ident == "command")
        });
        if command && name != "admin_state" {
            // `admin_state` reports the lock, so it only checks the window.
            assert_eq!(first_guard(function).as_deref(), Some("gate"), "{name}");
            commands.push(name);
        } else if matches!(function.vis, syn::Visibility::Restricted(_)) {
            assert_eq!(first_guard(function).as_deref(), Some("allowed"), "{name}");
            tools.push(name);
        }
    }
    assert_eq!(commands.len(), 7);
    assert_eq!(tools, ["request", "status", "end"]);
}

#[test]
fn only_the_last_probed_key_can_be_pinned_and_not_for_long() {
    let admin = Admin::default();
    let now = Instant::now();
    let key = |c: &str| format!("SHA256:{}", c.repeat(43));
    let shown = |c: &str| Server {
        fingerprint: key(c),
        ..server("")
    };
    assert!(admin.probed(&key("a"), now).is_err());
    *admin.probe.lock().unwrap() = Some((shown("a"), now));
    assert_eq!(admin.probed(&key("a"), now), Ok(shown("a")));
    assert!(admin.probed(&key("b"), now).is_err());
    assert!(admin.probed("", now).is_err());
    *admin.probe.lock().unwrap() = Some((shown("b"), now));
    assert!(admin.probed(&key("a"), now).is_err());
    assert!(admin.probed(&key("b"), now + PROBE_VALID).is_err());
}

#[cfg(windows)]
#[test]
fn an_unreadable_file_is_never_replaced_and_read_again_later() {
    let folder = tempfile::tempdir().unwrap();
    let dir = folder.path();
    let file = dir.join(config::FILE);
    let saved = Config {
        enabled: true,
        servers: vec![server("one")],
    };
    config::store(dir, &saved).unwrap();
    let good = std::fs::read(&file).unwrap();
    std::fs::write(&file, b"damaged").unwrap();
    let admin = Admin::default();
    assert!(admin.load(dir).is_err());
    let off = |config: &mut Config| {
        config.enabled = false;
        Ok(())
    };
    assert_eq!(admin.change(dir, off).unwrap_err(), config::UNREADABLE);
    assert_eq!(std::fs::read(&file).unwrap(), b"damaged");
    // Not readable at all, as with a sharing violation.
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    assert!(admin.change(dir, off).is_err());
    std::fs::remove_dir(&file).unwrap();
    std::fs::write(&file, good).unwrap();
    admin.load(dir).unwrap();
    assert_eq!(admin.hub().config, saved);
    admin.change(dir, off).unwrap();
    let kept = config::load(dir).unwrap();
    assert_eq!((kept.enabled, kept.servers), (false, saved.servers));
}
