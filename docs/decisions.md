# Project decisions

Decisions made by the maintainer that every contributor follows. Newest
first. Architecture decisions with longer reasoning live in [adr/](adr/).

## 2027-01-01

- **Recover a fixed Claude account after a limit** (user). One selection
  should carry the interrupted conversation through the retry countdown,
  ownership and sharing prompts, then request continuation once. Require
  proof of the cutoff in this pane and of the destination login and session.
  Keep the existing manual mode. User input takes over, genuine questions
  still wait and only a separate confirmation may stop background work.

- **Resume by account** (user). New session starts the Resume list on
  All accounts for the selected folder. Include authorized profiles even
  without an open pane. Separate the account filter from the launch
  account. Group shared histories, preserve distinct copies, prefer the
  verified owner and ask when ownership is unclear. Offer to go to an
  existing pane. Keep Resume here restricted to compatible histories.
- **Rotation timing and running work** (user). Default to 85% used for
  five hours and 95% for the week. Preserve the existing five-hour setting
  on upgrade. Ignore a window for automatic rotation during the last
  20 minutes before its reset. Check both windows independently. When a
  hard limit is about to reset, wait for that account and continue there
  under the automatic resume policy. Keep waiting for background commands
  and helpers, even on a long wait. Offer a manual switch.
- **Explain account changes** (user). Show both usage windows on the phone.
  Keep the source window, usage, threshold and time to reset in rotation
  diagnostics without login details. Verify Claude's email-only copy and
  consent labels against the pinned account and organization.
- **Open new Remote sessions in Chat** (user). A new Codex or Claude Code
  pane opens in Chat even before its first transcript arrives. Keep Live
  output available on demand and respect the reader's choice as history loads.
- **Automate the handoff from a limited account to a pool** (user).
  Recognize Claude Code's limit screen so a switch can proceed without a
  manual Esc. Follow the CLI's copy and confirmation steps for the verified
  destination. Keep the manual setting and stop for an unrelated question,
  a draft or an unverified recipient. Never buy credits or save consent for
  future conversations.
- **Keep the switch independent of the phone layout** (user). Use the
  live desktop session and verify the same choices across line wraps and
  resizes. Remember which fixed pane had its turn cut short so only that
  conversation gets a continuation when it joins the pool.

## 2026-12-31

- **A pool never moves a pane in silence** (user). When the wrap-up request
  cannot reach the agent, the pane still moves after the 3-minute fallback,
  so it does not run into the hard limit, and a notification says that the
  agent was not told. Every switch and every refused pick,
  manual ones included, is logged.
- **A Claude Code pane without a turn can change account** (user). There is
  no conversation to lose, so a missing transcript is no error. After a turn,
  or without proof that there was none, a missing transcript still stops it.

## 2026-12-30

- **Review focus and spacing throughout Remote** (user). Check screenshots
  of each phone view and exercise its focusable controls. Verify padding,
  touch targets and keyboard focus when opening and closing menus, resizing
  the screen and returning to the conversation after an action.
- **Answer CLI questions in Remote Chat** (user). Keep Live output and
  keyboard controls alongside a form for the active Claude Code or Codex
  question. Choose one answer or check several where supported. Send each
  step explicitly and follow the CLI through any final review.

- **Keep Remote controls accessible** (user). A pending Codex side question
  must leave attachments, Send and Interrupt available when the regular
  message field is ready. Preserve the draft during actual approval prompts.

## 2026-12-29

- **Restore the previous desktop session by default** (user). At startup,
  open pinned workspaces in their configured order, then the other workspaces
  left open in sidebar order. Restore pane layouts and focus. Closing an
  unpinned workspace keeps it closed. Turning off session restore returns to
  pins only. The optional pre-sign-in worker still uses pins only.

- **Admin requests in Remote** (user). An agent can ask for a root session on a
  server the user has added, and the user answers with the sudo password on
  the phone or the PC ([plan](plans/remote-admin-and-push.md)). Details
  settled during the work:
  - The password is written only after sudo's own prompt with a random mark
    has arrived, never in advance. This holds for sudo, sudo-rs, `NOPASSWD`
    and a cached credential. Prompts for anything else are not supported.
  - Any answer that was started uses up one of three attempts, also when the
    connection failed. Cool-down: 15 minutes after three, 5 after a refusal or
    no answer. After a request was withdrawn it is 1, then 5, then 15 minutes,
    until a session is granted or an hour passes without a withdrawal. It
    applies to all panes.
  - Any program and the agent itself can make root permanent during a session,
    and detached processes survive its end. Both are accepted and documented.
  - An open session survives a restart of its pane, but ends when the pane is
    gone for a minute.
  - The password field on the phone is a real password input. The login code
    uses a masked text field, but keyboards may learn from that.
  - The broker ends after 90 seconds without a sign of life from the PC, so a
    dropped connection does not leave root open.
