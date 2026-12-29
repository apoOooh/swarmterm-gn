use super::*;
use std::path::PathBuf;
use std::sync::Arc;

const PASSWORD: &str = "p\u{e4}ss w\u{f6}rd \u{2713}";

#[test]
fn a_secret_is_one_line_within_what_every_sudo_reads() {
    for ok in [
        "x",
        " two  words ",
        PASSWORD,
        "a%b!\"'\\$",
        &"x".repeat(250),
    ] {
        let secret = Secret::parse(ok.as_bytes()).unwrap();
        assert_eq!(&secret.0[..], format!("{ok}\n").as_bytes());
        // No spare growth means no unwiped copy.
        assert_eq!(secret.0.capacity(), ok.len() + 1);
    }
    let long = "x".repeat(251);
    for bad in [
        "", "a\nb", "a\r", "a\tb", "a\0", "\u{7f}", "\u{85}", "\u{2028}", &long,
    ] {
        assert!(Secret::parse(bad.as_bytes()).is_none());
    }
    assert!(Secret::parse(b"\xff\xfe").is_none());
}

#[test]
fn the_remote_command_is_fixed_and_quotes_nothing_from_outside() {
    let (a, b) = (Script::new(5), Script::new(240));
    assert_ne!(a.tag, b.tag);
    let boot = a.command.split('\'').nth(1).unwrap();
    assert_eq!(a.command.matches('\'').count(), 2);
    assert!(!boot.contains(['\\', '!', '%', '\n', '@']));
    assert!(a.command.len() < 2000);
    let payload = String::from_utf8(a.payload.clone()).unwrap();
    assert!(payload.starts_with(&format!("{}-go\nTAG = \"{}\"\nIDLE = 5\n", a.tag, a.tag)));
}

#[test]
fn plink_gets_the_pinned_key_and_a_bare_environment() {
    let server = Server {
        label: "box".into(),
        user: "someone".into(),
        host: "box.example".into(),
        port: 2222,
        fingerprint: format!("SHA256:{}", "b".repeat(43)),
        plink: "C:/x/plink.exe".into(),
    };
    let script = Script::new(120);
    let command = connect(&server, &script);
    let args: Vec<_> = command.get_args().map(|a| a.to_str().unwrap()).collect();
    for pair in [
        ["-hostkey", server.fingerprint.as_str()],
        ["-P", "2222"],
        ["-l", "someone"],
        ["-agent", "box.example"],
        ["box.example", script.command.as_str()],
    ] {
        assert!(args.windows(2).any(|w| w == pair), "{pair:?}");
    }
    for flag in ["-batch", "-noshare", "-T", "-x", "-a"] {
        assert!(args.contains(&flag));
    }
    let probe = probe(&server);
    let probe: Vec<_> = probe.get_args().map(|a| a.to_str().unwrap()).collect();
    assert!(probe.contains(&"-noagent") && !probe.contains(&server.fingerprint.as_str()));
    // A host before -load would be looked up as a saved PuTTY session.
    let profile =
        |args: &[&str]| args[args.iter().position(|a| *a == "-load").unwrap() + 1].to_owned();
    assert_ne!(profile(&args), profile(&probe));
    for args in [args, probe] {
        let at = |text: &str| args.iter().position(|a| *a == text).unwrap();
        assert!(at("-load") < at("box.example"));
    }
    assert!(command
        .get_envs()
        .all(|(name, _)| ENVIRONMENT.iter().any(|e| name.eq_ignore_ascii_case(e))));
}

#[test]
fn prompts_are_recognised_only_by_their_tag() {
    let check = |text: &str| {
        let mut bytes = text.as_bytes().to_vec();
        let found = match prompt(&mut bytes, "tag") {
            Prompt::None => "none",
            Prompt::Password => "password",
            Prompt::Other => "other",
        };
        (found, String::from_utf8(bytes).unwrap())
    };
    assert_eq!(check("Password: ").0, "none");
    assert_eq!(check("banner tag:"), ("password", String::new()));
    assert_eq!(check("+ sudo -p tag: -- x").0, "none");
    assert_eq!(check("+ sudo -p 'tag:' -- x\ntag:").0, "password");
    assert_eq!(check("[sudo: tag:] Pass").0, "none");
    assert_eq!(check("[sudo: tag:] Password: x"), ("password", " x".into()));
    assert_eq!(check("[sudo: tag:] One-time code: ").0, "other");
}

