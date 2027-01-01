# Privacy policy

Swarmterm GN, version 1.26.0 and later. Last updated 2026-12-30.

Swarmterm GN is a desktop application you install and run on your own
Windows computer. You can use the desktop locally without signing in to Rudelbruder.
Remote control is optional and requires a Rudelbruder account.

## Summary

- The app sends no analytics or crash reports and does not update itself.
- When you enable remote control, Swarmterm connects to the gateway on each
  launch, even in the tray. Your Windows account protects the enrollment token
  and phone secret with DPAPI in `remote-control.bin` under local application data.
- If you set up [Remote before sign-in](docs/remote-before-login.md), a Windows
  service makes the same connection after every restart, before anyone signs in,
  and reopens eligible agent sessions from pinned workspaces. It is off until you run its set-up script.
- The gateway associates the OIDC issuer and subject with a random device ID,
  a token hash and last disconnect time. The registration remains until you
  revoke the PC on the website. Turning off access locally removes the desktop
  credentials. The phone retains its non-exportable pairing key in IndexedDB
  until you forget the phone or clear site data. Pairing links contain a secret.
- If you turn on notifications on the phone, the gateway stores the push address
  and subscription encryption information, PC ID, owner, kind, event filters,
  usage thresholds, opaque profile exclusions and time. For delivery, the
  gateway can see request categories and, when an account subscription is
  active, account event types, an opaque per-pairing account reference and
  usage percentages at threshold crossings. It can correlate these events.
  It sees hashes of push endpoints to suppress alerts on the visible browser.
  The gateway sees a random token for each question or admin request and
  an optional random chat reference. It encrypts them and the PC ID for the
  browser. Google, Mozilla, Apple or Microsoft see delivery timing, the gateway
  address and a topic linking repeat deliveries of one request. Older versions
  can use a topic shared across a chat. To dismiss answered alerts, the paired
  browser checks tokens with the PC over its encrypted connection. The PC
  remembers up to 1,024 finished requests by token and kind in memory.
  Names and question text are excluded. If you opt in, your phone stores
  workspace, chat or account names locally for notifications, including on the lock
  screen. Turn off that option to remove the saved names. The gateway deletes the
  address when you turn notifications off, sign out in that browser, revoke the phone
  or PC, or the vendor reports it as gone. Revoking the phone in a desktop version
  without notifications does not delete it, revoking the PC does.
- If you install SwarmTerm Remote on the phone, your browser may have its vendor
  build the app. Google or Samsung can then learn that this site was installed.
  The app stores nothing beyond what the page stores in a browser. On Android removing it can
  leave the pairing key and the sign-in in the browser. Choose **Unpair browser** and
  **Sign out** first.
- The paired browser can receive workspace and pane names, conversation history,
  session titles derived from CLI metadata or prompts, tool activity,
  subagent names and live screen text, including sensitive agent output.
  For live questions the browser can show the current options and send your
  selected answers back to the PC. These controls use the existing paired
  connection. The CLI may record your answers in its conversation history.
  Tool activity includes a short command, file name or error per call.
  Opening an entry sends that call's recorded input and result.
  On request the PC also sends earlier lines retained in the terminal.
  The tab keeps loaded history, terminal pages, drafts, waiting messages
  and up to 100 recent outgoing messages with delivery checks in memory.
  Browser history stores opaque visit IDs. The tab keeps the corresponding
  views in memory, including up to four recently viewed chats for restoring
  reading positions. Reloading clears those mappings.
  The paired browser can see usage percentages, reset times, sample ages
  and pending account switches. It also sees account pools: their names, the
  order of account names, settings and whether each account is available. A confirmed switch can copy a conversation
  between local agent profiles.
  For open Codex and Claude Code chats the phone also receives linked agent
  titles, roles, model settings, timing and status when available. Opening
  a child conversation requests its recorded messages from the PC.
  Account display names and gallery filenames can identify people or projects.
  The phone receives these labels, media types, display times and available
  sizes before you open a preview. For visible chat links and gallery items
  the PC sends small image previews automatically. An older PC sends complete
  images of up to 512 KiB instead. Other originals transfer when you open them.
  Screenshots and videos may contain personal data.
  Copying code puts it on the phone's clipboard. Chat does not fetch external
  Markdown images. Following a link connects your browser to that site.
  The gateway relays encrypted application frames without saving transcripts.
  It can observe connection timing, sizes and IP addresses. The web server
  supplies the browser code and must be trusted.