- **Remote sends push notifications** (user: "Add push notifications and add
  the feature"). The plan is [here](plans/remote-admin-and-push.md). Lead and
  developer decisions:
  - Two kinds, each with its own switch per browser and PC, off until the user
    taps: an agent waits for an answer, and an agent asks for administrator access.
  - Each kind has its own service worker scope and subscription. As of
    2026-12-30 waiting notifications can carry encrypted routing identifiers
    using web-push. Names and text stay out of the push payload. Browser-local
    lock-screen labels require opt-in.
  - Every answerable admin request or question gets a unique random wait
    token. A paired page removes an alert only after its PC confirms that
    exact wait has ended. The PC keeps a bounded settlement record in memory.
    No extra push or background access to the pairing key is needed.
  - "Waiting" is sent once per question after ten seconds, also for the pane
    focused on the PC, because its user may have left with the window open.
  - A subscription outlives the sign-in, or it would end before it is needed.
    Signing out ends it in that browser.
  - `notifyPhone(kind)` in `src/remote/desktop.ts` is the only way to send one.

## 2026-12-26

- **One installer, explicit opt-in** (user). Standard includes the Windows
  service and its runtime. Installing Swarmterm leaves Remote before sign-in
  off by default. A user can turn it on, check readiness and turn it off
  under Settings → Remote control without a source checkout or separate
  service download. An upgrade preserves the user's existing choice.

## 2026-12-25

- **Remote before sign-in works without anyone at the PC** (user). Remote can
  be the only way into a PC: after a restart nobody can sign in, type a
  password or PIN, or use another remote tool, and the phone must still get
  in. This replaces the scheduled task with a stored password.
  Lead decisions that follow from it:
  - A small Windows service starts the worker, as VNC does. It uses a
    password-free **network** logon and removes the administrator rights.
    Never a batch logon: reading a saved password in one made Windows delete
    the owner's saved passwords (measured on a test PC).
  - **A broken session, list, folder or account never cuts the connection.**
    The worker connects first and always offers a Recovery session. Only
    revoking, an administrator policy, a switched-off terminal host, Disable
    and Quit keep it away.
  - The phone may start **new** sessions before sign-in, from a fixed list of
    installed CLIs and configured accounts and never in Bypass or YOLO.
    Otherwise an expired login or a usage limit would lock the owner out.
  - While it is set up, a copy of the pairing is encrypted for the PC, not for
    the user, because Windows cannot unlock the user's secrets before sign-in.
  - Only purely local Windows accounts. Others are refused.

## 2026-12-24

- **Sessions reopened before sign-in keep their launch mode, including Bypass
  and YOLO** (user). A session must not come back stricter or looser than its
  pane. The admin policy still decides: a blocked or unknown mode means the
  session is not reopened, never that it runs in another mode. The list holds
  mode ids only. The arguments are fixed in `src-tauri/src/remote_boot.rs`,
  and a test compares them with `src/lib/templates.ts`. See
  [Remote before sign-in](remote-before-login.md).
- **Pane text reaches a network share only if the pane was started there**
  (user). Printed paths, links and reported folders on any other share are
  refused before Windows is asked about them. The backend decides from the
  pane's start folder. Mapped drive letters and WSL folders count as local.
  The rule lives in `src-tauri/src/pane_paths.rs`; new features that open a
  path named by a pane use it.
- **Tauri 2.13 clears most open advisories.** The upgrade removes the
  `unic-*` crates, `chrono` and `proc-macro-error` and moves `tao` and `glib`
  to fixed versions. Only stable 2.x releases are used, no Tauri 3 previews.
  Still open are `zvariant`, `zvariant_derive` and `zbus_names` (unmaintained,
  Linux and BSD only) until the Tauri plugins move to zbus 6.
- **portable-pty stays on 0.8.** 0.9 would drop the unmaintained crates
  `serial` and `pin-utils`, but it creates every pseudo console with
  `PSEUDOCONSOLE_INHERIT_CURSOR` and offers no way to turn that off. Windows
  then sends a cursor query (`ESC[6n`) and holds back the shell until the
  terminal answers. In a test on Windows 11 a shell without an answer had
  printed nothing after 20 seconds; with 0.8 it printed within 0.2 seconds.
  Our answer comes from xterm in the window, so a pane would hang while no
  window is attached or its history is being replayed, and the answer would
  also reach the other panes of a broadcast group. With 0.9, Windows would
  also no longer clear the screen at the start. Check a newer release for
  this flag before upgrading.
- **Shared task runner.** Ship a native Windows console runner with both
  editions so shells, agents and the desktop can share a queue across
  worktrees. Discover usable physical cores and their logical siblings
  from Windows. Keep ordinary commands outside the queue. Existing project
  wrappers take precedence. Require explicit enrollment for a compatible
  legacy queue. See the [runner guide](task-runner.md).
- **Agent permissions.** Announce the runner through existing per-profile
  MCP and hook integrations. Preserve the CLI's shell permissions. A separate
  [MCP request](task-guidance.md) can run outside that sandbox only after
  one focused desktop approval of the command, directory and limits.
  Scope task status and controls to the requesting pane generation.
- **Remote Tasks.** Share PC-wide CPU and physical memory use plus a
  read-only view of this user's queue on demand. Use connection-specific
  task labels and omit paths, commands, process IDs and approval controls.
- **Webviews are created outside commands**. A synchronous
  command runs in a WebView2 callback, and a webview created there waits
  forever for its own completion. Preview commands only enqueue; the `preview`
  thread runs each job as an event-loop task, in call order, and
  `src/lib/preview-registry.ts` sends one call at a time.
- **Main-only commands take `tauri::Webview`**. With a preview
  open the main window has two webviews: Tauri then rejects commands taking
  `WebviewWindow`, `get_webview_window("main")` returns `None`, and drag-drop
  events go to the window. `tauri::Window` would be wrong, because a preview's
  window is "main" too. Use the webview's label, and `get_window("main")`
  elsewhere (`src-tauri/tests/multi_webview.rs`).
- **App commands answer the main webview only**. Tauri allows
  them for any page or frame of a local origin, so
  `preview::main_webview_only` stays around `generate_handler!`.

## 2026-12-23

- **Fuzzing runs as property-based tests in the unit suite.** Parsers of
  text the app does not control (terminal output, clipboard sequences, links,
  Git output, saved data, phone invitations and media) have a
  `*.fuzz.test.ts` next to their normal tests. They use `fast-check` and the
  generators in `tests/fuzz.ts`. Coverage-guided fuzzing with `cargo-fuzz` is
  left out: it needs a nightly toolchain and the app is Windows only.
  CI uses a fixed seed, so a pull request never fails on an input its change
  has nothing to do with. New inputs come from longer local runs with
  `FUZZ_RUNS`, which pick a new seed each time and print it on failure. Every
  bug found gets a fixed example in the normal test file.
- **Improve the OpenSSF Scorecard result honestly.** Work on known
  vulnerabilities, signed releases, pinned dependencies and fuzzing (user).
  - Dependencies with a fix are updated. An advisory is ignored only if no
    fix is reachable and it was checked why it does not affect us. Each entry
    in `src-tauri/osv-scanner.toml` (whole lockfile) and `src-tauri/deny.toml`
    (Windows build) states the reason.
  - Every release attaches its signed provenance as `*.intoto.jsonl`.
  - The Remote gateway image is pinned by digest. Dependabot proposes updates.
  - OSV-Scanner does not run in CI. A new advisory for a crate outside the
    Windows build would block releases; `cargo deny` covers the shipped crates
    and Scorecard reports the rest weekly.
  - The OpenSSF Best Practices badge and Authenticode signing stay declined.

## 2026-12-22

- **Remote conversation controls.** Make retained terminal output readable
  from the phone, including paging through long Claude reviews. Offer a
  searchable choice of sessions to resume in the current pane. Show outgoing
  messages immediately, distinguish CLI queues from messages still waiting
  on the phone and support immediate submission when the CLI offers it.
  The phone shows one check for delivery to the pane and two for a matching
  transcript entry. Replacing an idle session and interrupting work to
  submit the queue require confirmation.

- **An agent never draws smaller than 44 columns and 10 rows.** A smaller
  pane cuts off the right side and the top. At a few columns no message field
  is recognisable, and Remote rightly refuses what it cannot prove. 44 is the
  narrowest width at which all known fields and answerable questions are
  recognised. Plain shells still follow the pane.

- **A session started from the phone goes where the most space is.** The
  selected pane decides the workspace and the account, not the place. Existing
  panes are not rearranged.

- **Remote sign-in lasts as long as it is used, at most 12 hours.** A
  browser session ends 60 minutes after its last use. A live connection to
  a PC and a tap that registers or revokes one count as use. A page left
  open does not, even though it keeps asking for the PC list. A session
  never outlives 12 hours from sign-in. The ID token only proves the
  sign-in, its expiry is not a session length.
  Trade-off: a removed group membership can keep access for up to 12 hours.
  Revoke the PC for urgent removal.

- **A phone recovers its own place, another one must ask.** The same tab
  replaces its own dead connection at once. Another tab or phone sees
  **In use elsewhere** and takes over only with **Use here**.

- **A slow or failed remote request fails alone.** Only a dead socket or a
  failed channel check ends the connection.

- **Remote sends small previews and names what is missing.** The PC renders
  image previews for the phone. Originals load on tap and videos never load on
  their own. Recent sessions, attachments and previews state a fixed reason
  instead of an empty list or a general error. A new pane keeps its draft
  when its first session ID arrives.

- **Remote controls the CLI through slash commands and menus (SWA-125).**
  User: "I need a way to interact with the CLI like in the terminal to
  switch all kinds of settings via slash. In general I need a way to
  switch the model and effort and I need to see which model is currently
  running." This replaces the fixed command list of 2026-12-20.
  - The phone may send any valid one-line slash command to a supported,
    idle agent pane, whether or not it is listed. The list comes from the
    installed CLI where it can report one. Suggestions are never a filter.
  - The chat header shows the current model and effort beside the pane
    name. Unknown shows nothing. Tapping it changes them.
  - A menu the CLI opened itself accepts a finite set of named keys and
    one line of printable text. A menu never carries an agent's approval
    request. Those keep their own confirmed answer.
  - Commands that leave the conversation, exit, sign out or loosen
    permissions, and menu choices about permissions, need a separate
    confirmation. The PC enforces it.

- **Remote input needs proof from the screen, and always offers a way out.**
  User: "At some point I cannot chat to any of the sessions. So I send
  messages, there's no responses and nothing happens." and "the app tells me
  to check the PC, so I cannot type to the agents". Lead decision while the
  user was away:
  - A message goes only into a message field the PC sees, empty. It is read
    back before Enter, and Enter must empty the field. The detected state,
    a remembered draft flag or a list of known dialogs is never the proof.
  - Every refusal names its reason and what to do from the phone. No state
    may lock a pane until somebody is at the PC.
  - Whatever covers the message field can be closed with a confirmed Esc from
    the phone, also if it was open before the phone connected. A recognised
    dialog or request also allows Up, Down and a separately confirmed Enter
    bound to the exact view. Unknown screens still accept only confirmed Esc.
  - Unsent text on the PC can be sent or cleared from the phone.
  - A message belongs to the conversation and survives a change of task.
    Commands and answers stay bound to the exact prompt they were made for.
  - Refusals are logged locally as reason codes, never with text.

- **No state may block the phone out of a pane.** User (2026-12-22): "I always
  need to have the possibility to send messages. No use case can ever block
  me out." The screen proof above stays the normal way. When it fails:
  - The phone offers **Send anyway** when the PC cannot read the message field
    or refused a message. It shows the live screen and needs a confirmation.
  - It goes without proof of the field, but only to the same pane, session and
    process, and never to the shell behind an agent that has exited.
  - Text that may already be in the field only gets an Enter. The same text is
    never pasted twice.
  - A recognized menu or approval is never typed into. Escape alone
    cannot confirm dismissal. Recheck the live screen before the first write
    and require a successful redraw before both paste and Enter.
  - The phone says that a menu is open only if one was recognized.
  - Check new CLI versions against real screens: real text, several sizes. The
    fixtures in `src/lib/fixtures/composer-screens.json` came from such a run.

- **Upgrade remote-only PCs with the remote upgrade procedure.** When the user
  reaches a PC only through Swarmterm remote, install through
  `scripts/remote-upgrade/Upgrade-Swarmterm.ps1` ([docs/remote-upgrade.md](remote-upgrade.md)),
  never by running the installer from a pane. The procedure:
  - runs a dry run first;
  - briefs the user and waits for an explicit go;
  - installs from a scheduled task;
  - checks the link and the panes;
  - waits for the user's confirmation from the phone;
  - rolls back on its own.

  A change to an app behaviour the script relies on (credential storage, reconnect, host keep deadline,
  silent installer, WebView2 process layout) updates the script and that page in
  the same change. First used for 1.33.0 → 1.34.1.

- **Tool calls in Remote open to their content.** The paired phone may show
  the recorded input and result of every tool call, formatted by kind. A page
  carries only a short summary. The PC sends the content of one call when its
  row is opened.

## 2026-12-20

- **Keep chat controls behind one chevron on entry.** Opening a chat
  leaves the conversation and composer visible. The top arrow reveals
  navigation and pane actions.
- **Reference project files and attach phone files in Remote.** Offer
  `@` suggestions for files and folders in the pane's project. Let users
  stage files and pasted screenshots locally until they send the message.

- **Offer provider-specific slash commands in Remote.** Type `/` to see
  commands for the current agent. Choosing one fills the draft. Sending
  it requires a separate tap.

- **Remote reads conversations on demand.** Show recognizable names,
  earlier pages, grouped tools and observed subagent activity. Keep the
  desktop conversation dialog limits unchanged.
- **Keep Send available during questions.** Use verified free text or hold
  the message in the current tab. Require an explicit confirmation for
  highlighted choices, interruption and destructive actions.
- **Show gallery thumbnails and navigation on phones.** Use the same
  guarded media reads for visible gallery and chat previews.

- **Paired phones show account usage and switch live conversations.**
  Show the current Claude Code or Codex account, five-hour and weekly
  usage and reset times. Use the same safe switch queue as a desktop pick.

## 2026-12-19

- **Remote control starts with a QR scan.** Enable it on the PC, sign in
  with SSO on the phone and register the PC. The phone needs an explicit
  approval of the matching number on the PC before it receives any workspace
  data. Keep browser sign-in and link copying as alternatives.
- **Open workspaces lead the remote browser.** Group panes by workspace,
  separate saved layouts and show agent activity. A working agent can
  receive steering messages. Sending and interrupting are separate actions.

- **Remote control starts with conversations.** The owner enables access
  locally and uses Rudelbruder SSO on a phone. Show existing workspaces,
  panes and session history through a live API. Keep the desktop in charge
  of all processes. A read-only live text view supplements conversation
  history. The pilot uses a paired browser and one controller at a time.
  See [the pilot protocol](../remote/README.md).

## 2026-12-17

- **A hard-limit pool switch never waits forever (SWA-124).** 2026-12-17
  (user): "fix the stuck Waiting for idle". Lead decision 2026-12-17: when a
  pool switch leaves an account that hit its hard limit or is blocked, the
  pane's subagents count as zero (the limit stopped them; their
  SubagentStop may never arrive). Draft, typing, turn and question holds
  stay, but only for `LIMITED_HOLD_MAX_MS` = 15 minutes after the switch
  was queued; past it only active typing and a hidden pane still hold. The
  account cannot run a turn anyway, so a longer hold is stale. The pool chip
  names the current hold ("Waiting: 2 subagents", "draft in input", ...).
  Lead decision 2026-12-17 (post-merge review): "limited" means the switch's
  own rotation trigger is hard-limit/blocked AND the source account has a
  live block; a pane on a blocked account rotating for another reason keeps
  the normal holds. Past the bound only stale signals are waived (working or
  blocked agent state, a dirty flag without recent keys); a draft in the
  input box keeps holding, so the user's text is never lost. The chip counts
  down ("Waiting: agent working · forced in 12 min"); `bound-reached` is
  logged only when the bound released a hold, and `failed` logs a coarse
  error class, never error text.
  Pool switch events (queued, hold changes, switched, dropped, failed, bound
  reached) go to `diagnostics/pool-rotation.log` in release builds too
  (256 KB, one old file; enums and durations only, never prompt text).

