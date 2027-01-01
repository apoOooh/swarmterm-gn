# Security model

Last updated: 2026-10-29 (version 1.26.0). For reporting vulnerabilities see
[SECURITY.md](../SECURITY.md); for data and network use see
[PRIVACY.md](../PRIVACY.md).

## What Swarmterm GN protects, and what it does not

Swarmterm GN is a terminal application. Everything it starts runs as the
signed-in Windows user with that user's rights. It is not a sandbox: an agent
or command in a pane can do whatever the user could do in any other terminal.

The application's own job is to:

- not add ways in from outside (no listening ports beyond loopback, no
  self-update, no telemetry);
- keep its control surfaces (MCP server, voice pipe) limited to the panes and
  programs that are meant to use them;
- avoid handing more to panes than they need (environment filtering);
- keep agents' work separable and reviewable (worktrees);
- keep the machine usable under load (job objects and priority).

Threats considered: other local users and other processes of the same user
reaching the app's control surfaces; web pages (including the web preview)
reaching the loopback server; a compromised download of the companion; a pane
leaking secrets from the app's environment; a release pipeline that ships
unexpected code or dependencies. Not considered: a malicious agent CLI or a
user who chooses to run untrusted code; an attacker who already controls the
user account.

## Controls

### No self-update, no telemetry

The application contains no updater and makes no update checks for itself;
new versions are installed by the user or by IT software distribution from
signed-checksum release assets. It sends no telemetry; the release workflow
fails if the built executable contains an analytics endpoint
(`.github/workflows/release.yml`).

### Process containment and priority

Each pane's process tree runs in a kill-on-close Windows Job Object, so
closing a pane, a workspace or the app ends everything started in it
(`src-tauri/host/src/job.rs`, `src-tauri/src/pty.rs`). Settings → Terminal can
limit the priority class from process birth and add a CPU cap
([ADR 0005](adr/0005-job-object-priority.md)). The optional terminal host
(`swarmterm-host.exe`, [ADR 0001](adr/0001-terminal-host-process.md)) spawns
only what the app sends it, with the environment cleared first.
It never runs from the install directory: before every start the app checks
the SHA-256 of a per-build copy under `%LOCALAPPDATA%\<app id>\host\`
against the installed binary and copies it again if they differ
(`src-tauri/src/host_client/launch.rs`). That folder is writable by the user,
like the rest of the profile; the check catches a damaged or swapped copy,
not a same-user attacker racing the start.

### Task runner

Both Windows editions ship [`swarmterm-task.exe`](task-runner.md).
New panes receive a hash-checked copy under
`%LOCALAPPDATA%\<app id>\task-binaries\<digest>\` and an expected queue
identity. A surviving terminal host can keep using its staged version.
A mismatched queue or inaccessible state directory can prevent submission.
The check protects against accidentally using another queue. Processes
running as the same Windows user can already run commands and modify local
user data. The queue is a scheduling aid, with no privilege separation.

The runner launches the system `cmd.exe` under a Windows Job Object.
A timeout or abort stops the job tree. Work handed off to an external
service can outlive it. CPU assignments and priority limit contention.
Memory figures are estimates and observations, with no memory limit.
Owners hold separate core claims during execution and cleanup so losing
a queue record does not immediately free a running job's cores.
Queue controls match live identities and expected states. A waiter that
has just started needs a new abort decision. Never delete live queue data.

The default queue is private to the Windows user and edition. Legacy
sharing requires explicit confirmation of the supported script digest,
folder identity and CPU mapping. Swarmterm does not run that script.
Other writers in the shared folder must be trusted. They can record
complete commands. See [retention and previews](../PRIVACY.md#task-data-and-command-visibility).

### Local MCP server

The MCP server binds only `127.0.0.1` on a random port
(`src-tauri/src/mcp/mod.rs`). Each pane gets its own bearer token in its environment
(`SWARMTERM_SESSION`): a random secret (two v4 UUIDs, about 244 random bits) minted for every spawn and
rotated on respawn, separate from the pane id that War Room peers can see
(`src-tauri/src/mcp/session_tokens.rs`). A request without an
`Authorization: Bearer` header carrying the token of a live pane is refused,
and the token stops working when the pane ends (`src-tauri/src/mcp/server.rs`).
On `/mcp` this holds for every request, including `initialize` and
`tools/list` (401 before the MCP layer sees the body; SWA-86,
`src-tauri/src/mcp/gate.rs`). Loopback is reachable from web pages too, so
every route also requires exactly one `Host` header naming `127.0.0.1`,
`localhost` or `[::1]` with the server's port (403 otherwise — a page using DNS
rebinding sends its own host name), and `/mcp` and `/resubmit` refuse requests
carrying `Origin` or Fetch Metadata headers (403).
The same bearer check guards `/hook` and `/status`, so one pane cannot act as another.
`/hook` takes a closed body (`HookBody`, unknown fields refused): a signal,
session and turn ids, and (2026-11-11) one absolute image/video path a Claude
`Read`/`Write` touched plus the agent's absolute cwd, both at most 1024
characters, UNC refused. The path is only checked (existing regular media
file) and shown as a gallery name; like printed paths it is never
allow-listed for serving until the user opens it. The cwd lives in memory on
the pane's entry and only widens where relative printed names are looked up.
A nested agent session started inside the pane carries the same bearer, so its
media path and cwd count for that pane too (decision 2026-11-11).
SWA-107: on a `PermissionRequest` the body may also carry `choice` — for an
AskUserQuestion dialog only the option count (1–9) and `multiSelect` per
question, never question or option texts; for any other permission request
an empty list. It decides whether dictation may go into the dialog's
free-text row (renderer, `lib/choice-freetext.ts`) and fails closed: an
unknown or invalid shape ends the recorded dialog, the screen veto for
permission phrasing always applies, and unknown keys inside a choice entry
are ignored rather than refused, so a newer hook cannot cost the pane its
blocked signal.
Account pool (SWA-111..116): a `StopFailure` body may carry `limit` — only
the window enum (`five-hour` / `weekly`) and the reset numbers of the printed
hint (hour, minute, optionally month and day), never the error text; it is
emitted as `agent:limit` only for the pane's own matched Claude Code session.
A main-session `PostToolUse` body may carry `tool_session` (agent id, session id and
spawn id only). With an armed wrap-up notice for exactly that session
and generation, `/hook` answers `{"wrapUp":{"dir"}}`: the second stdout
channel of the CLI next to SWA-58's `{"voice":true}`. The CLI prints the
fixed English notice as `additionalContext` with only the dir filled in, and
only after `valid_wrap_up_dir` accepts it (`X:\` drive form, no UNC or
`\\?\`/device prefix, no forward slash, no `..`, no double quote, backtick,
control or Unicode format character, ending in `\handoffs\<this session>`);
`pool_wrapup_arm` runs the same check on the dir it built and refuses to arm
otherwise. The handoffs folder is built by Rust
(`<local data>\handoffs\<session>`; the renderer never sends a path), is
refused if it or a parent is a reparse point or has a `.git` ancestor, is
checked canonically against the root, and folders older than 14 days are
removed at start and on each arm (armed sessions and links are kept).
`DisableAccountPool` (built into Corp) refuses arm and claim and makes
`/hook` skip both the notice and the `agent:limit` event.
Known limit: a process in the pane holds the bearer and can forge a
`StopFailure` with a limit. That blocks the pane's account for the pool for
at most 8 days (every pane on it moves or waits). The block is the user's
to clear: Settings > Accounts shows it on the pool card with **Clear limit**
(`set_account_block` without a time, refused under `DisableAccountPool`).
Binding the limit to the pane's open turn was considered and dropped
(`docs/decisions.md`, 2026-12-13): auto-compaction forgets the open turn, so
real limits would be lost, and a nested agent opens its own turn anyway. The pane process is not a trust boundary (same as the SWA-88
edge above).
Exception: a pane that survived in the terminal host from a build before
per-pane secrets keeps its id as bearer until it is respawned (logged as
`no session secret in meta`).
Tools: open a web preview (http/https URLs only), list/spawn/remove worktrees
(only in workspaces with worktree isolation on; removal refuses uncommitted
changes and paths outside `<repo>.worktrees`), and the War Room tools.
Settings → MCP removes the server entry from an agent profile's configuration.

The [task tools](task-guidance.md) require a live, enabled agent pane.
Shared discovery text does not confer access. The server checks the
pane's bearer, settled generation and agent profile. Any process with
that bearer has the pane's authority.

- `tasks.help` gives fixed guidance. `tasks.resources` reports aggregate
  system and queue figures.
- `tasks.execute` requests one command. `tasks.list`, `tasks.history` and
  `tasks.status` cover only requests by this pane generation. `tasks.cancel`
  applies to pending approval and queued work. `tasks.abort` stops a running
  task tree. These controls use opaque IDs and cannot target shell jobs.
- Only a user in the focused main desktop window can approve. Review the
  full command, directory and limits. Urgency requires confirmation of lead
  authorization. Closing the review denies it. Requests expire after two
  minutes. `DisableRoutineCommands` blocks submission and launch.
  `DisableMcp` prevents startup of the server. Both leave ordinary shell
  access subject to the shell's permissions.

**Approved commands run as the signed-in user outside the CLI sandbox.**
The initial folder must be the configured pane startup folder or a
descendant. Swarmterm refuses redirects such as junctions. This check
sets the starting directory only. Commands can access other files,
programs and networks with the user's permissions. Project scripts,
the contents of a directory and programs found through PATH can change.
The desktop rechecks the owner, queue, working directory, policy and
staged executable before launch. The app keeps the verified image open
through process creation. Identical request IDs and arguments return
the existing record within that pane and app session. A changed payload
is rejected. The record does not survive an app restart. Check the
desktop queue after a lost response and avoid automatic retries.

Claude Code and Codex reach the server through a local stdio proxy
(`swarmterm.exe --mcp-stdio`, `src-tauri/src/mcp_stdio.rs`), which their
configuration starts as an ordinary MCP server. It opens no port and holds no
secret of its own: it reads `SWARMTERM_MCP_URL` and `SWARMTERM_SESSION` from the
pane's environment, accepts only a loopback `http://127.0.0.1:<port>/mcp`
address and sends the pane's bearer on every request, `initialize` included, so
the server's checks above apply unchanged. Outside a pane it answers as a server
without tools and contacts nothing.

