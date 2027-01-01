# CLAUDE.md

Guidance for AI agents working in this repo. Keep it lean — it points at the
code and docs rather than duplicating them. When this file and the code
disagree, **trust the code**.

## What this is

**Swarmterm** — a desktop multi-terminal app: a left navbar of workspaces, each
a binary split-tree of real terminal panes (xterm.js front, `portable-pty`
shell back), plus an optional Chrome-style web-preview column. Built on
**Tauri 2 + Rust** (frontend: **React 19 + TypeScript + Vite**). Ported from an
earlier Electron app; workspace structures and known agent session references
are persisted locally, while terminal output and unsaved buffers are transient.

`README.md` is a short, scannable user-facing overview (pitch, features list,
install, quick start, security and privacy, build, origin, licence) and
`docs/user-guide.md` is the detailed end-user guide — both English, no code
guidance. The manual smoke-test checklist is `docs/manual-smoke-tests.md`.
Update them when you ship user-visible behaviour: new features go into the
guide and get a line in the README features list. A new network connection or
stored data also updates `PRIVACY.md` (and `docs/security-model.md` if it
touches a control). User decisions are recorded in `docs/decisions.md`.

**Independent project:** Swarmterm GN started as a fork of
duongducnguyen/swarmterm and is no longer based on or synced with upstream
(`docs/decisions.md`).

**Supported platform:** the GN fork supports Windows x64 only. CI and release
bundles target Windows; retained upstream macOS/Linux code is not a support
commitment. Preserve platform guards when editing inherited Rust code.

**Branches and releases:** work branches merge into `dev` (the integration
branch). `main` only receives `dev` for a release (`Release GN <version>`
merge commit), and the release tag goes on that commit on `main`, never on
`dev`. The release workflow rejects tags outside `main` history. Never
commit to `main` directly. Steps: `docs/release-process.md`.

## Commands

Run from the repo root unless noted.

| Command | What it does |
|---|---|
| `npm install` | Install JS dependencies. |
| `npm run tauri dev` | Run the full app (Vite HMR frontend + Rust auto-rebuild). |
| `npm run tauri:dev:isolated` | Same, as a **separate instance** (`com.apooooh.swarmterm.gn.dev`). Use this whenever Swarmterm is already running — see below. |
| `npm test` | Run the JS/TS unit suite (Vitest, run-once). |
| `npx vitest run fuzz` | Only the property-based `*.fuzz.test.ts` suites (part of `npm test`, fixed seed). `FUZZ_RUNS=5000` tries more inputs with a new seed, `FUZZ_SEED` repeats one. Helpers: `tests/fuzz.ts`. |
| `npm run test:watch` | Vitest in watch mode. |
| `npx tsc --noEmit` | Type-check the whole frontend (strict). |
| `npm run build` | Frontend-only build (`tsc && vite build`) — no Rust. |
| `npm run logo` | Regenerate every logo asset from `scripts/gen-logo.mjs` (also runs `tauri icon`). |
| `npm run tauri build` | Production bundle (installer). |
| `npm run tauri build -- --no-bundle` | Release binary, skip installer. |
| `cargo build -p swarmterm-task` / `cargo test -p swarmterm-task` *(from `src-tauri/` on Windows)* | Build or test the task runner for the matching development app. Follow any workspace build wrapper rules. |
| `cargo test` *(from `src-tauri/`)* | Rust unit tests (pty/shell helpers). |
| `npm run tauri:dev:no-speech` / `npm run test:rust:no-speech` | Isolated dev instance / Rust tests **without LLVM and CMake**: `--no-default-features` drops the `local-speech` feature (whisper.cpp). Only built-in dictation is missing; it fails with `speech-engine-unavailable`. |
| `npm run tauri:build:corp` / `tauri:build:corp:no-speech` / `test:rust:corp` | Corp edition (`docs/editions.md`): overlay `src-tauri/tauri.corp.conf.json` (own identifier, `npm run build:corp` = `vite --mode corp`) + Cargo feature `corp`. Check it with `cargo clippy --all-targets --no-default-features --features corp -- -D warnings`. |

