# Changelog

## [Unreleased]

## [1.37.14] - 2027-01-01

- After Windows sign-in, **Move to desktop** on the PC or phone can restart
  an idle pre-login pane with desktop tools and resume the same conversation.

- After a verified Claude limit, selecting another fixed account can
  continue the interrupted turn without dismissing the retry countdown.
  Detected background work waits for completion or **Switch now**.
- Full-conversation mode recognizes the shorter personal-account copy
  warning and wrapped Claude dialogs. A changed recipient stops automation.
- Accepted fixed account changes survive brief phone disconnects during
  the first five minutes. The account picker shows recovery progress.
- The phone Tasks button matches the other pane switcher controls.

## [1.37.13] - 2027-01-01

- New session can find conversations across accounts in the selected
  folder, including profiles with no open pane. Filter by agent or
  account, choose the launch account, or go to a conversation already open.
- Resume finds Claude histories whose first message crosses the initial
  scan boundary or whose first directory record names a subfolder.
- Claude Code pool switches wait for detected background commands and
  helpers. You can choose a manual switch if the work can stop.
- Pools have separate five-hour and weekly thresholds, initially 85% and
  95%. Existing pools keep their five-hour setting. A window that resets
  within 20 minutes no longer triggers an automatic move.
- Remote shows both usage windows and explains which one triggered a move.
  Rotation logs distinguish a source reset from an unavailable destination.
- Swarmterm now verifies Claude's copy and sharing prompts when they show
  only the email address, including when it wraps onto another line.

## [1.37.12] - 2027-01-01

- Remote opens new Claude Code and Codex sessions in Chat before the first
  message. If you choose Live output, it stays open when history arrives.
- After a fixed Claude Code account hits its limit, you can join a pool
  without pressing Esc to dismiss a recognized retry countdown. This works
  whether or not the original account belongs to the pool.
- In full-conversation mode, Swarmterm verifies the destination and answers
  Claude Code's one-time copy and sharing prompts, even when account details
  wrap or the pane changes size. A draft, an unrelated question or an
  unverified destination still pauses the handoff.
- Swarmterm asks Claude to resume the interrupted turn once, even if the
  copy prompt appears only after the first message. Other idle sessions on
  the same account stay idle. Restarting Swarmterm before joining the pool
  clears the record of which fixed session was interrupted.

## [1.37.11] - 2026-12-31

Changes since the last published release, 1.37.9, including local build 1.37.10.

### Accounts

- A Claude Code conversation can change account again after the agent has worked in another folder. Such a conversation, copied by an earlier switch, was refused with "Cannot verify the conversation and working folder" every time.
- After Swarmterm restarts, a running Claude Code pane stays in its account pool, and its account can be changed without sending a message first. Swarmterm reads which conversation is open from Claude Code's own live record. With an older Claude Code, and for Codex, a new message is still needed.
- The request to wrap up before a pool switch is sent in narrow panes too. It could stay unsent in the input box, count as your draft and block the switch for hours.

### Remote chat

- The phone says why an account cannot be changed or why a switch failed, and what to do about it.
- Sending a message and clearing a draft work while Claude waits for a usage limit to reset in a narrow pane. The shortened status line was taken for an open menu.

## [1.37.10] - 2026-12-31

### Accounts

- Automatic pool switches are announced again, and the agent gets its prompt to continue on the new account. Restarting the pane could discard the finished switch before it was recorded. It also continues in the copy Claude Code makes for another login when Swarmterm answers that question. If you answer it yourself, a notification says that no prompt was sent.
- If the agent cannot be asked to wrap up before a pool switch, for example because of unsent text in its input box, a notification now says so. The pane still moves once it is idle.
- A new Claude Code pane can change account before its first message. It failed with "Conversation unavailable". A pane whose conversation has started but has no transcript still stays on its account.
- The local account switch log now includes manual switches and whether the agent received the wrap-up request.

## [1.37.9] - 2026-12-31

### Remote chat

- Installed Android builds of Remote request a dark background behind the gesture bar on supported browsers. Chat controls stay above the navigation inset.
- The message box, its rounded border and the Send button stay above the phone’s navigation area after sending or dismissing the keyboard.
- The session title and controls stay visible when the mobile keyboard shifts the page. The chat follows the visible screen when you rotate the phone or return to the app, while pinch zoom stays under your control.

This fix is in the Remote web app. If you host your own gateway, rebuild and deploy the web assets. The Windows installer alone does not update the phone site.

## [1.37.8] - 2026-12-31

Changes since the last published release, 1.37.6, including local build 1.37.7.

### Remote settings and layout

- Settings now has separate General and Notifications tabs. Adjust text from 14 to 24 with a slider or step buttons and preview the result. Chat and Workspaces can follow the app size or use independent sizes. Existing larger chat sizes carry over.
- Changing text size keeps the message or workspace you were reading in view. Settings stays open when rotating between drawer and sidebar layouts.
- Collapsing the current workspace highlights its name without leaving a double border after a tap. Keyboard focus remains visible.

### Phone notifications

- Choose which questions, permissions, plan approvals, account transfer prompts, continuation prompts and other input requests reach each phone. Existing input subscriptions keep all categories enabled.
- Opt into five-hour and weekly warnings, limits and resets for Claude Code and Codex. Set warning levels and exclude individual accounts without changing automatic switching.
- Follow Claude Code pool capacity, switching and recovery. Account health alerts cover sign-in problems and supported Claude Code billing and usage check failures.
- Open the affected chat or a read-only account summary from an alert. Administrator requests open for review and still require approval. An active browser suppresses its own alerts while other subscribed devices can receive them.
- Choose separately whether chat and account names can appear on the lock screen. When a name is hidden or unavailable, the alert explains what tapping opens without showing a PC identifier.

The new notification controls require an updated Remote gateway, phone app and desktop. Existing gateways keep the basic controls.

### Remote chat

- Leaving chat search restores the reading position in Codex and Claude Code. Delivery checkmarks stay right-aligned with a full-size tap target on narrow screens.
- Codex now accepts longer custom answers in narrow side questions. The form checks how text wraps before sending and explains when to shorten the answer or widen the terminal. Wrapped numbered lines stay part of the answer.
- An image sent without a caption can now show two checks when Codex saves it in the conversation. A typed image placeholder alone cannot confirm delivery.

## [1.37.6] - 2026-12-30

Changes since the last published release, 1.37.4, including local build 1.37.5.

### Remote chat and notifications

- Remote can open a chat even when the browser blocks service worker access. Notification features still require browser support and permission.
- Remote clears stale **Queued in CLI** labels when a queue drains or changes, including for image-only sends. Remote keeps unmatched uploads in chronological order when timestamps are available and avoids assigning a double checkmark to indistinguishable uploads.
- Remote dismisses answered agent alerts and resolved administrator requests when the phone reconnects or wakes and the same desktop confirms they ended. Older notifications and requests the desktop can no longer verify, including after a desktop restart, stay visible.
- Remote can show the last reported conversation after a desktop restart while an idle Codex or Claude pane reconnects. A label distinguishes saved history until the CLI confirms the active session. The preview requires the same process, account and folder and cannot authorize account switching. Existing panes need one fresh CLI session report after upgrading before a preview can be saved.
- Remote aligns sent and saved checkmarks with the right edge of the message text while keeping the full tap target for delivery details.

### Local release checks

- If the Rust compiler cache disconnects, local checks wait three seconds and retry once. A second disconnect bypasses the cache for that command only.

### Accounts and session transfers

- Claude Code pool switches recheck the selected profiles, pool and live conversation before copying or restarting. Pausing holds queued moves. Drafts, typing and open questions prevent unattended switches.
- Swarmterm verifies the selected login and organization before answering recognized Claude sharing prompts. If a conversation cannot be copied, the pane stays on its current account. A failed transfer on Windows rolls back newly copied companion files when they can still be safely identified.
- Usage updates and limits follow the login that reported them. The five-hour and seven-day budgets each show when that window was last checked. Late readings cannot overwrite newer windows. Changing login clears the old block. Codex ignores usage from imported sessions and unrelated quota buckets.
- Reset waits distinguish panes with copies of the same conversation. They survive pauses and verified restarts, remember when work already resumed and respect Claude's own scheduled retry. If a surviving pane cannot verify its session, automatic switching and continuation stay off. Once the CLI confirms the session, you may need to rejoin the pool. Swarmterm checks the resumed conversation before sending a continuation.
- Resuming a session from the welcome screen keeps the selected account through setup and asks you to review the choice if the login changes.
- Stale pool edits are rejected. Locked installations leave the pool file alone.

### Remote

- Opening a chat keeps the latest message in view as its contents finish loading, including with the workspace sidebar open. Scrolling up still pauses automatic following. The controls for loading earlier messages and Live output stay visible on compact screens.
- A Codex side question keeps its selection while the timer or output updates. Live output keeps Enter confirmation valid for the same choice. A changed question, option or highlighted answer requires a fresh review.
- After standby, the installed app can sign back in through Rudelbruder and return to the same view after a confirmed idle timeout. Drafts and explicit sign-outs stay protected. Settings explains how phone links open.
- Remote shows all configured profiles and preserves the workspace account or pool choice when opening a pane. Pools with unavailable members require review on the PC.
- Clean Docker builds of the gateway now include the push notification module.

### Security

- Updated zbus to 5.19.2 and zvariant to 5.15.2 for RUSTSEC-2026-0724, RUSTSEC-2026-0740 and RUSTSEC-2026-0741. These D-Bus dependencies are absent from the Windows build.

## [1.37.4] - 2026-12-30

Changes since the last published release, 1.36.8, including local builds 1.37.0 through 1.37.3.

### Desktop and upgrades