/// The real broker and bootstrap behind a fake plink and sudo. `None` without
/// Python, which only these tests need.
fn fake(mode: &str, folder: &Path) -> Option<Command> {
    let python = ["python", "python3"].into_iter().find(|name| {
        Command::new(name)
            .args(["-c", "print(1)"])
            .output()
            .is_ok_and(|o| o.stdout.starts_with(b"1"))
    });
    let Some(python) = python else {
        assert!(std::env::var_os("CI").is_none(), "Python is missing");
        eprintln!("skipped: no Python");
        return None;
    };
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/admin/testing/fake_plink.py");
    let mut command = Command::new(python);
    command.arg("-I").arg(script).arg(mode).arg(folder);
    Some(command)
}

struct Ran {
    end: End,
    events: Vec<Event>,
    asked: Vec<u8>,
    /// Everything the bootstrap and the broker read.
    boot: Vec<u8>,
    /// The last word of the broker.
    word: String,
}

const LIMITS: Limits = Limits {
    answer: Duration::from_secs(30),
    goodbye: Duration::from_secs(10),
};

fn run_with(
    mode: &str,
    password: &str,
    limits: Limits,
    mut act: impl FnMut(Event, &Path, &AtomicBool),
) -> Option<Ran> {
    let folder = tempfile::tempdir().unwrap();
    let mut command = fake(mode, folder.path())?;
    let script = Script::new(120);
    command.arg(&script.command);
    let stop = Arc::new(AtomicBool::new(false));
    let mut events = Vec::new();
    let secret = Secret::parse(password.as_bytes()).unwrap();
    let end = run(command, script, secret, &stop, limits, |event| {
        events.push(event);
        act(event, folder.path(), &stop);
    });
    let args = std::fs::read(folder.path().join("args")).unwrap();
    assert!(find(&args, password.as_bytes()).is_none());
    Some(Ran {
        end,
        events,
        asked: std::fs::read(folder.path().join("asked")).unwrap_or_default(),
        boot: std::fs::read(folder.path().join("boot-input")).unwrap_or_default(),
        word: std::fs::read_to_string(folder.path().join("words"))
            .unwrap_or_default()
            .lines()
            .last()
            .and_then(|line| line.splitn(3, '-').last())
            .unwrap_or_default()
            .into(),
    })
}

fn end_now(_: Event, _: &Path, stop: &AtomicBool) {
    stop.store(true, Ordering::SeqCst);
}

#[test]
fn the_password_answers_one_prompt_and_the_broker_opens() {
    for mode in ["classic", "rs", "leftover", "traced"] {
        let Some(ran) = run_with(mode, PASSWORD, LIMITS, end_now) else {
            return;
        };
        assert_eq!(ran.end, End::Closed("stop"), "{mode}");
        assert_eq!(ran.events, [Event::Open], "{mode}");
        assert_eq!(ran.asked, format!("{PASSWORD}\n").as_bytes(), "{mode}");
    }
}

#[test]
fn without_a_prompt_the_password_is_never_written() {
    for mode in ["nopasswd", "traced-nopasswd"] {
        let Some(ran) = run_with(mode, PASSWORD, LIMITS, end_now) else {
            return;
        };
        assert_eq!(ran.end, End::Closed("stop"), "{mode}");
        assert!(ran.asked.is_empty());
        // Everything that was written, from the first byte on.
        let first = ran.boot.split(|b| *b == b'\n').next().unwrap();
        assert!(first.starts_with(b"swarmterm-") && first.ends_with(b"-go"));
        assert!(find(&ran.boot, PASSWORD.as_bytes()).is_none(), "{mode}");
    }
    for mode in ["otp", "rs-otp"] {
        let limits = Limits {
            answer: Duration::from_secs(3),
            ..LIMITS
        };
        let ran = run_with(mode, PASSWORD, limits, end_now).unwrap();
        assert!(matches!(
            ran.end,
            End::Failed(Problem::Timeout | Problem::Prompt)
        ));
        assert!(!ran.asked.starts_with(b"p"), "{mode}");
    }
}

#[test]
fn a_wrong_password_is_sent_once_and_reported_as_wrong() {
    for mode in ["classic", "rs", "one-try"] {
        let Some(ran) = run_with(mode, "not it", LIMITS, end_now) else {
            return;
        };
        assert_eq!(ran.end, End::Wrong, "{mode}");
        assert!(ran.events.is_empty());
        let answered = ran.asked.windows(6).filter(|w| w == b"not it").count();
        assert_eq!(answered, 1, "{mode}");
    }
}

#[test]
fn failures_are_reduced_to_fixed_words() {
    for (mode, problem) in [
        ("network", Problem::Network),
        ("host-key", Problem::HostKey),
        ("ssh-key", Problem::SshKey),
        ("sudoer", Problem::Sudoer),
        ("dropped", Problem::Network),
        ("unknown", Problem::Sudo),
        ("damaged", Problem::Lost),
    ] {
        let Some(ran) = run_with(mode, PASSWORD, LIMITS, end_now) else {
            return;
        };
        assert_eq!(ran.end, End::Failed(problem), "{mode}");
    }
    let limits = Limits {
        answer: Duration::from_millis(500),
        ..LIMITS
    };
    let ran = run_with("hang", PASSWORD, limits, end_now).unwrap();
    assert_eq!(ran.end, End::Failed(Problem::Timeout));
    let missing = run(
        Command::new("swarmterm-no-such-plink.exe"),
        Script::new(5),
        Secret::parse(b"x").unwrap(),
        &AtomicBool::new(false),
        LIMITS,
        |_| {},
    );
    assert_eq!(missing, End::Failed(Problem::Plink));
}