## 2026-12-16

- **Round robin removed (SWA-121).** 2026-12-16 (user): Round robin account
  selection removed; account pools replace it; stored round-robin values load
  as Default.

## 2026-12-13

- **Full pool is shown, not silent (SWA-119).** After the v1.31.0 smoke test:
  threshold crossed with no other account free still keeps the pane working
  (2026-12-11), but the header shows "No free account" and the bell reports
  it once per limit window, on the existing "all accounts used up" switch
  (no separate switch).
- **`agent:limit` stays bound to the pane's session only (SWA-119).** Binding
  it to the open turn in the completion ledger was dropped: an auto-compaction
  mid-turn sends `SessionStart`, which forgets the open turn, so a real limit
  after it would no longer rotate; and a nested `claude` opens its own turn
  anyway. The pane process is not a trust boundary; a forged block is
  cleared with **Clear limit** on the pool card. Known limit in
  `docs/security-model.md`.

## 2026-12-11

- **Account pools despite the provider terms (SWA-111/112).** Rotating a
  pane across several Claude subscriptions to continue past a usage limit is
  wanted. Reviewed beforehand: Anthropic's Usage Policy (effective
  2026-12-08, "Do Not Abuse Our Platform": intentionally bypassing
  restrictions within the products; creating multiple accounts to circumvent
  product guardrails) and the Consumer Terms §3/§4 (usage limits are
  technical restrictions). Read literally, the rotation falls under this, and
  accounts could be suspended. The maintainer accepts this risk knowingly
  (decision 2026-12-10). Pools stay opt-in; the user guide will say so when
  the feature becomes visible (SWA-116). OpenAI's terms are checked before
  Codex pools (SWA-117).
