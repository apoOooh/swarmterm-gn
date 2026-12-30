# Native remote smoke test on Windows x64

To focus on the Chat question flow, run
`node remote/native/run.mjs src-tauri/target/debug/swarmterm.exe --questions`
using the same build and runner setup described below. Repeat with `--host`.
The paired phone answers two synthetic Codex questions, then a Claude
single choice and multiple choice followed by review. The harness supplies
the Claude question shape through the renderer's hook handler. Both fixtures
check exact terminal input, the final receipt and preservation of a draft.

For both Codex and Claude Code, the paired phone visits a child and
grandchild recorded in the isolated profile. It checks read-only chat,
breadcrumb navigation and restoration of the main composer.

The Claude checks include delayed transcript delivery, receipt reconciliation
after switching from Live output to Chat and a confirmed in-place resume.
They verify a new terminal process, the same pane and workspace, and separate
recovery of the previous draft. A synthetic subagent start holds a phone-requested
account switch. The phone confirms Switch now and the test checks a new process,
the selected account, and a byte-identical transcript in its isolated profile.

Use Node 24+, Rust MSVC, WebView2, the root and remote/gateway npm dependencies,
and Playwright Chromium. Run from the repository root in an isolated worktree.
Use the workspace task queue for builds and each run.

```powershell
npm run remote:build
$env:TAURI_CONFIG = '{"identifier":"com.apooooh.swarmterm.gn.remotenative","build":{"devUrl":"http://127.0.0.1:16429"}}'
cargo build --manifest-path src-tauri/Cargo.toml --workspace --no-default-features
node remote/native/run.mjs src-tauri/target/debug/swarmterm.exe
node remote/native/run.mjs src-tauri/target/debug/swarmterm.exe --host
```

Pass the corresponding debug path when using CARGO_TARGET_DIR. The second run
requires swarmterm-host.exe beside swarmterm.exe. Run sequentially. The harness
owns port 16429, starts Vite, compiles its offline fixture, and launches the
hidden debug app. The fixture builds offline using the same cached windows-sys
0.59 dependency as the Windows host. Its supervisor contains the app, host and
panes in a Windows job and verifies that the job is empty before deleting any
test directories. An unverified shutdown fails the test and leaves recovery
paths in the log. It requires fresh remotenative app directories in the Windows
Local and Roaming known folders. A leftover directory after an interrupted run
causes a refusal. Inspect the stale test instance before retrying. Keep
Playwright debug logging and traces off because they can expose pairing values.

The test exercises the Settings controls, browser registration, pairing with
matching verification codes, desktop pause and reload from DPAPI, remote
inventory, a reversible phone rename verified on the desktop, inactive session
listing, read-only preview, background resume, rollout history and updates,
live ConPTY output, steering, reconnect, revocation and credential removal.
Both runs assert that workspace names and rows are absent until local approval,
then select the saved inventory and return to the open workspaces.

The synthetic shell accepts one seeded resume target per folder at a time. Three
Codex rollouts cover the active chat, an inactive chat in its folder, and another
folder. Only the inactive chat should appear in Recent sessions. After preview,
the harness switches the allowed target to that chat and checks that a second
fixture is ready without changing the active desktop workspace. Distinct
Codex index names identify live and recent sessions. In the active chat,
**Earlier messages** crosses more than 8 MiB of hidden records to the first
prompt. A named subagent update and a later local append stay visible.

The phone selects the original folder and default Codex account in **New
workspace**, names the workspace and adds a second pane with **Offline profile**.
The harness saves that empty profile in isolated app data without a login. It
checks the pane alias and unavailable limits, both desktop account
assignments and verifies that the phone opens each
new PTY automatically by reading its unique live output. One-use markers let
the synthetic shell identify these PTYs without launching an agent. The test
monitors desktop focus and existing terminal identities through creation and
closure.

In the Claude pane the phone creates an account pool, joins, edits, leaves and
deletes it. The harness reads each result from the native pool store and checks
that the pane's process never restarts.

The harness opens the collapsed header before switching to live output.
Only the original Codex session in `run.mjs` gets a file-test marker.
The phone selects a folder and a file with spaces via `@`, picks a tiny
PNG and a two-chunk text file, and pastes a different PNG using a synthetic
`ClipboardEvent`. It never reads the system clipboard. The fixture accepts
one fixed paste and Enter, including the exact isolated temporary root and
three bounded random folder names. The harness verifies each copy against
its source before continuing with the ordinary command and steering tests.
Without the marker the fixture starts directly with the command tests.