- Opening **Tasks** on a paired phone requests PC-wide CPU and physical memory
  use, queue capacity, allocated logical CPUs and running and waiting counts.
  For up to 100 tasks it shows a label scoped to that connection, kind,
  urgency, state, elapsed time, logical CPU count, private memory and sample
  age when available. This default read-only view omits process IDs, paths, commands,
  history and approvals. Screens and chat history can still reveal them.
  Separate desktop permissions can enable titles, chat links, captured
  output, exact commands, scheduling and stopping tasks. See
  [task data and command visibility](#task-data-and-command-visibility).
- Typing a project reference sends the search term to the paired PC before
  you send the message. The phone receives matching relative paths. The
  search itself returns names and folder indicators. It reads local ignore
  rules to filter suggestions.
- The browser can read clipboard images when you choose **Paste screenshot**
  or receive a file you paste into the message field. Selected files stay
  with the draft in this tab until you send. Sending transfers filenames
  and bytes, including any embedded metadata, over the encrypted connection.
  The PC adds temporary paths to the prompt. Agents can read, copy or
  transmit the contents, and their transcripts can retain paths or data
  after the temporary files are gone. Failed sends can also leave temporary
  copies. Crashes or files in use can prevent cleanup.

## Data stored on your computer

All files below belong to your Windows user account. The application
identifier is `com.apooooh.swarmterm.gn`; the Corp edition
([editions](docs/editions.md)) uses `com.apooooh.swarmterm.gn.corp` with the
same layout under that folder name.

| Data | Location | Source |
|---|---|---|
| Settings, saved workspace layouts, recent folders, prompt library, routines, shortcuts, appearance | WebView2 local storage under `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\` | `src/lib/saved-workspaces.ts`, `src/store/routine-store.ts`, `src/store/prompt-library-store.ts` and other `localStorage` users in `src/lib/` |
| Local task queue, events, memory estimates, CPU settings and optional legacy queue binding | `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\tasks\` and the selected queue folder when sharing | `src-tauri/task-runner/src/queue.rs`, `owner.rs`, `records.rs`, `legacy/mod.rs` |
| Verified copies of the task runner for existing and new panes | `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\task-binaries\<digest>\swarmterm-task.exe` | `src-tauri/src/task_install.rs` |
| Account profiles (name, agent, config folder path; no credentials) | `%APPDATA%\com.apooooh.swarmterm.gn\agent-accounts.json` | `src-tauri/src/accounts.rs` |
| Names you give each agent's Default account (names only) | `%APPDATA%\com.apooooh.swarmterm.gn\default-account-names.json` | `src-tauri/src/accounts.rs` |
| Account usage windows, sample times and sources, local profile and login fingerprints when available | WebView2 local storage | `src/lib/account-usage.ts` |
| Account block expiry and local fingerprints of the profile folder and login when available | `%APPDATA%\com.apooooh.swarmterm.gn\account-pools.bindings.json` | `src-tauri/src/account_pools.rs` |
| Imported byte count for a copied Codex session, so only later events affect usage | Beside the destination rollout in a `.swarmterm-import` file | `src-tauri/src/account_status.rs` |
| Account pools (SWA-112): pool name, ordered profile ids, threshold, and per-account "blocked until" times; no credentials or usage content | `%APPDATA%\com.apooooh.swarmterm.gn\account-pools.json` | `src-tauri/src/account_pools.rs` |
| Account pool reset waits (SWA-115, `swarmterm.poolWaits`): per waiting pane the saved workspace, stable pane owner, agent session id, pool and profile ids, previous process identifier, local profile and login fingerprints when available, the start and end times of the wait, when work resumed independently, and the handoff folder path if one was written; removed before an automatic paste attempt, with suppression records retained to prevent repeated notifications, dropped after 8 days; no prompts or output | WebView2 local storage under `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\` | `src/lib/pool-wait-storage.ts` |
| Terminal host and voice settings, Swarmterm MCP opt-outs | `%APPDATA%\com.apooooh.swarmterm.gn\terminal-host.json`, `voice-settings.json`, `swarmterm-mcp-disabled.json` | `src-tauri/src/host_client/mod.rs`, `src-tauri/src/voice/mod.rs`, `src-tauri/src/lib.rs` |
| Setup assistant state (`setup-state.json`: whether the assistant is pending, done or skipped — no other content) | `%APPDATA%\com.apooooh.swarmterm.gn\setup-state.json` | `src-tauri/src/first_run.rs` |
| Local deletion history (copies of files you delete in the file explorer) | `%APPDATA%\com.apooooh.swarmterm.gn\local-history\` | `src-tauri/src/lib.rs`, `src-tauri/src/files/history.rs` |
| Account pool handoff files (SWA-113): notes an agent writes about its unfinished tasks before its session moves to another account, one folder per Claude session id; Swarmterm only creates the folder and removes it 14 days after its newest file | `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\handoffs\<session id>\` | `src-tauri/src/pool_wrapup.rs` |
| Speech recognition models you download | `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\models\` | `src-tauri/src/voice/speech/mod.rs` |
| Terminal host endpoint (`host-endpoint.json`: pipe name, token) and the copy of `swarmterm-host.exe` it runs from, one folder per build, when the terminal host is on | `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\`, `host\<version>-<hash>\` | `src-tauri/src/host_client/launch.rs` |
| UI stall log (`ui-stalls.log`, rotated to `ui-stalls.old.log` above 64 KB): one line per stall of the window of 2 s or more, with a Unix time in milliseconds and the duration, no content. Always on | `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\diagnostics\` | `src-tauri/src/ui_watchdog.rs` |
| Remote connection log (`remote-connection.log`, rotated to `remote-connection.old.log` above 256 KB), only while remote control is enabled: when and why the connection closed, and which kind of request was slow, with durations. No messages, titles, paths, addresses or tokens | `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\diagnostics\` | `src/remote/log.ts`, `src-tauri/src/diagnostics.rs` |
| Optional hang dumps (`ui-stall-1.dmp` to `ui-stall-3.dmp`, oldest replaced), written only after you turn on Settings → Terminal → Diagnostics → **Write a dump when the window stops responding** (off by default); the switch is saved in `diagnostics.json` | dumps in `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\diagnostics\`, switch in `%APPDATA%\com.apooooh.swarmterm.gn\diagnostics.json` | `src-tauri/src/dump_ui.rs`, `src-tauri/src/diagnostics.rs` |
| Refused phone input (`remote-input.log`, rotated to `remote-input.old.log` above 256 KB): one line per message, file or key from Remote that the PC did not send, with time, reason code, agent, first 8 characters of the random pane ID, pane state, column count, window visibility, other flags and the length of the text, never the text. Only with Remote in use | `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\diagnostics\` | `src/remote/input-log.ts`, `src-tauri/src/diagnostics.rs` |
| Voice endpoint description (pipe name, per-launch token, process id) | `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\` | `src-tauri/src/voice/pipe.rs` |
| Remote before sign-in, only after you run its set-up script: a copy of the pairing and the sessions to reopen (`remote-boot.bin`: device token and phone secrets, session ids, folders, agent and account folder, encrypted for this PC and readable by you and Windows only), the program paths (`remote-boot.json`), the last state and check (`remote-boot.status`, `remote-boot.check`) and lock and marker files (`remote-boot.*`, `boot-*`). The service keeps your account's SID, the path of the app and a log of its starts. No output, prompts or passwords. The set-up script's Disable mode deletes them (not the empty `boot-*.lock` files) | `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\`, `%ProgramFiles%\Swarmterm GN Boot\` | `src-tauri/src/remote_boot.rs`, `scripts/remote-boot/RemoteBoot.ps1` |
| Admin requests, only after you add a server or turn them on: name, user, host, port, host key fingerprint and the path of `plink.exe` (`admin-servers.bin`, encrypted with DPAPI). Never a password. On the server, the broker appends the time and text of each root command to `~/.sudo-session/audit.log` of the login user | `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\` | `src-tauri/src/admin/config.rs`, `src-tauri/src/admin/broker.py` |
| Remote attachments (cleanup attempted after one hour or desktop exit) | `%TEMP%\swarmterm-phone-<random>\attachment.<extension>` | `src-tauri/src/remote_files.rs` |
| Pasted clipboard images, annotated image copies, clipboard media | `%TEMP%\swarmterm-paste\`, `%TEMP%\swarmterm-marked\`, `%TEMP%\swarmterm-clipboard\` | `src-tauri/src/paste_image.rs`, `src-tauri/src/marked_media.rs`, `src-tauri/src/clipboard_media.rs` |

For upgrades, Swarmterm keeps the IDs of open saved workspaces in sidebar
order and the active workspace ID locally, even when automatic session
restore is off. This lets the upgrade script verify that running panes reconnect.

Saved workspaces store structure only (folders, pane layout, agent choice,
session ids). By default, Swarmterm also records the open workspace IDs in
sidebar order, the active workspace and the focused pane position in each
workspace in WebView2 local storage. Turning off **Restore previous session
on startup** clears this list. The saved layouts exclude terminal output, prompts, startup
commands and unsaved editor buffers. The account switch log (`pool-rotation.log`)
records automatic and manual switches, including the outcome of Claude Code
copy prompts. It stores a short pane identifier, event and reason codes,
timings, flags and counts. It omits dialog text and account names.
Apart from these logs, release builds write no log files of their own (a debug-only developer log
exists behind the `SWARMTERM_DEV_LOG` variable, `src-tauri/src/devlog.rs`).

A hang dump is a minidump of Swarmterm (thread list and stacks, no full heap). It can contain
terminal text and session tokens that happened to be in stack memory, so treat it like a
terminal log. It stays on your computer and is never sent anywhere; Swarmterm does not upload
it. To stop writing dumps, turn the switch off; to remove them, delete the `*.dmp` files in the
`diagnostics` folder (Settings → Terminal → Diagnostics opens it). An administrator can turn
dumps off for everyone with the policy value `DisableHangDumps`; the Corp edition has them
locked off.

The application reads, but does not copy or send, the agent CLIs' own files:
session lists for resuming conversations and, for the Accounts panel, login
state and plan from the CLI credential files. Tokens are parsed in memory and
never shown or stored (`src-tauri/src/account_status.rs`).

When you switch a pane to another subscription, the conversation is copied to
that subscription's profile folder on your computer. If the new account belongs
to another organization, Claude Code asks whether to share the conversation,
including the files it read, with that account, whose organization's admins may
be able to read it. Swarmterm confirms that question for a switch you made,
unless **Settings > Terminal > Subscription switch** is set to **Let Claude Code
ask**. Swarmterm itself sends nothing; Claude Code does the sharing.

To connect agents to the app, Swarmterm GN adds its own entries to the agent
CLIs' configuration in your user profile: the Swarmterm MCP server, the status
line and lifecycle hooks (for example `~/.claude.json`,
`~/.claude/settings.json`, `~/.codex/config.toml`, `~/.codex/hooks.json`).
Settings → MCP switches the MCP entry off per agent and profile.

Claude Code panes (version 2.1.350 or newer) also load a small Swarmterm mod
from `claude-mod\` in the local app data folder, through the pane's
`CLAUDE_CODE_PLUGIN_DIRS` variable; nothing is written to your Claude
settings for it. It sends only the session's 5-hour and weekly usage
percentages and reset times to Swarmterm over the local loopback connection
the status line uses. Not loaded in the Corp edition, with
`DisableAccountPool` or with `DisableMcp`.

After an app restart Swarmterm reads Claude Code's own live record
(`sessions/<pid>.json` in the profile folder) of a pane that kept running, to
learn which conversation it has open. It uses the session id only, and the
process id and start time to check it. Nothing from it is sent anywhere.

The status line template, colour scheme and vibrance are kept in
`statusline.json` in the app data folder. For Codex, Swarmterm remembers which
`[tui] status_line` values it wrote and what was there before, per Codex
profile folder, in `codex-statusline-ownership.json` (profile paths and those
settings only), so it can leave your own changes alone and restore them. With
the Detailed template the status line command reads the session transcript
to count tokens and keeps running totals (numbers only, no text) in a small
file in the temp folder (`swarmterm-statusline-<session>.json`).

If you set a team package source, it is stored in `team-package.json` in the
app data folder (the URL or folder only), and a Git source is checked out to
`team-package\` in the local app data folder. The package's install script
then writes to your agent CLIs' configuration as the package decides; its own
uninstall removes that.

Uninstalling the app can leave these files behind. Before deleting app data,
close all panes and ensure that all tasks, including shared jobs, have stopped.

## Task data and command visibility

The [task runner](docs/task-runner.md) uses local files. It does not need
a network service. Programs you run can make their own connections.

- `heavy-pool.json` holds live work. Queue and history records can include
  task and process IDs, process creation times, working folders, job types,
  timing, CPU assignments, priority, memory figures and outcomes. Lock and
  control files also support coordination. Damaged queue data can remain in
  files named `heavy-pool.invalid-…` after recovery.
- `heavy-history.log` rotates at about 5 MiB and retains one previous file,
  `heavy-history.1.log`. `heavy-mem.json` saves peak measurements by job
  type and folder. `policy.json` holds local settings.
- **Store command previews in queue events** is off by default. Turning it on can
  save up to 80 characters from shell jobs in the queue and 100 in history.
  Turning it off leaves previous records in place. Swarmterm omits these
  previews for commands submitted through `tasks.execute`.
- Enabling legacy sharing saves `workspace-v1.json` with the selected script
  and directory paths, script digest, folder identity and ownership, CPU
  layout and confirmation. The runner reads and writes the selected queue
  folder. Legacy writers can save complete commands there even with previews
  off. Keep that folder private. Disabling sharing leaves its files in place.

An [agent request](docs/task-guidance.md) through `tasks.execute` sends the
full command to Swarmterm's local MCP server. The desktop holds the pending
command in memory for review. Approval expires after two minutes. On approval
the app passes the job to the verified runner through its standard input.
The command runs under your Windows account outside the agent's sandbox.
The app keeps request fingerprints, request and task IDs, owner information
including paths, status and available exit codes in memory for the app session.
The task tool does not return the command's output.

An explicit title may appear in the local queue even with previews off.
With chat linking enabled, the desktop can check process ancestry, the
terminal generation, MCP registration and matching tool results in the
selected account's agent transcripts. A shell ticket and random receipt
can appear on stderr and in the transcript. A missing match can leave
an agent unidentified.

Each new CLI and MCP task captures its command and recent console output automatically.
The runner uses owner-only Windows session memory, 1 MiB per live task plus an extra 96 KiB and eight bytes for long commands.
Paired phones can view these in Task details by default. You can restrict
command and log access separately. The desktop can retain up to 32 selected
buffers for about 15 minutes after the last retention request.
See the [runner options](docs/task-runner.md#name-a-task-and-share-output).
When a task ends, the runner saves its verbatim command, recent output, title,
exit result, CPU time, peak job memory and timing in the local app data
tasks/archive folder. Files use the Windows profile's permissions. History
expires after seven days by default. A paired device with scheduling and
stopping permissions can change retention in Tasks → History. Shortening
retention deletes expired entries. Cleanup runs hourly while the app runs,
on completion and when listing history. A requested local log
contains the original bytes and remains until you delete it.

**Commands are stored and shown in full. Output masking can miss secrets.** Shared output and commands can disclose paths,
personal data and credentials. Review the task and the paired device
before allowing access. Scheduling permissions do not authorize an MCP request.

Keep secrets out of commands. Command lines and output can appear in Windows
process information, terminal history, redirected files, agent transcripts
and provider requests. Other panes with access to the terminal or a paired
phone can also see them. This applies even when local previews are off.

Task logs, learned peaks and staged executables can remain after an update
or uninstall. See [removing retained task data](docs/task-runner.md#remove-retained-task-data).
The compiler cache is managed separately by sccache.

## Network connections made by the application

The table lists connections the application opens. See the remote control disclosure above for account and device data.

| Connection | When | Default |
|---|---|---|
| Outbound WSS to swarmterm.rudelbruder.de and browser SSO through auth.rudelbruder.de | When remote control is enabled. With [Remote before sign-in](docs/remote-before-login.md) also after a restart, before sign-in | Off |
| SSH through your installed `plink.exe` to a server you added. The sudo password you type on the phone passes the gateway only inside the end-to-end encrypted channel. It is not stored on the phone, the gateway or the PC. | When you read a host key in Settings, and when you answer an agent's admin request | Off (`src-tauri/src/admin/`) |
| From the gateway to `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.push.apple.com` or `*.notify.windows.com`, whichever your phone's browser uses. A push message can carry an encrypted PC ID, random wait token, event category, usage percentage, opaque account ID and chat reference (`remote/gateway/push.mjs`) | For subscribed input, administrator or account events while away, or when you tap Send test | Off until you turn on notifications in that browser |
| The installed `claude` or `codex` CLI, started without a prompt to list its commands, skills and models. The CLI may contact its own provider with the pane's account. The paired phone receives names and descriptions, no account data. | When you open the slash command list or the model picker on a paired phone | Off until remote control is enabled (`src-tauri/src/remote_commands.rs`) |
| Local MCP server on `127.0.0.1` (random port). Panes and their agents connect to it with a per-pane token. It is not reachable from other computers. | While the app runs unless an administrator sets `DisableMcp` | On by default (`src-tauri/src/mcp/mod.rs`) |
| Status line and hook commands call the same local server on `127.0.0.1`. The Claude hook sends lifecycle names and ids, a length + hash of each prompt and of the last reply, and, after a tool call, the agent's working folder plus the path of an image or video it read or wrote, and, when Claude opens a choice dialog, how many options each question has and whether it is multi-select (never file content, commands, prompt text or question and option texts). The app keeps the folder in memory only. | When an agent CLI runs them | On (`src-tauri/src/statusline/probe.rs`, `src-tauri/src/hook/post.rs`, `src-tauri/src/hook/mod.rs`) |
| data-shield's prompt guard, if you use it, sends the masked version of a prompt it blocked to the same local server (`POST /resubmit`); Swarmterm types it back into that pane. The text stays in memory, is not logged or stored, and never leaves the computer. To tie the two together, Swarmterm's own hook reports the length and SHA-256 of each Claude prompt (never its content) and the guard reports the same for the blocked one; these fingerprints are kept only in memory, for at most 10 seconds, are dropped once compared, and are never logged or passed on. | When the guard blocks a Claude Code prompt | On; Settings → Terminal → Agent safety (`src-tauri/src/mcp/server.rs`, `src/lib/prompt-resubmit.ts`) |
| `api.github.com`, `github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`: lists and downloads releases of the buzzkey voice companion (`apoOooh/buzzkey`) | When you click Check or Install in Settings → Voice; and, only if buzzkey is installed and connected, one release check 20 seconds after start and then every 24 hours | Install: off until you click. Update check: only with buzzkey connected. Automatic install: off (`src-tauri/src/voice/companion/`, `src/lib/buzzkey-update.ts`) |
| `api.anthropic.com/api/oauth/usage`: reads the 5-hour and weekly usage of each Claude Code profile in an account pool, with that profile's own login token (the endpoint Claude Code itself uses). The token is only read for the request: never refreshed, stored, logged or shown. Only the percentages and reset times are kept. | Only while you have an account pool, and only for pooled profiles with no Claude Code pane open, or whose open panes have not reported usage for 10 minutes (an older Claude Code, or an idle pane with nothing new to report; an open pane otherwise reports its own usage locally, see above): every 5 minutes per profile, less often after failed checks | Off until you create a pool; never in the Corp edition or with `DisableAccountPool` (`src-tauri/src/account_status.rs`, `src/lib/pool-usage-poll.ts`) |
| `huggingface.co` (`ggerganov/whisper.cpp`) and the Hugging Face download hosts it redirects to (for example `cdn-lfs.hf.co`, `*.xethub.hf.co`): downloads a speech recognition model | When you click to download a model in Settings → Voice | Off (`src-tauri/src/voice/speech/model.rs`) |
| The Git server of the team package source you enter (`https` only), via git and your system's credential helper | When you click Check, Install, Update or Remove in Settings → Terminal → Team package | Off until you set a source (`src-tauri/src/team_package/`) |
| Web preview: loads the address you or an agent in your pane open; text that is not an address becomes a Google search (`www.google.com`) | When a preview is opened | Off until opened (`src-tauri/src/preview.rs`, `src/lib/web-url.ts`) |
| Images linked from Markdown files you preview (`https:` only), and anything an HTML file you preview loads inside its sandboxed frame | When you open such a preview | Follows the files you open |
| Links you click (documentation, file links) open in your default browser | On click | Off |

Downloads of buzzkey are checked against a signature and SHA-256 hashes before
installation; see [docs/security-model.md](docs/security-model.md).

The application does not contact the project, upstream projects or any
analytics, advertising or update service.

## Agent CLIs and other programs

Swarmterm GN starts programs you choose in its terminal panes, such as
Claude Code, Codex, OpenCode or your own shell commands. Those programs make
their own network connections, for example to Anthropic or OpenAI, under their
providers' terms and privacy policies. The same applies to MCP servers you add
through the MCP catalogue, the Microsoft WebView2 runtime that renders the
interface, and Windows itself. Swarmterm GN does not control these
connections.

Panes and the other programs Swarmterm GN starts (git, editors, probes) do
not inherit secret-looking environment variables (tokens, keys, passwords,
URLs with credentials) from the application by default. See Settings →
Terminal → Environment. The setting itself (mode and allow-listed names, never
values) is stored locally in `env-policy.json` in the app data folder. Files
opened in their default application and links opened in your default browser
are handed to the Windows shell, which cannot pass a filtered environment; the
program it starts may receive Swarmterm GN's full environment.

## Changes and contact

Changes to this policy are recorded in this file's Git history and noted in
the release notes. Questions: open an issue at
<https://github.com/apoOooh/swarmterm-gn/issues>. Security reports: see
[SECURITY.md](SECURITY.md).
