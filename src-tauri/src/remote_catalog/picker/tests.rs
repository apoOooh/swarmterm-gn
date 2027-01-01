use super::*;
use serde_json::json;

const AGENT: &str = "claude-code";
const ID: &str = "018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f";
const USER: &str = "018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e60";
const ORG: &str = "018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e61";

fn account(base: &Path, id: &str) -> AgentAccount {
    let dir = base.join(id);
    fs::create_dir_all(&dir).unwrap();
    AgentAccount {
        id: id.into(),
        agent_id: AGENT.into(),
        name: id.into(),
        config_dir: dir.to_str().unwrap().into(),
    }
}
fn profiles(accounts: &[AgentAccount]) -> Vec<Profile> {
    accounts
        .iter()
        .map(|a| Profile {
            agent_id: a.agent_id.clone(),
            account_id: Some(a.id.clone()),
        })
        .collect()
}
fn prompt(folder: &str, id: &str, text: &str) -> String {
    json!({"type":"user","sessionId":id,"cwd":folder,"message":{"content":text}}).to_string()
}
fn save(a: &AgentAccount, folder: &str, id: &str, text: &str) -> PathBuf {
    let dir = Path::new(&a.config_dir)
        .join("projects")
        .join(sessions::claude::encode_project_dir(folder));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("{id}.jsonl"));
    fs::write(&path, text).unwrap();
    path
}
fn login(a: &AgentAccount, org: &str) {
    fs::write(
        Path::new(&a.config_dir).join(".claude.json"),
        json!({"oauthAccount":{"accountUuid":USER,"organizationUuid":org}}).to_string(),
    )
    .unwrap();
}

#[test]
fn resume_picker_shared_owner_and_membership_depend_on_both_ids() {
    let t = tempfile::tempdir().unwrap();
    let folder = t.path().to_str().unwrap();
    let accounts = [account(t.path(), "first"), account(t.path(), "second")];
    login(&accounts[0], ID);
    login(&accounts[1], ORG);
    let owner =
        json!({"type":"session-owner","sessionId":ID,"accountUuid":USER,"organizationUuid":ORG});
    let body = format!("{owner}\n{}", prompt(folder, ID, "Hello"));
    let mut groups = stores(profiles(&accounts), &accounts, &mut vec![]);
    let shared = t.path().join("shared");
    for (group, a) in groups.iter_mut().zip(&accounts) {
        let base = Path::new(&a.config_dir);
        sessions::share::link_profile(base, &shared, &t.path().join("backups")).unwrap();
        group.root = sessions::share::remote_root_in(
            base.join("projects"),
            false,
            sessions::share::ShareSettings {
                claude: true,
                include_default: false,
            },
            Some(&shared),
        )
        .unwrap();
    }
    let file = save(&accounts[0], folder, ID, &body);
    let mut second = groups.pop().unwrap();
    assert_eq!(groups[0].root, second.root);
    groups[0].members.append(&mut second.members);
    let page = page(folder, &groups, None, PageResult::default()).unwrap();
    assert_eq!(page.sessions.len(), 1);
    let row = &page.sessions[0];
    assert_eq!(
        row.account_ids,
        [Some("first".into()), Some("second".into())]
    );
    assert_eq!(row.owner_account_id, Some(Some("second".into())));
    let local =
        serde_json::to_value(desktop::suggestions(folder, &groups, Some("second"))).unwrap();
    assert_eq!(local[0]["accountId"], "second");
    assert_eq!(local[0]["sharedAccounts"], json!(["first", "second"]));
    let printed = serde_json::to_string(&page).unwrap();
    assert!(!printed.contains(USER) && !printed.contains(ORG) && !printed.contains("projects"));
    fs::write(&file, body.replace(ORG, "unknown")).unwrap();
    let local = serde_json::to_value(desktop::suggestions(folder, &groups, None)).unwrap();
    assert_eq!(local[0]["ownerUnknown"], true);
}