- Swarmterm now reopens the workspaces and panes you left open by default. Pins open first, followed by other workspaces in sidebar order. Swarmterm restores the active workspace and focused panes. Turn off **Settings → Workspaces → Restore previous session on startup** to open only pins.
- Session restore keeps open layouts even beyond the usual 24 saved workspaces. Closing an unpinned workspace keeps it closed. Welcome waits for startup checks and explains when a workspace cannot reopen. The first ordinary launch without a previous session record opens only pins.
- The remote Windows upgrade script now reopens unpinned workspaces and checks that surviving terminals actually reattached before accepting an upgrade. It keeps a separate record of open workspaces even when normal session restore is off and attempts rollback if verification fails.
- Remote before sign-in checks the gateway’s desktop WebSocket connection without interrupting the active connection. Only pinned workspaces supply saved sessions for the pre-sign-in worker.
- Standard edition adds optional **Admin requests** for configured Linux servers. Review the server fingerprint, pane and reason on the PC or paired phone, then approve with the sudo password or deny. Password entry keeps focus even if a pane asks for it. The PC title bar and phone show the active session with **End now**.
- Admin requests are off by default. Setup uses PuTTY, Pageant and the included `scripts/sudo-run` client. Requests expire after five minutes and active sessions have idle and absolute time limits. While access is open, any program using that server account can run root commands. See the [admin setup and limits](https://github.com/apoOooh/swarmterm-gn/blob/v1.37.4/docs/user-guide.md#admin-requests).

### Remote chat

- Optional chat timestamps show local time beside **You** and the agent’s name. Turn on **Settings → This browser → Show message timestamps**. The setting is off by default.
- In **New session**, choose **Start fresh** or **Resume existing**. Search inactive Claude Code and Codex conversations for the workspace folder and its open profiles. Check the account and last activity, then **Resume in new pane** to keep the current chat open. Requires an updated desktop after Windows sign-in. The PC checks for already-open conversations and revalidates the original account before launch.
- Answer supported Claude Code and Codex questions directly in Chat. Choose one or several options, enter text where supported, and work through follow-up questions and review screens. Use **Wait for chat** to hold a separate draft and **Send all** to confirm supported multi-step answers. A changed question requires a new selection. Remote never automatically retries an uncertain answer. Live output and keyboard controls remain available for other prompts.
- Resizing a terminal could leave hidden characters beyond the visible columns. Remote now reads the visible grid at any width, preventing false PC draft warnings and repeated refusals to send. **Send anyway** keeps the reviewed confirmation steady during polling and rechecks the target before delivery.
- Remote distinguishes a phone paste awaiting Enter from a different PC draft. **Press Enter anyway** reviews the phone paste. A changed PC draft needs its own review. Menu choices and manual Enter also keep a stable preview while the screen refreshes.
- Touch and keyboard focus, spacing and scrolling are fixed across dialogs, menus, attachments, account pools and compact controls. Short screens keep fields and actions reachable. Choosing **Keep** after a pool deletion prompt no longer saves edits. Pending actions guard against duplicate taps.
- The pane switcher opens on its title and groups Settings, Tasks and Close together. Keyboard focus stays visible in chat search, question forms, drawing tools and task controls. If a conversation cannot resume, keyboard focus returns to Refresh. Focusing **Earlier messages** or **Earlier output** no longer scrolls the control out of reach. **Latest** leaves delivery errors visible above the keyboard.
- Remote Live output keeps confirmations stable through status changes and brief screen refreshes. Use **Answer with keyboard** when a CLI screen is unfamiliar. Remote clears an uncertain delivery warning when the message appears in chat.
- On narrow phones, the agent bar shows a compact count and gives the current agent name more room.
- Remote keeps attachments, Send and Interrupt available in Chat and Live output when Codex has a pending side question but its message field is ready. Fixed overlapping controls on narrow phones and recognition of wrapped Codex status lines and warnings.

### Phone app and notifications

- **Reload app** and **Update ready** return to the underlying chat, Live output, workspaces or PC list after reconnecting. Remote checks connectivity and warns before losing unsent drafts, selected files or unfinished edits. It does not replay pending actions or reopen a replaced conversation.
- Settings shows the web and connected desktop versions separately. **Desktop unknown** means the PC supplied no valid version, and **Desktop offline** means there is no current connection.
- Sign-in recovery identifies every draft by pane and keeps quoted text with held messages.
- Optional browser notifications alert you when an agent still needs input after about ten seconds or requests administrator access. Follow-up questions and separate conversations are tracked independently. Reconnecting can recover pending alerts. On iPhone, install Remote on the Home Screen first.
- Tap **Agent needs input** to open the originating chat, including after sign-in. A closed or replaced chat cannot be selected by a matching name. Alerts show a short PC identifier by default. **Save workspace and chat names** stores the last known names on your phone and may show them on the lock screen.
- Remote: SwarmTerm Remote can be installed as an app on Android and iPhone, with proper icons. **Settings → App** on the phone has an install button or the steps for your browser, and a note points there once after the first pairing. An installed window has **Settings → Reload app**, does not reload when you pull down and offers **Sign in here** on iPhone.
- **Update ready** announces a new web build without automatically reloading. The installed app requests persistent browser storage after pairing.
- Remote: scanning a QR code while a PC is connected asks whether to leave that session, instead of telling you to open a new tab.
- Remote: **Paste pairing link** in the list of PCs pairs a phone without scanning. The iPhone app needs it, because it keeps its pairing apart from Safari.
- **Send test** checks notification delivery. Alerts are suppressed while a connected phone shows the page. A pending alert can still arrive when you leave. Admin requests and test alerts open Remote without selecting a conversation.
- Notifications can outlast an expired sign-in. Turning them off, signing out or unpairing in the browser removes its subscriptions. Revoking the phone on an updated PC clears that PC’s subscriptions. Settings refreshes notification workers and reflects revoked browser permission.
- For self-hosted Remote, update the gateway and its dependencies, the web bundle including `sw.js`, and the desktop together. Reopen each PC connection to refresh existing subscriptions. Back up `vapid.pem` with the registry. See the [gateway deployment notes](https://github.com/apoOooh/swarmterm-gn/blob/v1.37.4/remote/README.md#notifications).
- Remote: when no workspace is selected, the New session and New workspace dialogs show **Choose a workspace** instead of a disabled button. Tap it to jump to the workspace picker.

## [1.36.8] - 2026-12-27

- Search main and subagent chats, including earlier messages. Jump between highlighted matches or filter results by author. Cancel restores the draft and reading position.

- Tap live or saved task output to expand it. Back returns to the same task with search and follow controls intact.
- Tasks shows free space on the Windows system drive and local project drives, combining shared volumes.
- Commands are saved and displayed verbatim, including secrets. Command and output access remain separately configurable. Output masking remains enabled.
- Local CI labels queued checks and preserves bounded output with compatible runner versions.

- Tasks → History keeps completed tasks across restarts. Inspect verbatim commands, captured output, queue and run times, process-tree CPU time and peak RAM. Retention defaults to seven days and can be changed in History.

- Pull an agent message left to quote it. Release after the snap or slide back to cancel. Right swipes still open the pane list.

## [1.36.7] - 2026-12-27

- Tasker automatically captures commands and console output for CLI and MCP jobs. Remote task details show them on open. Capture also covers common whole-command log redirections and keeps the original log.
- The previous capture opt-out no longer applies. Task viewing permissions and masking remain in effect.

## [1.36.6] - 2026-12-27

- All six Tasker permissions default to on for paired devices without saved preferences. Previously saved choices are preserved.

- Tasker recognizes Codex task launches returned through delayed or batched shell results. Verified main-chat tasks remain visible when the agent tree is incomplete.

- Remote chat can quote an agent response with the reply arrow or a right swipe on its header. Queued replies keep the quote. Read-only subagent messages can be quoted in the main chat.

## [1.36.5] - 2026-12-27

- Open Settings from the chat menu, workspace list, pane drawer or task permissions. Adjust chat text size, spacing, motion and live output wrapping per browser.
- View Windows startup status and request setup, removal, readiness checks or task permission changes. The paired desktop must approve each request within two minutes.
- Fixed a blank screen when opening Recent sessions from the workspace list.
- Improved spacing and touch targets for task output and permission details.

## [1.36.4] - 2026-12-27

- Task details restores direct core controls, resource limits, command sharing status and a follow/pause control for output. Remote settings shows the permissions for the paired phone.
- New noninteractive tasks buffer recent output locally by default. Set `SWARMTERM_TASK_CAPTURE_OUTPUT=0` to opt out. Remote reading and exact commands still require permission.

- Remote Tasks explains missing chat links, keeps the resource summary compact, and lets you retry task details and output separately. Empty queues still accept eligible drag actions.

## [1.36.3] - 2026-12-27

- Tasks refreshes every second. Open Tasks from a chat to see verified session and agent work, or switch to All sessions for the PC queue.
- Open a task to inspect its title, resource allocation, captured output and shared command. The PC controls access for the paired phone.
- Preview queue changes, adjust core grants and confirm affected tasks. Only explicitly supervised, restartable tasks can be stopped and requeued.

- On wide screens, swipe left to hide or right to restore the workspace sidebar, or use the arrow on the chat divider to toggle it without losing your search or message draft.
- Sending a Remote message clears the text and attachments from the editor immediately. Follow delivery in the chat bubble. Failed sends remain recoverable.

## [1.36.2] - 2026-12-27

[Changes since 1.35.28](https://github.com/apoOooh/swarmterm-gn/compare/v1.35.28...v1.36.2)

This release includes the changes prepared for 1.36.0 and 1.36.1. Neither was published.
The Corp build excludes the embedded Windows service setup script.

### Added

- **Remote before sign-in** is an experimental option in the Standard Windows
  edition. A paired phone can resume saved Claude Code and Codex conversations
  and start new sessions after a restart. The desktop takes over at sign-in.
- The installer includes the service and its private Node.js runtime.
  The service is off by default. Enable, check or disable it in
  **Settings → Remote control**. Existing pairings carry over.
- Setup requires a local Windows administrator account. Only enable this
  for a phone you trust with administrator access. Read the
  [setup and recovery guide](docs/remote-before-login.md) before relying on it.

## [1.35.28] - 2026-12-26

[Changes since 1.35.24](https://github.com/apoOooh/swarmterm-gn/compare/v1.35.24...v1.35.28)

This GitHub release includes all four builds listed below, from 1.35.25 through 1.35.28.

- The image viewer keeps its navigation in place and fits the drawing and zoom controls on narrow phones with wider fonts.
- The local Windows push checks run desktop browser tests before compiling Rust to reduce memory contention.
- A three-dot bubble shows when an agent is working before its next reply appears. It respects reduced motion.
- Return from Live output to Chat in new Codex and Claude Code panes before the first message, including after opening the CLI model picker.
- The chat header tracks agent activity, model, effort and live Codex usage without opening the session menu. Codex model and effort changes work in narrow panes even when the status line wraps.

- Remote restores inline previews when returning to chat history, including after reloads and reconnects. Missing or changed images show an explanation.
- Phone uploads now stay on the PC while the pane is open. Closing it starts a one-hour cleanup timer. Reopening the same saved pane within the hour cancels cleanup. At 2 GiB or 8,192 files, new uploads stop to protect existing files. Older temporary copies that have already expired cannot be recovered.
- Pinch to zoom and pan in Draw, or use the zoom buttons and hand tool. Tap the percentage to fit the image.
- Remote can draw on screenshots, draft attachments and gallery images by touch. Choose a pen, highlighter, arrow, line or shape, adjust color and width, undo or clear, and download a marked PNG or stage it in the current draft. Originals are preserved.

## [1.35.27] - 2026-12-25

- Remote chat checks the watched session for agent starts, completions, model and effort changes alongside the existing live account, usage and status updates. Unchanged transcript tails are skipped.

## [1.35.26] - 2026-12-25

- Remote chat updates the account limit from live Codex session data while work continues, including sessions started on earlier days. The account menu can stay closed. No extra provider requests are needed.

## [1.35.25] - 2026-12-25

- Remote recognizes Codex model and effort controls in narrow panes when usage counters, costs, provider labels and warnings change or wrap. Both the picker and the /model command verify the live composer before submitting.

## [1.35.24] - 2026-12-25

[Changes since 1.35.23](https://github.com/apoOooh/swarmterm-gn/compare/v1.35.23...v1.35.24)

- Remote shows inline previews of your screenshots and image attachments before and after sending. Tap to zoom or use the separate × to remove a draft attachment. Other sent files have download links. Reloading clears local previews and links.
- The session menu shows usage and local reset times for each available account limit, including weekly-only accounts.
- The development workflow adds a shared pre-push hook for local CI and checks GitHub CI before promoting releases.

## [1.35.23] - 2026-12-25

[Changes since the previous GitHub release, 1.35.16](https://github.com/apoOooh/swarmterm-gn/compare/v1.35.16...v1.35.23)

This release includes local builds 1.35.17 through 1.35.22. The only change
since the 1.35.22 candidate is a browser test that now checks the renamed
workspace inside the open session menu.

## [1.35.22] - 2026-12-25

### Changed

- Open the PC-wide Tasks dashboard directly from the chat **…** menu or swipe right and tap **Tasks** in the pane drawer. The Workspaces shortcut aligns with the other heading controls.
- The chat title opens session controls. The compact header shows a status dot, active account, model, effort and available 5H or 7D usage. Open **…** for the full status and **Answer**.
- Start a session from the drawer or the **+** beside a workspace. Restore saved workspaces from the list.

### Added

- Open inline previews in Claude Code and Codex replies. Older workspace images and videos are eligible, including links on earlier chat pages. **Media** stays visible in live sessions with an empty gallery.
- Paste a Claude Code login code in the masked **Answer** field using Android long-press, keyboard paste or **Paste**. **Send code** and **Enter** remain separate actions.

### Fixed

- Claude model and effort changes now reach Remote even when the terminal footer freezes or disappears. The effort picker and `/effort` work with narrow, titled prompts.
- A Claude usage-limit retry timer with model and usage indicators no longer blocks sending to an empty composer. Real dialogs and existing drafts remain protected.
- Answer keys remain usable during background refreshes. Narrow layouts keep account feedback and session actions readable.

## [1.35.21] - 2026-12-25

### Fixed

- Remote accepts messages in Claude Code’s empty composer during a scheduled usage-limit retry when model, context and usage indicators appear below the timer. Approval dialogs and existing drafts remain protected.

## [1.35.20] - 2026-12-25

### Fixed

- Remote now follows Claude Code model and effort changes when the terminal footer freezes or disappears during a switch.

### Changed

- Remote chat aligns status, account and model and keeps the active account’s 5H or 7D usage visible beside the title. The compact header uses a colored status dot. The **…** menu includes the full status and **Answer**.

## [1.35.19] - 2026-12-24

### Added

- Open session controls from the chat title or the three dots. The sheet groups Chat, Live output, account, model, agents, media and session actions.
- Start a session from the pane drawer or the plus beside an open workspace. Restore saved workspaces directly from the list.
- Preview generated images directly in Codex and Claude Code replies. Swarmterm gives image-sharing instructions to connected agents at startup.

### Fixed

- The agent count stays in the header without covering messages. The composer, answer controls, account picker, task monitor and session forms use space more consistently on narrow screens.
- Keep account feedback visible when the session sheet is open. Clarify reconnection, pairing and saved-session actions.

## [1.35.18] - 2026-12-24

### Fixed

- Remote recognizes Claude Code’s input and current effort when a long session title fills the prompt border. Both the effort picker and `/effort` work in that layout.
- A Claude effort selection can follow the same turn from working to idle if the input is unchanged. Swarmterm never retries a command after writing to the terminal.

## [1.35.17] - 2026-12-24

### Fixed

- Remote now lets you paste a Claude Code login code from **Answer** when
  the CLI asks for one. **Paste** fills the masked field from the clipboard.
  **Send code** sends the code directly to the
  verified empty login prompt. Enter remains a separate action.
- The masked code editor accepts Android keyboard input and long-press paste.
  Answer keys stay enabled while the same live screen refreshes.
- The Remote account bar keeps the account name readable beside Answer.

## [1.35.16] - 2026-12-24

### Added

- Open **Answer** in Chat or Live output to use the arrow keys, Enter, Esc,
  Tab and Space with a live preview of a Claude Code or Codex pane. The
  controls work even when Remote misses the question.
- Subagent cards in chat show the current state and elapsed time beside
  model and effort when the agent reports them. Completed runs show their
  final duration.

### Fixed

- Opening a web preview no longer freezes the app. Files, tasks, quitting, the
  tray and dropping files on a pane keep working while it is open, and the
  keyboard stays in the terminal.
- On tablets and wide screens, workspace search becomes editable when you
  open it. This keeps it from taking pasted chat messages and steering text.
- A Claude Code question above a draft keeps control of the keys. Moving to
  “Don’t ask again” keeps the controls visible. Remote recognizes wrapped
  question controls and waits for incomplete Codex forms to finish drawing.
- Remote checks the live selection before sending a manual key and drops
  stale confirmations when the prompt changes.
- The Git panel's diff no longer leaves out changed lines that start with
  `-- ` or `++ `, such as removed SQL or Lua comments. The line numbers
  after them are correct again, and no empty line follows the last one.
- Paths printed as `file.ts(3).` or `file.ts(3,4),` open again. Folders whose
  name starts with a number and a space are links in directory listings.
- A program in a pane can no longer empty the clipboard with a copy that
  holds only a byte order mark. Copied text keeps a leading mark.

### Security

- A web preview can no longer navigate to Swarmterm's own pages, and app
  commands answer only the main view, never a previewed page or a frame inside it.
- Paths and links printed in a pane can no longer make Windows connect to a
  network share, unless the pane was started on that share. Mapped drives and
  WSL folders work as before.
- Updated Tauri from 2.11 to 2.13 with its plugins, window and WebView
  libraries. This includes the fix for GHSA-w28w-mhc8-qvjv (a web view could
  read queued data meant for another one) and removes seven unmaintained
  crates.
- Updated dependencies with published advisories, among them the MCP library
  `rmcp` to 3.12 and `anyhow`. Most of the other affected crates are not part
  of the Windows app. The remaining exceptions and their reasons are in
  `src-tauri/osv-scanner.toml` and `src-tauri/deny.toml`.
- Releases now include the signed build provenance as a file,
  `Swarmterm.GN_<version>.intoto.jsonl`.
- The Remote gateway's Node base image is pinned by digest.

## [1.35.15] - 2026-12-24

### Fixed

- Development builds now trim Cargo build directories from the task runner’s
  MCP environment, matching panes and routines. Long search paths could
  prevent Command Prompt from finding installed tools.
- Windows task tests locate their helper directly even when Cargo extends
  PATH beyond Command Prompt’s limit. This fixes the release check that
  blocked publication of 1.35.14.

## [1.35.14] - 2026-12-24

### Added

- Run heavy builds and tests through the bundled Windows task runner. It
  discovers the CPU layout, reserves desktop capacity and redistributes
  cores between jobs. Track memory, history and CPU settings in **Tasks**.
- Monitor running and queued tasks, CPU and RAM from the Remote Tasks view.
- Codex and Claude Code can discover the runner through Swarmterm MCP.
  Execution requests require a one-time decision in the desktop Tasks dialog.
  Use a new pane for the bundled command-line runner.
- Swipe right across the conversation to switch panes. The arrow remains available.
- Subagent cards show the child’s model and effort when the CLI reports them
  and the card identifies one child.
- Open slash commands while Claude Code or Codex is working. For active Codex
  turns, Queue submits `/compact` through the CLI’s native follow-up queue.

### Fixed

- Remote keeps the chosen answer and PC draft visible during confirmation,
  distinguishes cancelling a switch from keeping it queued, and labels retries.
- Narrow and landscape layouts leave more space for chat and terminal output.
  Account selection, attachments, session recovery and sign-in use clearer labels.
- Media previews follow the paragraph instead of breaking up sentences.
  Changing a pane or replacing a file stops stale media reads.
- The working Codex prompt recognizes the interrupt hint and wrapped status
  while retaining checks for conflicting completions and approval menus.

## [1.35.13] - 2026-12-23

### Fixed

- Remote drops expired requests before transmission and distinguishes
  unsent messages from messages awaiting confirmation. File uploads now
  share pacing with media reads and keep active transfers alive.
- Send anyway and Press Enter anyway require a current screen preview.
  Session resume results stay visible after navigating back.
- Concurrent sign-ins no longer consume each other's callbacks. Signing
  out warns about unsent drafts and signs out other tabs in the browser.
- Registration explains the 20-PC limit. If removing local credentials
  fails, Remote offers a retry and warns about access after restart.
- Codex subagent chats label encrypted message bodies as unavailable.
  Phone layout rules no longer resize nested sections to the full screen.

## [1.35.12] - 2026-12-23

### Fixed

- Remote now recognizes Claude Code's scheduled retry after a usage limit.
  Account switching shows the unsent draft and its confirmation controls
  instead of treating the retry timer as an open question.

## [1.35.11] - 2026-12-23

### Fixed

- Remote recognizes the wrapped `[default]` footer in ongoing Codex sessions
  so both the model picker and `/model` can open the model and effort menus.
- Remote submits long messages in named Claude Code chats when the draft
  scrolls above the field and the visible text matches the pasted message.

## [1.35.10] - 2026-12-23

### Changed

- Remote hides completed agents from the count and list by default.
  Turn on **Show completed** to browse finished conversations.
- Tap a linked subagent card in a Claude Code or Codex chat to open
  its conversation. A chooser appears when several children match.

### Fixed

- Remote now finds copied agents in branched Claude Code sessions
  and their nested reviewers. Verified children with missing parent
  files remain accessible in a partial tree.

## [1.35.9] - 2026-12-23

### Added

- Open **Agents** above a Codex or Claude Code chat in Remote. Search
  linked agents by name, role, model, effort or status. See elapsed time
  and available settings for each agent.
- Read child and grandchild conversations without switching panes. Follow
  the breadcrumbs or use Back and Forward to retrace your steps. **Main
  chat** returns to the composer and its draft.

## [1.35.8] - 2026-12-23

### Added

- On small screens, tap the arrow at the left of the chat header or swipe
  right near the left edge of the chat. Search open and saved workspaces
  and switch panes without returning to the main list.
- Use Back and Forward to revisit PCs, workspaces, chats, Live output,
  attachments and recent sessions. Navigation history stays in the current
  tab and resets on reload. Going back never repeats a command.

### Fixed

- Codex model and effort controls and `/model` now work when a narrow pane
  wraps the project and branch across status lines. If the PC cannot
  recognize the prompt, Remote explains how to check it in Live output.

## [1.35.7] - 2026-12-23

### Fixed

- Remote now shows Claude Code follow-ups delivered during a running turn. Previously, a queued prompt could stay at one check and appear below its own answer.
- When history arrives in stages, Remote keeps outgoing messages in send order and inserts late transcript rows where they belong. Repeated messages use their own send boundaries when matching delivery checks.

## [1.35.6] - 2026-12-22

This release includes the local builds from 1.35.1 through 1.35.6.
[Compare all changes since 1.35.0](https://github.com/apoOooh/swarmterm-gn/compare/v1.35.0...v1.35.6).

### Added

- In Remote, scroll through retained terminal output and page through long Claude dialogs. Use **Up**, **Down** and **Enter** to answer recognized Claude Code and Codex prompts, including permission requests.
- Search and preview inactive sessions for the same folder, agent and account. **Resume here** opens the selected conversation in the current idle pane.
- Outgoing messages appear immediately. One check means the PC sent the message to the pane. Two mean it appeared in the conversation. Remote distinguishes messages waiting on the phone from those queued in the CLI.
- **Send now** can interrupt a turn and submit the entire CLI queue when the agent offers that shortcut. **Send anyway** lets you review the screen and confirm a refused message or finish sending text already in the field.
- Manage account pools from the phone. Create, edit, join or leave a pool, start a session in one, skip an account, pause rotation, clear a reported limit or cancel a wait.
- The account button shows why a switch is queued. **Switch now** can override an eligible subagent or draft hold after confirmation. This can stop subagents or discard unsent PC input.

### Changed

- Choose a saved screenshot or paste a clipboard image. The phone shows staged files before uploading them on **Send**. Selections survive brief disconnects and stay bound to the original pane.
- Remote shows model choices before effort options in one scrolling list. New sessions split the pane with the most space.
- Agent terminals reserve at least 44 columns and 24 rows so controls remain usable in small panes.

### Fixed

- A confirmed Claude usage-limit stop clears stale subagent counts that could leave a manual account switch waiting.
- Claude pastes now appear in history and can supply conversation titles. Remote recognizes wrapped questions and model or effort suggestions that cover the mode indicator.
- Remote recognizes narrow Codex status lines and long, partially hidden Claude drafts. After reconnecting, send or clear a pending draft. An unfinished delivery no longer keeps the pane busy.
- Remote checks for an open menu before reporting one and prevents a session replacement while the CLI still has queued work.

## [1.35.0] - 2026-12-22

### Added

- Remote lists the commands, skills and values that the installed Claude Code
  reports and accepts any other slash command. It shows the current model and
  effort, switches them, and operates menus that a command opened.
- Tap a tool call in a Remote chat to see its input and result.
- Close a dialog that covers the message field with **Esc** from the phone,
  and send or clear text left in the field.
- **Use here** takes over a PC that another tab or phone is connected to.
- Content-free diagnostics logs for Remote connections and refused input.
- A procedure and script to upgrade a PC that is only reachable through
  Remote, with automatic rollback.

### Changed

- Remote sign-in lasts while you are connected and 60 minutes after, for at
  most 12 hours, instead of 15 minutes. Removed group membership can take as
  long to apply. Revoke the PC to end access at once.
- The PC sends small image previews. Originals download on tap.

### Fixed

- Remote no longer reports a message as sent when a dialog swallowed it. It
  proves the message field before typing and checks the result.
- One interrupted send no longer locks a pane until someone clears the text
  on the PC, and prompts that mention permissions no longer count as menus.
- Dead connections are found within seconds on both sides, no longer block
  the phone from reconnecting, and recover after sleep or a network change.
- A slow request no longer ends the connection, and input keeps working while
  the window is in the tray.
- Recent sessions, previews and uploads name what is missing or refused. A new
  session keeps its draft.

### Security

- The Markdown preview uses parse5 8.1.1, which fixes a denial of service
  (GHSA-wp8c-jm64-5g84).

## [1.34.1] - 2026-12-20

### Added

- Remote chats open with the header collapsed. Tap the top chevron to
  reveal session controls. Type `@` to reference project files and folders,
  or use the paperclip to attach phone files and pasted screenshots.

- Swarmterm Remote shows conversation names, earlier pages of Claude Code
  and Codex history, grouped tool calls and reported subagent activity.
  Recent previews stay within the workspace folder and account profiles.
- Type `/` in an idle Remote chat to choose a command for Claude Code or
  Codex. Review the draft and tap **Send** to submit it.
- Reply directly to recognized text questions. When a menu blocks chat,
  the phone tab can hold messages until the same conversation accepts them.
  Changing panes or disconnecting stops automatic delivery.
- Check five-hour and weekly account usage, reset times and sample age.
  Confirm a switch to queue a conversation transfer and restart on the PC.
  The pane leaves its pool immediately. Switching requires a transcript.
- Browse gallery files with swipes or arrows. Visible chat and gallery
  thumbnails can automatically download complete files to the phone.

### Fixed

- A temporary empty read keeps the last page visible. Short interruptions
  can preserve your reading position on the same PC and pane.
- The phone asks before submitting highlighted choices, interrupting,
  closing, restoring or resuming. The PC rechecks the affected task,
  panes or saved layout and rejects stale requests. Update the desktop and
  reload the phone app to use these checks.

## [1.34.0] - 2026-12-19

### Added

- Remote control from one paired phone. The restricted pilot requires a
  running gateway, an authorized Rudelbruder SSO account and approval of the
  matching code on the PC before the phone can see any workspaces. Remote
  control is off by default in Standard. Administrators can block it with
  `DisableRemoteControl`. Corp always blocks it.
- On the phone, browse open workspaces, restore saved layouts and preview or
  resume recent Claude Code and Codex conversations. Start a session or
  workspace in an open project's folder with an eligible desktop account
  without changing focus on the PC.
- Read formatted replies, copy code, send follow-ups while an agent works,
  confirm a highlighted answer or interrupt the agent. Other agents and
  shells offer read-only live output.
- Preview eligible images and videos from a live pane's Media gallery on
  demand. Inspect screenshots at full size.

### Fixed

- When a pane changes conversations, the desktop now discards pending
  media scans that could add a previous session's screenshots to the gallery.

## [1.33.0] - 2026-12-17

### Added

- Account pools now know each Claude Code account's usage without
  Swarmterm's status line: a small bundled Claude Code mod reports the
  5-hour and 7-day usage of running panes (Claude Code 2.1.350 or newer),
  and Swarmterm reads the usage of pool accounts without a fresh figure
  from Claude Code's usage endpoint every 5 minutes. The "move on at N%"
  threshold and the wrap-up notice now work with any status line.
- The pool chip of a pane waiting to switch names what it waits for
  (subagents, a draft in the input, typing, agent working, pane hidden) and,
  after a hard limit, when stale holds are released.
- A diagnostics log of pool switches (`diagnostics\pool-rotation.log`, no
  prompt text or tokens).

### Fixed

- After a hard usage limit, a pool switch could stay on "Waiting for idle"
  for a long time: subagents stopped by the limit kept holding it. They no
  longer count, and after 15 minutes stale agent-state holds are released.
  A draft in the input box is never discarded.
- The Default account of Claude Code and Codex can now be renamed in
  Settings → Accounts; the name shows wherever the account is listed.

### Removed

- The **Round robin** account choice in the workspace composer and the Auto
  accounts option of custom-action workspace recipes; account pools replace
  them. Saved workspaces, presets and recipes that used it still load, on the
  Default account.

## [1.32.2] - 2026-12-13

### Fixed

- Joining or leaving an account pool from a pane's account menu did nothing
  in every workspace except the first one.

## [1.32.1] - 2026-12-13

### Fixed

- A unit test assumed a 24-hour clock and failed the release checks on
  English (12-hour) systems. 1.32.0 was tagged but never published; 1.32.1
  ships its changes.

## [1.32.0] - 2026-12-13

### Added

- Account pools (SWA-119): a pane above the threshold with no free account in
  its pool shows "No free account" in the header (next free time on hover)
  and notifies once per limit window on the "All accounts used up" switch;
  the pane keeps working.
- Switch now and Skip say why they are greyed out (account just left, skipped
  this cycle, every other account full).
- Pool cards list hard-limit blocks with a "Clear limit" button.

### Fixed

- Pausing a preparing pane no longer loses that window's wrap-up notice, and
  the armed notice is withdrawn at once.
- Concurrent wrap-up preparations no longer delete each other's handoff
  folder; a reused folder is kept fresh.

## [1.31.0] - 2026-12-12

### Added

- Subscription switch (SWA-110): picking another subscription on a busy pane
  no longer gets refused. The switch is queued, shown on the pane's account
  label with what it waits for (turn, your answer, subagents, unsent text),
  and runs by itself once the pane is done, also in a background workspace.
  Cancel or change it from the same menu. A failed switch shows on the pane.
- After a switch, Claude Code resumes the full conversation without asking
  "summary or full session". Settings → Terminal → Subscription switch brings
  the question back. Claude Code's "This session belongs to another account"
  dialog after a switch is answered for you ("Copy to … and continue", then
  "Continue"); with "ask" it stays yours.
- Account pools (SWA-111, opt-in, Claude Code only): an ordered list of your
  accounts in Settings → Accounts → Pools. A pooled pane is asked to wrap up
  near the 5-hour or weekly limit (threshold 50–99 %), then continues the
  same conversation on the next free account once it is idle; with no free
  account it waits for the reset (also after sleep or restart) or only
  notifies. The pane header shows `Pool › Account` and the phase, a new
  "Subscription usage" header item shows `5h · 7d`, and the account menu has
  pool picks, Switch now, Skip, Pause and Cancel wait. Three notification
  switches in Settings → Notifications. A one-time confirmation explains the
  provider-terms risk before the first pool. New administrator policy
  `DisableAccountPool`; built into the Corp edition.

### Fixed

- Account profiles: carrying the default profile's hooks into an account no
  longer adds a second copy of a hook the account already has in another
  shape (with `"shell"`, other options, or command line versus
  `command` + `args`). A guard that already blocked a command ran twice, and
  each copy could time out on its own. A copy Swarmterm added earlier in an
  old shape is now replaced where it stands, and a profile already doubled
  this way keeps only the account's own copy. A copy without
  `"onFailure": "block"` never stands in for a blocking one.

### Security

- Dependency updates for RustSec advisories: `serde_json` 1.0.157
  (RUSTSEC-2026-0649, -0650, -0659), `cookie`, `url` and `pin-project-lite`.

## [1.30.0] - 2026-11-21

### Added

- Status line (SWA-93): new **Custom** template for Claude Code and Codex.
  Switch each part on or off and set the order with up/down buttons; Codex
  offers only the items Swarmterm has tested with its version.
- Settings → Terminal → Team package: fetch a team's rules, skills and command
  guards for agent CLIs from an https Git URL or a local folder and install,
  update, remove or check them with the package's own install script. Every
  change shows a preview first and runs only after you confirm it. Lockable
  with the new policy value `DisableTeamPackage`; not available in the Corp
  edition.
  The package runs from a copy in Swarmterm's own folder, so editing the
  source during a run cannot change what runs; a source folder that is
  itself a link or junction is refused.

### Fixed

- Codex panes (SWA-108): the check whether Codex supports `--no-daemon` no
  longer fails when the app's PATH is very long, so Codex panes start with
  their own daemon instead of a shared one that could be gone. A failed check
  now logs its exit code and a coarse error class (never the error text).

- Dictation into Claude Code choice dialogs (SWA-107): a second dictation
  into the **Type something** field is now appended instead of being refused,
  also for long answers that wrap. The field is recognised from the dialog
  Claude Code reports through its hook, not from the field's text.

- Codex panes (SWA-105) now get `--no-daemon` whenever Codex supports that
  flag, even if it lacks the hook-trust flag, and also when the start line
  runs `codex.exe`/`.cmd` or has leading blanks. Full paths and
  wrappers such as `npx codex` are a documented known limit.
- Codex panes no longer start without `--no-daemon` when the machine is busy
  (SWA-102). The Codex version check is retried for each new pane instead of
  remembering a slow or failed check, and if it still gets no answer the bell
  says so.

## [1.29.1] - 2026-11-15

- Security (SWA-86): the local MCP server now refuses every request without
  a live pane's token, including `initialize` and `tools/list`, and all
  loopback routes reject foreign `Host` headers (DNS rebinding) and browser
  requests.
- Dictation now lands in the empty "Type something" field of a Claude Code
  choice dialog instead of being refused (SWA-96); permission prompts stay
  locked and nothing is confirmed automatically.

## [1.29.0] - 2026-11-11

- Status line templates (SWA-92): Compact, Extended, Detailed or Off under
  the new **Settings → Status line** and in the setup assistant, with a live
  preview from the real renderer. Colour schemes Subtle, App theme (with
  Vibrance) and High contrast. The line wraps by segment to the pane width
  (`COLUMNS`). Codex gets the same templates as `[tui] status_line`; previous
  values are kept per profile and restored, a list you changed is never
  overwritten. New local files: `statusline.json`,
  `codex-statusline-ownership.json`.

- Worktrees: a folder that is only a subfolder of a larger repository gets no
  worktree isolation (SWA-94).

- Media: an image or video overwritten in place (same name, new content)
  shows up again in the Media strip with its new thumbnail, whether the agent
  prints the path again or Claude's Read/Write tools touch it; repeating an
  unchanged file stays quiet.

## [1.28.0] - 2026-11-09

- Security: updated the MCP library `rmcp` from 2.1 to 3.9 (RUSTSEC-2026-0457,
  RUSTSEC-2026-0462). Both advisories concern rmcp's OAuth and Streamable
  HTTP *client*, which Swarmterm does not use (it only runs the server), so
  no Swarmterm build was exposed; the update keeps the dependency audit
  clean.

- Prompts blocked by data-shield come back masked (SWA-88): when
  data-shield's prompt guard blocks a Claude Code prompt because it contains
  personal data or a secret, Swarmterm clears the original from Claude's
  input box, puts the masked version (placeholders instead of the values)
  back into the same pane and sends it. **Settings → Terminal → Agent
  safety → Prompts blocked by data-shield**: *put back and send* (default),
  *put back, I press Enter*, or *do nothing*. A blocked prompt is never
  announced as done. Administrators can switch it off or forbid the
  automatic send (`DisablePromptResubmit`, `DisablePromptResubmitSend`; Corp
  never sends). The text is never logged, announced or stored.

- War Room: every member row, message header, the composer's target list
  and the `@` list show the pane's number as its header shows it (`Pane 2`,
  or `Pane 2 · Backend` with more than one workspace open, `Drawer` for a
  parked pane), so several members with the same title stay apart (SWA-90).
  The tag follows the layout live; agents see it as `pane` in
  `war_room.list_peers`.

- Setup assistant on a new installation (SWA-83): four steps for tools and
  agents (what is missing, why, the vendor link and an install command to
  copy — Swarmterm installs nothing itself), sign-in (passing an API key
  variable to panes by name), voice and a first workspace. Skippable, and
  available again under Settings → Setup. Voice dictation is now off by
  default on a new installation; existing installations keep it as it was.

- Claude Code hooks no longer need Git Bash with Claude Code 2.1.139 or
  newer (SWA-83): Swarmterm now registers them so that Claude Code starts
  `swarmterm.exe --hook` directly instead of through a shell, which also
  works under the PowerShell that Claude Code falls back to. Older Claude
  Code versions keep the previous entry and still need Git Bash; the entries
  switch over by themselves when Claude Code is updated. The status line
  still needs Git Bash.

- Security: hardened putting back prompts blocked by data-shield (SWA-88
  review). The masked prompt is written only after a real Enter of yours in
  that pane (within 15 s, once per Enter; a line break with Shift+Enter or
  Ctrl+J, a paste or a terminal query answer does not count) and only while
  Claude shows the restored draft; a one-line draft must also match the blocked prompt
  (otherwise the pane offers **Copy masked prompt**). Any input since that
  Enter (also Esc, Ctrl+C or a new Enter), IME input, a permission prompt,
  the setting and the pane are re-checked before every Esc, after every wait,
  before the insert and before the Enter. At most one
  automatic send per pane every 30 s (failed attempts count); a further one
  is put back without Enter and noted in the bell. Prompt fingerprints now
  expire on a timer after 10 s. The remaining self-injection risk is
  documented in `docs/security-model.md`; sending automatically stays the
  default (`docs/decisions.md`).

- Security: `swarmterm --dump-ui <pid> <file>` now enforces the hang-dump
  gates itself (SWA-85 review): `DisableHangDumps`, the Corp edition and the
  opt-in in Settings → Terminal → Diagnostics. Before, any process (a pane
  included) could start it directly and get a dump of Swarmterm despite a
  lock or without the opt-in. A refused call exits with code 1 and creates
  no file.

- MCP: Claude Code and Codex now start Swarmterm's server entry as a small
  local helper, `swarmterm.exe --mcp-stdio` (SWA-83). It forwards to the
  Swarmterm the pane runs in; in a terminal outside Swarmterm it offers no
  tools instead of showing a failed server. The previous HTTP entry is
  replaced at the first start of this version, but only when it is exactly
  the entry Swarmterm wrote; a server of your own named `swarmterm` is left
  alone. Codex's `config.toml` is no longer rewritten on every start.
  Going back to 1.27.0 or older: switch the Swarmterm server off under
  Settings → MCP before uninstalling this version and on again in the older
  one, because older versions do not know `--mcp-stdio`.

- Diagnostics: Swarmterm now notices when its window stops responding
  (SWA-85). A background watchdog writes one line (time and duration, no
  content) for every stall of 2 s or more to
  `%LOCALAPPDATA%\<app id>\diagnostics\ui-stalls.log`; it is always on, stays
  on your computer and is never sent anywhere. Optional: Settings →
  Terminal → Diagnostics → **Write a dump when the window stops
  responding** (off by default) saves one small minidump per stall of 4 s
  (the last three are kept) so a hang can be analysed. A dump can contain
  terminal text; it never leaves the machine. Administrators can turn it
  off with the new policy value `DisableHangDumps`; the Corp edition has it
  locked.
- Fix: fewer freezes of the window. The `swarmterm-media` protocol now reads
  files off the UI thread, and images or documents served whole (without
  range requests) are limited to 32 MB: the webview copies such an answer on
  the UI thread, so a 250 MB image froze the window for about 0.6 s. Larger
  files show **Open in default app**; videos are unaffected. Closing detached panes,
  the buzzkey status and start, Open in editor, Reveal in Explorer and the
  editor lookup no longer run on the UI thread. A test now fails when a
  synchronous command or scheme handler is added without a reason.
- Security: private vulnerability reporting is enabled; [SECURITY.md](SECURITY.md)
  and the corporate review pack no longer describe the issue fallback as
  temporary. The repository now protects `main`, `dev` and release tags
  server-side and requires SHA-pinned actions
  ([maintainer to-dos](docs/maintainer-todos.md)).

## [1.27.0] - 2026-11-09

- Terminal host is on by default (ADR 0001 phase 4, SWA-82): new panes run
  in `swarmterm-host.exe` and survive a quit (on request), a crash or an
  update. If you turned it off before, it stays off; without a usable host
  panes still open inside Swarmterm and Settings → Terminal says why.
- Terminal host: Quit asks *Keep terminals running?* while panes run in the
  host (ADR 0001 phase 4a, SWA-57). **Close all** (default) closes them as
  before, **Keep running** leaves them running and the next start takes them
  over. Without hosted panes Quit does not ask.
- Terminal host: the installer now ships `swarmterm-host.exe` (ADR 0001
  phase 4, SWA-82). Swarmterm copies it to a folder per build under
  `%LOCALAPPDATA%\<app id>\host\`, checks the copy's hash before each
  start and runs it from there, so an update never replaces a running host.
  After an update, panes on the previous build's host stay there and can be
  reopened; new panes go to the new host, and Settings → Terminal says so.
  An old host disconnects once it holds no pane, and its folder is removed
  at the next start. Debug builds keep running the host from the build
  folder (`SWARMTERM_HOST_VERSIONED=1` opts in).
- Voice: Codex turns end exactly (SWA-71). Swarmterm registers Codex's
  `Stop` and `Interrupt` hooks next to the session capture (one more
  `/hooks` review in Codex). A Codex pane's status follows these edges, a
  pause in the middle of a turn is no longer announced as done, Esc is said
  as interrupted, and with **Allow excerpts** the agent's reply is spoken
  for Codex too.
- Terminal links: a relative file path that does not exist below the pane's
  folder is also looked up in the absolute folders printed on the same line
  and the newest lines above (Windows and Git Bash `/d/…` paths), so
  Ctrl+click works on paths a tool printed relative to its own folder. The
  click follows the file the link resolved to, also for bare names in a
  `dir` listing (SWA-62).

## [1.26.0] - 2026-10-29

Corporate readiness release: no telemetry, no updater, secrets withheld from
child processes, hardened agent permissions, an administrator policy, a
second **Swarmterm GN Corp** installer and a verifiable supply chain. Read
**Changed** and **Removed** before upgrading: several defaults are stricter.

### Added

- Environment filter for every child process: panes, command routines and
  every program Swarmterm itself starts (git, editors, MarkText, reveal in
  Explorer, WSL/Codex/OpenCode probes, the buzzkey companion) get a filtered
  copy of the app's environment. **Settings → Terminal → Environment**:
  **Hide secrets** (default) drops secret-looking names (`*_API_KEY`,
  `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_PAT`, `*_DSN`, `PGPASSWORD`,
  `MYSQL_PWD`, credential variables under the `AWS_`/`ANTHROPIC_`/`OPENAI_`/
  `AZURE_OPENAI_` prefixes and more; provider settings such as `AWS_REGION`,
  `AWS_PROFILE` or `ANTHROPIC_BASE_URL` pass) and values that are URLs with credentials; **System variables
  only** keeps just the Windows variables a shell needs plus
  `__PSLockdownPolicy`, proxy (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
  `NO_PROXY`, without credentials) and CA certificate variables; **Always pass these
  variables** is an allow list (prefixes with `*`). The policy is saved in
  the app data folder (`env-policy.json`) and applies to panes restored at
  startup. Git run by Swarmterm always passes `-c core.fsmonitor=`.
- Agent safety: bypass launch modes (Claude Bypass and **Auto**, Codex YOLO,
  Gemini/Qwen YOLO, Copilot allow-all, Cursor force) ask for confirmation
  before launch and mark the pane with a red badge.
- **Settings → Terminal → Agent safety**: **Allow agents to run prompts in
  other panes** (War Room execute, off by default) and an opt-in for
  `worktree.spawn` workers to inherit a bypass mode (off by default).
- Administrator policy from `HKLM\Software\Policies\SwarmtermGN` (then
  HKCU; HKLM wins per value), read once at start and enforced in the
  backend: `DisableBypassModes`, `DisableWarRoomExecute`, `DisableWarRoom`,
  `DisableWorktreeSpawn`, `DisableMcp`, `DisableCompanion`,
  `DisableModelDownload`, `DisableRoutineCommands`, `DisablePreviewBrowser`,
  `EnvPolicy` (`default`/`strict`) and `EnvAllow`. Invalid or unreadable
  values, and registry read errors, fail closed (`Disable*` counts as on,
  `EnvPolicy` as `strict`). Locked controls are greyed out with "Managed by your
  administrator" and Settings lists the active policies. ADMX/ADML
  templates for Group Policy and Intune are in `docs/admin/`
  ([admin-policy.md](docs/admin-policy.md)).
- **Swarmterm GN Corp** edition, a second installer
  (`Swarmterm.GN.Corp_<version>_x64-setup.exe`): own identifier
  `com.apooooh.swarmterm.gn.corp`, installs per machine, with
  `DisableBypassModes`, `DisableWarRoomExecute`, `DisableCompanion`,
  `DisableModelDownload` and `EnvPolicy=default` compiled in (the registry
  can add locks, never lift them); the buzzkey installer/updater and the
  speech-model download are not in the program. Both editions install side
  by side ([editions.md](docs/editions.md)).
- Release assets: CycloneDX SBOMs (`sbom-rust.cdx.json`,
  `sbom-rust-host.cdx.json`, `sbom-npm.cdx.json`), `SHA256SUMS.txt` over the
  installers and SBOMs, and signed build provenance for every asset
  (`gh attestation verify`).
- Documents: [PRIVACY.md](PRIVACY.md), [TERMS.md](TERMS.md),
  [SECURITY.md](SECURITY.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md),
  [security model](docs/security-model.md), [editions](docs/editions.md),
  [enterprise deployment](docs/enterprise-deployment.md) (incl. download
  verification), [administrator policy](docs/admin-policy.md), the corporate
  security review pack in [English](docs/corp-review/review-pack.en.md) and
  [German](docs/corp-review/review-pack.de.md),
  [decisions](docs/decisions.md) and
  [maintainer to-dos](docs/maintainer-todos.md).
- Swarmterm GN is stated to be an independent project: it started as a fork
  of duongducnguyen/swarmterm and is no longer based on or synced with it.

### Changed

Entries marked **Behaviour change** or **Upgrade** need attention when
upgrading.

- **Behaviour change:** secrets in Swarmterm's own environment no longer
  reach panes, routines or helper programs by default. An agent that
  authenticates through an environment variable (`ANTHROPIC_API_KEY`,
  `OPENAI_API_KEY`, `GEMINI_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, …) needs
  that name in **Always pass these variables**, or log in through its own
  configuration (`/login`, Swarmterm accounts), which is unaffected.
- **Upgrade:** the first start after upgrading uses the default filter
  (**Hide secrets**, empty allow list) until Settings has saved a policy.
- **Behaviour change:** Claude **Auto** (`--permission-mode auto`) counts as
  a dangerous mode: confirmed, badged and locked by `DisableBypassModes`.
- **Behaviour change:** workers started by `worktree.spawn` no longer
  inherit a bypass mode from the spawning pane unless the Agent safety
  setting allows it.
- **Behaviour change:** War Room execute by agents is refused unless
  allowed in Settings; the check runs in Rust. Probes and your own sends
  still work.
- **Behaviour change:** the MCP server requires `Authorization: Bearer
  <token>`; other schemes are refused. Each pane gets a random secret token
  (`SWARMTERM_SESSION`, rotated on respawn) that is separate from the public
  pane id shown to War Room peers. A pane started by an older version and
  reattached from the terminal host keeps its pane id as its token until
  its next respawn, so it keeps working (with the weaker protection
  described in the [security model](docs/security-model.md)).
- **Behaviour change:** Markdown and other previews no longer load plain
  `http:` images (the alt text shows instead); `https:`, relative and data
  images still load. The release CSP also gains `object-src 'none'`,
  `base-uri 'self'` and `form-action 'none'`, and the dev-server socket is
  only allowed in dev builds.
- Preview webviews (web preview column, popout) no longer have access to
  the app's IPC; the capability is scoped to the main window.
- Corp settings are separate from the Standard edition's and are not
  migrated (different identifier and app data folder).

### Removed

- Google Analytics telemetry. Swarmterm GN sends no telemetry or usage data;
  the release workflow fails if a built executable or the renderer contains
  an analytics endpoint.
- The disabled Tauri updater plugin, its tray entry, update dialogs and the
  `latest.json` helper. The app never checks for or downloads updates of
  itself; install new versions from GitHub Releases or your software
  distribution.

### Security

- Supply chain: third-party GitHub Actions pinned to full commit SHAs,
  workflows start with no token permissions, release builds use
  `--locked`, no build cache and the Rust toolchain from
  `rust-toolchain.toml`; npm packages install without scripts after
  `npm audit signatures`. CI adds `cargo deny` (advisories, licences,
  sources), `npm audit`, CodeQL, OpenSSF Scorecard and a REUSE licensing
  lint; Dependabot and CODEOWNERS are configured.
- Dependency updates clear the RustSec findings (rustls, webpki, tokio,
  plist, chacha20, clipboard-win); remaining unmaintained crates are
  documented in `deny.toml`.
- Launch-line checks read the agent command with each shell's quoting and
  ignore worker briefs only when they are safely quoted; briefs are quoted
  safely for PowerShell, cmd, POSIX shells and fish. A refused launch also
  stops a surviving detached host pane.
- A pane launch with an initial command (worker brief) is refused when the
  requested shell is unavailable, instead of falling back to PowerShell,
  which would read the brief's quoting differently.
- In worker briefs sent to cmd or PowerShell panes, `%` and `!` become
  full-width characters (`％`, `！`) so the shell cannot expand them;
  control characters are stripped and a brief starting with `-` gets a
  leading space.
- The docs describe Claude Code's managed settings
  `permissions.disableBypassPermissionsMode` and
  `permissions.disableAutoMode` for organisations that want the agent itself
  to refuse those modes ([admin-policy.md](docs/admin-policy.md)).
- Licensing is REUSE compliant (`REUSE.toml`, `LICENSES/`,
  `third-party-licenses/`).

## [1.25.4] - 2026-10-29

- Media: images detected in pane output load their thumbnail in the strip and
  popup right away; the click-to-load gate is gone (clicking still opens the
  image large, the panel never opens by itself).
- Media: an image wider than the panel is centred and scaled to fit instead of
  sitting off to the right (the panel column grew to the image's natural
  width).

## [1.25.3] - 2026-10-30

1.25.0, 1.25.1 and 1.25.2 were tagged but never published: their release checks failed (Rust formatting and one Clippy lint, then the new priority tests could not find `ping` and `node` on the CI runner; the tests now start every program by its full path). 1.25.3 ships the same changes.

## [1.25.0] - 2026-10-29

- Process priority: every process in a pane is now held below Normal by a
  Windows Job Object from the moment it starts, replacing the 1.24.2 watcher
  that lowered processes every 500 ms and could be escaped. Processes cannot
  raise themselves back or break away, and orphans (a parent that exited)
  stay covered.
- Settings → Terminal → Process priority: choose the mode (Strict, the
  default, caps the whole pane including the agent; Agent stays Normal caps
  only what the agent starts; Off), the pane and build levels (Below normal
  or Low), and an optional CPU cap in percent of the machine per pane. The
  old on/off setting is migrated; the per-workspace opt-out stays.
- Agents installed through npm (Claude Code, Codex, Gemini and others running
  under `node`) are recognised by their command line, so what they start is
  lowered too.
- When the running terminal host is from an older version, new panes run in
  the app, where the limits are enforced, and Settings says why. Panes already
  on the old host stay unlimited until it exits.
- Not covered: processes Windows starts on an agent's behalf (WMI, Task
  Scheduler, services, COM, Explorer). A process a shell profile starts before
  the pane is capped, and that already has its own job, has its class forced
  on every check instead. See `docs/adr/0005-job-object-priority.md`.

## [1.24.2] - 2026-10-25

1.24.0 and 1.24.1 were tagged but never published: their release checks failed (Rust formatting, then two tests that were too strict for the CI runner). 1.24.2 ships the same changes.

- War Room: messages now reach real agent panes whose status line or cursor
  keeps repainting (they stayed held before), and never get typed into an
  unsent draft in the agent's input box. The ⏸ badge explains why a message
  is held, with "Deliver now" for a busy pane.
- War Room: type `@` in the composer to mention peers, with autocomplete. A message
  with mentions goes only to those peers, and `@everyone` goes to the whole room.
  Mentions of anyone outside the room block the send.
- Performance: one pane's slow resize, creation or flood no longer stalls
  the others. Keystrokes, acks and resizes skip the app-wide terminals lock,
  acks run off the UI thread, and a per-pane worker applies only the latest
  size (a failed resize is logged).
- Performance: opening a workspace creates its panes in parallel instead of
  one after another, so restoring many agents is faster.
- Performance: the explorer stays current during a file watcher event storm
  (e.g. `cargo build`): a rescan at once, then changed paths at most every
  16 ms, and a final rescan after 500 ms of quiet (1.23.0 waited for quiet).
- Performance: output flow control pauses a pane only when it is more than
  2 MB behind (was 512 KB), and closing or respawning a pane always
  releases it.
- Rendering: every pane gets a WebGL renderer when it opens, as in 1.22.1,
  up to 16 (1.23.0: only visible panes, at most 12); beyond that the oldest
  pane falls back to the DOM renderer. Hidden panes keep their renderer, so
  switching workspaces is instant, at the cost of more GPU memory. With 8 or
  more panes visible and 4 or more flooding (over 64 KB/s for 3 s), the
  floods move to the DOM renderer and return to WebGL once below 32 KB/s.
- MCP: a restarted app waits up to 10 s for its previous port (e.g. while
  the old instance is still shutting down after an update) before falling
  back to a new one, so reattached panes keep their MCP connection.
- Performance: processes started by an agent CLI in a pane (builds, tests,
  tools) run at below-normal priority, so heavy agent work no longer slows the
  app and your typing. On by default (Settings → Terminal), with a saved
  per-workspace opt-out.
- Media: long paths in hard-wrapped tables are detected whole. The thumbnail
  strip keeps 50 items and scrolls sideways (wheel, scrollbar, arrow buttons
  and keys), and drag-pan works at any zoom.
- Dev: optional profiling build feature (dev only, not in releases) with
  lock, flow-gate and IPC counters for `flood.ps1 -Profile`.

## [1.24.1] - 2026-10-25

Tagged but not published (release checks failed on two tests); see 1.24.2.

## [1.24.0] - 2026-10-25

Tagged but not published (release checks failed on rustfmt); see 1.24.2.

## [1.23.0] - 2026-10-23

- Media panel: a new right-panel tab to inspect images and videos while agents
  work, from any folder (not only the project). Large viewer, thumbnail strip
  (newest first, source pane and time), wheel zoom toward the cursor (10%–2000%)
  and pan. It is user-side only: no MCP tool, nothing is passed to agents, and a
  file is served to the viewer only after you open it.
- Media detection: image and video paths printed in a pane are listed by name
  and counted in a pane badge; clicking opens the file. The media routes answer
  only the main window, never the web-preview webviews.
- Media: opt-in auto-show popup (Settings → Media) listing the newest items,
  hides itself unless you interact, never takes the keyboard.
- Media: opt-in clipboard capture (Windows) saves copied images to a temp
  folder (capped, deleted on exit and when switched off).
- Media: drag a thumbnail into a pane to insert its path like Ctrl+V does, so
  Claude Code and Codex attach the image.
- Media: Annotate images with pen, marker, line, arrow, rectangle and ellipse,
  then save a marked copy and drag it into a pane. The original is never
  modified.
- Terminal drop: paths with `%` are no longer expanded by cmd panes.
- Workspaces: new setting *Open new workspaces on startup by default*
  (Settings → Workspaces → Open on startup, off by default). Newly created
  workspaces are pinned to the startup list; existing ones are untouched, and
  auto-pinning stops at 8 because pinned entries are never evicted.
- Accounts: switching subscription on a pane whose session has no transcript
  yet now starts fresh instead of running `--resume` on an unknown id (Claude
  exited with "No conversation found" when session sharing was on).
- Performance: the file watcher stops handling individual events during an
  event storm (a batch of 64+ raw events, e.g. `cargo build` or `npm install`
  under the root) and sends one rescan once the tree has been quiet for
  500 ms. With nothing pending it blocks without an idle tick (was a 100 ms
  poll); stop is a channel message, so unwatching still releases the root at once.
- Performance: the terminal host's mode tracker skips plain text with
  `memchr` to the next ESC instead of parsing byte by byte (same results).
- Performance: end-to-end output flow control. The renderer acks output once
  xterm parsed it; a pane more than 512 KB behind pauses its output (resumes
  below 128 KB) and the shell is backpressured, so floods no longer grow
  WebView memory by GBs. Applies in-process and in the terminal host (new
  `ack` op, `flow-control` capability; older apps are never gated). The gate
  opens on detach, exit or 2 s without an ack; input is never gated.
- Performance: terminal output reaches the renderer as raw bytes instead of
  JSON strings (no escaping, no copy of the batch) and xterm parses them
  directly. The host connection decodes many frames per read without
  shifting its buffer per frame, and the app shares the host's output
  batching code instead of a copy.
- Memory: panes hold a WebGL context only while visible (at most 12, least
  recently shown falls back to DOM first; re-acquired after a context loss).
  New Settings → Terminal → *Scrollback* (default 5,000 lines). The terminal
  host keeps 512 KiB of replay history per pane instead of 1 MB.
- Performance: workspace tabs, the attention badge and the prompt library no
  longer re-render on every agent state flip, the agent detector skips its
  screen scan while nothing changed, and `wait_peer` waiters are no longer
  woken by every output batch.
- War Room: joining, moving, leaving or deleting a room now wakes pending
  `wait_peer` calls at once, so a peer that left is reported immediately.
- Dev: perf benchmark harness (`scripts/perf/flood.ps1`) with an "agents"
  scenario of synthetic agent-like streams; it never starts an agent CLI.

## [1.22.1] - 2026-10-19

- Terminal: emoji and other wide characters now measure 2 cells (Unicode 11
  widths), fixing stray characters and broken borders in agent TUI tables
  (e.g. Claude Code with ✅ ❌ 🔶).

## [1.22.0] - 2026-10-19

- Terminal: Ctrl + mouse wheel zooms the text of the pane under the mouse,
  of all panes (moves the global Size), or nothing — Settings → Terminal →
  *Ctrl + scroll zoom*. Per-pane zoom sits on top of the global size and
  lasts until restart. `Ctrl + 0` resets (rebindable). The wheel is not
  forwarded to TUIs with mouse tracking and never page-zooms the app.
- CI: end-to-end tests no longer flake on a cold Vite start.

## [1.21.0] - 2026-10-19

- Panes: the identity dialog can tint the pane's top bar with the identity
  color (light background, full-color bottom border; a maximized pane keeps
  its zoom border). Saved with workspaces; dropped on load without a valid
  color.
- Panes: identity icons may be any Lucide icon, loaded on demand via
  `lucide-react/dynamic`. The picker is a scrollable, windowed grid of all
  icons (current icon, suggestions, then A–Z) with name search.
- Panes: the identity palette grows from 10 to 20 colors (orange stays out,
  it marks War Room execute messages).
- Panes: clicking the identity name in the header opens the identity dialog.

## [1.20.0] - 2026-10-18

- Panes: identity — an icon (curated lucide set or one emoji), a name and a
  palette color per pane, edited in one dialog from the header's icon slot or
  the pane context menu (*Set identity…*). The header shows the name in bold
  with the agent title muted beside it; the sidebar list and the War Room
  avatar show the icon. Kept with saved workspaces (re-checked on load);
  never respawns the pane.
- Composer: optional workspace *Name*; blank keeps the folder-derived name.
- Fix: renaming a workspace while the focused pane had a file open could hand
  the keyboard to the editor on a click inside the field, committing a
  half-typed name. Focus return now leaves a focused text field alone, and
  the rename inputs keep key and pointer events from the draggable row.

## [1.19.0] - 2026-10-18

- Accounts: a workspace keeps the composer's account choice per agent (fixed
  profile or round robin), also in saved workspaces. Split panes use it: the
  fixed profile, or the next account in the rotation. Without a choice, a
  split pane takes the account of the pane it was split from (same agent).
- Accounts: switching the account of a pane whose conversation has not had a
  turn yet (for example a pane just split off) now restarts it on the new
  account instead of failing with "Session not found in the source
  subscription".
- Settings → Appearance: **Highlight panes by agent state** is on by default
  for anyone who has not changed it.
- Build: the built-in speech engine (whisper.cpp) is the default Cargo
  feature `local-speech`. `--no-default-features` (`npm run
  tauri:dev:no-speech`, `npm run test:rust:no-speech`) builds and tests
  without LLVM and CMake; built-in dictation then reports that it is not
  available. Release builds keep it. CI also lints the build without it.

## [1.18.0] - 2026-10-18

- Panes: every open pane shows a number in its header and the navbar list,
  and can be renamed by double-clicking its title. Names are kept with
  saved workspaces and never restart the pane.
- Voice: spoken pane addressing (BUZ-5). The voice pipe gains the `address`
  capability: a dictation may name its target pane by number, name or title.
  It is resolved to exactly one pane of the foreground workspace, or refused
  as missing or ambiguous; the focused pane is never taken as a guess.
  Needs a buzzkey release with addressing.
- Explorer: folders that vanished from disk are no longer kept as expanded.
- Terminal host: the installer does not ship `swarmterm-host.exe` yet
  (ADR 0001 phase 4, version-stamped install), so in installed builds the
  setting falls back to in-process panes and says why. Source builds can use
  it after `cargo build -p swarmterm-host`.
- Settings: toggle switches no longer overflow their track.
- Internal: terminal host crate `src-tauri/host` (`swarmterm-host.exe`,
  ADR 0001 phase 1, SWA-54): named-pipe protocol v1, PTY ownership with a
  replay ring. Not used by the app yet.
- Settings → Terminal: **Run new panes in the terminal host** (preview, off by
  default; ADR 0001 phase 2, SWA-55). New panes spawn in `swarmterm-host.exe`;
  MCP, War Room, voice and hooks work unchanged. Keystroke round trip over the
  host pipe: p99 under 0.1 ms.
- Terminal host: a host with no client and no pane exits after ten minutes, and
  a client replaced by a newer connection is now disconnected instead of being
  left open without output.
- Terminal host: panes survive an app crash (ADR 0001 phase 3, SWA-56). With the
  host switched on, reopening a saved workspace takes over its panes that are
  still running instead of starting them again: the output so far is replayed
  (full-screen programs such as Claude Code repaint in place), and agents keep
  their MCP connection when the previous port is free. Panes no saved workspace
  references are closed after startup, and all of them if the host was switched
  off in the meantime. Saved workspaces store pane ids only while the host is
  on. Quit still closes every pane.
- Release: winget manifest generator (`scripts/release/winget.mjs`,
  per-user NSIS) and an opt-in `winget` job in the release workflow that
  runs a pinned komac after publishing. Skipped until the `WINGET_TOKEN`
  secret and `WINGET_PACKAGE_ID` variable exist; nothing is submitted yet
  (SWA-43).

## [1.17.0] - 2026-10-18

- Voice: spoken replies for Claude Code (SWA-58). With Settings → Voice →
  "Allow excerpts" on (off by default, needs "Speak announcements"), Claude
  is asked to end each answer with a short `<voice>` line, and Swarmterm
  says that line after the turn instead of "fertig" — also for the pane you
  are looking at — else the first sentences of the answer, else the status.
  Failed turns (StopFailure) and turns stopped with Esc are said in the same
  conversational tone and shown in the bell. The text is read from the
  agent's own session file, filtered, kept only in memory and never sent
  anywhere; the voice pipe is unchanged. See
  `docs/adr/0004-reading-agent-output.md`.
- Voice: buzzkey update notice. With buzzkey installed and connected,
  Swarmterm checks for a newer signed buzzkey release at start and every
  24 h and offers "Update now" or "Later" (remembered until the next
  version). Opt-in "Update buzzkey automatically" installs without asking,
  never during a dictation and never across a major version without
  asking once. Same signature-first install as before; buzzkey is quit
  over the pipe, never killed.
- Panes: optional agent-state highlight. Settings → Appearance → "Highlight
  panes by agent state" frames each agent pane in its state colour — yellow
  while working, drifting to orange over a chosen 5/10/30 minutes, red when
  blocked, green when it finished in the background until focused. Off by
  default.
- Voice: better built-in speech models and a suggestion per PC. Settings →
  Voice now offers quantised Small, Medium, Large v3 Turbo (q5/q8) and
  Large v3 models and recommends the best fit for this computer (CPU
  threads, RAM, AVX2) with a short reason, "Download and use" and "Measure
  again". New installs default to Small q5 instead of Base; tiny/base/small
  stay available as legacy. Transcription uses up to 16 CPU threads.
- Fix: a late Stop of an earlier Claude prompt no longer ends the turn in
  progress or announces it as finished.
- Fix: Esc after opening a pane header's ⋯ row from the keyboard keeps the
  focus on ⋯ instead of sometimes moving it into the terminal.

## [1.16.0] - 2026-10-17

- Routines: command routines (SWA-67). A routine can run one shell command
  line on a schedule instead of an agent, in the background without a pane
  or tokens, stopped at its time limit. Only failures go to the bell; every
  run's exit code and duration show under Last run.
- Terminal: Shift+Enter in an agent pane inserts a line break instead of
  submitting the prompt (SWA-60). xterm sent the same carriage return as
  Enter, so Claude Code sent each line of a multi-line prompt on its own.
- Voice: spoken announcements (SWA-66). With Settings → Voice → "Speak
  announcements" on, Swarmterm says "<pane>: fertig" / "<pane> wartet auf
  Eingabe" itself, using an installed Windows voice (no download). Typing,
  focusing that pane, dictating or Ctrl+Shift+M stops it; nothing is spoken
  while a dictation records. `turn` pushes carry `ttsHandled` so buzzkey's
  fallback voice never talks over it. See `docs/adr/0003-builtin-announcements.md`.

## [1.15.0] - 2026-10-17

- Voice: install and control buzzkey from Settings → Voice (SWA-42). The
  newest signed buzzkey release is downloaded only on click, its signature
  and checksums are verified before anything is installed, and Quit asks
  buzzkey to exit instead of killing it.
- Accounts: sessions can be shared across subscriptions (SWA-64), so a
  conversation started under one account can be resumed under another.
- Workspace: docked pane headers can be dragged again.
- Voice: built-in speech recognition (SWA-38). Settings → Voice downloads
  a Whisper model (checksum-verified) and enables local dictation without
  buzzkey: Ctrl+Shift+Space or the pane-header microphone starts and stops,
  the text arrives as a draft in the pane that had the keyboard. Only
  downloaded models can be selected, and the shortcut reports a missing
  model in the bell instead of doing nothing. Runs on the
  CPU; see `docs/adr/0002-builtin-speech-source.md`.
- Saved workspaces can open on startup (pin on the card, the navbar workspace menu or Settings →
  Workspaces → Open on startup, with order); Welcome is skipped while any is set.
  Startup workspaces are exempt from the 24-entry limit.
- Voice: optional status announcements. With Settings → Voice → "Announce
  finished agents" on, a dictation app can subscribe to "agent finished" and
  "needs your input" for panes you are not watching. Only the status and the
  pane title leave the app, never pane output. Off by default.
- Docs: ADR 0001 (accepted) adopts a separate terminal host process so terminals
  can outlive quit and app updates (`docs/adr/`).
- Floating panes: no longer move or resize when the sidebar or the right panel
  is toggled, can be dragged over both, and move freely by their header
  (dock with the Dock button).

## [1.14.2] - 2026-10-16

- Files: live refresh holds one watch on the explorer root instead of one
  per folder, so folders below it can be renamed and moved again while the
  tree is open (Windows refused with "Access denied"). After heavy file
  churn the tree re-reads its open folders.

## [1.14.1] - 2026-10-16

- Claude Code hooks and status line: a development build no longer takes
  the `~/.claude/settings.json` entries over from a live installed
  Swarmterm, so deleting a dev checkout can no longer leave every hook
  pointing at a missing `target/debug/swarmterm.exe`.

## [1.14.0] - 2026-10-16

- Composer: new workspaces start from configurable defaults (folder,
  terminal count, agents and accounts, worktree isolation, Split opens).
  "Save as default" stores the current choices; Settings → Workspaces can
  reset them to the built-in values. Agents that aren't installed are left
  out when a default or template is applied.
- Workspace templates: "Save as template…" in the composer and a Template
  picker; Settings → Workspaces edits the defaults and adds, edits,
  duplicates and deletes templates.
- Right panel: while closed, rest the mouse on the right edge to slide it in
  over the workspace; pin docks it (Settings → Appearance → Peek right panel
  on right edge).
- Composer: lists only installed agents; smaller layout preview; the agent
  legend is removed.

## [1.13.0] - 2026-10-16

- Sidebar: while the sidebar is hidden, rest the mouse on the left edge to
  slide it in over the workspace (Settings → Appearance → Peek sidebar on
  left edge).
- Notifications: the bell now reports when the MCP server stops, when voice
  input fails (cleared again once it recovers) and when a pane stopped
  reading input so a paste was dropped. These entries show their details and
  are marked read on click.
- Pasting a large block (over 8 MiB) into an idle pane is no longer rejected.
- War Room: messages are limited to 64k characters, and an unread inbox keeps
  at most 200 messages; older ones are dropped and the reader is told how
  many were lost.
- Git: the changed-files list shows renames correctly and handles paths with
  spaces or non-ASCII characters.
- Worktrees: clearing a worktree on a detached HEAD works, and clearing
  refuses to delete a branch that does not match the worktree.
- Codex: support detection runs at startup, so new Codex panes no longer wait
  for it; a slow first check is retried later.
- Performance: the sidebar and the file tree re-render less.
- Fixes: event listeners are cleaned up when panes and dialogs close, dialogs
  no longer show results of an earlier request, and closed panes no longer
  leave titles, previews or War Room members behind.

## [1.12.0] - 2026-10-15

- Settings: new **Title bar** page. Reorder the pane-header controls by drag
  or arrow buttons and set each to Core, Can hide, ⋯ only or Off; Reset to
  defaults restores the original header. Layouts are remembered.
- Pane header: on narrow panes the agent, title, folder, maximize and ✕ stay
  visible and the other controls collapse behind `⋯`; hovering the header (or
  clicking `⋯`) shows them in a second row.
- Pane zoom: a maximized pane shows a violet border and a restore button with
  the number of hidden panes; the sidebar marks the maximized pane and dims
  the hidden ones.
- Layout: double-click a separator or corner handle to even out the panes.
- Closing a pane shuts agents down gracefully before stopping their processes,
  so Claude Code no longer disables its fullscreen renderer machine-wide.
- Performance: PTY output is coalesced, sidebar resize and terminal refits are
  batched per frame, blocking work stays off the main thread, and session
  titles are cached.

## [1.11.0] - 2026-10-15

- Settings: switching Swarmterm's Claude status line no longer fails when
  your Default account uses its own status line, and account profiles now
  follow the switch in that case too.
- Accounts: Claude Code panes on a named profile now also get your hooks
  and `permissions.deny`/`ask` rules from the Default account, so guards
  such as a data-masking hook apply there too. `permissions.allow` is never
  copied.
- Accounts: Claude Code panes on a named profile now show your own status
  line and load your user-level MCP servers from the Default account,
  instead of only Swarmterm's status line and server.
- Accounts: the last known usage survives a restart and shows its age;
  Codex usage refreshes after each turn and every minute while Settings >
  Accounts is open.

## [1.10.1] - 2026-10-12

- Release checks: the accounts browser test follows the add-account wizard.
  1.10.0 was tagged but never published.

## [1.10.0] - 2026-10-12

- Voice dictation shows a "Listening…" pill with a Stop button in the pane
  the dictation will land in, while you speak (needs buzzkey with protocol
  negotiation). Stop discards the dictation. Changing auto-Enter in
  Settings → Voice no longer cancels a dictation in progress.
- Accounts: an add-account wizard creates a Claude Code or Codex profile and
  opens its login in one step; account cards show the login status.

## [1.9.0] - 2026-10-12

- Voice dictation: a local dictation app (buzzkey) can type into the pane
  that had the keyboard when you started speaking, even if focus moves
  while it transcribes. Text arrives as a draft, never redirected, never
  into a pane waiting on a permission prompt; plain shells get one line.
  Named pipe for your Windows user only, with a per-launch key. Settings →
  Voice switches it off or allows auto-Enter.

## [1.8.0] - 2026-10-12

- Routines: run Claude Code or Codex with a saved brief on a schedule
  (time of day with weekdays, or every N minutes) while the app is open.
  Each run opens a new pane in the active workspace, optionally in a fresh
  git worktree; never overlaps itself, and missed runs are caught up once
  or skipped, never in a burst. Outcomes land in the notification bell.

## [1.7.0] - 2026-10-12

- Prompt library: save prompts locally and send one to a running Claude Code
  or Codex pane (held while you type or the agent works, sent once) or
  start it in a new pane next to the focused one, optionally in a fresh git
  worktree. Title bar button or the "Open prompt library" action.

- Conversation view: a pane running Claude Code or Codex gets a header
  button that shows its session as a read-only conversation, read from the
  CLI's own session file (newest part for long sessions, tool steps
  optional). Nothing in it can type into the pane or approve anything.

- Handoff shows the target account's usage: Claude Code's 5-hour and
  7-day rate limits travel with the Swarmterm status line and are kept per
  account profile, with the time they were taken. Codex stays "unknown".

## [1.6.0] - 2026-10-12

- Handoff fixes: closing the new pane before its agent reports in now ends
  the handoff instead of waiting forever; failures before Send (spawn error,
  exit, closed pane) reach the notification bell; a ready pane whose agent
  is never recognised on screen explains why Send stays locked. The folder
  picker opened from Settings keeps its focus trap, and Esc closes the
  picker rather than Settings.
- Account and agent handoff: from the Handoff brief, pick a Claude Code or
  Codex account profile and start a new pane in the same folder; the brief
  is sent as its first prompt only after the pane runs, its process is
  unchanged and you confirm. One attempt, typing/agent hold respected, no
  retry, old pane untouched, outcome listed in the notification bell. Usage
  shows "unknown" with a timestamp unless a CLI reports structured data.
- Handoff brief: a pane header button opens an editable brief with task,
  status, open items, tests, agent/account/folder/session and branch, HEAD
  and a diff reference. User-written fields are labelled as unverified, an
  optional terminal excerpt is marked incomplete, and the brief is only
  copied, never sent.
- Choosing a folder now opens an in-app picker instead of the Windows
  dialog: favorites you pin, recent and saved-workspace folders, type-to-filter
  and path jumping, keyboard navigation, and a "Windows dialog" fallback.
- Tidy layout (workspace menu **⋮ → Tidy layout**, or a key you assign to the
  action): sizes every row and column of panes equally, even when the split
  tree is lopsided, so `[A | [B | C]]` gives A, B and C a third each. Drawered
  and floating panes are left out; only sizes change.
- Resizing a pane quickly no longer scrambles Claude Code and Codex output.
  xterm now knows it runs on ConPTY (with the Windows build number, like
  VS Code), and the pty hears only the final size once a resize settles,
  so the agent redraws once instead of for every intermediate step.
- Float a pane above the layout, move and resize it freely, and dock it
  onto any pane by dragging its header.
- Resize panes from the corner: drag the handle where a horizontal and a
  vertical separator meet to change width and height in one move.
- Notification center: a bell in the title bar lists panes that need input,
  finished agents and long commands, exited processes and held War Room
  messages across all workspaces. Clicking an entry reveals and focuses its
  pane (other workspace or drawer) and marks it read.
- A shell that exits on its own (typed `exit`, crash) now ends the pane on
  Windows. Previously ConPTY kept the output pipe open, so the pane never
  showed "Process exited".
- Pin each Codex pane to its own app's MCP server, so a development build
  running next to the installed app no longer redirects Codex away from the
  War Room. Codex session hooks start without a nested PowerShell, stale
  duplicate hook entries are removed, and Codex asks once to trust the
  updated hook.
- War Room: reading the inbox no longer loses messages. Read messages stay in
  a short history that `war_room.read_inbox` returns with `includeRead`, so a
  probe reported as delivered is still visible after the agent read it on the
  nudge.
- War Room: agents connect without setup. A pane counts as connected as soon
  as its agent's MCP client reaches Swarmterm, not after its first War Room
  call. Member chips and the pane header show connected, waiting or an error
  with the reason.
- Settings → MCP: an on/off switch per agent and account for Swarmterm's own
  MCP entry. Off removes only Swarmterm's entry and leaves other servers
  untouched; details are collapsed.
- OpenCode panes join the War Room automatically. The server is passed to
  each pane through `OPENCODE_CONFIG_CONTENT`, and `opencode.json` is never
  written.

## [1.5.2] - 2026-10-11

- Add an Auto launch mode for Claude Code (`--permission-mode auto`).

## [1.5.1] - 2026-10-11

- Release 1.5.0 again; its release checks failed on two browser tests still
  expecting Claude Code to launch with bypassed permissions. 1.5.0 was never
  published.

## [1.5.0] - 2026-10-11

- Park terminals in a per-workspace drawer (archive button or Ctrl+Shift+D);
  their shells keep running and one click in the sidebar restores them.
- Open splits with a configurable default AI provider, globally or per
  workspace; Alt+click forces a plain shell.
- Pick a default launch mode per provider. Claude Code gains Default, Accept
  edits, Plan and Bypass permissions modes instead of always bypassing.
- Drag a pane onto another to split beside it, or drop it on a snap layout
  preset (side by side, stacked, grid, main-left, main-top).
- Paste clipboard screenshots into Claude Code and Codex panes with Ctrl+V.
- Choose folder now starts in the workspace folder.

## [1.4.0] - 2026-10-11

- Keep terminal creation and account configuration off the UI thread, combine
  concurrent profile/agent refreshes, and delay project scans until folder
  typing settles. Workspace macros share a single fresh metadata probe.

- Manage separate Claude Code and Codex account profiles, select or rotate
  accounts when composing panes, and restore conversations with their owning
  profile. Credentials stay in the agent CLI's configuration.
- Customize app shortcuts, detect conflicting bindings and save workspace
  macros for common pane layouts without storing terminal commands.
- Add reviewed MCP server definitions to default or named accounts through
  Settings. Preserve existing configuration, show conflicts and complete
  authentication in the agent CLI; Playwright runs headless.

- Save up to 24 workspaces locally and reopen them from Welcome with their
  split layout, shells, agents, folders, launch modes and worktree bindings.
  Rename or forget saved entries without stopping an open workspace.
- Capture exact Claude Code and Codex session identities through lifecycle
  hooks so panes in the same folder reopen their own conversations. Codex
  hooks use the normal `/hooks` trust flow and supported panes run with
  `--no-daemon`. Missing folders, sessions or CLIs show a fallback notice.

## [1.3.1] - 2026-10-10

- Release 1.3.0 again; its release checks failed on two browser tests still
  using HTML5 drop events. 1.3.0 was never published.

## [1.3.0] - 2026-10-10

- Fix a stray `^[[I` / `^[[O` above the Claude Code banner when focus moved
  while the agent was starting. Focus reports are no longer fanned out to
  broadcast members or counted as typing for War Room deliveries.

- Ctrl+drag a detected file path from a terminal onto another pane to insert
  it there; Ctrl+click still opens it. File names in a PowerShell `dir` /
  Get-ChildItem listing are links too, resolved against its Directory header;
  folders (rows and header path) can be Ctrl+dragged, Ctrl+click shows them
  expanded in Files.
- Fix Ctrl+click on absolute Windows paths opening the file externally
  instead of in the editor (verbatim `\\?\` paths failed the project check).

- Dragging from Files now shows a proper copy/move cursor and a label under
  the pointer instead of the Windows "no-drop" sign; Ctrl copies into a
  folder, Esc cancels. No OS drag loop is involved any more. File tabs
  drag between panes the same way (that HTML5 drag never landed on Windows).

- Sidebar "Auto" layout (new default): Workspaces and Terminals take their
  content height, Files fills the rest. "Manual" keeps the resizable
  sections (Settings → Appearance → Sidebar).

- Maximize a pane to fill its workspace (header button, header double-click
  or Ctrl+Shift+Enter); the other panes keep running.

- Ctrl+Shift+Backspace clears the pending input line of the focused terminal
  without quitting a running agent.
- Fix the last terminal row slipping under the pane border after resizing.

- SVG and HTML files open with Editor / Split / Preview modes, updated live
  while typing. SVG preview with wheel zoom, pan, Fit/100 % and background
  choice; HTML preview with relative assets and sandboxed scripts. New
  "Browser" button opens the file in the system default app.
- Drag files or folders from Files onto a terminal pane to insert their
  quoted paths, like a drop from the OS file manager. Claude Code panes get
  relative `@` mentions instead (`@src/foo.ts`).
- Ctrl+clicking a file path in a terminal also selects it in Files, expanding
  its folders and scrolling to it.

- Codex panes start in a selectable launch mode (Auto, Safe, YOLO) passed as
  CLI flags; switching restarts Codex and continues the session. "Resume previous chat…"
  takes over an older Codex chat in the pane.

## [1.2.0] - 2026-10-10

- Open Markdown files rendered by default in a MarkText-style reading view;
  the default view is configurable under Settings → Files.
- Add "Open in MarkText" to the file toolbar and explorer context menu, with
  auto-detection of the MarkText install and an optional path override.
- Hash the published installer filename in the release checksums.

## [1.1.0] - 2026-10-10

- Add all seven Astera themes, bundled UI fonts and theme-specific density,
  corners, shadows and preview cards. Running terminals change palette in place.
- Add a resizable Files section that follows the selected terminal's configured
  project/worktree, with a virtual tree, git badges, multi-selection and file operations.
- Add native file clipboard import/export, internal drag-and-drop, progress,
  undo and bounded local deletion history with collision-safe restore.
- Add shared CodeMirror file tabs, language highlighting, find/replace, CRLF/BOM
  preservation, dirty-close guards and external-change conflict resolution.
- Add sanitized GFM Markdown previews, synchronized split scrolling, heading
  links and preview search, plus image/video previews with stable-change reload.
- Run supported files in a dedicated plain-shell pane, and open project paths
  printed in terminals in the integrated editor without respawning the PTY.
- Brand the fork as Swarmterm GN and disable upstream updater endpoints.
- Add headless integration coverage and Windows Rust CI checks.
- Add a tag-triggered Windows installer release workflow with version checks,
  release notes, SHA-256 checksums and publication after successful checks.
- Support Windows x64 in the GN fork; retain upstream platform code and history.