`POST /resubmit` (SWA-88) is the one route that carries prompt text: data-shield's
UserPromptSubmit guard sends the masked form of a prompt it blocked, and Swarmterm
types it back into the same pane (and, by default, sends it). It accepts a request only
from the pane's own bearer, without browser headers (`Origin`, `Sec-Fetch-*`), for a
Claude Code pane, as the answer to that pane's newest UserPromptSubmit edge of the same
generation and session (`prompt_id`), naming the length and SHA-256 of the blocked prompt
that Swarmterm's own hook reported with that edge, within 10 s, once per edge, never after a
PostToolUse following that edge, and only for text that contains at least one mask
placeholder and is at most 256 KiB (`src-tauri/src/resubmit.rs`). The text goes to the
main window only and is never logged, announced, stored or put in the bell.
The prompt fingerprint (length + SHA-256, never content, like the reply fingerprint of
SWA-58) is derived from the plaintext prompt, which may contain personal data, so it is
held only in memory, compared in constant time and never logged. A timer expires it
10 s after the edge (or the block report) even when no further request arrives
(`Gate::expire`); a matched one is dropped at once. The matched fingerprint travels once
with the masked text to the main window (same rules as the text: never logged, stored or
forwarded), which compares it with the draft Claude restored. `HookBody` carries it as an
optional field (`turn.asked`), so older hook binaries still work (they just never match).

**Remaining risk: self-injection.** This is protection against accidents and against a
simply forged request to the endpoint — not isolation from processes of the same user.
Everything the route checks can be produced by a process inside the pane: it holds the
bearer and `SWARMTERM_PTY_GENERATION`, can post its own UserPromptSubmit edge to `/hook`
with a fingerprint of any text it chooses (the edge checks only agent, generation and the
form of the ids), and then a matching `/resubmit` with any text that contains a
placeholder. It can also write whatever it likes to the console, including a fake input
box. So a process in the pane can fake a block. The renderer makes that much harder
(`src/lib/prompt-resubmit.ts`):

- **Bound to a real keystroke.** The masked text is only written when the renderer itself
  saw the user press a plain Enter key in that pane (the keydown xterm turned into a CR,
  decided from the key event, not from the bytes — `createSubmitIntent`) at most 15 s
  before the block arrived. A line break (LF: Shift+Enter in an agent pane, Ctrl+J), a
  paste with line breaks, xterm's own answers to terminal queries, War Room, dictation and
  the resubmit's own writes never count. That anchor is consumed by the first resubmit and
  dropped on respawn, so one Enter allows at most one resubmit, and nothing posted to
  `/hook` can create or renew it. A process in the pane cannot press keys in the
  renderer — this is the actual hurdle; the rest narrows the window. With broadcast input
  on, the Enter is written to every armed member and anchors each of them, by design:
  the same line was really sent there.
- **A restored draft must be visible.** Right before the first Esc, Claude's box must show
  a non-empty draft; no draft (e.g. while a tool runs) is the fallback: nothing is cleared,
  the pane offers the masked prompt to copy. Where the draft reads back exactly (one row,
  no DIM cell, not at the row's edge) it must also match the fingerprint (UTF-8 length +
  SHA-256), otherwise the fallback. A draft that cannot be read back exactly (several
  rows, wrapped, a collapsed "[Pasted text …]") is not compared — the Enter binding and the
  visible draft carry it (user decision 2026-11-09), so for such prompts a process that
  can draw a fake box is stopped only by the Enter binding.