#[test]
fn resume_picker_identical_and_divergent_copies_and_transfer_checks() {
    let t = tempfile::tempdir().unwrap();
    let folder = t.path().to_str().unwrap();
    let accounts = [account(t.path(), "a"), account(t.path(), "b")];
    let body = prompt(folder, ID, "hello");
    let file = save(&accounts[0], folder, ID, &body);
    let other = save(&accounts[1], folder, ID, &body);
    let same = fs::metadata(&file).unwrap().modified().unwrap();
    let set_time = |path: &Path| {
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(same)
            .unwrap()
    };
    set_time(&other);
    let immutable = list(folder, profiles(&accounts), None, &accounts).unwrap();
    let row = immutable
        .sessions
        .iter()
        .find(|r| r.account_ids[0].as_deref() == Some("a"))
        .unwrap();
    let picked = |id: &str, proof, remote| {
        check(
            &accounts,
            folder,
            AGENT,
            ID,
            Request {
                account: Some(id),
                ..Default::default()
            },
            proof,
            remote,
        )
        .is_some()
    };
    let local = || {
        serde_json::to_value(desktop::suggestions(
            folder,
            &stores(profiles(&accounts), &accounts, &mut vec![]),
            None,
        ))
        .unwrap()
    };
    let one = local();
    assert_eq!(one.as_array().unwrap().len(), 1);
    assert_eq!(one[0]["ownerUnknown"], true);
    let revision = one[0]["revision"].as_str().unwrap();
    assert!(picked("a", Proof::Transfer(revision, Some("b")), false));
    assert!(picked("a", Proof::Preview(&row.revision), true));
    assert!(picked("b", Proof::Copy(&row.history_id), true));
    assert!(!picked("b", Proof::Revision(&row.revision), true));
    assert!(!picked("a", Proof::Revision(revision), true));
    fs::write(&other, prompt(folder, ID, "different")).unwrap();
    set_time(&other);
    assert_eq!(local().as_array().unwrap().len(), 2);
    assert!(!picked("a", Proof::Transfer(revision, Some("b")), false));
    assert!(!picked("b", Proof::Copy(&row.history_id), true));
    login(&accounts[0], ORG);
    assert!(!picked("a", Proof::Revision(&row.revision), true));
    assert!(!picked("a", Proof::Revision(revision), false));
    let changed = list(folder, profiles(&accounts), None, &accounts).unwrap();
    let old = &changed
        .sessions
        .iter()
        .find(|r| r.account_ids[0].as_deref() == Some("a"))
        .unwrap()
        .revision;
    fs::write(&file, prompt(folder, ID, "other")).unwrap();
    set_time(&file);
    assert!(!picked("a", Proof::Preview(old), true));
}

#[test]
fn resume_picker_pages_all_profiles_through_time_ties_and_rejects_stale_cursors() {
    let t = tempfile::tempdir().unwrap();
    let folder = t.path().to_str().unwrap();
    let accounts: Vec<_> = (0..6)
        .map(|i| account(t.path(), &format!("account{i}")))
        .collect();
    let same = std::time::SystemTime::now();
    for i in 0..53 {
        let id = format!("018f3b2a-7c1d-4e0a-9b2f-{i:012x}");
        let path = save(&accounts[i % 6], folder, &id, &prompt(folder, &id, "Hello"));
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(same)
            .unwrap();
    }
    let scan = |cursor: Option<&str>| list(folder, profiles(&accounts), cursor, &accounts);
    let mut cursor: Option<String> = None;
    let mut seen = HashSet::new();
    loop {
        let batch = scan(cursor.as_deref()).unwrap();
        assert!(batch.sessions.len() <= ROWS);
        assert!(batch.omitted.is_empty());
        for row in batch.sessions {
            assert!(seen.insert(row.session_id));
        }
        if let Some(old) = cursor {
            assert!(scan(Some(&old)).is_none());
        }
        cursor = batch.cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(seen.len(), 53);
    let ticket = scan(None).unwrap().cursor.unwrap();
    login(&accounts[0], ORG);
    assert!(scan(Some(&ticket)).is_none());
}

#[test]
fn resume_picker_reports_oversized_and_malformed_and_rejects_false_roots() {
    let t = tempfile::tempdir().unwrap();
    let base = t.path().join("workspace");
    let sub = base.join("sub");
    fs::create_dir_all(&sub).unwrap();
    let folder = base.to_str().unwrap();
    let accounts = [account(t.path(), "a")];
    let scan = || list(folder, profiles(&accounts), None, &accounts).unwrap();
    let file = save(&accounts[0], folder, ID, "{bad");
    assert_eq!(scan().omitted[0].reason, "unverified");
    let header = json!({"type":"system","cwd":sub,"sessionId":ID});
    for line in [
        prompt(sub.to_str().unwrap(), ID, "child only"),
        prompt(folder, USER, "wrong ID"),
        prompt(
            t.path().join("workspace-other").to_str().unwrap(),
            ID,
            "sibling",
        ),
        prompt(
            sub.join("..").join("exit").to_str().unwrap(),
            ID,
            "traversal",
        ),
        format!(
            "{}\n{}",
            prompt(sub.to_str().unwrap(), ID, "child"),
            json!({"type":"system","cwd":folder})
        ),
    ] {
        fs::write(&file, format!("{header}\n{line}")).unwrap();
        let batch = scan();
        assert!(batch.sessions.is_empty());
        assert_eq!(batch.omitted[0].reason, "unverified");
    }
    fs::write(&file, format!("{}\n", prompt(folder, ID, "Hello"))).unwrap();
    File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_len(FILE_LIMIT + 1)
        .unwrap();
    assert_eq!(scan().omitted[0].reason, "oversized");
}

#[test]
fn resume_picker_only_a_middle_prompt_still_gets_a_desktop_row() {
    let t = tempfile::tempdir().unwrap();
    let folder = t.path().to_str().unwrap();
    let a = account(t.path(), "a");
    let prose = json!({"type":"system","cwd":folder,"sessionId":ID,"notes":"x".repeat(150_000)});
    let body = format!("{prose}\n{}\n{prose}", prompt(folder, ID, "middle"));
    let file = save(&a, folder, ID, &body);
    let root = Path::new(&a.config_dir).join("projects");
    assert_eq!(scan_root(AGENT, &root, folder).len(), 1);
    let rename = json!({"type":"custom-title","sessionId":ID,"customTitle":"Selected"});
    fs::write(file, format!("{body}\n{rename}")).unwrap();
    assert_eq!(scan_root(AGENT, &root, folder)[0].title, "Selected");
}