- **Pool rules (SWA-112).** Phase 1 is Claude only; the provider is stored
  with the pool. An account is available when it is logged in and BOTH the
  5-hour and the weekly window are below the pool's threshold (default 90 %).
  A usage sample stays valid until its reset, however old (an unused account
  does not grow; the target is checked again right before a switch). An
  expired window counts as free. Anything only partly known (one window,
  unchecked login) ranks after the known-available members. An account may
  sit in several pools; its state (usage, login, block) is shared by every
  pool and pane. Pools and blocks live in `account-pools.json` beside the
  profiles, under the same lock: deleting a profile removes it from every
  pool. Usage outside Swarmterm (for example claude.ai) is not seen.
- **Pool usage is polled, not taken from the status line (user decision
  2026-12-17, SWA-123).** Claude usage used to reach Swarmterm only through
  its own status line, so with any other status line installed pools never
  saw a number: no wrap-up notice, no switch at the threshold. Swarmterm now
  fetches the 5-hour and weekly usage of every pooled Claude profile itself,
  also of members no pane uses: Rust reads the profile's access token, asks
  the usage endpoint Claude Code itself uses (`api.anthropic.com`), and drops
  the token (never refreshed, logged or returned). Every 5 minutes; only a
  failed status call backs off (doubling, up to 30 minutes). The original
  90 s near-threshold mode is superseded by the mod entry below. An expired
  token or an empty answer leaves usage unknown (fail-open, no backoff): an idle profile whose token expired stays unknown until its
  CLI runs again, as does a login kept outside `.credentials.json` (macOS
  Keychain). Status-line samples still count; the newer sample wins. While
  pools are locked (Corp edition, `DisableAccountPool`) no call is made.