/// A connection to the broker, over the shim's loopback port.
fn dial(folder: &Path) -> std::net::TcpStream {
    let port = std::fs::read_to_string(folder.join(".sudo-session/sock")).unwrap();
    let socket = std::net::TcpStream::connect(("127.0.0.1", port.parse().unwrap())).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    socket
}

/// What `sudo-run --stop` and `--status` send.
fn client(folder: &Path, kind: u8) -> Vec<u8> {
    let mut socket = dial(folder);
    socket.write_all(&[kind, 0, 0, 0, 0]).unwrap();
    let mut answer = [0; 9];
    socket.read_exact(&mut answer).unwrap();
    answer.to_vec()
}

#[test]
fn sudo_run_can_ping_and_stop_the_broker() {
    let ran = run_with("classic", PASSWORD, LIMITS, |event, folder, _| {
        if event == Event::Open {
            assert_eq!(client(folder, b'P'), b"X\0\0\0\x04\0\0\0\0");
            assert_eq!(client(folder, b'S'), b"X\0\0\0\x04\0\0\0\0");
        }
    });
    if let Some(ran) = ran {
        assert_eq!(ran.end, End::Closed("stop"));
    }
}

#[test]
fn the_host_key_is_read_from_plinks_log() {
    let key = format!("SHA256:{}", "k".repeat(43));
    let log = format!("x\r\nHost key fingerprint is:\r\nssh-ed25519 255 {key}\r\nFATAL ERROR");
    assert_eq!(shown_key(&log), Some(key.clone()));
    assert_eq!(shown_key(&format!("banner {key}")), None);
    assert_eq!(
        shown_key("Host key fingerprint is:\r\nssh-rsa 2048 aa:bb"),
        None
    );
}

#[test]
fn the_broker_refuses_other_users_of_the_server() {
    let ran = run_with("stranger", PASSWORD, LIMITS, |event, folder, stop| {
        if event != Event::Open {
            return;
        }
        // Refused before it has sent anything.
        let mut answer = Vec::new();
        dial(folder).read_to_end(&mut answer).unwrap();
        assert_eq!(answer, b"E\0\0\0\x0bnot allowed");
        // And what it sends has no effect.
        let mut socket = dial(folder);
        let _ = socket.write_all(b"S\0\0\0\0");
        let _ = socket.read(&mut [0; 16]);
        std::thread::sleep(Duration::from_millis(1500));
        dial(folder);
        stop.store(true, Ordering::SeqCst);
    });
    if let Some(ran) = ran {
        assert_eq!(ran.end, End::Closed("stop"));
        // Its input closed. A stop over the socket would say "end stop".
        assert_eq!(ran.word, "end closed");
    }
}

#[test]
fn the_broker_ends_by_itself_when_idle_silent_or_too_old() {
    for (mode, end, word) in [
        ("idle", "idle", "end idle"),
        // Only the app can be silent, so this one never reaches it.
        ("silent", "lost", "end silent"),
        ("max", "max", "end max"),
    ] {
        let Some(ran) = run_with(mode, PASSWORD, LIMITS, |_, _, _| {}) else {
            return;
        };
        assert_eq!(ran.events, [Event::Open], "{mode}");
        assert_eq!(ran.end, End::Closed(end), "{mode}");
        assert_eq!(ran.word, word, "{mode}");
    }
}

#[test]
fn a_host_key_is_read_without_signing_in() {
    let read = |mode: &str, limit: u64| {
        let folder = tempfile::tempdir().unwrap();
        let command = fake(mode, folder.path())?;
        Some(read_key(command, Duration::from_secs(limit)))
    };
    let Some(key) = read("key", 30) else { return };
    assert_eq!(key, Ok(format!("SHA256:{}", "k".repeat(43))));
    assert_eq!(read("network", 30), Some(Err(Problem::Network)));
    // It ends without having shown a key.
    assert_eq!(read("host-key", 30), Some(Err(Problem::HostKey)));
    assert_eq!(read("stuck", 1), Some(Err(Problem::Timeout)));
    let missing = Command::new("swarmterm-no-such-plink.exe");
    assert_eq!(
        read_key(missing, Duration::from_secs(1)),
        Err(Problem::Plink)
    );
}