**Running the app from inside Swarmterm.** Swarmterm is single-instance, keyed
on its identifier: a second launch with the same identifier is handed to the
running app and exits, so `npm run tauri dev` silently does nothing visible
when you (or the agent's own pane) already run Swarmterm. Agents working in a
Swarmterm pane must use `npm run tauri:dev:isolated`, which merges
`src-tauri/tauri.dev-instance.conf.json` (own identifier, app-data dir and
saved workspaces; the MCP server binds a free port anyway).

**Before claiming done:** run `npm test`, `npx tsc --noEmit`, and — if you
touched `src-tauri/` — `cargo test`. Don't assert success without the output.

## Architecture

```
┌─ Renderer (src/) ─────────────┐         ┌─ Backend (src-tauri/src/) ─┐
│ components/  React UI          │         │ lib.rs     builder/plugins │
│ store/       zustand state     │ invoke  │ commands.rs #[command] fns │
│ lib/         pure logic (TDD)  │ ──────► │ pty.rs      spawn + reader │
│ tauri/       IPC bridge ───────┼─────────┤ shell.rs    shell discovery│
│                                │ Channel │ tray.rs                    │
└────────────────────────────────┘ ◄────── └────────────────────────────┘
                                    PtyOut
```

- **`src/tauri/*` is the ONLY IPC surface.** There is no `window.api` shim. Every
  call into Rust goes through a thin typed module here: `terminal.ts` (pty
  create/write/resize/kill + the `Channel<PtyOut>` stream), `window.ts`,
  `dialog.ts`, `clipboard.ts`, `shell.ts`, `preview.ts`, `popout.ts`. New
  backend calls get a new function in one of these — components never call
  `invoke` directly.
- **`#[tauri::command]` handlers live in `commands.rs`** and delegate to module
  logic (`pty.rs`, `shell.rs`). Register new commands in the
  `invoke_handler!` list in `lib.rs`.
- **Per-terminal streaming:** each pty gets its own `Channel<PtyOut>`; a Rust
  reader thread decodes output and sends `Data` chunks, then a final `Exit`.
  The Serde tagging (`type`/`payload`, camelCase) must stay in lockstep with the
  `PtyOut` union in `src/tauri/terminal.ts`.

## Module boundaries (respect these)

- **`src/lib/`** — pure, framework-free logic, each with a `*.test.ts` beside it
  (layout-tree, web-url, templates, terminal-session, appearance, etc.). This is
  where business rules go so they can be unit-tested without a DOM or a pty.
- **`src/store/`** — zustand stores. UI state and actions only; keep pure
  transforms in `lib/` and call them from the store (see `app-store.ts` ↔
  `layout-tree.ts`).
- **`src/lib/terminal-registry.ts`** — owns the live xterm `Terminal` instances
  **outside React's render tree**, keyed by `terminalId`. Components attach/detach
  by id; the registry survives remounts so a pane re-parenting (split collapse)
  doesn't kill the shell. Don't put xterm instances in React state.
- **`src/components/`** — thin. Layout + wiring; logic belongs in `lib`/`store`.
  `components/ui/` is shadcn-style primitives (button, dropdown-menu).

## Conventions

- **Imports:** use the `@/` alias for `src/` (`@/lib/...`), configured in both
  `vite.config.ts` and `tsconfig.json`.
- **TypeScript is strict**, including `noUnusedLocals` / `noUnusedParameters` /
  `noFallthroughCasesInSwitch`. Dead code fails the type-check.
- **TDD for `lib/`:** write/extend the `*.test.ts` first. Run via Vitest.
- **Comments explain *why*, not *what*.** This codebase leans on dense rationale
  comments for non-obvious platform/lifecycle decisions — match that density when
  you add similar logic (see `pty.rs`, `terminal-registry.ts` for the bar).
- **Styling:** Tailwind (`tailwind.config.cjs`) + CSS variables in
  `src/index.css` for light/dark theming. The visual target is **VS Code** —
  mirror its chrome, palettes, and patterns closely (the terminal palette in
  `terminal-registry.ts` is VS Code "Dark Modern" verbatim).
- **Rust:** platform-specific code behind `#[cfg(windows)]` / `#[cfg(not(windows))]`;
  keep testable helpers pure with a `#[cfg(test)] mod tests` block (see
  `take_valid_utf8`).

## Gotchas (the non-obvious stuff)

- **Terminal respawn ordering.** `create_terminal` rejects a duplicate live id.
  So killing must free the id *before* the renderer retries: `kill_terminal`
  removes the entry from the map and drops the master PTY to force the reader to
  observe EOF (on Windows ConPTY the pipe stays open until the master is dropped),
  and `read_loop` removes the id from state *before* emitting `Exit`. A same-id
  respawn (agent/cwd/shell switch) waits for that `Exit`. Touch this carefully.
- **Windows process-tree teardown.** Shells are captured in a kill-on-close **Job
  Object** so closing a pane/workspace kills children/grandchildren, not just the
  shell. See `pty.rs::job`.
  Closing is graceful first (`ManagedTerminal::shutdown`): the pseudo console is
  closed so agents get CTRL_CLOSE_EVENT and run their exit handlers, and the job
  is terminated only after `KILL_GRACE` (3 s). A hard kill makes Claude Code
  count a failed fullscreen start and disable fullscreen machine-wide. Note
  `Exit` fires when the PTY closes, so a same-id respawn may briefly overlap the
  old tree's clean exit.
- **PTY I/O threads.** Input never blocks a command: each generation owns a
  writer thread (`pty::PtyInput`) and `write_terminal(_checked)` only enqueue
  under the `terminals` lock (FIFO = keystroke order; a respawn gets a new
  queue). Queued bytes are capped at 8 MiB per pty, but an empty queue always
  accepts one write (big paste into an idle pane); the writer drains in 64 KiB
  slices. `write_terminal` returns `input-queue-full`, which the renderer
  reports in the bell (`setInputDroppedHandler`, at most once per pane every
  5 s). Shutdown drops the sender; a writer parked on a full pipe is released
  by the master close. Output is a reader thread (UTF-8 split stays there)
  feeding a flusher that coalesces bursts (`next_batch`, 4 ms / 64 KB; sent at
  once after 16 ms quiet); all `Data` precedes `Exit`.
- **UTF-8 chunk boundaries.** `take_valid_utf8` buffers a split trailing multibyte
  sequence across reads to avoid mojibake (emoji/box-drawing). Don't "simplify" it
  into a lossy decode.
- **Keyboard focus belongs to the terminal.** dnd-kit stamps `tabIndex: 0` on
  every drag node (workspace tabs, navbar items, pane headers), so a click parks
  DOM focus on chrome and keystrokes are dropped — and a Tab (shell completion)
  walks the focus ring across the tab titles. Those nodes are pinned to
  `tabIndex={-1}`, and `App.tsx` hands focus back to
  `selectFocusedTerminalId(...)` after clicks inside any `data-focus-return`
  region, on workspace switch, and on window re-focus. The decision lives in
  `lib/terminal-focus.ts` — it stands down for inputs, contenteditable, and open
  menus/dialogs. New chrome that swallows clicks should carry
  `data-focus-return`; anything that owns the keyboard (Welcome, Settings, the
  right panel) must not.
- **Main window is built in `setup`** (SWA-84). `tauri.conf.json` (and
  `tauri.macos.conf.json`) mark it `create: false`; `lib.rs` builds it first
  from that entry so debug builds can pass `focused(false)`
  (`dev_window.rs`). The renderer reveals it via `window_reveal`, never
  `appWindow.show()` (that permission is removed): debug = first reveal
  behind every window without focus, `SWARMTERM_DEV_HIDDEN=1` = never shown.
- **Close-to-tray vs Quit.** Closing the window hides it to the tray (pty stays
  alive); `on_window_event` calls `prevent_close()` unless `AppState.quitting` is
  set (tray → Quit). Killing the app for real must set that flag.
- **Truecolor.** The shell is spawned with `COLORTERM=truecolor` /
  `TERM=xterm-256color`; ConPTY forwards 24-bit color and xterm renders it
  verbatim. Don't downscale.
- **MCP server & session token.** On boot the Rust process binds a random
  loopback port and runs an `rmcp` Streamable-HTTP MCP server. Each PTY is
  spawned with `SWARMTERM_MCP_URL=http://127.0.0.1:<port>/mcp` and
  `SWARMTERM_SESSION=<secret>`: a random bearer minted per spawn
  (`mcp/session_tokens.rs`, rotated on respawn, kept in the host's `meta` for
  reattach), never the terminalId — `war_room.list_peers` shows ids to peers.
  Auth maps secret → pane id and stops the moment the PTY is killed (the
  resolver checks the live terminal map); `mcp_clients` is keyed by pane id.
  To add a tool: drop it into `src-tauri/src/mcp/tools/` and add one `mod`
  line.
- **War Room.** Multiple named rooms on `AppState.war_rooms` (`warroom.rs`:
  `WarRooms` registry over per-room `WarRoom` instances; default room seeded
  at boot, last room undeletable). A pane is in at most one room — drag onto
  a room tab (or the panel body = active room) to join/move; the MCP tools
  are unchanged and resolve the caller's room by membership (`find_room_of`).
  Every `warroom:event` carries `roomId`; `warroom:deliver` stays
  per-terminal, so the delivery/hold pipeline is room-agnostic. Each room has
  its own Moderator seat; the composer sends into the active room. Drag the
  member chip out (or ✕) → `war_room_leave`. The `war_room.*` MCP tools are
  always registered but gate per-call on live membership, so revocation is
  the map removal itself. PTY death auto-leaves (both `kill_terminal` and
  `read_loop`) — membership does NOT survive a same-id respawn; re-drag.
  Probe messages live in server-side inboxes; only a
  short nudge is typed into an idle pane (sustained idle, `NUDGE_IDLE_MS`),
  via `deliverPromptToTerminal` which bypasses broadcast fan-out on purpose.
  `mode: "execute"` pastes + runs a full prompt and is server-rejected toward
  plain-shell members. Agent (MCP) executes are also refused unless
  `AppState.agent_policy` (`agent_policy.rs`, default off, pushed by
  `agent-policy-store` via `agent_policy_set`, Settings → Terminal → Agent
  safety) allows them — refused with a "use probe" message, never silently
  downgraded; the Moderator's `war_room_moderator_send` is not gated.
  Bypass/YOLO launch modes (`dangerous` in `templates.ts`) are confirmed on
  selection, badged red, and never inherited by `worktree.spawn` workers
  (`lib/launch-mode-safety.ts`) unless the user turns on
  `AgentPolicy.workersInheritBypass` (same agent only, default off, user
  decision 2026-10-29). Claude Code and Codex configs hold a stdio entry,
  `<exe> --mcp-stdio` (`mcp_stdio.rs`, SWA-83 1b): it relays to the pane's
  `SWARMTERM_MCP_URL` with its bearer and serves no tools outside a pane, so
  nothing in it depends on the port. Ownership and dev-build deferral live in
  `mcp/entry.rs` (legacy HTTP entries are migrated by release builds only);
  Codex needs `env_vars` for the two variables, and the per-process `-c url`
  pin (`hook::codex::with_mcp_url`) is only added while the profile's
  `config.toml` has no stdio entry — Codex rejects `url` on a stdio server.
  Every `/mcp` request (also `initialize`) needs a live pane's bearer, and
  every route a loopback `Host` with our port (`mcp/gate.rs`, SWA-86).
  "Connected" is set by the first inbound MCP request carrying the pane's
  bearer (`mcp_gate` middleware → `connect_war_room_member`) and again
  on join if that client was already seen — no tool call needed. The
  Settings → MCP switch (`mcp/toggle.rs`) is an opt-out set every MCP writer
  consults (`register_*`, `accounts::enroll`, the Codex `-c` pin); removal
  only touches entries recognisably ours.
  The user has a seat: `MODERATOR_ID` (`"__moderator__"`) is seeded into the
  members map at construction — never joins or leaves, is excluded from
  `members_info()` (the renderer roster) but present in `peers()` (MCP
  `list_peers`), takes no inbox pushes, and cannot be `leave`d. The Discussion
  tab's composer sends through `war_room_moderator_send`. Deliveries are also
  gated on user typing, not just pty output: `shouldDeferDelivery` holds a
  queue while a pane has an unsubmitted line (`dirty`, tracked from
  `onData` in `terminal-registry`) or was typed in within `TYPING_QUIET_MS`
  while focused. A held queue is never dropped — it re-arms every
  `HOLD_RECHECK_MS`, shows an in-pane pill plus a panel badge, and both
  "Deliver now" affordances release it by clearing the typing signal rather
  than bypassing the scheduler. There is deliberately no maximum hold for
  blocked/working/typing, nor for `draft` (Claude Code input box shows
  unsent non-dim text, read from the screen at flush time, `prompt-draft.ts`).
  A pane that keeps printing is not held forever: `busyPaneReady` releases
  it once the detector says idle (1.5 s dwell) and the smoothed output rate
  (renderer-policy EWMA) is below 512 B/s, or after 20 s idle anyway; the
  `pane-busy` hold's "Deliver now" waives only that output gate.
- **War Room @-mentions.** `src/lib/war-room-mentions.ts` (pure: candidates,
  ranking, `@name` / `@"quoted name"` tokens, parsing a sent message back into
  spans) and `war-room-mention-routing.ts` (who a composer message goes to: no
  mention = the picker's target unchanged, `@everyone` = one broadcast,
  otherwise one send per mentioned member; any unresolved mention blocks the
  whole send, never a partial one). `components/WarRoom/MentionPopup.tsx` only
  wires the caret and the store to them.
- **Worktree-per-agent.** The composer's "Isolate features in git worktrees"
  toggle now provisions isolation upfront: every agent pane is created inside
  its own `<repo>.worktrees/<slug>` worktree on branch `swarm/<agent>-<n>`
  (plain Terminal panes stay at the repo root; a failed creation falls back
  to the repo root with a console warning, never blocking workspace
  creation; a chosen folder that is only a subfolder of a repo gets no
  isolation at all, SWA-94 `isRepoSubfolder`, so panes start there).
  The `worktree.spawn/list/remove` MCP tools remain as the
  secondary path — mid-session delegation to new worker panes and
  agent-driven cleanup — still gated on the same toggle via `worktree_mode`
  in the terminal map. Removal refuses dirty worktrees and anything outside
  `<repo>.worktrees`; closing panes/workspaces never deletes worktrees;
  worktree directories are never renamed (agent session state is keyed by
  absolute path).
- **Claude Code status line.** `swarmterm --statusline` is a second entry point
  into the same binary, short-circuited in `main.rs` *before* the Tauri builder
  so no window/tray/single-instance/AppKit is touched. It prints the rows of
  the template in `statusline.json` (SWA-92: `settings.rs`; `preset.rs`,
  `style.rs`, `layout.rs` are pure — packed by segment to `COLUMNS`, never
  split; only Detailed reads the transcript, `breakdown.rs`). The picker's
  preview uses the same renderer (`preview.rs`). Codex gets item lists in
  `[tui] status_line` (`hook/codex_statusline.rs`, per-version whitelist,
  previous values kept per CODEX_HOME, a user-changed list is never
  overwritten). "Connected" is proved by an axum middleware on `/mcp` that
  records each inbound bearer token (`mcp/clients.rs`) — `initialize` never
  reaches `SwarmtermMcpServer::caller`, so hooking the tool layer would miss the
  one request that matters; `/status` is registered *after* `.layer(...)` so the
  probe cannot stamp its own verdict. Membership is dropped in both
  `kill_terminal` and `read_loop`, so a same-id respawn starts at `mcp …`. The
  probe is hand-rolled HTTP/1.1 over `TcpStream` (300 ms) — no tokio runtime in
  a command Claude re-runs every render. The entry is merge-written into
  `~/.claude/settings.json` (NOT `~/.claude.json`) and a foreign `statusLine` is
  never touched in either direction. On Windows the recorded path uses forward
  slashes: Claude Code runs the command through Git Bash, which eats
  backslashes. **Dev builds defer** (`dev_defer.rs`): `settings.json` is shared
  with the installed app, so a debug build leaves it alone — install AND
  removal, default and account profiles — while one of our `--hook` /
  `--statusline` commands runs a different binary that still exists.
  Otherwise a `tauri dev` in a worktree repoints every Claude session at
  `target/debug/swarmterm.exe`, and cleaning up the worktree breaks each hook
  event. Entries pointing only at a dead binary are still overwritten (the
  repair). Release builds
  always reclaim their entries; Codex has a similar rule (`hook/codex.rs`, which skips whenever any entry of ours exists — so a debug build never adds the SWA-71 Stop/Interrupt entries to an existing install; test with a fresh `CODEX_HOME`/account profile).
  Hooks (SWA-83 1c-ii) are written in exec form
  (`"command": <exe>, "args": ["--hook"]`, no shell, so no Git Bash needed)
  when `hook/claude_version.rs` reads Claude Code >= 2.1.139 from a cached
  `claude --version` (keyed by path, size, mtime); older or unknown = the
  shell form `"<exe>" --hook`, gated on Git Bash like the status line (which
  has no exec form). Every ownership rule reads entries via
  `install::entry_line`, so both shapes are recognised and migrate both ways;
  ownership is structural (`is_ours_hook`: file name `swarmterm(.exe)` plus
  exactly `--hook`, exec form only with exactly one arg). The probe never
  runs on the UI thread or under `CONFIG_WRITE`: `setup::boot` hands both
  ensures to blocking workers (`tests/boot_off_ui_thread.rs`), output and
  exit share one deadline in a kill-on-close job, which the
  probe joins while still suspended (no job = no verdict). `CLAUDE_DONE` only holds
  while `CLAUDE_DONE_FOR` (the verdict used) is `still_current`, so a
  Claude Code update/downgrade is applied at the next pane start.
- **Native preview webviews.** The preview column is a per-terminal native
  child webview (`preview.rs`, label `preview-<terminalId>`, Tauri `unstable`
  feature for `add_child`). Invariant: a preview webview is visible iff
  BrowserColumn's placeholder div is mounted AND no overlay is open
  (`lib/overlay-watch.ts`) — native views paint over ALL DOM, so anything less
  puts a web page on top of your menus. State flows one way: commands drive
  the webview, `preview:state` events update `browser-store` (serde camelCase
  in lockstep with `src/tauri/preview.ts`); never navigate from an event.
  Back/forward are `eval("history.back()")` — there is no native API. Popups
  are denied and navigate the same preview in place. Webviews close on
  terminal death in `kill_terminal` AND `read_loop` (belt-and-braces, like the
  War Room auto-leave).
- **No auto-update.** GN never updates itself: no updater plugin, no update
  checks. The tag-triggered Windows release workflow publishes standalone
  installers and checksums. Do not add an updater or update endpoints.
- **No telemetry.** GN sends no telemetry or usage data (user decision
  2026-10-29). The release workflow fails if the built exe contains
  `google-analytics`; do not add analytics or usage pings.
- **Saved workspaces.** Welcome lists up to 24 local snapshots. `saved-workspaces`
  serializes structure only; `saved-workspace-sync` debounces meaningful changes
  and flushes on close/quit. Restore verifies directories and exact session ids,
  then allocates fresh runtime ids — except a pane still detached in the
  terminal host, which keeps its saved `terminalId` (SWA-56). Forget detaches a live instance from saving.
  `autoOpen` (startup order) belongs to the stored entry: `upsertSaved` keeps it
  across live snapshots; `openAutostart` runs once per process and hides Welcome meanwhile.
  Never persist prompts, terminal output, startup commands or unsaved buffers.
  `agent:session` hooks update `sessionId`, independently of `resumeSessionId`
  (changing startup options on capture would respawn a live PTY). Rust checks
  agent and PTY generation before emitting. Codex hook definitions are additive;
  preserve user hooks, hook feature settings and trust. Supported Codex panes
  use `--no-daemon` to keep the hook environment specific to each pane.
- **First start / setup assistant (SWA-83 phase 2).** `first_run.rs`
  classifies the install FIRST in `setup`, from named markers in the app
  data dir (`MARKERS`, never "dir is empty"), and stores the verdict in
  `setup-state.json` at once (`pending|done|skipped|existing`, flags only) —
  later boot pushes write markers, so a user who quits mid-assistant must
  stay `pending`. The renderer (`lib/first-run.ts`) reports `existing` when
  localStorage holds recents/saved workspaces/appearance. Voice (D3): a
  missing `voice-settings.json` means off on a pending install (memory
  only), off and written once after done/skipped, and on only for
  `existing` (written once, `settings::load_for_boot`).
  `setup_wizard_finish` settles voice (`voice::settle_first_run`) BEFORE it
  stores the outcome and fails if that save fails, so the assistant stays
  pending; done/skipped without a file is the fallback for older states. The
  assistant (`components/SetupWizard`, rules in `lib/setup-wizard.ts`) is
  role=dialog like Settings and only shows install commands to copy (D6):
  never install, never type into a pane. Debug builds:
  `SWARMTERM_SETUP_WIZARD=off` treats a fresh profile as existing (testlab).
- **Session resume.** The composer's "Resume sessions" list is read live from
  the CLIs' own stores (`sessions/` module scans Claude/Codex JSONL; OpenCode
  goes through `opencode session list --format json`). Discovery is fail-open
  (error ⇒ empty, never blocks Create); session ids are regex-validated in
  `lib/resume-command.ts` before they reach a shell line; resume panes spawn
  at the session's recorded cwd and are exempt from worktree provisioning.
