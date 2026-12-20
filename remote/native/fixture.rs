//! Offline ConPTY fixture. No shell parser, agent SDK, network, or inherited profiles.
use std::io::{self, Read, Write};
use std::process::Command;

#[link(name = "kernel32")]
extern "system" {
    fn GetStdHandle(which: u32) -> isize;
    fn SetConsoleMode(handle: isize, mode: u32) -> i32;
}

fn expect_paste(bytes: &mut impl Iterator<Item = io::Result<u8>>, verdict: &str, text: &str) {
    // Fail on the first extra byte (including Ctrl+C), but never log the input.
    for (index, expected) in format!("\x1b[200~{text}\x1b[201~").bytes().enumerate() {
        let actual = bytes.next().and_then(Result::ok);
        if index == 0 {
            // Even a partial paste without Enter counts as unexpected delivery.
            std::fs::write(verdict, "unexpected input").unwrap();
        }
        assert!(actual == Some(expected), "unexpected prompt framing");
    }
}

fn expect_enter(bytes: &mut impl Iterator<Item = io::Result<u8>>) {
    assert!(matches!(bytes.next(), Some(Ok(b'\r'))), "expected Enter");
}

// Only render fixed strings from this fixture. A paste must match the next
// complete command before it can appear on the screen for PC readback.
fn command_screen(agent: &str, status: &str, text: &str) {
    print!("\x1b[2J\x1b[H{status}\r\n");
    if agent == "claude" {
        print!("──────────────────────────────\r\n❯ {text}\r\n──────────────────────────────");
        print!("\r\n? for shortcuts\x1b[3;{}H", 3 + text.len());
    } else {
        print!("› {text}\r\n? for shortcuts\x1b[2;{}H", 3 + text.len());
    }
    io::stdout().flush().unwrap();
}

fn check_commands(bytes: &mut impl Iterator<Item = io::Result<u8>>, verdict: &str, agent: &str) {
    let provider = if agent == "claude" {
        "/cost "
    } else {
        "/persistent "
    };
    // The final space on argument-free commands dismisses autocomplete.
    let mut status = String::from("Native fixture ready");
    command_screen(agent, &status, "");
    for command in ["/goal ", "/goal offline objective", provider, "/goal clear"] {
        expect_paste(bytes, verdict, command);
        command_screen(agent, &status, command);
        expect_enter(bytes);
        status = format!("Received {}", command.trim_end());
        command_screen(agent, &status, "");
    }
}

fn codex_question(bytes: &mut impl Iterator<Item = io::Result<u8>>, verdict: &str) {
    // Match Codex's single freeform question. Leave the cursor on the dim
    // placeholder and redraw only after receiving the entire fixed paste.
    print!("\x1b]0;Action Required\x07\x1b[2J\x1b[HQuestion 1/1 (1 unanswered)");
    print!("\r\nShare details.\r\n\r\n  › \x1b[2mType your answer (optional)\x1b[0m");
    print!("\r\n\r\n\r\nenter to submit answer | esc to interrupt\x1b[4;5H");
    io::stdout().flush().unwrap();
    expect_paste(bytes, verdict, "offline answer");
    print!("\x1b[4;5H\x1b[Koffline answer");
    io::stdout().flush().unwrap();
    expect_enter(bytes);
    print!("\x1b[2J\x1b[H");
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
        ("✳ Claude Code", "claude ping", "Claude fixture acknowledged")
    } else {
        ("Codex", "offline ping", "Native fixture acknowledged")
    };
    print!("\x1b]0;{title}\x07\x1b[?2004h");
    let mut bytes = io::stdin().lock().bytes();
    check_commands(&mut bytes, &verdict, agent);
    expect_paste(&mut bytes, &verdict, expected);
    expect_enter(&mut bytes);
    // Both agent manifests recognize this OSC title spinner. Remain busy
    // until the second framed message arrives, without a timer or interrupt.
    println!("\x1b]0;⠋ {agent}\x07\x1b[2J\x1b[H{acknowledgement}");
    io::stdout().flush().unwrap();
    expect_paste(&mut bytes, &verdict, &format!("{agent} steer"));
    expect_enter(&mut bytes);
    if agent == "codex" {
        codex_question(&mut bytes, &verdict);
    }
    std::fs::write(&verdict, "prompt and steering once").unwrap();
    if agent == "codex" {
        println!("offline-screen.png");
        println!("offline-clip.webm");
    }
    println!("\x1b]0;{title}\x07{agent} steering acknowledged");
    io::stdout().flush().unwrap();
    // Keep an independent verdict even if a duplicate arrives while the
    // phone has no inventory or output subscription. Never log input.
    if bytes.next().is_some() {
        std::fs::write(&verdict, "unexpected input").unwrap();
    }
    for _ in bytes {}
}