- **At every step.** The anchor carries the pane's input revision, a counter every real
  input moves on — any key, Esc, Ctrl+C, the clear-input shortcut, a new Enter — and that
  a clear never resets. Before each Esc, after every wait, during the settle, before the
  insert and before the Enter the revision must be unchanged, with no IME composition, the
  agent not waiting on a permission prompt (`blocked`), the setting on and the pane alive;
  anything else stops the sequence at once, with no further write, and the pane offers the
  masked prompt to copy. A new Enter therefore ends an attempt still riding on the
  previous one.
- **Rate limit.** At most one attempt with Enter per pane every 30 s; failed attempts
  count, and a new session or prompt id does not reset it. A further one is put back
  without Enter and the bell says so.

None of this is a trust boundary. A process in the pane can wait for the user's next real
Enter and, within those 15 s, draw a fake multi-row input box (which is not compared with
the fingerprint, see above) and post `/hook` and `/resubmit` itself: its own text is then
written and sent once. The Enter binding only raises the bar — the attacker needs a real
Enter in that pane and good timing — and the rate limit only stops repeats, not the first
attempt. Choose "put back
only" (or set `DisablePromptResubmitSend`, the Corp default) to keep the final Enter with
the user, or turn it off in Settings → Terminal → Agent safety or with
`DisablePromptResubmit`.

### War Room

War Room tools work only for panes the user dragged into a room; removing a
pane revokes access at once. "Probe" messages wait in an inbox; "execute"
pastes and runs a prompt in another agent pane and is refused toward plain
shells and toward a pane waiting on a prompt. Agents may use "execute" only
when Settings → Terminal → Agent safety → "Allow agents to run prompts in
other panes" is on (off by default); otherwise the server refuses it and tells
the agent to use a probe. The user's own Moderator messages are not gated.
Deliveries are held while the user types in the target pane.

### Worktrees

With worktree isolation on, each agent pane works in its own Git worktree and
branch, so each agent's changes are a separate, reviewable diff. Closing panes
never deletes worktrees.

### Launch modes