- **Voice pipe (SWA-12).** `src-tauri/src/voice/`: a named pipe (current-user
  DACL, `first_pipe_instance`) plus `voice-endpoint.json` in the local app
  data dir (pipe, per-launch token, pid) — not a route on the MCP server,
  which browsers can reach. Three ops only (`begin`/`insert`/`cancel`),
  never a command. `begin` asks the renderer who owns the keyboard
  (`lib/voice-focus.ts`, 300 ms) and pins `{terminalId, spawn_id}`
  single-use; `insert` hands the text to the renderer, which writes ONLY via
  `write_terminal_checked` (spawn_id check AND enqueue under the `terminals`
  lock) and reports the ACK back — the ACK means queued for that generation,
  not yet written to the pty. Draft rules live in `lib/voice-insert.ts` /
  `voice-delivery.ts`: sanitise before framing, plain shells flatten
  CR/LF/TAB, blocked panes refused, reset the IME segment THEN mark dirty,
  Enter is a separate delayed write re-checked against the typing stamp.
  The source logic is pipe-independent so an in-process speech source can
  call it directly. SWA-40: envelope stays `v:1`; `hello` (first request
  only) negotiates `proto`/capabilities per connection, unknown ops answer
  `unknown-op` (1.9.0: `bad-request`, clients treat both as proto 1).
  `indicator` = the client holds ONE connection per dictation; the pin is
  bound to it and drives the pane pill (`voice:indicator`, keyed by pin).
  Every server-side pin end goes through `finish` (pill off + `cancelled`
  push with reason); only `user` means discard, anything else keeps the
  client's clipboard fallback. Answers and pushes share a per-connection
  writer task — never write to the pipe from the reader. `apply()` only
  restarts the endpoint on an on/off switch.
  SWA-41 status feed: capability `turns`, then `subscribe` turns that
  connection into a push-only feed (only `ping` allowed after it, 90 s idle
  timeout, client pings every 30 s; max 4 subscribers → `busy`). The renderer
  decides what qualifies — `notification-watch`'s `announce` feed, same
  still-current/unwatched rules as the bell — and calls `voice_turn_event`;
  Rust gates on `enabled && announceTurns`, numbers it (`seq`, no replay) and
  fans it out. `excerpt` is always null (SWA-58: the text never leaves
  Swarmterm, see below). Every pipe
  write has a 5 s deadline, so a client that stops reading is dropped.
  Lock order is `pins` → `terminals` (`begin` re-checks the spawn_id under
  the pins lock): never call `voice::drop_terminal` while holding
  `terminals`.
  BUZ-5 addressing: capability `address`, then `begin` may carry `target`
  (≤ 64 chars). The renderer resolves it with `lib/pane-address.ts`
  (pane number = `visibleLeaves` order, then user `leaf.name`, then title;
  duplicates or a user name another pane has as title → `ambiguous`, none →
  `no-target`, never the focused pane; only the zoomed pane while one is
  maximized) and
  skips only the keyboard-focus check of `dictationTarget`. A `target`
  without the capability is `bad-request`. Pane names never respawn.
