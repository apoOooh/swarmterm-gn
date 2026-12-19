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
    if !std::path::Path::new("remote-fixture.txt").is_file() {
        return;
    }
    if name == "pwsh" || name == "powershell" {
        // Never interpret the startup line. Only allow the fixed resume target.
        println!("PS> ");
        let mut line = String::new();
        io::stdin().read_line(&mut line).unwrap();
        let id = std::fs::read_to_string("remote-fixture.txt").unwrap();
        if line.contains("codex") && line.contains("resume") && line.contains(&id) {
            Command::new(exe.with_file_name("codex.exe"))
                .arg("--fixture")
                .status()
                .unwrap();
        }
        return;
    }
    if name != "codex" || std::env::args().nth(1).as_deref() != Some("--fixture") {
        return;
    }
    // Capture the locally seeded ID before readiness permits the harness to
    // switch the allowlist. A duplicate process must not reset an old verdict.
    let id = std::fs::read_to_string("remote-fixture.txt").unwrap();
    assert!(id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'));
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
    print!("\x1b]0;Offline fixture\x07\x1b[?2004h\r\nNative fixture ready\r\n");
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
    if input.as_slice() == b"\x1b[200~offline ping\x1b[201~\r" {
        std::fs::write(&verdict, "accepted once").unwrap();
        println!("Native fixture acknowledged");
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