Agent panes start in the mode chosen in the composer. The default is the
agent's normal confirming mode (Claude Code `--permission-mode default`, Codex
workspace-write with on-request approval). Bypass modes ("Bypass
permissions", "YOLO") are explicit choices; they disable the agent's own
confirmations and are the user's responsibility. Choosing one asks for
confirmation first, and a pane running one carries a red badge in its header.
Worker panes an agent starts with `worktree.spawn` do not inherit a bypass mode
by default; they start in the agent's confirming mode. The user can opt in
(Settings → Terminal → Agent safety, "Spawned workers inherit Bypass/YOLO",
default off) to let a worker of the same agent inherit the requester's bypass
mode; the administrator policy `DisableBypassModes` forces this off.

### Environment filtering

By default panes and command routines do not inherit secret-looking variables
from the application's environment: names ending in `_TOKEN`, `_API_KEY`,
`_SECRET`, `_PASSWORD`, `_PASS`, `_PWD`, `_KEY`, `_PRIVATE_KEY`,
`_CREDENTIAL(S)`, `_AUTHTOKEN`, `_ACCESSTOKEN`, `_AUTH_CONFIG` and similar,
names with a `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`, `AUTHTOKEN` or
`ACCESSTOKEN` segment anywhere (`AWS_BEARER_TOKEN_BEDROCK`), the `SECRET_`
prefix, and `DATABASE_URL`, `PGPASSWORD`, `MYSQL_PWD`. Names that only say
where or how a secret is kept pass: the segment rule skips names ending
`_STORE`, `_PROVIDER(S)`, `_HELPER`, `_MANAGER` (`GCM_CREDENTIAL_STORE`,
`CARGO_REGISTRY_CREDENTIAL_PROVIDER`), and public keys (`*_PUBLIC_KEY`, and
`GPG_KEY`, which holds a key id) are not secrets. Any variable whose value
is a URL with credentials (`http://user:pw@proxy`, `redis://:pw@host`,
`https://token@host`) or an `Authorization:`/`Bearer ` header
(`ANTHROPIC_CUSTOM_HEADERS`, any `*_HEADERS`) is dropped whole rather than
redacted, since a URL without its password fails anyway. A bare user name
counts as a credential except for SSH URLs: `DOCKER_HOST=ssh://user@host`
names the login, while SSH authenticates with keys or the agent. Paths to secrets
(`AWS_SHARED_CREDENTIALS_FILE`, `AWS_WEB_IDENTITY_TOKEN_FILE`,
`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`; names ending `_FILE`, `_PATH`, `_DIR`,
`_URI`, `_URL`) pass unless their value embeds credentials. Other
config blobs, such as an inherited `OPENCODE_CONFIG_CONTENT`, pass Default
mode even if they embed keys; Strict drops them. Provider configuration such as
`AWS_REGION`, `AWS_PROFILE`, `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` passes
(Bedrock and corporate LLM gateways need it), as do `PATH`, system variables,
proxies without credentials and certificate variables (`SSL_CERT_FILE`,
`NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`). A strict mode keeps only system
variables plus what corporate networks and lockdowns rely on:
`__PSLockdownPolicy` (dropping it would lift a PowerShell constrained-language
lockdown set by that variable), `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
`NO_PROXY` (any case; still dropped when the URL carries credentials) and the CA variables
`SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`,
`CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`. An allow list passes named variables
(`src-tauri/src/terminal_env.rs`, Settings → Terminal → Environment).

The renderer can add environment variables to one spawn only through an
allowlist in the backend (`pty::extra_env`, SWA-110): Claude Code's two resume
thresholds, digit values of at most 12 characters, Claude Code panes only.
Anything else is dropped and its name logged. A compromised renderer therefore
cannot set `PATH`, `NODE_OPTIONS`, a proxy or similar for an agent.

After a subscription switch the renderer may answer Claude Code's dialog
"This session belongs to another account" and, for another organization, the
share confirmation that follows ("Continue"; a user decision that lets the
conversation reach that organization), with arrow keys and one Enter each
(`lib/account-ownership-answer.ts`). The keys go through
`write_terminal_checked` pinned to the generation the switch started, only
while the screen shows exactly one of these dialogs. Only the carried
session's dialog is answered: the watch ends with that generation (at most
an hour), with the first turn that finishes without the dialog, when the
pane moves to another session before the first answer (an in-pane `/resume`
of a conversation a third account started is left to the user), or when the
user presses a key while the dialog is open. A pane process could draw a fake
dialog to receive those keys; they are arrow keys and Enter in its own pane,
which it can already read from the user anyway.

Swarmterm clears the inherited environment and applies the effective
filter for the launches below. Most use `terminal_env::command`. Panes
use the spawn plan.

| Child process | Where |
|---|---|
| Panes (in-process and terminal host) | `pty::plan_spawn` |
| Command routines | `routine_cmd.rs` |
| git (status, diff, worktree add/list/remove) | `git.rs`, `files/git.rs` |
| Editors ("Open in editor"), MarkText | `commands.rs::open_in_editor`, `files/marktext.rs` |
| Reveal in Explorer, WSL probe | `links.rs`, `shell.rs` |
| Codex `--help` probe, `opencode session list` | `hook/codex.rs`, `sessions/opencode.rs` |
| Voice companion (buzzkey) launch and hardware probe | `voice/companion/system.rs` |

Approved MCP tasks use a separate launch path in `task_api.rs`. The app
clears the environment and copies only the intersection of its effective
environment policy with the following fixed list.

- `SystemRoot`, `WINDIR`, `SystemDrive`, `COMSPEC`, `PATH`, `PATHEXT`
- `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP`, `TMP`
- `PROGRAMFILES`, `PROGRAMFILES(X86)`, `PROGRAMDATA`
- `NUMBER_OF_PROCESSORS`, `PROCESSOR_ARCHITECTURE`, `__PSLockdownPolicy`
- `SCCACHE_DIR`, `SCCACHE_CACHE_SIZE`

The app sends a bounded job description to the runner through standard
input and receives status frames on its standard output. The runner
checks the environment again, sets thread hints, marks the active job
and supplies local cache defaults when needed. The approved command's
standard input, output and error point to `NUL`. Explicit redirection can
still create files. No command output is returned by MCP. Shell-launched
tasks instead inherit the caller's shell environment and streams. The
runner strips inherited `SWARMTERM_*` and `OPENCODE_CONFIG_CONTENT`
before launching either kind of job.

The terminal host process (`swarmterm-host.exe`) is Swarmterm's own
binary and clears its environment before each pane; images, videos and HTML
opened "in the default application", and web links opened in the default
browser (the Tauri opener's `open_url`), go through the Windows shell
(`ShellExecute`), whose handler may receive the app's environment, because the
shell offers no way to pass a filtered one.

Git run by Swarmterm itself always passes `-c core.fsmonitor=`, so a repository
config written by an agent cannot make Swarmterm run a program on every status.
Only fsmonitor is overridden: Swarmterm's calls are local, non-interactive and
read porcelain output, so they do not reach `core.pager`, `core.sshCommand`,
`credential.helper`, `diff.external` or textconv; a repo config can still set
`core.hooksPath` for the hooks below.
Hooks still run where git runs them (`worktree add` → `post-checkout`), since
users rely on LFS or setup hooks there; they get the filtered environment.

The user's setting is also persisted on the Rust side (`env-policy.json` in the
app data folder) and loaded at start, so panes restored at boot and early
routines use it before the renderer's push arrives. Only the very first start
after an upgrade, before the setting was ever pushed, uses the built-in default.

The filter is hygiene, not isolation: user-scope variables in
`HKCU\Environment` and files in the user profile are readable by any process
in a pane anyway. It keeps secrets that were only exported into Swarmterm's own
launch environment away from agents. For corporate use set `EnvPolicy=strict`
(`docs/admin-policy.md`) and allow-list what the agents need.

### Paths named by a pane

Printed paths, link targets and the folder a shell reports are chosen by
whatever runs in the pane, possibly on another machine. Looking up a path on a
network share makes Windows sign in to that server, so the backend refuses
such a path before any filesystem call (`src-tauri/src/pane_paths.rs`). The
exception is the share the pane was started on, taken from the backend's own
record of the start folder and never from the window. The rule covers link
detection and clicks, the editor and Explorer launch of a clicked path, media
names, and the reported folder that handoffs use. It is applied to the joined
and normalised path and to each symbolic link or junction on the way. Media
names that spell out a share stay refused in every pane.

Mapped drive letters count as local, because the user connected them.
`\\wsl$` and `\\wsl.localhost` are the local WSL file system and stay
reachable. A program running on this PC can still open network connections on
its own; see
"What Swarmterm GN protects, and what it does not".

### UI hang diagnostics

A watchdog thread logs every stall of the UI thread of 2 s or more as one line (time and
duration, no content) to `%LOCALAPPDATA%\<app id>\diagnostics\ui-stalls.log`
(`src-tauri/src/ui_watchdog.rs`). The opt-in minidump (Settings → Terminal → Diagnostics, off by
default; locked by `DisableHangDumps` and in the Corp edition, enforced in Rust) is taken by a
separate process, `swarmterm.exe --dump-ui <pid> <file>`, never in-process, so a stuck UI thread
cannot deadlock the dump. That mode only dumps a process that runs the same executable, so it
cannot be used to read another program's memory (`src-tauri/src/dump_ui.rs`). Any process can
start that mode — a pane included — so it enforces the same gates itself before it creates a
file: the admin policy and the Corp edition (`DisableHangDumps`, read from the registry at
that moment) and the user's saved opt-in (`diagnostics.json` in the app data dir of the
build's own identifier, never a path from the command line). A refusal exits non-zero and
writes nothing. These gates stop a locked or opted-out install from being dumped through the
CLI; they are no barrier against code of the same user, which could call
`MiniDumpWriteDump` itself or edit the opt-in file. Dumps are thread
lists and stacks without the full heap, but can still hold terminal text or session tokens; they
stay in the user's profile and are never sent anywhere.

### Voice pipe

The voice companion talks to the app over a named pipe restricted to the
current user, with a per-launch token, and can only insert text into a pane (the
focused one, or one the user names by number or name); it cannot run
commands (`src-tauri/src/voice/`).

### Companion installer

buzzkey is downloaded only from an HTTPS host allowlist (GitHub), enforced on
every redirect. The release's `SHA256SUMS.txt` must carry a valid minisign
signature from the key compiled into the app, then every file's size and
SHA-256 must match before a staged install with rollback
(`src-tauri/src/voice/companion/`). Speech models are checked against fixed
SHA-256 hashes (`src-tauri/src/voice/speech/model.rs`).

### Team package

The team package runs a script from a source the user enters (an `https` Git
URL or an absolute local folder), so its trust is the user's choice, like a
command routine. Controls (`src-tauri/src/team_package/`): sources that git
could read as an option or transport (`-…`, `ext::`, `file://`, SSH), URLs with
credentials and network paths are refused; git runs with every transport but
https disabled, no repository hooks and no prompts, into a folder owned by the
app (a local source folder is never deleted). Only `node install.mjs
<install|update|uninstall|check>` runs, through the environment filter, in a
kill-on-close job with a 120 s limit. Every writing run shows its `--dry-run`
first. That preview already executes the newest fetched script, and honouring
`--dry-run` is the package's job, so the source is trusted like any program
the user runs; the confirmed run refuses unless a SHA-256 over the whole package tree
(links refused, also as the root; paths hashed losslessly; the root `.git`
is neither hashed nor copied, so the script cannot load unhashed files from
it) still matches the
preview, so a commit pushed or a file edited in between is not executed.
Preview and run both execute a copy in an app-owned stage folder, written from
the same bytes that were hashed: an edit to the source between the check and
node's start, or while node loads modules, cannot change what runs. Nothing runs on its own (no start-up run, no update
check), the commands answer only the main window, and no MCP or War Room path
reaches them. Codex hooks the package adds still need the user's approval in
Codex (`/hooks`). Lockable with `DisableTeamPackage`; locked in Corp.