- **Voice companion (SWA-42).** `voice/companion/` installs buzzkey only on
  click: newest signed `buzzkey-*` release (`release::select`), minisign
  signature over `SHA256SUMS.txt` against the compiled-in key FIRST, then
  hash + size per file, HTTPS host allowlist on every redirect hop, staged
  per-file swap with rollback (`install.rs`). Release builds trust only the
  buzzkey release key; debug builds also the testlab key (`trusted_keys`). Quit is the `quit`
  capability: a push on buzzkey's live hello'd connections, never a kill.
  Running = buzzkey's `buzzkey_SingleInstance` mutex; whisper-key blocks all
  actions. Debug-only env overrides (`SWARMTERM_BUZZKEY_RELEASES_URL` with
  loopback, `_DIR`, `_MUTEX`) exist for testlab scenario 34 — never honour
  them in release builds. Only exception to "on click": the update toast
  (`lib/buzzkey-update.ts`, store `buzzkey-update-store`) checks at start
  + every 24 h for a connected buzzkey; "Later" stores the version, opt-in
  auto-update calls `voice_companion_install(unattended)`, which Rust
  refuses (`dictating`) while a pin is live or built-in speech is busy —
  checked before the download and again before `quit`. Major jumps
  (`release::major_jump`) always go through the toast.
- **Built-in speech (SWA-38, `docs/adr/0002`).** `voice/speech/` records
  (cpal, own thread — dropping the stream frees the mic) and transcribes
  (whisper-rs, CPU, context cached per model) as an in-process client of
  `voice::handle`: `Conn::in_process` = registered connection with
  `indicator`, so pins, pill, draft rules and `cancelled` pushes are
  buzzkey's. It never takes pins/`terminals` locks itself. One dictation at
  a time (`active` spans begin → insert answer). Models: fixed catalog in
  `speech/model.rs` (URL + SHA-256), `.part` file renamed only on a hash
  match. The engine sits behind the default `local-speech` Cargo feature
  (`engine.rs` has a stub without it). Build: bindgen needs libclang (`LIBCLANG_PATH`; CI uses the
  runner's LLVM — whisper-rs-sys's bundled bindings are Linux-only), and
  `src-tauri/.cargo/config.toml` forces `-O2` (the cmake crate drops it for
  MSVC → 7x slower) plus an AVX2 baseline. After changing those flags run
  `cargo clean -p whisper-rs-sys` — its build script does not rerun on env
  changes. Debug builds replay `SWARMTERM_DICTATION_WAV` instead of the mic
  (testlab).