- **Running Claude panes report usage through a Swarmterm mod (user decision
  2026-12-17, SWA-123).** Swarmterm ships a small Claude Code mod
  (`resources/claude-mod`) and loads it into every Claude Code pane it starts
  via `CLAUDE_CODE_PLUGIN_DIRS` (appended to a value the user set). On each
  rate-limit movement it sends the 5-hour and weekly percentages and resets
  to the pane's own loopback `/status` with the pane's bearer, the same query
  the status line uses, so usage arrives with any status line. The endpoint
  poll above stays for pooled accounts without a running Claude pane and for
  members whose panes do not report (newest sample older than 10 minutes,
  e.g. Claude Code < 2.1.350, or an idle pane: the mod reports only on
  rate-limit movement, and refreshing an idle pane's stale sample is wanted,
  lead decision 2026-12-17), every 5 minutes (the 90 s near-threshold mode
  is dropped). The mod is written to the local app data once per app version
  and mod content, at app start in the background (bounded retry; a Claude
  pane spawned during that install's first attempt waits at most 1.5 s for
  it, lead decision 2026-12-17; its version comes from the boot-time setup
  ensure the spawn already waits for), and loaded only for Claude
  Code >= 2.1.350, only while the MCP server runs (`DisableMcp` off) and
  never while pools are locked (Corp edition, `DisableAccountPool`). Other
  versions' mod folders are removed only after 14 days unused, so another
  running Swarmterm version keeps its mod.
- **Pool UI (SWA-116).** Picking a fixed account in a pooled pane's account
  menu leaves the pool; moving to another member is "Switch now". "Skip"
  passes over the next target this cycle, never the current account. The
  first pool needs a one-time confirmation of the terms risk, stored locally
  (`localStorage`). Notification switches for pool events are global
  (Settings → Notifications). The Corp edition locks pools
  (`DisableAccountPool` built in, `docs/editions.md`); while locked the pool
  list reads as empty and the file stays untouched.
- **Which limits rotate (SWA-114).** Only the 5-hour (also printed as
  "session") and the weekly subscription limit rotate a pooled pane and block
  the account. The Opus/Sonnet model limits are ignored: no rotation, no
  block. API throttles (`Request rejected (429)`, `Server is temporarily
  limiting requests`), auth, billing and server errors never rotate. Claude
  Code reports all of them as `StopFailure` with `error: "rate_limit"` or
  other classes, so the hook CLI classifies the message text by its exact
  prefix and sends only the window and the reset time; a text it does not
  recognise (for example after a CLI update rewords it) fails safe: no
  rotation, the pane idles as before. Never interrupt a running turn, one
  rotation per limit cycle, a failed switch keeps the old account with no
  retry, and the one continue prompt after a switch is fixed English.
- **Wrap-up notice before a pool switch (SWA-113).** When either usage
  window of a pooled Claude pane's account reaches the pool's threshold and
  another member is usable (an `unknown` one counts), the agent gets ONE
  fixed English notice per cycle: start no new large work, let subagents
  finish or stop them at a safe point, write one handoff file per unfinished
  task or subagent into a Swarmterm folder, then end the turn. No next
  account = no notice; the pane keeps working. The notice goes in on the
  agent's next main-session tool call (hook `additionalContext`, so it reads
  it while still working; subagent tool calls never take it) or, if the
  agent is idle first, as a pasted prompt — never both. The handoff folder is
  `%LOCALAPPDATA%\com.apooooh.swarmterm.gn\handoffs\<session id>`, built
  by the app (never inside a git checkout, never a link); folders are
  removed 14 days after their newest file.

## 2026-12-10