Before pairing, a blank Playwright Chromium page generates a 384 x 320 PNG and
a short 160 x 96 VP8 WebM using canvas and MediaRecorder. Both files stay in
the temporary workspace. After steering, the Codex fixture prints their names
through ConPTY. The test checks the desktop gallery's terminal association,
opens **Media** and checks the PNG preview that the desktop renders and that
the video does not load on its own. The relay counts frames over 64 KiB
without retaining payloads. It expects none before opening the gallery, at
most one for the preview and at least two for the opened PNG.
The test checks decoded dimensions, both arrow buttons, video playback
and removal of the video when the connection drops. This run uses Chromium
with mobile emulation and requires VP8 support. Android device checks are
separate.

A separate Claude Code workspace uses its own synthetic CLI, session ID and
local transcript. The phone checks its custom title, Unicode messages and
ten grouped calls and results without exposing private fixture data.

Before ordinary input, the phone sends `/goal`, a test objective and
Codex `/persistent` or Claude Code `/cost`. It cancels and then confirms
`/goal clear` for both providers.
The fixture expects only this fixed sequence. It checks the bracketed
paste including autocomplete spacing, redraws the expected text and
accepts one Enter per command. Codex uses the 0.179 framed prompt with
a dim placeholder, changing shortcut hint and highlighted completions.
Claude uses a multiline Detailed status. The fixture checks delivery
only. It never runs a command or chooses a model.

For each agent the fixture accepts one idle prompt and emits an OSC title
spinner recognized by the real state detector. The phone opens **Interrupt
agent**, checks focus on Cancel and cancels. It then sends a second prompt
to the working pane.
Codex then displays a single free-text question under **Needs input**.
The fixture checks the fixed bracketed paste before redrawing its answer
and accepting Enter. All messages require exact paste and Enter framing.
An interrupt, duplicate or partial input fails its per-session verdict. The
test rechecks delivery after reconnect and revocation, including the resumed
Codex pane that should receive no input. No fixture interprets a shell command.

Workspace setup uses
renderer store actions. The gateway runs in memory with a fixed test identity.
Playwright routes both clients' sockets to loopback and supplies the packaged
desktop origin for the debug client. The test transfers enrollment and QR
payloads in memory, skipping the OS browser opener, clipboard, camera, TLS and real SSO.
Before clicking either Settings button, the harness requires its private Vite
server to intercept both plugin calls. It checks Sign in and Copy sign-in link
against the same original registration URL. Capture ends after these clicks.
The two calls stay blocked until the isolated server and WebView are discarded.

The direct run registers from the copied fragment, opens **Pair a phone** and
compares the hexadecimal codes. The hosted run requires a live terminal host
and uses the initial QR for both registration and pairing. It compares both
five-digit groups on the phone and PC before clicking **Approve matching code**.

## Tasks smoke test on Windows x64

Use the same debug overlay, task queue and isolation rules as above. Run
each command separately with `swarmterm-task.exe` beside `swarmterm.exe`.

```powershell
node scripts/check-tasks-native.mjs src-tauri/target/debug/swarmterm.exe
node scripts/check-tasks-native.mjs src-tauri/target/debug/swarmterm.exe --host
```

These runs skip the phone and create a disposable task queue under
`src-tauri/target`. One ConPTY runs a waiting batch script through the
staged runner. A second reads its live status. The Tasks dialog must
show the same queue, ticket and PID before the first pane can finish.
Each run verifies both output streams, exit code 7, one completion record
and an empty Tasks dialog.

## Paired phone and native task runner

Use the same isolated debug overlay with a fresh `npm run remote:build` and
the matching debug `swarmterm-task.exe` next to `swarmterm.exe`. Run through
the workspace task queue, one at a time, with port 16429 free.

```powershell
node remote/native/run.mjs src-tauri/target/debug/swarmterm.exe --task-monitor
node remote/native/run.mjs src-tauri/target/debug/swarmterm.exe --task-monitor --host
```

This focused run pairs the isolated mobile browser with the desktop through
the in-memory relay. It verifies both ConPTY sessions have the disposable
queue identity before launching one time-limited test job. The second pane
reads its status. The phone must show one anonymous running task, its CPU
allocation, fresh private memory, and PC-wide CPU and RAM readings. The test
checks the dialog for leaked paths and local ticket details, releases the job,
and waits for the second pane and the open phone dialog to show an empty queue.
