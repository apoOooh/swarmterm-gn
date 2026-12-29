//! Offline ConPTY fixture. No shell parser, agent SDK, network, or inherited profiles.
use std::io::{self, Read, Write};
use std::process::Command;

#[link(name = "kernel32")]
extern "system" {
    fn GetStdHandle(which: u32) -> isize;
    fn SetConsoleMode(handle: isize, mode: u32) -> i32;
}

fn expect_literal(bytes: &mut impl Iterator<Item = io::Result<u8>>, text: &str) {
    for expected in text.bytes() {
        assert!(
            bytes.next().and_then(Result::ok) == Some(expected),
            "unexpected fixture input"
        );
    }
}

// Optional phase only for the original Codex pane in run.mjs. Consume a
// fixed frame. Never open a path from the terminal or echo its contents.
fn expect_files(bytes: &mut impl Iterator<Item = io::Result<u8>>, verdict: &str) {
    std::fs::write(verdict, "awaiting files").unwrap();
    let mut draft = String::from(r#"Check @Evidence @"Evidence/Field notes.txt" now"#);
    expect_literal(bytes, &format!("\x1b[200~{draft}"));
    let temp = std::env::current_dir()
        .unwrap()
        .parent()
        .unwrap()
        .join(r"AppData\Local\Temp")
        .canonicalize()
        .unwrap();
    let root = temp.to_str().unwrap();
    let root = root.strip_prefix(r"\\?\").unwrap_or(root);
    let mut names = Vec::new();
    for extension in ["png", "txt", "png"] {
        expect_literal(bytes, &format!(" \"{root}\\swarmterm-phone-"));
        let mut name = String::new();
        for _ in 0..24 {
            let b = bytes.next().and_then(Result::ok).unwrap();
            assert!(b.is_ascii_alphanumeric());
            name.push(char::from(b));
        }
        draft.push_str(&format!(r#" "{root}\swarmterm-phone-{name}\attachment.{extension}""#));
        names.push(name);
        expect_literal(bytes, &format!("\\attachment.{extension}\""));
    }
    expect_literal(bytes, "\x1b[201~");
    // Reconstruct from the harness directory and validated IDs, never raw input.
    assert!(!root.chars().any(char::is_control));
    command_screen("codex", "Native fixture ready for files", &draft);
    expect_enter(bytes);
    std::fs::File::create_new("files-received.txt")
        .unwrap()
        .write_all(names.join("\n").as_bytes())
        .unwrap();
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
    let rule = "──────────────────────────────";
    if agent == "claude" {
        print!("{rule}\r\n❯ {text}\r\n{rule}\r\n");
        if status == "Selected model Opus" {
            // The first message after switching models crosses a retry timer
            // and the custom status line, both before and after paste.
            print!("  ⚠ Usage limit reached · limit resets\r\n  2:30pm\r\n");
            print!("    Continuing automatically at 2:30pm ·\r\n    esc to cancel · /usage-credits to\r\n    continue now\r\n");
            print!("  5h ████████ 100% 3h 40m left\r\n  7d ████████ 99% 5d 1h left\r\n");
            print!("  Opus 5.6 low ██░░░░░░ 240.8k/1.0M ($4.24)\x1b[3;{}H", 3 + text.len());
            io::stdout().flush().unwrap();
            return;
        }
        // Claude's Detailed status spans multiple rows below the input box.
        print!("Opus 5.5 high ███░░░░░ 412k/1.0M\r\n5h █████░░░ 63% | 7d ███░░░░░ 41%\r\n");
        print!("⎇ dev | cache 91% (warm 4m left)\r\n\u{2800}\r\n");
        print!("in ████████ 125k | out ████████ 13k\r\ntools ████████ 11k\r\n");
        print!("■ cached 80% ■ written 20%\r\n? for shortcuts\x1b[3;{}H", 3 + text.len());
    } else {
        // Codex 0.179 places the highlighted completion above the upper rule.
        let completion = match text {
            "/goal" => "› /goal  use persistent mode for long-running tasks",
            "/goal clear" => "› clear",
            _ => "",
        };
        if !completion.is_empty() {
            print!("{completion}\r\n");
        }
        print!("{rule}\r\n› ");
        if text.is_empty() {
            print!("\x1b[2mAsk Codex to do anything\x1b[0m");
        } else {
            // Codex indents continuation rows to align with the message.
            for (i, ch) in text.chars().enumerate() {
                if i > 0 && i % 60 == 0 {
                    print!("\r\n  ");
                }
                print!("{ch}");
            }
        }
        // Retain the actual cursor row across wrapped attachment paths.
        print!("\x1b7");
        print!("\r\n{rule}\r\n  GPT-6-Sol default · Context 100% left");
        if text.is_empty() {
            print!("\r\n  ← for agents · ? for shortcuts    ⚠ 1 warning · f2 to view");
        } else if completion.is_empty() {
            print!("\r\n  ⚠ 2 warnings · f2 to view");
        }
        if text.is_empty() {
            print!("\x1b[3;3H");
        } else {
            print!("\x1b8");
        }
    }
    io::stdout().flush().unwrap();
}

fn check_commands(bytes: &mut impl Iterator<Item = io::Result<u8>>, verdict: &str, agent: &str) {
    // A space after Codex /goal would highlight the clear subcommand.
    let (goal, provider) = if agent == "claude" {
        ("/goal ", "/cost ")
    } else {
        ("/goal", "/persistent ")
    };
    let mut status = String::from("Native fixture ready");
    command_screen(agent, &status, "");
    // Manual controls must reach the PTY even without a recognized menu.
    expect_literal(bytes, "\x1b[B");
    command_screen(agent, "Manual selection moved", "");
    expect_enter(bytes);
    if agent == "claude" {
        // A live decision above a filled composer. Never submit the draft.
        let rule = "─".repeat(43);
        for (a, b, key) in [("❯", " ", "\x1b[B"), (" ", "❯", "\r")] {
            print!("\x1b[2J\x1b[HManual choice accepted\r\n  Set up auto mode?\r\n\r\n");
            print!("  {a} 1. Yes\r\n  {b} 2. Not now\r\n    3. Don't ask again\r\n\r\n");
            print!("  enter to confirm · esc to cancel\r\n{rule}\r\n❯ unsent draft\r\n{rule}\r\n  ? for shortcuts\x1b[10;15H");
            io::stdout().flush().unwrap();
            expect_literal(bytes, key);
        }
    }
    if agent == "claude" {
        print!("\x1b[2J\x1b[H  Login\r\n\r\n  Browser didn't open? Use the URL below\r\n  to sign in (c to copy)\r\n\r\n");
        print!("https://claude.ai/oauth/authorize?fixture=1\r\n\r\n  Hold Shift while selecting to use your\r\n  terminal's native copy\r\n\r\n");
        print!("  Paste code here if prompted\r\n  > \r\n\r\n  esc to cancel\x1b[12;5H");
        io::stdout().flush().unwrap();
        expect_literal(bytes, "offline-only#fixture");
        print!("\x1b[12;5HCode received");
        io::stdout().flush().unwrap();
        expect_enter(bytes);
    }
    command_screen(agent, "Manual choice accepted", "");
    for command in [goal, "/goal offline objective", provider, "/goal clear"] {
        expect_paste(bytes, verdict, command);
        command_screen(agent, &status, command);
        expect_enter(bytes);
        status = format!("Received {}", command.trim_end());
        if agent == "claude" && command == "/goal clear" {
            check_model(bytes, verdict, &status);
        } else if agent == "codex" && command == "/goal clear" {
            check_codex_model(bytes, verdict, &status);
        } else {
            command_screen(agent, &status, "");
        }
    }
}

// Replay an ongoing narrow session, including the separate default label.
// Require each route to deliver exactly one command and both menu choices.
fn check_codex_model(bytes: &mut impl Iterator<Item = io::Result<u8>>, verdict: &str, status: &str) {
    let rule = "─".repeat(36);
    let mut model = "GPT-6.3-Astra low";
    let render = |model: &str, text: &str| {
        print!("\x1b[2J\x1b[H{status}\r\n{rule}\r\n› {text}\r\n{rule}");
        print!("\r\n  {model} · weekly 54% left ·\r\n  1.87M used · 249M in · 276K out");
        print!("\r\n  [default]\r\n  ← for agents    ⚠ 1 warning · f2 to view\x1b[3;{}H", 3 + text.len());
        io::stdout().flush().unwrap();
    };
    render(model, "");
    for next in ["GPT-6.2-Sol high", "GPT-6.3-Astra low"] {
        expect_paste(bytes, verdict, "/model ");
        render(model, "/model ");
        expect_enter(bytes);
        for (heading, first, second) in [
            ("Select Model and Effort", model.split(' ').next().unwrap(), next.split(' ').next().unwrap()),
            ("Select Reasoning Level", model.split(' ').last().unwrap(), next.split(' ').last().unwrap()),
        ] {
            for (a, b, key) in [("›", " ", "\x1b[B"), (" ", "›", "\r")] {
                print!("\x1b[2J\x1b[H  {heading}\r\n\r\n{a} 1. {first} (current)\r\n{b} 2. {second}\r\n  enter select · esc back\x1b[H");
                io::stdout().flush().unwrap();
                expect_literal(bytes, key);
            }
        }
        model = next;
        render(model, "");
    }
}

// Reproduce the phone screenshot. Completing /model covers the mode footer
// with suggestions, leaving the cursor before the argument hint.
fn check_model(bytes: &mut impl Iterator<Item = io::Result<u8>>, verdict: &str, status: &str) {
    let frame = format!("\x1b[2J\x1b[H{status}\r\n{} continue (Branch 2) ─\r\n❯\u{a0}", "─".repeat(25));
    let rule = "─".repeat(47);
    print!("{frame}\r\n{rule}\r\n⏵⏵ auto mode on (shift+tab to cycle)\x1b[3;3H");
    io::stdout().flush().unwrap();
    expect_paste(bytes, verdict, "/model ");
    print!("{frame}/model  [model]\r\n{rule}");
    for row in [
        "default            Opus 5.6 · For complex …",
        "opus               For complex work and ev…",
        "sonnet             Most efficient for simp…",
        "fable              For your toughest chall…",
        "haiku              Fastest for quick answe…",
        "claude-opus-5-5    For complex work and ev…",
        "claude-sonnet-5-5  Most efficient for simp…",
        "claude-fable-5-1   For your toughest chall…",
        "claude-haiku-4-5…  Fastest for quick answe…",
        "claude-sonnet-5    Most efficient for simp…",
        "claude-opus-5      For complex work and ev…",
        "claude-fable-5     For your toughest chall…",
    ] {
        print!("\r\n    {row}");
    }
    print!("\x1b[3;10H");
    io::stdout().flush().unwrap();
    expect_enter(bytes);

    for (selected, key) in [(0, "\x1b[B"), (1, "\x1b[A"), (0, "\x1b[B"), (1, "\r")] {
        print!("\x1b[2J\x1b[H{}\r\nSelect model", "▔".repeat(47));
        for (index, label) in ["1. Default", "2. Opus"].iter().enumerate() {
            let marker = if index == selected { "❯" } else { " " };
            print!("\r\n{marker} {label}");
        }
        print!("\r\n←/→ to adjust · enter to save · esc to cancel");
        io::stdout().flush().unwrap();
        expect_literal(bytes, key);
    }
    command_screen("claude", "Selected model Opus", "");
}

// A 44-column Claude title can consume the whole top border. Keep the
// working spinner set through both deliveries, including their readbacks.
fn check_working_effort(bytes: &mut impl Iterator<Item = io::Result<u8>>, verdict: &str) {
    let rule = "─".repeat(44);
    let render = |status: &str, effort: &str, text: &str| {
        print!("\x1b[2J\x1b[H{status}\r\n✻ Waiting for 1 background agent to finish\r\n\r\n");
        print!(" How many more open box or stuff to do is… ─\r\n❯\u{a0}{text}");
        if text == "/effort " {
            print!(" [low|medium|high|xhigh|max|auto]\r\n{rule}\r\n    low    Low effort\r\n    high   High effort");
        } else {
            print!("\r\n{rule}\r\n  5h █░ 13%\r\n  Opus 5.6 {effort} ███░░░");
            print!("\r\n⏵⏵ auto mode on (shift+tab to cycle) · …");
        }
        print!("\x1b[5;{}H", 3 + text.len());
        io::stdout().flush().unwrap();
    };
    render("Claude fixture acknowledged", "high", "");
    expect_paste(bytes, verdict, "/effort low");
    render("Claude fixture acknowledged", "high", "/effort low");
    expect_enter(bytes);
    render("Effort set to low", "low", "");
    expect_paste(bytes, verdict, "/effort ");
    render("Effort set to low", "low", "/effort ");
    expect_enter(bytes);
    render("Received /effort", "low", "");
}

fn claude_picker(bytes: &mut impl Iterator<Item = io::Result<u8>>) {
    let rule = "\x1b[2J\x1b[H────────────────────────────────\r\n  Ask  ";
    let footer = "\r\n\r\n  ↑/↓ to navigate · ←/→ to switch · ";
    print!("{rule}\x1b[7mDestination\x1b[0m   Extras   Submit\r\n\r\n  Where should the report go?");
    print!("\r\n  ❯ 1. Downloads\r\n    2. Desktop\r\n    3. Type something else");
    print!("{footer}enter to select · esc to cancel");
    io::stdout().flush().unwrap();
    expect_enter(bytes);
    for (i, key) in [" ", "\x1b[B", " ", "\x1b[C"].iter().enumerate() {
        print!("{rule}Destination ✔   \x1b[7mExtras\x1b[0m   Submit\r\n\r\n  What should it include?");
        print!("\r\n  {} 1. [{}] Summary", if i < 2 { "❯" } else { " " }, if i > 0 { "✔" } else { " " });
        print!("\r\n  {} 2. [{}] Charts", if i >= 2 { "❯" } else { " " }, if i == 3 { "✔" } else { " " });
        print!("\r\n    3. [ ] Type something else\r\n       Next{footer}space to toggle · esc to cancel");
        io::stdout().flush().unwrap();
        expect_literal(bytes, key);
    }
    print!("{rule}Destination ✔   Extras ✔   \x1b[7mSubmit\x1b[0m");
    print!("\r\n\r\n  Destination:  Downloads\r\n  Extras:       Summary, Charts");
    print!("\r\n\r\n  ❯ 1. Submit answers\r\n    2. Cancel{footer}enter to select · esc to cancel");
    io::stdout().flush().unwrap();
    expect_enter(bytes);
}

fn codex_picker(bytes: &mut impl Iterator<Item = io::Result<u8>>) {
    // Require one consent per page. The second page has the same options
    // and is drawn while the Action Required title stays up.
    for page in 1..=2 {
        let question = if page == 1 { "First route?" } else { "Second route?" };
        let submit = if page == 1 { "answer" } else { "all" };
        for down in [false, true] {
            print!("\x1b]0;Action Required\x07\x1b[2J\x1b[H  Question {page}/2 ({} unanswered)", 3 - page);
            print!("\r\n  {question}\r\n\r\n  {} 1. Fast  Direct.", if down { " " } else { "›" });
            print!("\r\n  {} 2. Slow  Includes stops.", if down { "›" } else { " " });
            print!("\r\n\r\n  tab to add notes | enter to submit {submit}");
            print!("\r\n  ←/→ to navigate questions | esc to interrupt");
            io::stdout().flush().unwrap();
            if page == 2 || down {
                expect_enter(bytes);
                break;
            }
            expect_literal(bytes, "\x1b[B");
        }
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
    // The isolated command catalog starts a second CLI with piped input.
    // Reply to initialization only, without touching the live pane's verdict.
    if name == "claude" && agent == "claude" && std::env::args().nth(1).as_deref() == Some("-p") {
        let mut line = String::new();
        io::stdin().read_line(&mut line).unwrap();
        if line.contains(r#""request_id":"swarmterm-commands""#) && line.contains(r#""subtype":"initialize""#) {
            println!("{}", r#"{"type":"control_response","response":{"request_id":"swarmterm-commands","subtype":"success","response":{"commands":[],"models":[{"value":"opus","displayName":"Opus 5.6","supportedEffortLevels":["low","high"]}]}}}"#);
        }
        return;
    }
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
    // bracketed paste), VT output, wrapping and processed output; disable cooked echo.
    unsafe {
        assert_ne!(SetConsoleMode(GetStdHandle(-10i32 as u32), 0x200), 0);
        assert_ne!(SetConsoleMode(GetStdHandle(-11i32 as u32), 0x7), 0);
    }
    // Exercise the real idle detector and Claude's empty draft box.
    let (title, expected, acknowledgement) = if agent == "claude" {
        ("✳ Claude Code", "claude ping", "Claude fixture acknowledged")
    } else {
        ("Codex", "offline ping", "Native fixture acknowledged")
    };
    print!("\x1b]0;{title}\x07\x1b[?2004h");
    let mut bytes = io::stdin().lock().bytes();
    if std::path::Path::new("picker.test").exists() {
        command_screen(agent, "Native fixture ready", "");
        let start = std::time::Instant::now();
        while !std::path::Path::new("ask-question.test").exists() {
            assert!(start.elapsed().as_secs() < 60);
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        if agent == "claude" {
            claude_picker(&mut bytes);
            std::fs::write(&verdict, "answers received").unwrap();
            command_screen(agent, "● Answered Claude's questions:\r\n  ⎿  · Where should the report go? → Downloads\r\n     · What should it include? → Summary, Charts", "");
        } else {
            codex_picker(&mut bytes);
            std::fs::write(&verdict, "answers received").unwrap();
            command_screen(agent, "• Questions 2/2 answered\r\n  • First route?\r\n    answer: Slow\r\n  • Second route?\r\n    answer: Fast", "");
        }
        if bytes.next().is_some() {
            std::fs::write(verdict, "unexpected input").unwrap();
        }
        return;
    }
    let retry = format!("retry-{id}.test");
    if agent == "claude" && std::path::Path::new(&retry).try_exists().unwrap() {
        std::fs::remove_file(retry).unwrap();
        print!("\x1b[2J\x1b[HNative fixture ready\r\nDo you want to run? Yes.\r\n");
        print!("─── ↑ 9 more  Earlier work… ─\r\n  still a draft\r\n────────────────────\r\n");
        print!("  ⚠ Usage limit reached · limit resets 1am\r\n    Continuing automatically at 1am · esc\r\n");
        print!("    to cancel · /usage-credits to continue\r\n    now\r\n");
        print!("  5h ████████ 100% 2h 42m left\r\n  7d ███████░ 91% 5d 5h left\x1b[4;16H");
        io::stdout().flush().unwrap();
        if bytes.next().is_some() {
            std::fs::write(&verdict, "unexpected input").unwrap();
        }
        return;
    }
    let marker = format!("files-{id}.test");
    if agent == "codex" && std::path::Path::new(&marker).try_exists().unwrap() {
        command_screen(agent, "Native fixture ready for files", "");
        expect_files(&mut bytes, &verdict);
    }
    check_commands(&mut bytes, &verdict, agent);
    expect_paste(&mut bytes, &verdict, expected);
    let status = if agent == "claude" {
        "Selected model Opus"
    } else {
        "Received /goal clear"
    };
    command_screen(agent, status, expected);
    expect_enter(&mut bytes);
    // Both agent manifests recognize this OSC title spinner. Remain busy
    // until the second framed message arrives, without a timer or interrupt.
    print!("\x1b]0;\u{280b} {agent}\x07");
    if agent == "claude" {
        check_working_effort(&mut bytes, &verdict);
    } else {
        command_screen(agent, acknowledgement, "");
    }
    let steering = if agent == "claude" {
        "A long draft that wraps while two background agents finish working. Check every item before proceeding and keep the previous results. Continue playing.".to_string()
    } else {
        format!("{agent} steer")
    };
    expect_paste(&mut bytes, &verdict, &steering);
    if agent == "claude" {
        // A named Claude conversation in a narrow pane hides the first rows
        // and draws the title directly after the scrolled row counter.
        print!("\x1b[2J\x1b[H{acknowledgement}\r\n─── ↑ 3 more  So what work is remaining u… ─");
        print!("\r\n  previous results. Continue\r\n  playing.\r\n──────────────────────────────");
        print!("\r\n  Opus 5.6 medium\r\n  agents 2 (18 total)\x1b[4;11H");
        io::stdout().flush().unwrap();
    } else {
        command_screen(agent, acknowledgement, &steering);
    }
    expect_enter(&mut bytes);
    if agent == "codex" {
        // The agent clears the composer before a later turn opens a question.
        command_screen(agent, acknowledgement, "");
        let start = std::time::Instant::now();
        while !std::path::Path::new("ask-question.test").exists() {
            assert!(start.elapsed().as_secs() < 30);
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        codex_question(&mut bytes, &verdict);
    }
    std::fs::write(&verdict, "prompt and steering once").unwrap();
    let mut status = format!("{agent} steering acknowledged");
    if agent == "codex" {
        status.push_str("\r\noffline-screen.png\r\noffline-clip.webm");
    }
    print!("\x1b]0;{title}\x07");
    command_screen(agent, &status, "");
    // Keep an independent verdict even if a duplicate arrives while the
    // phone has no inventory or output subscription. Never log input.
    if bytes.next().is_some() {
        std::fs::write(&verdict, "unexpected input").unwrap();
    }
    for _ in bytes {}
}