### Supply chain

CI runs `cargo deny` (RustSec advisories, licence allow list, crate sources)
and `npm audit` for production dependencies on every push and pull request,
plus a secret scan of the history. Each release attaches CycloneDX SBOMs for
the Rust and npm dependencies with SHA-256 checksums.

### Administrator policy

Organisations can lock features through `HKLM\Software\Policies\SwarmtermGN`
(GPO/Intune; ADMX in `docs/admin/`) and, weaker, the same key under HKCU; HKLM
wins per value. The policy is read once at start and cannot be changed while
the app runs. Each lock is enforced in the backend at the point of action
(`src-tauri/src/policy.rs`): bypass launch lines, War Room execute,
`worktree.spawn`, the MCP server and its enrollment, companion install and
updates, speech-model downloads, command routines, MCP task execution,
the web preview, hang dumps, the team package, and a
forced environment filter with an admin allow list. The renderer only greys out
locked controls. Details: [admin-policy.md](admin-policy.md).

### Corp edition

The Swarmterm GN Corp build (Cargo feature `corp`, own identifier
`com.apooooh.swarmterm.gn.corp`) compiles the locks `DisableBypassModes`,
`DisableWarRoomExecute`, `DisableRemoteControl`, `DisableCompanion`, `DisableModelDownload`,
`DisableHangDumps`, `DisableTeamPackage`, `DisableAccountPool` and `EnvPolicy=default` into the binary (`policy::Edition::locks`). They are
combined with the registry policy, which can add locks but not lift these. The
buzzkey download/installer and the speech-model download are compiled out, not
only locked; the release workflow fails if their endpoints appear in the Corp
executable. Details: [editions.md](editions.md).

