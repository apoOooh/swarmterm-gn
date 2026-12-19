//! Offline ConPTY fixture. No shell parser, agent SDK, network, or inherited profiles.
use std::io::{self, Read, Write};
use std::process::Command;

#[link(name = "kernel32")]
extern "system" {
    fn GetStdHandle(which: u32) -> isize;
    fn SetConsoleMode(handle: isize, mode: u32) -> i32;
}

fn main() {
    let exe = std::env::current_exe().unwrap();
    let name = exe.file_stem().unwrap().to_string_lossy();
    if name == "git" {
        std::process::exit(1);
    }
    if std::env::args().any(|a| a == "--help" || a == "--version") {
        println!("offline fixture");
        return;
    }
    // Exactly one agent and one locally seeded UUID per working directory.
    // Never use the shell line to choose a program, path or argument.
    let (agent, id) = match (
        std::fs::read_to_string("remote-fixture.txt"),
        std::fs::read_to_string("remote-claude-fixture.txt"),
    ) {
        (Ok(id), Err(e)) if e.kind() == io::ErrorKind::NotFound => ("codex", id),
        (Err(e), Ok(id)) if e.kind() == io::ErrorKind::NotFound => ("claude", id),
        _ => return,
    };
    assert!(id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'));
    if name == "pwsh" || name == "powershell" {
        // Never interpret the startup line. Only the fixed resume target
        // below may launch another fixture process.
        println!("PS> ");
        let mut line = String::new();
        io::stdin().read_line(&mut line).unwrap();
        // A fresh pane is a passive terminal with a one-use marker. It
        // cannot start an agent, handle prompts or select its own output.
        let fresh = "remote-fresh-fixture.txt";
        if agent == "codex" && std::path::Path::new(fresh).try_exists().unwrap() {
            assert!(line.contains("codex") && !line.contains("resume"));
            let marker = match std::fs::read_to_string(fresh).unwrap().as_str() {
                "workspace" => "Offline workspace ready",
                "split" => "Offline split ready",
                _ => return,
            };
            std::fs::remove_file(fresh).unwrap();
            println!("{marker}");
            io::stdout().flush().unwrap();
            io::copy(&mut io::stdin().lock(), &mut io::sink()).unwrap();
            return;
        }
        let resume = if agent == "claude" {
            "--resume"
        } else {
            "resume"
        };
        if line.contains(agent) && line.contains(resume) && line.contains(&id) {
            Command::new(exe.with_file_name(format!("{agent}.exe")))
                .arg("--fixture")
                .arg(id)
                .status()
                .unwrap();
        }
        return;
    }
    if name != agent
        || std::env::args().nth(1).as_deref() != Some("--fixture")
        || std::env::args().nth(2).as_deref() != Some(id.as_str())
    {
        return;
    }
    // Capture the locally seeded ID before readiness permits the harness to
    // switch the allowlist. A duplicate process must not reset an old verdict.
    let verdict = format!("prompt-verdict-{id}.txt");
    std::fs::File::create_new(&verdict)
        .unwrap()
        .write_all(b"no input")
        .unwrap();
    // SAFETY: this test process has a real console. Enable VT input (including
    // bracketed paste), VT output and processed output; disable cooked echo.
    unsafe {
        assert_ne!(SetConsoleMode(GetStdHandle(-10i32 as u32), 0x200), 0);
        assert_ne!(SetConsoleMode(GetStdHandle(-11i32 as u32), 0x5), 0);
    }
    // Exercise the real idle detector and Claude's empty draft box.
    let (title, expected, acknowledgement) = if agent == "claude" {
        (
            "✳ Offline fixture",
            "claude ping",
            "Claude fixture acknowledged",
        )
    } else {
        (
            "Offline fixture",
            "offline ping",
            "Native fixture acknowledged",
        )
    };
    print!("\x1b]0;{title}\x07\x1b[?2004h\r\nNative fixture ready\r\n");
    if agent == "claude" {
        print!("────────────────────\r\n❯ \r\n────────────────────\r\n");
    }
    io::stdout().flush().unwrap();
    let mut bytes = io::stdin().lock().bytes();
    let mut input = Vec::new();
    for byte in bytes.by_ref() {
        if input.is_empty() {
            // Even a partial paste without Enter counts as unexpected delivery.
            std::fs::write(&verdict, "unexpected input").unwrap();
        }
        input.push(byte.unwrap());
        if input.ends_with(b"\r") || input.len() > 1024 {
            break;
        }
    }
    if input.as_slice() == format!("\x1b[200~{expected}\x1b[201~\r").as_bytes() {
        std::fs::write(&verdict, "accepted once").unwrap();
        println!("{acknowledgement}");
    } else {
        println!("Unexpected prompt framing");
    }
    io::stdout().flush().unwrap();
    // Keep an independent verdict even if a duplicate arrives while the
    // phone has no inventory or output subscription. Never log input.
    if bytes.next().is_some() {
        std::fs::write(&verdict, "unexpected input").unwrap();
    }
    for _ in bytes {}
}