- **Queued subscription switch (SWA-110).** A switch on a busy pane is
  queued and shown on the pane, never refused, and runs only once the pane
  is truly done: no turn, no open question, no running subagent, no unsent
  text, no typing. Never forced on a running turn. After a switch the
  conversation resumes in full without Claude Code's summary question by
  default; the setting can bring the question back, and no summary option is
  offered. Background shells started by the agent are not detected and end
  with the switch (documented limit). The pending switch is not persisted
  across app restarts. The account pool (SWA-111) builds on this path.
- **Answering "This session belongs to another account" (SWA-110).** Claude
  Code 2.1.3xx records the account a session started with and asks before
  resuming it under another login. After a switch Swarmterm answers that
  dialog once with "Copy to … and continue" (user decision): only in the
  generation the switch started, only for the exact three-option dialog,
  stopped by a keystroke of the user while the dialog is open, and not at all with "Let Claude Code
  ask". The transcript's account record is never rewritten.
- **Confirming the share question (SWA-110, user decision).** When the new
  account belongs to another organization, Claude Code then asks "Copy this
  session to …? … Its organization's admins may be able to read it." with
  "Go Back" preselected. Swarmterm confirms "Continue" as well, under the
  same rules (exact dialog, switched generation, a key from the user stops
  it). The user chose this over leaving the confirmation to them or blocking
  cross-organization switches, accepting that the history and the files
  Claude read go to that organization without a further question. "Let
  Claude Code ask" turns it off together with the first answer.

## 2026-11-15

- **Team package (SWA-98).** Swarmterm ships no team rules and no source; the
  user enters an `https` Git URL or a local folder and Swarmterm runs only the
  package's `install.mjs` (install / update / uninstall / check), each writing
  run after a `--dry-run` preview and confirmation. No SSH sources in the first
  version. The Corp edition locks the feature (`DisableTeamPackage` built in),
  like the companion download.

## 2026-11-11

- **Status line templates (SWA-92).** The Claude status line offers
  Compact, Extended and Detailed (the maintainer's own line as reference),
  plus Off. Schemes Subtle, App theme and High contrast; vibrance only on
  App theme, never fading warnings. Animation limited to Off / a subtle
  spinner (no blinking or pulsing). The line wraps by segment to `COLUMNS`.
  Codex gets the same three templates as `tui.status_line` item lists from
  a per-version whitelist; Swarmterm keeps the previous values and never
  overwrites a list the user changed. Own Settings category; the setup
  assistant shows only the templates. Agreed with Codex in the War Room
  (2026-11-09).
- **Hook-reported media is stamped like printed media** (lead decision).
  `media:detected` carries the file's `mtimeMs` and `size` from the same
  existence check, so a Read/Write of a file overwritten in place refreshes
  the gallery entry and is announced again, exactly like a reprinted path,
  while an unchanged one stays silent. Screen and hook share one per-pane
  record, so the same version is never announced twice. Both values are file
  metadata of a path that is already sent; no content crosses the port.
  Accepted gap: an entry the user opened or pasted (no stamp yet) adopts the
  first detected stamp silently, so an overwrite before any detection of it
  is not announced. A version with an older mtime never replaces a newer
  recorded one (a late lookup must not roll back an overwrite), so a file
  replaced by a copy that keeps an older mtime (Explorer copy, `Copy-Item`,
  `cp -p`, restore from backup) or after the
  clock went backwards is not refreshed until a newer mtime appears. Agent
  screenshot overwrites write fresh files, so their mtime moves forward.
- **Agent media detection uses the Claude hook; the hook forwards media
  paths and cwd, never content.** Passive media detection missed most images
  agents and their subagents open (collapsed tool lines, subagent calls that
  never reach the screen, wrapped long paths, relative names after a `cd`).
  So the `swarmterm --hook` contract is widened: on `PostToolUse` of `Read`
  or `Write` it forwards the tool input's `file_path` when that is an
  absolute local path (at most 1024 characters) with an image/video
  extension, and on every `PostToolUse` the agent's current `cwd` (absolute,
  same bound). Nothing else from the tool input or response is read into a
  struct; file content never crosses the loopback port. The app checks the
  path like a printed one (existing media file, not allow-listed) and keeps
  the cwd in memory per pane only, to resolve relative names printed on
  screen when the pane's start folder has no such file. Screen detection
  also joins absolute paths Claude Code hard-wraps at the pane edge.
- **A nested agent session in the same pane also counts for media** (lead
  decision). A `claude` started inside a pane inherits the pane's bearer, so
  its hook posts reach `/hook` as that pane: its media path is detected and
  its cwd updates the pane's agent cwd, although its status signals may be
  ignored (Codex panes). Rationale: the file must still exist, is checked by
  kind, is never allow-listed or opened without a click, and the nested
  agent's images are wanted in the pane's Media gallery.

## 2026-11-09

- **Local hang diagnostics; dumps are opt-in.** After the installed app was
  reported "not responding" twice (SWA-85), Swarmterm records UI stalls
  locally. The stall log (`diagnostics\ui-stalls.log`: time and duration of a
  stall of 2 s or more, no content) is always on. A minidump per stall is
  opt-in (Settings → Terminal → Diagnostics, off by default), written by a
  separate process, kept on the machine and never uploaded. The admin policy
  `DisableHangDumps` locks it, and the Corp edition has it locked (built
  in), because a dump can hold terminal text from memory. The no-telemetry
  decision of 2026-10-29 is unchanged: nothing is sent.
- **Media without range requests is limited to 32 MB** (SWA-85). The webview
  copies a whole-file answer on the UI thread, so the window stalls in
  proportion to the size (250 MB measured 0.6 s). Larger images show *Open in
  default app* instead of the in-app viewer; videos stream in ranges and are
  unaffected.
- **No installation from inside the app.** First-run setup (SWA-83) explains
  a missing prerequisite or agent CLI and shows the vendor link and the
  install command to copy. Swarmterm never installs anything itself and never
  types an install command into a pane, not even one that waits for Enter.