**Limits.** The bypass lock (Corp, or `DisableBypassModes`) is a guard against
mistakes: it refuses the launch flags it recognises for known agents. It is not
a security boundary, because a user can type any flag into a shell pane or run
an agent outside the app. Corporate deployments need the HKLM policy, the
agents' own managed settings (Claude Code `permissions.disableBypassPermissionsMode:
"disable"` and `permissions.disableAutoMode: "disable"`, Codex managed `requirements.toml`) and AppLocker/WDAC rules that
allow only the Corp installer's hash or path
([enterprise-deployment.md](enterprise-deployment.md#recommended-deployment)).

### Web preview isolation

Preview pages run in native child webviews (`preview-<terminalId>`) inside the
main window. The app's capability (`src-tauri/capabilities/default.json`) is
scoped to the `main` webview by label (`webviews`, not `windows`), so preview
webviews, which share the main window, get no IPC permissions. That covers
Tauri's plugin commands. The app's own commands pass one gate in front of the
handler that answers the `main` webview only (`preview::main_webview_only`),
whatever page or frame a preview shows, and sensitive commands also check the
caller's label themselves. A preview refuses to navigate to the app's own
origin as its top-level page; a frame may still load it, without commands.

## The user's responsibility

Which agents and launch modes you use, which panes join a War Room, which MCP
servers you add, which folders and commands you open, and reviewing agents'
changes before use. See [TERMS.md](../TERMS.md).

## Remote control pilot

The standard edition enables remote access only after local enrollment.
DisableRemoteControl prevents loading the desktop credentials and reading
remote thread updates. The Corp edition always applies it. Local processes,
the main WebView, the gateway web deployment and the paired browser are
trusted. See the [pilot protocol and review checklist](../remote/README.md).

The paired phone's `tasks.get` request is read-only. It returns PC-wide
CPU and physical memory usage and a bounded snapshot of this user's task
queue. The desktop replaces local task identities with connection-specific
labels. Paths, command text, process IDs, history and approvals are omitted.
Terminal screens and transcripts can still expose them. No task approval
or control operation is available through this dashboard.

The page can be installed as an app. This adds no endpoint, cookie or permission,
and no service worker that could keep page code. The only new stored value is a mark
that the install hint was shown. An iPhone app cannot
receive a scanned link, so the PC list accepts a pasted one. Only this origin's start
page counts, and the pasted link passes the same checks, expiry and approval on the
PC as a scanned one. The secret is then on the phone's clipboard until something
replaces it. It can be used once and expires after two or three minutes.

### Admin requests

Opt-in root sessions on Linux servers of the user
([plan](plans/remote-admin-and-push.md), `src-tauri/src/admin/`). Not compiled
into Corp. `DisableRemoteControl` locks every command and tool.

- **An agent names a label and gives a reason.** `admin.request`,
  `admin.status` and `admin.end` have no field for a target, port, key or
  command. Servers are added only in the desktop settings. The host key is
  read without signing in, compared by the user and pinned. `plink.exe` is
  stored as an absolute path, `%ProgramFiles%\PuTTY` first.
- **Path of the password.** Input field on the phone, one `admin.answer`
  message in the sealed channel, the desktop WebView, a raw IPC body, a wiped
  buffer in Rust, stdin of plink. It is never put into React state, storage,
  events, logs, a command line, the environment or an MCP reply. Errors are
  fixed texts. Output of the server is reduced to a few codes and never shown.
- **One answer for one request.** The phone gets a random handle that exists
  for its connection and one attempt. The desktop and Rust each use it up
  before they act. Nothing is queued or repeated.
- **sudo gets the password only after it asked.** It runs with `-k` and a
  random prompt. One line follows that prompt, then nothing until the
  bootstrap reports that it runs. With `NOPASSWD` there is no prompt and the
  password is dropped. The bootstrap skips everything before a random mark and
  runs the broker only if length and SHA-256 match the command line.
- **The broker is part of the app.** No file on the server that its user can
  write decides what runs as root. It serves `sudo-run` on a socket of the
  login user, keeps `~/.sudo-session/audit.log`, and ends with the connection,
  on End now, when idle and after 12 hours.
- **Limits.** One request and one session per PC, five minutes, three
  attempts, then a cool-down for all panes. It grows from one to 15 minutes if
  requests are taken back again and again. A request ends with its pane.
- **The rest of a password stays out of terminals.** While the field on the PC
  has the focus, no pane can take it. If the request ends meanwhile, the field
  stays, inert, until the typing has stopped for two seconds.
- **An unreadable server list is never replaced.** Only a missing file counts as
  empty. Anything else keeps the feature off, refuses changes and is read again.
- plink always gets `-load` with a session that does not exist, before the host.
  This keeps the logging, proxy and forwarding options of the user's PuTTY
  sessions and "Default Settings" out, also if a session is named like the host.
- Remote before sign-in refuses these operations.

Accepted residual risks:

- The gateway serves the phone page. Whoever controls that server could
  change the page and read a password as it is typed.
- Programs of the same Windows user can tamper with Swarmterm, Pageant or the
  DPAPI-protected server list, or read the WebView's memory. Programs of the
  server's login user can tamper with that account and use the open socket.
  Neither is worse than typing the password into a terminal window there.
- JavaScript strings, browser and IPC buffers cannot be wiped. A copy can
  stay in the memory of the phone's browser or the WebView until it is reused,
  and in a memory dump of these processes, including the optional hang dumps.
- The audit log belongs to the login user, who can change it.
- End now and every other end stop the commands the broker started and their
  process groups. What a finished command left in the background (`nohup`) and
  what detached itself (`setsid`, a service, a cron job) survives as root.
- Root can make itself permanent. During a session an agent, or any program of
  the login user, can add a `sudoers` entry, a key or a setuid file and so keep
  root after the end. Nothing here detects that.

### Remote before sign-in

[Optional and experimental](remote-before-login.md). It widens the exposure:
a paired phone can control agent sessions on a PC at the sign-in screen, with
the rights of the user who set it up. The controls:

- The installer bundles the service and a private Node.js runtime. Only
  explicit setup in Settings or PowerShell registers the service. Installing and
  removing the service need an elevated process of the owner's own account
  (same SID). Another administrator's credentials at the Windows prompt are
  refused, so a standard account is not supported. Swarmterm asks for no
  password and stores none.
- `swarmterm-boot-service.exe` runs as LocalSystem from a folder in Program
  Files that only administrators can change, with seven privileges. It has
  no network, no pipe server and no script, and its only dependency is the
  Windows bindings. Its settings (one account, one program path) can be
  changed by administrators only. The owner may start and stop it and ask for
  a check, nothing else.
- Windows gives an administrator's password-free logon full rights. The
  service removes the administrator group and all but six harmless
  privileges, sets medium integrity and checks the result before it starts
  anything. The supervisor refuses administrator rights as a second check. So
  whoever can replace the per-user `swarmterm.exe` gains nothing beyond that user.
  **Residual risk, measured:** that is the token, not the logon session.
  A connection of a worker process to the file sharing of its own PC is answered
  with the full token of the session, so such a process, including an agent the
  phone starts, can reach administrator rights, as the owner is an
  administrator. A separate session and other logon types (Windows refuses all
  but network and batch for S4U) do not avoid it. Direct calls (services, WMI,
  tasks, remote registry, pipes, SSPI, linked token) gave no administrator
  rights. Most were refused, some connected: the local pipe and SSPI as the
  plain user, pipes over network names without a usable impersonation. So the
  share is the only path to administrator rights found among those tested. **Optional mitigation, measured:** with the
  Windows service `LanmanServer` (file sharing) disabled the path is closed. The
  set-up leaves that to the owner, because it ends all sharing from that PC. It
  is not a proof of full isolation. A standard Windows account is no
  mitigation: the set-up does not support it and it is not measured. The
  set-up script warns, and the paired phone is trusted like an administrator of
  that PC.
- The logon is a network logon. In the tests it could not read or write the
  owner's saved passwords (Credential Manager), and they were intact after
  sign-in. A batch logon lost them. With the final build the worker was refused
  in every captured attempt to seal a user-scope DPAPI secret. An earlier build could once, and the owner could not
  read that secret after sign-in, while an older secret of the owner stayed
  readable. Reading the owner's secrets after sign-in is not yet confirmed for
  the final build.
- For the time it is set up, `remote-boot.bin` holds a copy of the pairing
  encrypted with machine-scope DPAPI, readable by the owner and SYSTEM only.
  Someone with the disk of a PC without BitLocker can decrypt it. Removing the
  pairing deletes the copy first.
- The Corp edition, `DisableRemoteControl` and a switched-off terminal host
  prevent the worker from running. The supervisor checks them at every start of a worker.
- The worker reopens only sessions from the protected list. For a new session
  the phone picks a CLI and an account from a list the supervisor has built,
  and an existing workspace. It cannot send a program, an argument or a path.
  New sessions never start in Bypass or YOLO, and at most 16 run. It cannot
  pair another phone. Revoking the PC or the phone stops access.
- A session comes back in the launch mode of its pane, also in Bypass or YOLO.
  It then acts without asking while nobody is signed in. The list holds mode
  ids, the supervisor alone knows the arguments. `DisableBypassModes` and
  unknown ids keep the session from being reopened.
- Menu keys follow the same rules and confirmations as in the app
  (`src/remote/menu-rules.ts`). Prompts need a recognised empty message field.
- The worker file in the install folder has the same protection as the
  executables next to it: in the per-user Standard install, programs of that
  user can change both.
- No local or network listener serves requests. A loopback port is reserved
  for the MCP address of the panes and answers 503 until the app takes over.

A browser session on the gateway ends 60 minutes after its last use and at
most 12 hours after sign-in. A live connection to a PC, registering and
revoking count as use. A page that only polls the PC list does not.
Group membership is checked at sign-in only. Someone removed from the group
can therefore keep access for up to 12 hours. Revoke the PC to end access
at once. The session cookie lives as long as the cap, but the gateway alone
decides whether its session is still valid.

One browser holds the PC's connection. The tab that owns a dead connection
can replace it, identified by a random per-tab value. That value is no
credential: sign-in, ownership and the pairing key are checked as before.
Any other tab of the same owner needs an explicit takeover. The gateway
discards frames the PC sent for an earlier phone.

Both ends log connection events: the gateway as JSON lines in the container
log, the PC in `diagnostics\remote-connection.log`. They hold reasons,
operation names, durations, counts, a random connection ID and, on the
gateway, the first eight characters of the PC's registration ID. Never
addresses, tokens, titles, paths or content.

### Remote notifications

Optional and off until the user turns them on in a browser. The controls:

- The PC sends the gateway `admin`, `waiting` or `account` and a random token per wait.
  Filters and event categories are visible to the gateway. While account
  alerts are enabled it receives an opaque account handle and can see the
  previous and current usage percentages at warning crossings. The gateway
  stores per-browser filters, including excluded handles and thresholds.
  Account pushes require encryption keys. Error details stay on the PC.
  A waiting chat can also carry a random conversation reference. The gateway
  can correlate waits for the same conversation. It encrypts the PC ID,
  token and optional reference for the subscription using Web Push. The
  service sees a topic derived from this wait. Names, commands and questions
  are excluded. Neither reference grants command or read access.
  Only explicit opt-in permits a local IndexedDB lookup of previously seen
  workspace, chat and account names for display on the lock screen.
- The worker displays every push. The paired page can close a displayed
  alert only after its current encrypted connection confirms that exact
  PC, kind and wait token have settled. The PC retains the last 1,024
  settlements in memory. An absent pane or a missing token proves nothing.
  A second question in the same chat has its own token and notification tag.
- The gateway sends only to browsers that the PC's registered owner
  subscribed for that PC, with up to 30 subscriptions per PC. Each delivery
  class is rate limited. A visible browser reports hashes of its subscription
  endpoints. Other devices remain eligible. Older visible browsers can
  suppress delivery for all devices. Unresolved requests held for a visible
  phone can be sent when it leaves. **Send test** reaches only the browser that asks for it.
- Endpoints must be HTTPS on the default port of a fixed list of push services
  (`remote/gateway/push.mjs`). Redirects are not followed and the
  answer is not read. The gateway cannot be made to contact another host.
- The subscribe, unsubscribe, status and test calls have the same session,
  origin, JSON and ownership checks as registering and revoking a PC.
- The VAPID key is created once in the gateway's data volume, readable by its
  user only, and is never logged. With it and the stored endpoints someone
  could send fake notifications. The worker accepts only fixed-format identifiers. A damaged
  key turns notifications off, not remote control.
- The service worker has no fetch handler and no cache. Its scope contains no
  page. A tap can route to a chat through a window message or a fragment
  removed at startup. The paired connection must identify the target in its
  inventory. No link can answer or approve a prompt. Explicit reload uses
  a single-use tab storage entry for up to five minutes, excluding text and
  action tokens.

A subscription deliberately outlives the browser session. It gives no access:
opening the page needs a valid sign-in and the pairing key. It ends when the
user turns it off, signs out or unpairs in that browser, revokes the phone on
the PC (all browsers of that PC, at the latest when the PC next connects) or
revokes the PC, and when the push service reports the endpoint as gone.
Revoking the phone needs a desktop version with notifications. An older one
does not tell the gateway, so revoke the PC there.
Removing a user from the group does **not** end it, revoke the PC as well. A
browser that is offline while its user signs out elsewhere keeps its own.

The desktop adapter exposes a finite set of operations. It resolves paths and
agent accounts locally. Remote input bypasses broadcast, checks the active
agent process and generation, and uses separately checked writes for paste
and Enter. Before a message the PC must see the agent's own message field on
the live screen, empty. It reads the pasted text back before Enter and
checks that Enter emptied the field. A long paste that the CLI collapses is
recognized by its placeholder. The detected agent state is never enough,
because an unknown dialog looks idle. For three seconds after an agent
reports an approval nothing is typed, even if the field is still drawn.
Text that starts with `!` runs as a shell command, as on the PC. A message
is bound to the conversation, not to one task: a token issued for a question
cannot send into the chat.
Free-text answers stay bound to the exact question. Only a separate
confirmed action submits a highlighted choice. A waiting reply authorizes
no keys.

The paired Chat client can request structured questions for the watched
pane. The desktop reads labels and options from the current terminal.
Claude's hook still reports only the shape. A form token binds one action
to that view and controller. The desktop computes the navigation keys,
checks each redraw and compares the selected values before committing.
The supported Codex side prompt has a separate open action. Selecting
options in the browser sends no input until explicit submission.
An unexpected redraw or uncertain write stops delivery without automatic
replay. A local key or CLI transition can race a checked write. Review
Live output if the result cannot be confirmed. Question forms do not
handle approval or login prompts.

Unsent text in the message field can be sent or cleared from the phone
(`src/remote/leftover.ts`). The phone names the exact text by an opaque
handle that changes with the text and the session. Text that did not come
from the phone needs a confirmation flag and is not offered while somebody
types on the PC. The text itself is not part of the inventory.

Remote slash commands use a separate operation. The paired phone can send
any single-line command with a valid name to an idle Claude Code or Codex
pane, including commands the desktop does not know. It can therefore
change every setting the CLI exposes. The PC checks the grammar, the live
idle pane and its empty input field, then the exact redraw before Enter.
Commands are neither queued nor retried. The PC requires a confirmation
flag for commands known to leave the conversation, exit, sign out or
loosen permissions (`src/remote/slash.ts`). This list works by name: a
custom command or a new CLI version can do the same without the prompt.
An unlisted command is not a safe one. The paired browser is trusted to
obtain consent.

Menu keys are a finite set of names that the PC maps to bytes, or up to 200
printable characters. Raw input is never accepted. The PC accepts them
only while it recognizes a menu that the CLI opened itself:

- The PC saw the pane's empty prompt and no working or unknown state since.
  A tool approval always follows a turn. The state "idle" alone does not
  count, because it also covers screens the detector does not recognize.
- No permission or question hook is open, and the visible menu carries no
  wording of an approval, question, plan or startup trust request.
- The phone names the current menu. Local typing or a new session ends it.
  Every key except Up, Down, Tab and Esc also names the exact screen.
- A highlighted yes or no decision, or a menu about permissions, needs a
  confirmation flag for every key that can commit a choice.

These checks read the CLI's screen. They are best effort against a CLI that
words a request in a new way. Approval requests keep the separately
confirmed answer above, or have to be answered on the PC.

Reading earlier terminal lines uses a marker within the selected terminal
and sends no keystrokes. For a clipped Claude decision, Page Up and Page Down
require the exact menu and view. While the choices are off screen, the PC
refuses other menu keys.

The CLI queue uses a separate confirmation bound to the displayed queue,
pane generation, turn and typing revision. The PC chooses a fixed shortcut
only when the CLI advertises it. It checks again after waiting for the
terminal to redraw. The shortcut can interrupt work and submit all queued
messages. The PC refuses in-place resume and fallback Enter on a recognized queue.

Other screens that cover the message field can accept Esc, including a request,
a question, a menu older than the phone's connection or an unknown screen.
It needs the handle of that screen and a confirmation flag, because Esc can
also decline a request or interrupt a turn. It can never approve anything.

**Send anyway** gives up the proof of the message field, so that an unknown
screen cannot block the phone out. The PC offers it with a random handle for
one pane, session and process, and requires that handle and a confirmation
flag. The phone shows the live screen before it asks. The PC refuses it while
a permission hook is pending or the screen is a recognized approval, question
or menu, before the paste and again before Enter. Escape never overrides a pending decision. A changed screen before the first write or a failed redraw invalidates confirmation. The agent's process must be alive, so the
text never reaches a shell. An approval that neither a hook nor the screen
check recognizes could take the Enter. The user's look at the screen is the
only protection in that case.

Every refused input leaves one line in `diagnostics\remote-input.log`
(`src/remote/input-log.ts`, 256 KB, one old file), also one that waited or
ran too long: operation, reason code,
first 8 characters of the random pane ID, agent, state and age, screen kind,
column count, window visibility, other flags and the length and line count
of the text. It never holds text, paths, titles, tokens or addresses.

To list commands the PC starts the installed CLI in the pane's folder with
its account, when the phone asks. It sends no prompt. Claude Code runs
without hooks, MCP servers or session files, Codex as its app server with
the user's configuration. The PC starts neither before it has seen the
pane's prompt, so a pending folder trust question is never skipped.
Pane identifiers are removed from the environment. Only command and skill
names, descriptions, models and efforts leave the native reader. Account
data in the same reply is dropped. The model comes from the visible status
line or the last 512 KiB of the pane's own transcript, as two short labels.

Close and restore require current snapshots. The PC checks task identity
and last-pane status before closing a pane and repeats relevant checks
after deferred desktop approval. Refresh older clients after upgrading.
A pane keeps its generation when the desktop first learns its process or
session ID. Any change of a known value, including its removal, issues a new
one, also between two inventory reads. The account, folder and agent have no
such exception. A pane that Swarmterm started to continue or pick an earlier
conversation gets a new generation with its first ID. If a resume command is
typed at the PC or sent from the phone in a pane whose ID was never reported,
the phone's draft and generation stay valid for the resumed conversation.
An explicit **Resume here** always retires the old generation, even for
a pane with no reported session ID. It blocks input to the retiring process
until the renderer has a different spawn ID.
Recent sessions must start in the workspace folder or, for a pane-scoped
list, that pane's own folder. Later records may name a
subfolder of it, never a path with parent segments or another folder. The
phone learns how many sessions of the folder could not be checked, not which.
Failure reasons sent to the phone are fixed texts without paths or causes.
A recent preview can continue only with its last issued older cursor.
Every continuation rechecks the transcript and scope. Reading further
does not extend resume authority.
For **Resume in new pane**, the phone selects a workspace scan handle and
an existing launch account handle. The desktop rechecks the transcript,
active and detached sessions, original agent and profile, workspace and
anchor generation before creating the split. The phone cannot supply a
CLI session ID or launch command.
The first QR can register a PC and request pairing. Protect it like a private
link. Registration alone grants no pane access. A local user must approve
the matching number before the PC releases inventory or accepts commands.

Creation uses an open workspace as the folder source. The desktop resolves
temporary account handles and checks the chosen profile or inherited setting
before launch. The picker exposes display labels without login credentials.
Account switches bind the running profile, task and pending change to the
confirmation. An accepted ordinary fixed-account selection can wait in memory
while the original phone stays connected. If that connection ends, the PC
can honor the selection for up to five minutes from acceptance.
The phone must fetch fresh account handles after reconnecting. The scheduler
rechecks the pairing, pane, process, conversation, profiles and login identities
before copying and rebinding. Pausing, changing or revoking access, cancelling
or replacing the selection, and changes to either login invalidate it.
Native transfer checks both named profile directories before copying. The default
uses the desktop process environment. If the transcript is missing, the
phone cannot restart the agent on the other account or force a switch.
A separate confirmation can override a manual switch held for subagents
or a PC draft. A Claude pool move or verified limit can also offer confirmation
for specific background jobs. Overrides require a live connection and bind
the pending target, account revision and work shown. They cannot bypass
an active turn or an unanswered question.
A paired phone can create, edit and delete account pools, clear a reported
limit and steer a pane's rotation. It sees pool names, account labels and
availability under temporary handles, never profile ids. Joining, editing,
deleting and clearing a limit name the pool version that the phone showed and
are refused after any other edit. Leaving and steering are bound to the
pane's account revision like a switch. A confirmed join continues if the
phone disconnects or is revoked, because a pool moves its panes without a phone.
It stops if the pane leaves the pool, the pool loses the target account or the
policy turns pools off. The
native store validates members again. `DisableAccountPool` hides pools and
refuses every change except leaving one. The first pool needs the same terms
confirmation as on the PC.
Chat renders Markdown without executing embedded HTML or loading remote images.

Tool rows include a short summary, such as a command or file name. Opening
a row sends the recorded input and result of that one call to the phone.
This can include file contents, command output and secrets that a tool read
or printed. There is no redaction. The request carries only an opaque handle
issued with the row. The native reader binds it to the transcript, session,
account and exact record, and repeats the checks of a page read. Records
hidden from the conversation stay hidden. The phone receives plain text of
limited size. Terminal sequences are removed from printed output and made
visible and inert in inputs. Images and recognized binary data become
placeholders.

Project search and attachment storage require a current Claude Code or
Codex pane. The main WebView supplies a terminal and spawn identity. Rust
checks the configured directory against that PTY. The search walks below
it, skips reparse points, applies local ignore rules and omits selected
sensitive names and private media folders. It returns relative names and
directory flags. Filenames can still disclose information. These filters
do not constrain what the agent itself may read.

The PC binds staged uploads to the peer, pane generation, task or idle
interval and desktop input revision. It consumes complete handles once
and discards staged data on disconnect. Delivery rechecks the pane and
input before writing. A failed operation can leave temporary copies.
The PC holds at most 32 copies and replaces the oldest once it is 15 minutes
old. The PC generates paths outside the pane project and excludes these copies
from Remote media. Extension and size checks cannot establish file safety.
Treat attachments and their contents as untrusted input to the agent.

Media requests identify a gallery entry by opaque handle. The desktop checks
the live terminal, pane generation and access before and after each chunk
read. The native reader checks the local gallery grant, file signature, size
and version. Only registered agent detections with a version stamp qualify.
For a live Claude Code or Codex session, assistant links on the transcript
page being read can trigger gallery detection of up to 12 images or videos,
including older replies and files. Only standalone paths, Markdown links
and inline code paths qualify. Remote requires an absolute workspace
path and checks that the canonical result matches it before binding a
pane-specific handle. Tool output and user text cannot trigger this check.
The desktop matches absolute
paths in replies to registered handles in that pane and sends text offsets
and opaque handles without adding gallery paths to the transcript.
Ctrl+click alone, clipboard files and private temporary files including
annotations do not grant remote access. Visible gallery and chat images
request a small preview automatically. The same guarded reader hands the
image to the main WebView only, which refuses to decode more than 40 megapixels
and sends the phone a re-encoded WebP of at most 64 KiB. Images of up to
512 KiB from an older PC, and every file that is opened, use chunk reads. The viewer
uses local blob URLs and releases them on dismissal. A paired browser can
request eligible files without further PC approval. Revocation stops further
access but cannot recall data already received.

An agent may run tools or commands as the local user. Treat phone
pairing as privileged access to the computer. Existing CLI safeguards still
matter. A compromised browser, web deployment or PC can defeat these controls.
