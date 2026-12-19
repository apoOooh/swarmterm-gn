# Native remote smoke test on Windows x64

Use Node 24+, Rust MSVC, WebView2, the root and remote/gateway npm dependencies,
and Playwright Chromium. Run from the repository root in an isolated worktree.
Use the workspace heavy queue for builds and each run.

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
live ConPTY output, a bracketed prompt
plus Enter, reconnect, revocation and credential removal. The optional hosted
run also requires a live host connection.

The synthetic shell accepts one seeded resume target per folder at a time. Three
Codex rollouts cover the active chat, an inactive chat in its folder, and another
folder. Only the inactive chat should appear in Recent sessions. After preview,
the harness switches the allowed target to that chat and checks that a second
fixture is ready without changing the active desktop workspace. The offline agent
acknowledges the expected prompt framing on its own screen. It records a
failure if further input arrives through reconnect and revocation.

The phone also creates a background workspace in the original folder, adds
a second pane and closes each in turn. One-use markers let the synthetic
shell identify these two PTYs without launching an agent. The harness checks
the second pane's live output and monitors the original desktop focus and
terminal identities throughout.

A separate Claude Code workspace uses its own synthetic CLI, session ID and
local transcript. The phone checks the Unicode user and assistant messages,
then sends a different prompt to the idle Claude pane. Per-session verdicts
check that the two Codex panes receive no extra input and Claude receives the
exact framed prompt once. No fixture interprets a shell command.

Workspace setup uses
renderer store actions. The gateway runs in memory with a fixed test identity.
Playwright routes both clients' sockets to loopback and supplies the packaged
desktop origin for the debug client. The test transfers enrollment and QR
payloads in memory, skipping the OS browser opener, clipboard, camera, TLS and real SSO.
Before clicking either Settings button, the harness requires its private Vite
server to intercept both plugin calls. It checks Sign in and Copy sign-in link
against the same original registration URL, then uses the copied fragment to
register in a fresh Playwright browser. Capture ends after these clicks. The
two calls stay blocked until the isolated server and WebView are discarded.