- **Agent config only for installed CLIs.** Swarmterm writes hooks, MCP
  entries and the status line only for an agent CLI it finds, or into a
  profile that already holds Swarmterm entries (to keep repairing them).
  Outcomes are shown in Settings → Setup; only a real failure reaches the
  bell.
- **Blocked prompts come back masked, automatically** (user decision,
  SWA-88). When data-shield's guard blocks a Claude Code prompt, it reports
  the masked version to `POST /resubmit`; Swarmterm clears the restored
  plaintext from the input box (Esc Esc, never Ctrl+C), puts the masked
  prompt there and sends it — nothing interactive. "Put back only" and "off"
  stay selectable in Settings → Terminal → Agent safety. A key typed in the
  pane since the Enter wins: nothing is replaced, the pane offers the masked
  prompt to copy. Corp puts it back but never sends it
  (`DisablePromptResubmitSend` built in); `DisablePromptResubmit` turns it
  off. The self-injection safeguards stay (bound to the prompt edge and the
  blocked prompt's fingerprint, once, 10 s, refused after a tool call, a
  mask placeholder required); only where it cannot be done safely
  automatically does the pane fall back to a copy button; the
  remaining risk is described in `security-model.md`.
- **Automatic send stays the default despite the self-injection risk**
  (user decision 2026-11-09, SWA-88 review). A review showed that a process
  inside the pane can fake a block (its own prompt edge with a chosen
  fingerprint, then `/resubmit`), so the route is no trust boundary. The
  user kept "put back and send" as the default everywhere; instead the
  renderer was hardened: the resubmit needs a real Enter of the user in that
  pane seen by the renderer (≤ 15 s, once — the anchor) and a visible
  restored draft; a draft that reads back exactly (one row) must also match
  the fingerprint, while multi-row, wrapped and "[Pasted text …]" drafts are
  resubmitted without that comparison (user decision 2026-11-09), re-checks of typing, IME, setting and
  pane before every Esc/insert/Enter, and at most one attempt with Enter per
  pane every 30 s; fingerprints expire on a timer after 10 s. The remaining
  risk is documented in `security-model.md`; `DisablePromptResubmitSend` /
  `DisablePromptResubmit` and the setting stay the way to switch it off.

## 2026-10-29

- **Claude Code "Auto" counts as a dangerous launch mode.** Auto turns the
  per-action prompts off and lets Claude's own classifier approve, so it is
  treated like Bypass/YOLO: confirmation dialog, red badge, not inherited by
  `worktree.spawn` workers unless the user setting allows it, and blocked by
  `DisableBypassModes` (always on in the Corp edition), in Rust too. The
  backend launch-line check is a guard against mistakes, not a sandbox.
- **`DisableWarRoom` policy; Corp does not lock it.** A new REG_DWORD
  `DisableWarRoom` turns the whole War Room off (joins, the user's sends and
  every `war_room.*` MCP tool are refused in Rust). The Corp edition does not
  compile it in: Corp already blocks `execute`, and probes plus `read_peer`
  are core workflow there, so the War Room stays lockable by policy only.
- **MCP bearer token is a per-pane secret, not the pane id.** `war_room.list_peers`
  shows pane ids, so `SWARMTERM_SESSION` is now a random secret minted per
  spawn (rotated on respawn) and mapped to the pane id in the backend; every
  writer keeps referencing the variable, so no config migration is needed.
  Panes reattached from the terminal host that an older build created keep
  their id as bearer until their next respawn.