- **Built-in announcements (SWA-66, `docs/adr/0003`).** `voice/tts/` speaks
  turn facts with the system's SAPI voices (`ISpVoice`, COM on its own
  worker thread). `voice_turn_event` builds ONE event; the local voice
  (`speakTurns`) and the pipe feed (`announceTurns`) are independent gates.
  `ttsHandled` on the push is decided under the TtsHub lock and means
  "Swarmterm says it or drops it on purpose" — buzzkey's fallback voice only
  speaks `false`; never hand an event back. `ttsOwner` is UI info, the
  `tts` capability is protocol support plus the `tts_stop` op (answers on silence, allowed on a
  status feed; buzzkey's "quiet" hotkey). Half-duplex is polled, not
  timed: the worker checks begins-in-flight, `PinStore::any_live` and
  `speech::busy` and keeps `queue::TAIL` after; queued items are dropped,
  not replayed. `begin` holds `tts.begin_guard()` BEFORE its first await and
  `quiesce`s (fails `tts-busy` rather than open a mic on our voice). Stops
  bump `gen` under the hub lock; the utterance polls it every 20 ms, then a
  synchronous SAPI purge (~130 ms to silence). Renderer stops: typing via
  `setUserInputHandler` (registry `sendInput` only — dictation/War Room
  writes never trigger it), focus change, `stop-announcement` (Ctrl+Shift+M,
  claimed only while `speakTurns` is on). Debug builds:
  `SWARMTERM_TTS_FAKE=<file>` logs JSON lines instead of speaking (testlab 36).
- **Spoken replies (SWA-58, `docs/adr/0004`).** Opt-in `allowExcerpts`
  (only with `speakTurns`); off = no transcript opened, no instruction
  sent. The Claude hook CLI sends `prompt_id`, the StopFailure edge and a
  length + SHA-256 fingerprint of `last_assistant_message` — never
  content; `HookBody` rejects unknown fields, `transcript_path` is ignored.
  On a prompt edge `/hook` may answer `{"voice":true}`: the CLI then prints
  the fixed `VOICE_INSTRUCTION` as `additionalContext` (the only stdout it
  ever writes). `voice/completion/`'s `Ledger` is the only thing that
  closes a turn: Stop counts only for the open `prompt_id` of the same
  spawn and session, and a Stop for an older prompt while another is open
  is dropped whole in `/hook` (`stale_stop`: no `agent:hook` idle, so it
  cannot end or announce the turn in progress); the renderer's status is matched once per turn
  (`publish`). `reader.rs` locates `<config>/projects/*/<session>.jsonl`
  itself, refuses reparse points, checks the final path against the root;
  `claude.rs` anchors on `promptId` and needs a byte-exact fingerprint.
  `speech_text.rs`: last `<voice>` block → excerpt filter, else quoted
  prose, else status. Interrupted = idle with the turn still open AND the
  Esc marker as last row. Replies, error and interrupted are spoken in
  Rust (TtsHub, same queue/stops), also for watched panes
  (`TurnInput.watched`, renderer `diffWatchedCompletions`), and never
  reach the pipe: feeds see done/needs_input of unwatched panes only,
  `excerpt` null, no new op or capability. Error/interrupted go to the bell
  via `voice:turn-kind`. Never hold the ledger lock together with
  `terminals`, pins or the TTS hub lock. OpenCode: status only.
  Codex (SWA-71, ADR 0004 addendum): `hook/codex.rs` also registers
  `Stop`/`Interrupt` (Interrupt with 3 s, Codex's clamp); `turn_id` is the
  prompt anchor (`TurnMark::from_codex_input`), `Interrupt` closes the turn
  as interrupted. `/hook` emits `agent:hook` for Codex only for edges that
  name its session (a session-less body in a Codex pane is a nested agent
  → 204). `Ledger::hold` keeps a renderer "done" during an open Codex turn
  once the pane has proved closing edges (`ends_seen`); the closing edge
  says it (`take_replay`), a later status is `View::Silent`. Rollouts:
  `reader::locate_rollout` (name match, newest day first) under
  `<CODEX_HOME>/sessions`, `completion/codex.rs` anchors on `task_started`.
  `ManagedTerminal.profile_dir` is the account dir of either agent (host
  meta key stays `claudeConfigDir`).
- **Prompt resubmit (SWA-88).** `POST /resubmit` (below the MCP layer, like
  `/hook`) is the ONE route that carries prompt text: data-shield's guard
  sends the masked form of a prompt it blocked. `resubmit.rs::Gate` (pure)
  binds it to the pane's newest Claude UserPromptSubmit edge (same spawn,
  session, `prompt_id`, and the prompt's fingerprint `TurnMark.asked` that
  our `--hook` sends — the guard sends the same; ≤ 10 s; once; refused
  after a PostToolUse, which arrives session-less) and needs a mask placeholder; browser headers are
  refused. The block is always reported: an edge already here is closed
  silently (`Ledger::blocked` → `View::Silent`, `agent:prompt-blocked` →
  renderer publishes idle as seen), a late edge is muted in `/hook` (no
  turn, no `agent:hook`). The text goes `emit_to("main")` only; the
  renderer (`lib/prompt-resubmit.ts`) waits for Claude to restore the
  plaintext, Esc Esc (only on a visible draft — on an empty box it opens
  rewind), re-checks the box, inserts, Enter as a separate delayed write.
  Any key since the user's Enter → pill with copy, nothing written.
  Hardening (no trust boundary — a pane process can fake the edge and, within
  15 s of a real Enter, draw a fake multi-row box): the renderer needs the
  user's own Enter KEY in that pane (`submitAnchor`, typing store, armed by
  `createSubmitIntent` from the keydown — never LF/Shift+Enter/Ctrl+J, paste
  or xterm replies; broadcast anchors every member on purpose; ≤ 15 s, taken
  once — the anchor), a
  visible draft, and where it reads back exactly (`paneDraftText`, one row)
  a match with the event's `asked` fingerprint; unreadable (multi-row,
  "[Pasted text …]") is no veto (user decision 2026-11-09), re-checks
  the input revision (`inputRev`: global counter, moved by every input and
  every `clearTyping`, never reset — captured with the anchor), IME,
  `blocked`, mode and pane before every write and after every await, and one attempt with Enter per
  pane per 30 s (failures count). `Gate::expire` runs on a timer. Mode =
  `AgentPolicy.promptResubmit` tightened by `DisablePromptResubmit(Send)`
  (Corp: send locked). Never log, announce or store the text.