- **Administrator policy keys.** Organisations lock features through
  `HKLM\Software\Policies\SwarmtermGN` (and HKCU; HKLM wins per value), read
  once at start: `DisableBypassModes`, `DisableWarRoomExecute`,
  `DisableWorktreeSpawn`, `DisableMcp`, `DisableCompanion`,
  `DisableModelDownload`, `DisableRoutineCommands`, `DisablePreviewBrowser`
  (REG_DWORD 1), `EnvPolicy` (`default`|`strict`, forces the filter on and
  drops the user's allow list) and `EnvAllow` (REG_MULTI_SZ). Every lock is
  enforced in Rust at the point of action, never UI-only; unknown or invalid
  values are ignored and logged. A later `corp` build reuses the same layer
  with compiled-in locks. See [admin-policy.md](admin-policy.md).
- **The user decides whether spawned workers inherit Bypass/YOLO.** Settings →
  Terminal → Agent safety, default off (workers start in a confirming mode).
  On: a `worktree.spawn` worker of the same agent inherits the requester's
  bypass mode, still badged red. `DisableBypassModes` forces it off.

- **Independent project.** Swarmterm GN started as a fork of
  [duongducnguyen/swarmterm](https://github.com/duongducnguyen/swarmterm) and
  is now its own project. It is not based on or synced with upstream; upstream's
  website, policies and releases do not apply. Do not merge from upstream as a
  routine; port individual changes deliberately if ever needed.
- **No telemetry.** The application sends no telemetry, analytics or usage
  data. The release workflow fails if an analytics endpoint appears in the
  executable.
- **No self-update.** No updater plugin, no update checks for the app itself.
  New versions are installers from GitHub Releases or IT software
  distribution.
- **Privacy and terms live in the repository.** There is no project website.
  [PRIVACY.md](../PRIVACY.md), [TERMS.md](../TERMS.md) and
  [SECURITY.md](../SECURITY.md) are the authoritative documents and must be
  updated in the same change as any behaviour they describe (new network
  connection, new stored data).
- **Secrets are not passed to panes by default.** Panes and command routines
  get the application environment without secret-looking variables
  (Settings → Terminal → Environment); passing them is an explicit opt-in.
- **Media thumbnails auto-load** (since 1.25.4). Images detected in pane output
  show their thumbnail in the Media strip without a click; the panel never
  opens by itself.
- **Supply chain checks.** CI runs `cargo deny` and `npm audit`; every release
  ships CycloneDX SBOMs with checksums. Licence or advisory exceptions need a
  written reason in `src-tauri/deny.toml`.
- **Supply-chain hardening (P10, 2026-10-29).** Workflow actions pinned to
  commit SHAs (Dependabot bumps them), `permissions: {}` at workflow level,
  Rust toolchain pinned in `rust-toolchain.toml`, `--locked` cargo, npm
  installs with `--ignore-scripts` (only esbuild rebuilt) and
  `npm audit signatures`, CodeQL and OpenSSF Scorecard, signed build
  provenance for every release asset, REUSE compliance (`REUSE.toml`,
  `LICENSES/`). No installer code signing and no OpenSSF Best Practices
  badge (user, 2026-10-29). Rust third-party notices come from the release
  SBOMs, not a generated `cargo about` file: one source, nothing to keep in
  sync. Admin-only GitHub settings live in `docs/maintainer-todos.md`.
- **Release CSP (2026-10-29).** The release CSP drops the dev-server entry
  (`ws://localhost:1420`, now `devCsp` only) and plain `http:` images;
  Markdown previews still load remote `https:` images (a preview feature,
  listed in PRIVACY.md). `freezePrototype` stays off until it is tested
  against xterm.js, CodeMirror and the other renderer libraries.
- **README covers all features.** The README is a short, scannable
  GitHub-style overview: features list, install, quick start, security and
  privacy, build, origin, licence. Details stay in the user guide.
- **Enforcement for organisations.** Administrator policy through the
  registry (see the 2026-10-29 entry above) plus a separate Corp edition.
- **Corp edition contents** (user decision 2026-10-29, contents chosen by the
  maintainer). Swarmterm GN Corp compiles in `DisableBypassModes`,
  `DisableWarRoomExecute`, `DisableCompanion`, `DisableModelDownload` and
  `EnvPolicy=default`, and compiles the buzzkey installer/updater and the
  speech model download out. Command routines, `worktree.spawn`, the web
  preview and MCP stay available and policy-lockable: they are core workflow,
  run only what the user starts and fetch no code. The registry policy applies
  on top and can only add locks. Both editions' differences are documented in
  `docs/editions.md` (user requirement: describe the versions clearly).
- **Corp identity** (2026-10-29). Corp has its own identifier
  `com.apooooh.swarmterm.gn.corp` and product name "Swarmterm GN Corp"
  (`src-tauri/tauri.corp.conf.json`), so both editions install side by side
  with separate settings and single-instance locks, a Standard install's
  settings cannot reach a Corp one, and IT can tell them apart in software
  inventory. Settings are not migrated. Every release publishes both
  installers.
- **Corp installs per machine** (lead decision 2026-10-29). The Corp
  installer uses NSIS `installMode: "perMachine"`
  (`src-tauri/tauri.corp.conf.json`): it needs administrator rights and
  installs to `%ProgramFiles%\Swarmterm GN Corp\`, which users cannot write,
  so a user cannot swap the executable. The Standard installer stays per user.
  Settings and data stay per user in both editions.
- **Direct merges, no pull requests.** Feature branches are merged into `dev`
  locally and `dev` is pushed directly; releases merge `dev` into `main` the
  same way (`docs/release-process.md`). Branch rulesets therefore only block
  deletion and force-push, and do not require pull requests or status checks.
- **Debug builds start in the background** (user decision 2026-11-09,
  SWA-84). Scripts, the testlab and agents in panes start debug builds while
  the user works elsewhere, so a debug build shows its main window without
  focus and at the bottom of the z-order (`HWND_BOTTOM`, behind every window,
  only on the first reveal). `SWARMTERM_DEV_HIDDEN=1` keeps it hidden for
  unattended runs driven over CDP. Release builds never read the variable
  and keep showing the window in front. Tray "Show" and a second launch
  still bring the window forward in every build.
- **Account pools on the phone** (user, 2026-12-22). The Remote app offers the
  desktop's account and pool controls: pick an account or pool from a bar that
  stays visible at the top of a chat, steer the rotation, configure pools, and
  start sessions in a pool. Signing in to accounts stays on the PC.
- **Remote before sign-in is opt-in and experimental** (lead decisions
  2026-12-24, on the user's order to fix all review findings; the user merges
  and deploys only after full tests and an independent approval). Only the
  set-up script switches it on (a service, see 2026-12-25). The worker
  has its own terminal host, so panes the user opens never run in session 0.
  A takeover depends on the sessions, not on Remote being paired. After a
  crash, a sign-out, an install or an upgrade the worker returns. After Quit
  it stays off until the next restart. The installer ships the worker file in
  the Standard edition only (`docs/remote-before-login.md`).
- **SwarmTerm Remote as an installed app** (user, 2026-12-30). iPhone and Android
  are both required. The icon stays the current `>_` sign, not the desktop logo.
  One paired phone at a time is fine for now. Notifications should show the app's
  name and icon, not the browser and the address, which only a phone can prove.
  Defaults of the plan (lead): the name is "SwarmTerm". The install card is in Settings,
  plus one dismissible hint after the first pairing. The page never opens an install
  prompt by itself, has no service worker of its own and caches no part of the app.
- **Account switching survives an app restart** (user, 2026-12-31: "properly fixed").
  A running pane keeps its pool and can change account without a new message.
  Lead decision on how: the open conversation is taken from Claude Code's own
  live record, bound to the pane's process and its start time. A saved or
  startup session id alone is still never enough to move a conversation. When a
  switch is refused, the phone names the reason and the next step.