- **Hook media paths (2026-11-11).** Claude's `PostToolUse` hook is the
  main source for agent media: `hook/mod.rs` reads ONLY `tool_name`, `cwd`
  and `tool_input.file_path` (hand-written visitor, other keys skipped as
  `IgnoredAny`, odd shapes degrade to "none" so the status signal never
  breaks) and sends `media` (Read/Write, absolute, media extension, ≤ 1024)
  and `cwd` in `HookBody`. `/hook` re-validates both (`files::media::is_network_path` refuses UNC,
  also `\\?\UNC\`; an invalid field is dropped, the signal still lands), stores
  the cwd as `ManagedTerminal::agent_cwd` (memory only; the relative-name
  fallback in `media_check_detected`) and emits `media:detected` after
  `check_detected_media` off the executor (at most 8 in flight), never allow-listing. The renderer's
  `noteHookMedia` shares the pane's `SeenPaths` with the screen scan; the
  event carries the lookup's `mtimeMs`/`size` stamp, so an overwritten file
  refreshes on either path and an unchanged one stays silent.
  `files::media::MEDIA_EXTENSIONS` mirrors `media-detect.ts` (test). Subagent
  tool calls fire the same hook in the same pane, so they need nothing extra.
- **Subscription switch (SWA-64/110).** Every pick in a pane's account
  menu goes through `requestAccountSwitch` (`TerminalPane/account-switch-runtime.ts`):
  queued in `pending-switch-store` (memory only), run by the scheduler in
  `App.tsx` every `HOLD_RECHECK_MS` and on agent-state changes, through ONE
  path (`lib/account-switch-runner.ts`). Check readiness before staging, on the
  one-shot native publication request (`transfer_approval.rs`) and before
  `setPaneAccount`. Native code revalidates the profile identities, pool,
  block and login before publishing. No transcript = `unused` decides
  (`lib/session-turns.ts`, Claude only): `agent:session` with `fresh`
  (SessionStart `source` startup/clear) and no `working` since → fresh restart
  (`switched` + `fresh`), anything else → failed. `apply` settles the switch
  BEFORE `setPaneAccount`: the respawn resets the detector in a microtask, and
  a rotation still in `waiting-idle` would discard it. Ready =
  `switchHold` null: not working/blocked, no running subagent (a pool
  switch with a hard-limit/blocked trigger off a still-blocked account:
  subagents count as zero. After `LIMITED_HOLD_MAX_MS` stale state can be
  waived only with a live empty composer. Dialogs, drafts, typing and hidden panes hold,
  `waiveHolds`; trail in `diagnostics/pool-rotation.log`)
  (`SubagentStart`/`SubagentStop` hooks → `agent:subagent`, count per pty
  generation, NOT reset by the main Stop because background subagents
  outlive the turn; cleared when `agent:session` names a different session,
  NOT on Forget — SessionStart also fires on auto-compaction while background
  subagents run; Claude Code panes only; stale after 30 min; "Switch now"
  waives this wait and draft/typing, never working/blocked — a non-DIM hint in
  Claude's box reads as a draft), no draft, no typing, idle settled 1.5 s, and
  the pane mounted (`hidden` otherwise: only TerminalPane's effect respawns on
  the account change, and a remount starts from the new account). The two
  subagent hook events are installed only with the exec-form entry
  (Claude Code >= 2.1.139, `install::events_for`): an older CLI might reject
  the whole hooks block for an event it does not know. Every attempt
  re-checks that it is still the queued switch (`current`) before it
  applies. Background shells are not detected (user guide). The respawn takes
  a one-shot `extraEnv` (resume thresholds, so no "summary or full" menu);
  Rust keeps only `pty::EXTRA_ENV_ALLOWED`, digits, Claude Code panes —
  never widen it into a general env channel. `respawnTerminal` never
  carries `extraEnv` into the next respawn. Claude Code's "This session
  belongs to another account" dialog (account recorded in the transcript)
  is answered "Copy to … and continue", then the cross-organization share
  confirmation "Continue" (user decision), once each by `lib/account-ownership-answer.ts`
  after verifying the destination login and organization, session, generation,
  spawn, input revision and exact live dialog before each key. Stop on user
  input or a changed session. Leave unverifiable consent to the user. Off with
  "ask". The copy starts in whatever folder the agent had moved to, so
  `share/transfer.rs` accepts any turn in the pane's folder as the folder proof,
  not only the first. A pane reattached after an app restart is
  `unverifiedSession`: it keeps `poolId`, but nothing switches until
  `lib/session-proof.ts` reads Claude's own `<profile>/sessions/<pid>.json`
  (`sessions/live.rs`: pid below the pane's shell plus exact start time) or the
  CLI reports in. Our own unsent pool notice (`lib/own-draft.ts`) is no user
  draft. Never rewrite the transcript's account record. SWA-111 (account pool) must
  reuse this path (`source: 'pool'`), not build a second one.
- **Account pool reset wait (SWA-115).** `TerminalPane/pool-wait-runtime.ts`
  owns the rotation phase `waiting-reset` (rules pure in `lib/pool-wait.ts`).
  `resumeAt` = earliest member reset + 60 s grace (none known = re-check every
  30 min); due is wall clock vs `resumeAt` on a 30 s tick plus
  visibility/focus — never one long timer (sleep). Persisted by saved workspace, stable pane owner and session id in
  `swarmterm.poolWaits` (`lib/pool-wait-storage.ts`, 8 days, legacy entries need a
  unique match) and re-adopted at start (`adoptWaits`; an
  adopted pane acts only after its `agent:session` and idle, or 2 min idle
  for a reattached one). Due: a free other member → `waiting-idle` + `target`
  (SWA-114 switches); own account free → ONE fixed continue prompt via
  `deliverHandoffBrief` (keep the entry while held, remove immediately
  before the first paste attempt so a restart cannot repeat it);
  the pane worked since `waitingSince` (Claude's own auto-continue) → no
  prompt; `whenExhausted: 'notify'` → notify only.
- **Account pool switch (SWA-114).** `TerminalPane/pool-rotation-runtime.ts`
  applies the pure deciders in `lib/pool-switch.ts` to the rotation store
  (SWA-111 contract) and moves panes ONLY via `requestPoolSwitch`; the
  runner's `targetOk` re-checks a pool target in both gates
  and requires the leaf's `poolId` (`target-unavailable` → one re-pick,
  then the reset wait; a target the user skipped while queued re-picks
  without spending it, `afterSkippedTarget`). `preparing`
  moves on only after the notice went out AND an idle newer than `noticeAt`
  settled. The continue prompt (`lib/pool-continue.ts`, fixed English) goes
  through `deliverHandoffBrief` once the resumed session's `agent:session`
  came from a NEWER pty generation and the agent is idle. Claude continues a
  copy for another login under a NEW session id: only our own answer to its
  dialog links the two (`setSessionCopyObserver` → `copiedSessionId`;
  `sessionId` stays the original, the handoff folder is named after it).
  `deliver` waits while `sessionCopyPending` (3 s after the resume, dialog on
  screen, copy not named yet); any other session id then gets no prompt, only
  `continue-not-sent`. A
  notice that never got out raises `not-warned` when the move is queued. Hard limits come
  from `StopFailure` (`hook/limit.rs`: `rate_limit` + exact 5-hour/session/
  weekly text prefix; only window + reset numbers cross the port, Opus/Sonnet
  limits ignored) as `agent:limit`, emitted only inside `/hook`'s
  session-matched branch for Claude Code; the renderer blocks the account
  (`resolveLimitReset`, cap 8 days), which moves other panes on it once
  (trigger `blocked`, no notice). One rotation per cycle
  (`lastRotationCycle`), never `force`. Hard limit and block share ONE key
  per account + reset (`limitCycleKey`, no window name). A user cancel of a
  pool switch reaches the observer as `dropped: cancelled` (ends the cycle);
  a pane leaving its pool or a deleted pool drops a queued POOL switch
  (`dropPoolPending`, never a user pick; `setPanePool` drops it at once on
  leave); `waiting-idle` re-picks after a Skip or without a target. Cancel
  wait sets `suppressedFor` plus the wait's `resumeAt` as `suppressedUntil`
  (lifts past it with no live block, `suppressionLifts`); pause ends a
  `preparing` cycle.
- **Account pool wrap-up (SWA-113).** `pool_wrapup.rs` holds ONE armed
  slot per pane (`AppState.wrap_up`, bound to spawn id, session and cycle
  key; never locked together with `terminals`, dropped in `kill_terminal`
  AND `read_loop`). The renderer (`pool-wrapup-runtime.ts`, rules in
  `lib/pool-wrapup.ts`) arms it at the threshold via `pool_wrapup_arm`;
  Rust builds `<local data>\handoffs\<session>` itself (no reparse point,
  no `.git` ancestor, canonical check) and the fixed text. Two paths take the
  slot, first wins: the `--hook` CLI sends `tool_session` on a main-session
  Claude `PostToolUse` (no `agent_id`; `session` stays None there because
  `agent:session`, SWA-88 `tool_ran` and the Codex nested check depend on
  it), `/hook` answers `{"wrapUp":{"dir"}}` and emits `pool:wrapup`, and
  the CLI prints the notice as `additionalContext` only after re-validating
  the dir (`valid_wrap_up_dir`, which `pool_wrapup_arm` also runs before it
  arms, so an armed slot is always printable); or the idle pane gets it pasted
  (`deliverHandoffBrief` with `beforePaste` → `pool_wrapup_claim`, `null`
  = the hook won, write nothing). Folders older than 14 days go in
  `setup::boot` (worker) and on each arm; links and armed sessions stay.
- **Account pool UI and lock (SWA-116).** The pane UI never moves rotation
  phases itself: the menu (`PanePoolMenu.tsx`, rules in `lib/pool-ui.ts`
  `poolMenuModel`) only calls the rotation store's actions (`switchNow`,
  `skipTarget`, `setPaused`, `cancelWait`; the first two and the last are
  registered by the SWA-114/115 runtimes). A fixed account from the menu
  clears `poolId` (`setPanePool`). `DisableAccountPool` (`Lock::AccountPool`,
  built into Corp) is enforced in `save/delete_account_pool` and
  `set_account_block`, `pool_wrapup_arm/claim`, and `/hook` skips the
  wrap-up take and `agent:limit` while it is set; `list_account_pools` returns an empty store while
  locked (`account_pools::visible`), so every runtime finds no pool and the
  file stays untouched.
- **Command routines (SWA-67).** `kind: 'command'` routines skip the pane:
  `run_routine_command` (main webview only) runs ONE line via
  `cmd.exe /d /s /c` (`raw_arg`, CREATE_NO_WINDOW) in a kill-on-close job
  (`pty::job`), terminated after exit or the time limit so left-behind
  children never keep the output pipes open. The scheduler keeps the routine
  in `inFlight` until the line finishes — that is its overlap guard. Only
  failures notify (a 15-minute refresh must not flood the bell); every
  result lands in `lastResult`. Lines come only from the dialog: never add an
  MCP tool or War Room path that creates or edits one.
- **File watcher: one recursive watch per root (SWA-53).** `files/watch.rs`
  watches the context root with `RecursiveMode::Recursive`, never one watch
  per folder. On Windows every watch is an open directory handle, and Windows
  refuses to rename/move a folder while a handle is open anywhere BELOW it
  (WinError 5, FILE_SHARE_DELETE doesn't help) — per-folder watches locked
  the whole workspace against git/npm/cargo/build-tool temp-dir renames and
  held 100k+ handles. `ignored()` filters events by their PARENT instead of
  pruning folders; git metadata watches and explicitly requested files pass
  regardless. notify 8 drops a ReadDirectoryChangesW buffer overflow
  silently, so a burst (`RESCAN_BURST` raw events) enters storm mode
  (`Storm`: a leading `rescan`, then the seen paths at most every
  `STORM_EMIT` so latency stays bounded in a continuous storm, and one
  trailing `rescan` after `RESCAN_QUIET`); the thread (`pump`) blocks on
  one `Msg` channel (events, extra files, `Stop`) with no idle tick; the explorer then reloads every
  loaded folder and documents re-check disk. Only the root itself stays
  non-renameable (user-guide Known limits).
- **Terminal host (SWA-54/55, `docs/adr/0001`).** `src-tauri/host` is a
  workspace member building `swarmterm-host.exe`. It spawns exactly the
  resolved `CreateSpec` it is sent (env cleared first, generation stamped by
  the host) — accounts, MCP URL and Codex isolation stay in the app. Framing
  is length-prefixed (`frame.rs`, JSON + binary data tagged with the spawn
  id — a killed generation flushes until EOF, even after a same-id respawn),
  one client at a time (a new hello replaces and kicks the old), lock order
  `terminals` → `Output` → `client`; no client and no PTY for 10 min = exit.
  App side (`host_client/`, Settings → Terminal, default on since SWA-82; a
  saved `enabled: false` stays off): every pane is
  still a `ManagedTerminal` in `AppState.terminals`, only `io` differs
  (`TerminalIo::Local | Host`), so every liveness reader is untouched.
  `pty::plan_spawn` resolves ONE `EnvPlan` for both backends (Local applies
  it after `env_clear`). The mirror entry is inserted on the host's
  `spawned` event (`register_hosted`; it precedes data and the create
  answer), `removed` = the waiter's `drop_generation`, `exit` =
  `finish_generation` (shared with `read_loop`); the template line is sent
  only after the entry exists. Output routes by `(id, spawn id)`
  (`host_client/routes.rs`), stale frames are dropped. Calls only enqueue
  for the connection's writer, so sending under the `terminals` lock keeps
  keystroke FIFO; a hosted pane's `input-queue-full` comes back as
  `pty:input-dropped`. Lost connection = every hosted pane exits; the next
  create reconnects or starts a host (`launch.rs`: the installer ships it
  next to the app exe, release builds run a hash-checked copy from
  `<local data>\host\<version>-<hash>\` with that dir as data dir, so each
  build is its own host — dev: `cargo build -p swarmterm-host`, run in
  place unless `SWARMTERM_HOST_VERSIONED=1`); unavailable = in-process
  fallback with the reason in Settings (connect retries 3x for a host that
  was idling out). The host must hold no pane the app does not track: an
  unrequested `spawned` is killed, and every connection — also a
  cleanup-only reconnect after a lost one — `reap_orphans` first, except for
  the detached set. Quit flushes the host's `kill`s. Hosts of older builds
  (SWA-82) are connected at boot as `legacy` only to attach their panes
  (`DetachedPane::host` picks the connection, `AttachTicket` keeps
  `retire_idle` from closing one mid-attach) and closed once they hold
  nothing; nothing new spawns there.
  Reattach (SWA-56): only the boot connection (`init` → `boot`, host already
  running) `adopt`s; its list becomes the FIXED `detached` set
  (`detached.rs` — never "host list minus map", a same-id respawn would
  attach to its dying predecessor). `create_terminal` for a detached id
  attaches (`attach_hosted`, mirror from `meta`, no template line); the
  `Waiter::Attach` answer runs `Sink::attached` on the reader BEFORE the
  replay frame, which becomes `PtyOut::Replay` (host size; the renderer
  suppresses onData while parsing it, then fits with a cols−1 nudge).
  Saved leaves keep `terminalId` as the reattach key; the host's meta wins
  over the snapshot for agent and cwd. The renderer reports `keep` (all
  saved ids) once; no report in 120 s = everything detached is closed.
  The host's replay comes from `modes.rs` (DECSET state + alternate-screen
  positions across ring cuts; a cut front resyncs at the first ESC/LF; 2026
  is never prefixed). Switch off at boot = `sweep`: kill every host pane,
  then `Conn::close` (the sink holds the conn, so dropping never hangs up).
  An attach whose `create_terminal` timed out is killed like an unrequested
  `spawned`. Pane ids are saved only while the switch is on (`paneIds`).
  MCP rebinds the port kept in the host's app state (`set_app_state`,
  returned by hello).
  Quit (SWA-57): `quit_hosted_count` > 0 → the renderer asks (`lib/quit-flow.ts`,
  default close); `confirm_quit(keepTerminals)` makes `quit_blocking` drop the
  hosted entries without `kill` and never `Conn::close` — `AppSink::lost`
  skips its reaping reconnect while `quitting`, or it would kill them.
  `input.rs` and `output.rs` are copies of `pty.rs` parts until the
  in-process backend goes away: change both or neither (`job.rs` is shared).
- **Remote before sign-in (`docs/remote-before-login.md`).** Remote may be the
  ONLY way into the PC, so nothing but revoke, policy, switched-off host,
  Disable and Quit may keep the worker away. Opt-in service
  (`src-tauri/boot-service`, LocalSystem, password-free NETWORK logon, limited
  token; never a batch logon, it destroys the owner's saved passwords) →
  `swarmterm --remote-boot` (`remote_boot.rs`, supervisor) → Node worker
  (`remote/boot/`, bundled as `swarmterm-boot.mjs`, same version as the app or
  it refuses) → own terminal host in `host\<version>-<hash>-boot`, which the
  app only attaches to (`launch::is_boot_dir`), so new panes never land in
  session 0. `main.tsx` goes through `takeOver` (`src/remote/boot-takeover.ts`)
  before React mounts. Acceptance depends on pane generations and saved
  workspaces, never on Remote's state. The environment comes from
  `pty::complete_environment` for both. File protocol for installer, upgrade
  and setup scripts: `remote/boot/SUPERVISION.md`. Changing it means changing
  `hooks.nsh`, `Upgrade-Swarmterm.ps1` and `RemoteBoot.ps1`. The service is
  updated far less often than the app: its contract (marker text, two
  arguments, stdin pipe, exit codes 0/78/other, control 200) stays compatible.
- **Admin requests (`src-tauri/src/admin/`, `docs/security-model.md`).** Rust
  decides, the renderer only shows `admin_state` and relays the password as a
  raw IPC body. Never hold the hub lock together with `terminals`: take
  `panes()` first. Every new command starts with `gate`, every function
  for a tool with `allowed` (a test parses `mod.rs`). `admin_corp.rs` is the
  Corp stub: a new command needs an entry there too. An input inside
  `data-keeps-focus` keeps the keyboard even against `focusTerminal`, and stays
  mounted until the typing stops, or a password ends up in a pane.
  `notifyPhone` (`src/remote/desktop.ts`) is the only way to send a push, and it
  carries nothing but the kind.
- **Child process priority (`docs/adr/0005`).** Enforced by the pane's
  kill-on-close Job Object (`host/src/job.rs`, used by the host AND the
  in-process backend via `pty::job`): `JOB_OBJECT_LIMIT_PRIORITY_CLASS`
  from birth (strict mode), a nested build job for processes below an
  agent (`host/src/priority.rs` watcher, pure rule `plan` over the job's
  PID list, agents by exe or npm command-line marker), optional hard CPU
  cap. Settings (mode off/strict/agent-normal, pane/build level, cpuCap)
  live in `build-priority-store` + `src/lib/build-priority.ts`, merged with
  the per-workspace opt-out and pushed via `child_priority_set`, which also
  forwards `set_priority` to the host (and on every host connect).
  `AGENT_EXES`/`AGENT_MARKERS` mirror the app catalog; a test keeps them
  in step. Normal and above are not representable.
  `host/tests/priority.rs` probes for an outer job that forces a class (the
  task queue) and then skips only the class asserts it makes
  impossible, with a `[priority] outer job forces class ...` notice.
- **Environment filter.** `terminal_env::EnvPolicy` (in `AppState.env_policy`,
  secure default, pushed by `env-policy-store` via `env_policy_set`) filters
  the inherited env in `plan_spawn` (both backends) and `run_routine_command`
  BEFORE the app sets its own vars; `APP_SET` names are never filtered. New
  pane/routine spawners use `state.env_policy_snapshot()`; every other child
  process (git, editors, probes, companion) is built with
  `terminal_env::command`/`tokio_command` — never a bare `Command::new`.
  The user's policy is persisted in `env-policy.json` and loaded at the start
  of `setup`, so restored panes use it before the renderer's push.
- **Admin policy (`policy.rs`, `docs/admin-policy.md`).** Read once at start
  from `HKLM\Software\Policies\SwarmtermGN` then HKCU (HKLM wins per value)
  into the immutable `AppState.admin_policy`. Enforce every new lock in Rust at
  the point of action (`admin_policy.check(Lock::…)`), never UI-only; the
  renderer (`policy-store`, `policy_get`) only greys out. Env and agent policy
  snapshots apply it on read, so `env_policy_set`/`agent_policy_set` pushes
  cannot loosen a lock; `DisableMcp` goes through `mcp::toggle` (`POLICY_OFF`)
  so every MCP writer removes our entries. New values: `FLAGS` in
  `policy.rs`, `lib/policy.ts`, the ADMX/ADML in `docs/admin/`.
- **Corp edition (`corp` feature, `docs/editions.md`).** `policy::EDITION` /
  `Edition::locks` are the compiled-in locks that `load` combines with the
  registry (can add, never lift). The buzzkey install/check path and the model
  download are `#[cfg(not(feature = "corp"))]`; the commands stay registered
  with corp stubs so `generate_handler!` is one list. The renderer hides those
  sections via `lib/edition.ts` (`VITE_SWARMTERM_EDITION` from `--mode corp`,
  OR the backend's `policy_get().edition`). A new lock that belongs in Corp
  goes into `Edition::locks` and `docs/editions.md`; new download/install code
  gets the same cfg and, if it has an endpoint, the release workflow's corp
  string check.
- **`profiling` Cargo feature (dev only).** `prof.rs` spans/counters/lock
  timers compile to the plain operation without it, so normal and A/B builds
  are unchanged; never enable it in a release. Use it via
  `scripts/perf/flood.ps1 -Profile` and `docs/perf-profiling.md`.
- **UI thread (SWA-85).** Synchronous `#[tauri::command]`s and synchronous
  `register_uri_scheme_protocol` handlers run on the UI thread, so a slow one
  freezes the window (Windows "not responding"). New commands are `async`
  (blocking work in `spawn_blocking`) unless provably short; the sync ones
  live on a reasoned allowlist in `tests/ui_thread_commands.rs`, which also
  rejects any sync scheme handler (`swarmterm-media` is async; wry still
  copies the response body on the UI thread). `ui_watchdog.rs` pings the UI
  thread and logs stalls >= 2 s to `<local data>\diagnostics\ui-stalls.log`
  (time + duration, no content); the opt-in dump (`diagnostics.rs`, locked by
  `DisableHangDumps`/Corp) runs `swarmterm --dump-ui <pid> <file>` as a
  SEPARATE process: dumping in-process would suspend threads and deadlock on a
  heap/loader lock held by the stuck UI thread. It only dumps a same-exe pid,
  and the CLI itself re-checks `DisableHangDumps`/Corp and the saved opt-in
  (`diagnostics.json` under the identifier `build.rs` compiles in as
  `SWARMTERM_APP_IDENTIFIER`) before creating any file.
- **App shortcut gate contract.** Window-level app shortcuts matched by
  `matchAppShortcut` must go through TWO places: `App.tsx`'s keydown handler
  (dispatch) AND `terminal-registry.ts::attachCustomKeyEventHandler` (gate that
  suppresses the combo toward the pty, since xterm ignores `preventDefault` and
  would otherwise write a control byte like `^F`/`^B` into the shell on non-mac).
  Omit either and the shortcut either doesn't work or leaks bytes to the shell.

## Windows task runner

- Use the project's required build wrapper where one exists. Never nest
  queues. Otherwise the [bundled runner](docs/task-runner.md) is available
  through `SWARMTERM_TASK_RUNNER` in new Windows panes. Keep the queue ID
  intact. Report permission failures and respect denials.
- `src-tauri/task-runner/` owns scheduling, job containment and queue
  formats. The app and console runner must use the same edition identifier.
  Ship `swarmterm-task.exe` next to `swarmterm.exe` and `swarmterm-host.exe`.
  `task_install.rs` stages verified copies for panes that outlive an update.
  Use an absolute disposable `SWARMTERM_TASK_TEST_DIR` with debug builds
  for isolated testing. See [the native checks](remote/native/README.md#tasks-smoke-test-on-windows-x64).
- Keep [guidance](docs/task-guidance.md) scoped to the enabled profile
  and live pane generation. `task_api.rs` handles separate single-use
  desktop approvals for `tasks.execute` outside the CLI sandbox. Preserve
  the policy checks, filtered environment and distinction between shell
  permissions and desktop approval.
- Preserve anonymous `tasks.get` for older phones. Gate `tasks.control` by
  the paired device permissions in `src/remote/task-access.ts`. Never expose
  native identifiers or file access. Reveal enrolled commands and captured
  output separately. Require a reviewed, current native revision for changes.
  MCP execution approvals stay on the desktop. See [Remote Tasks](remote/README.md#remote-tasks).

## Dev workflow

New features follow a spec-first flow: brainstorm a short design doc, turn it
into an implementation plan, then build it with TDD (`lib/` tests first).
Outside contributions follow `CONTRIBUTING.md` — design discussion in an issue
first for anything non-trivial.

## Docs map

- `README.md` — short GitHub-style overview (English): pitch, badges, a
  features list covering all features in one line each, install, quick start,
  security and privacy, build, origin, licence (user decision 2026-10-29). No
  feature walkthrough (that's the user guide) and no architecture or folder
  tree — that lives here. `docs/images/README.md` has the shot list.
- `PRIVACY.md`, `TERMS.md`, `SECURITY.md` — the project's privacy policy, terms
  of use and vulnerability policy (no website; these are authoritative).
- `docs/security-model.md` — threat model and security controls.
- `docs/decisions.md` — dated user/maintainer decisions; add new ones there.
- `docs/user-guide.md` — the detailed end-user guide: feature walkthrough,
  shortcuts, troubleshooting, known limits.
- `CONTRIBUTING.md` — how to build, test, and submit changes; the CI contract.
- `docs/manual-smoke-tests.md` — release smoke checklist.
- `docs/release-process.md` — the Windows release workflow: version bump,
  annotated tag, checks, installer, checksums and GitHub publication.
  Start here when releasing.
- `docs/release-macos.md` — retained upstream signing reference; GN does not
  support or publish macOS releases.
- `docs/release-windows.md` — the Windows NSIS build: one-time machine setup,
  `npm run release:win`, and the SmartScreen (unsigned build) story.
- `docs/war-room-demo.md` — scripted War Room demo (Claude Code × Codex).
- `docs/remote-upgrade.md` — unattended upgrade of a PC reached only through
  remote (`scripts/remote-upgrade/`, with scenario tests). Lists the app
  behaviour it relies on: changing any of it updates the script and the page.

## Swarmterm GN release checks

Before pushing Swarmterm GN dev, follow docs/release-process.md. Install the shared pre-push gate, run node scripts/local-ci.mjs check dev, and fix failures. Never bypass it. Wait for successful GitHub CI on each exact remote tip before promoting dev to main and main to an annotated version tag.
