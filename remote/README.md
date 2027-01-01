# SwarmTerm Remote · pilot

The companion connects a single paired phone to a running Windows desktop. It is
off by default. Local operation and local MCP do not depend on the gateway.
The pilot needs a separate deployment. Building the desktop alone does not
publish a service.

## Architecture and review

The Tauri main window opens the outbound WSS connection. Rust gates access to
credentials with registry policy and Windows DPAPI. The adapter exposes only
typed operations over an encrypted socket. Browser input never selects an
arbitrary path, command line, terminal handle or Tauri command. The only
supported interactive agents are Claude Code and Codex. Other panes offer
live read-only text. Existing desktop close guards still apply.

The gateway runs on Node 24, stores device metadata in SQLite and keeps sessions
in memory. It pairs connections by OIDC issuer, subject and computer ID. One
browser at a time can attach. A gateway restart requires browser SSO and
desktop reconnection. Browser sessions end 60 minutes after their last use and
at most 12 hours after sign-in. A live socket and the enroll and revoke calls
count as use, polling `/api/devices` does not. The Authentik application group
controls issuance. For urgent removal, revoke the PC too. A group change alone
does not kill a live socket.

The desktop polls state once per second while subscribed. It checks transcript
metadata about every three seconds. Live and saved reads page backwards
through local transcripts. The desktop conversation dialog keeps its own
limits. Each remote page carries up to 60 messages with a budget of roughly
128,000 serialized bytes including row metadata and up to 20,000 characters
per text. A scan covers about 8 MiB or 32,768 records. Follow the returned
`older` cursor even on empty pages. A record over 8 MiB is skipped with
an omission warning. Live output can appear ahead of recorded history.

The phone loads earlier pages on upward scroll or request. It gives a blank
read 6.5 seconds before warning. A reconnect, also after a new sign-in, can
retain the reading position in memory once the same authenticated pane is
confirmed. A failed channel check, another account or a removed PC clears
history. Snapshot identity can
survive a same-pair reconnect independently of short-lived action tokens.

An explicit pane name wins over a relevant live title. For identified live
and saved sessions the PC checks the selected profile and folder in batches
of up to 64. Codex checks the rollout header and first 1.25 MiB, preferring
`thread_name` from the last 2 MiB of `session_index.jsonl`. Claude checks
256 KiB at each end for custom and generated titles, in that order. A first
eligible prompt can supply a missing name. The final fallback is a numbered
label. Recent entries use their separate verified scan.

The PC extracts tool and subagent activity from supported parent records.
The phone groups consecutive calls and counts anonymous receipts without
guessing which call returned them. Requests are distinct from observed
lifecycle updates. Live running counts are available for Claude Code.
A chevron on a subagent card opens its read-only conversation. The phone
matches the displayed name against direct children in the returned tree,
including completed children and Codex task names and nicknames. Duplicates
open a chooser. Unmatched cards stay static. Navigation uses the returned tree handle.
A tool row carries its name, a summary of up to 120 characters (the command,
file name or first error line) and an opaque handle. Its input and output
stay on the PC until the user opens the row. Provider IDs are never sent as
fields. Tool text, chat and terminal output can contain sensitive information.

`tool.get` reads one row with its handle under the same scope and guards as
`thread.get`. The handle names a block of a page this desktop process
issued. It is bound to the file, session, account and exact record, and is
not a page cursor. The PC pairs a call and its result only by the provider's
call ID, searching up to 8 MiB or 32,768 records in one direction, and reports
a missing match. It converts both into labelled blocks of inert text (command,
output, code, diff, JSON, field, note). Terminal sequences are removed from
printed output. Elsewhere their escape character becomes a visible `␛`, so
that no part of an input disappears. A placeholder replaces images and other
recognized binary data. A block holds up to
20,000 characters and a reply about 120,000 serialized bytes. The phone reads
one row at a time and shows what was left out. Older desktops send no handle,
so their rows do not expand. Older phones ignore the added fields.

Live and saved chats open with one chevron above the thread. Expand it
for navigation and session actions. Update the desktop and reload the web
app for project search and file transfer. Older PCs omit the `files` flag.

The phone opens a created pane only after the desktop returns its workspace
and pane IDs and the matching live pane appears. Older peers can omit launch
choices, creation IDs or media lists. Check Workspaces before retrying.

Pane updates can include up to 12 agent-detected gallery items per live pane,
newest first. Each must be registered with a file version stamp. References
carry a basename of up to 96 characters, type, display time and size.
Visible image tiles and unique local chat matches request `media.thumb`, a
WebP of up to 420 pixels per side and 64 KiB that the PC renders and keeps
in memory per file version. Videos never load on their own. An older PC omits
`small` on its references. The browser then downloads images of up to
512 KiB and scales them itself.

Viewer selections request sequential encrypted transfers of up to 192 KiB
of file data each. With `small` the browser starts at 64 KiB and grows only
after a reply within a second, so messages are not held up on a slow link.
A failed request fails that item only. Continuations must match the file
version. The total limit per image is 16 MiB and per video is 64 MiB. The
browser assembles the file before playback. It can reuse a recent original
of an older PC. The viewer supports previous and next buttons, swipes and
arrow keys. Zooming an image reserves gestures for panning.

## Source map

See [pairing, controls and recovery](../docs/user-guide.md#remote-control-pilot)
and [scoped coverage, browser and Windows checks](TESTING.md).

| Area | Entry points |
| --- | --- |
| Desktop | `src/remote/Panel.tsx` and `desktop.ts` manage pairing, reconnects and subscriptions. `channel.ts` is shared with the phone. |
| Desktop scheduling | `src/remote/lanes.ts` runs requests in separate lanes with time limits. `log.ts` writes the connection log. |
| Desktop operations | `src/remote/protocol.ts` defines messages and limits. `api.ts` guards actions, `recent.ts` manages scoped handles and `detached.ts` checks terminal host conflicts. |
| Native | `src/tauri/remote.ts` and `src/tauri/remote-titles.ts` wrap IPC. `src-tauri/src/remote.rs` handles credentials and transcript updates. `remote_catalog.rs` verifies inactive sessions. |
| Admin requests | `src/remote/admin.ts` issues one-use handles and relays an answer. `src-tauri/src/admin/` holds the rules, the SSH session and the root broker. `remote/web/admin.tsx` is the phone's card. |
| Phone | `remote/web/main.tsx` and `client.ts` handle sign-in, device selection, keys and transport. `use-pc-connection.ts` owns reconnects and pane subscriptions. `session.tsx` coordinates `directory.tsx`, `recent.tsx`, `chat.tsx` and the in-memory reducer in `drafts.ts`. |
| Service | `remote/gateway/server.mjs` connects OIDC discovery to `auth.mjs` and the SQLite registry and WebSocket relay in `relay.mjs`. |
| Notifications | `notifyPhone` in `src/remote/desktop.ts`, called by `waiting.ts`. `remote/gateway/push.mjs` stores subscriptions and sends. `remote/web/push.ts`, `notifications.tsx` and `public/sw.js` run in the browser. |
| Installed app | `public/manifest.webmanifest` and the PNG icons (`npm run logo -- --remote`). `display.ts` tells windows and iPhone apart, `install.ts` and `install-card.tsx` offer the installation, `update.ts` and `reload.tsx` find and load a new version, `unsaved.ts` tracks work a reload would lose. `invitation.ts` checks scanned and pasted links, `paste-link.tsx` is the field. |

## Restricted rollout

1. Confirm DNS ownership, available RAM, port 3080 and the existing Apache and
   Authentik configuration. Back up files before changing them. Check for an
   existing SwarmTerm provider before importing the template.
2. Provision the swarmterm.rudelbruder.de DNS record. Verify the existing
   wildcard certificate under `/etc/letsencrypt/live/rudelbruder.de/` covers
   the host. Install the blueprint in deploy/swarmterm.yaml on the
   Authentik host. Supply the same high-entropy SWARMTERM_OIDC_SECRET to
   Authentik and Compose through protected environment files. Never commit it.
   Require MFA on the sign-in flow and assign only pilot accounts to the
   swarmterm group. Verify the profile mapping includes `swarmterm` in the
   signed ID token’s `groups` array for members. Missing membership blocks
   login. Verify issuer discovery and the exact callback URI.
3. Copy gateway/, deploy/ and the compiled web/dist/ under /opt/swarmterm-remote
   on the VPS. Exclude node_modules, tests and local credentials. From deploy/
   run `docker compose config --quiet`, then `docker compose up -d --build`.
   The Dockerfile pins the Node image by digest. Its security fixes arrive as
   Dependabot PRs and take effect with the next deployment.
   Confirm container health and the loopback-only binding on port 3080.
4. Install the included Apache vhost, matching the certificate location. Enable
   proxy, proxy_http, ssl and headers. Verify configuration before graceful
   reload. Test both WebSocket upgrades, cookie attributes, origin checks and
   that no proxy logs contain callback query strings, cookies or message bodies.
5. On the pilot desktop open Settings → Remote control. Enroll and pair. Test
   an independent SSO account, handset backgrounding, a network change, sleep,
   tray use, agent restart, pending questions and revocation. Verify that only
   the intended pane receives input and that denied users see no device.
6. Monitor container health, memory, disconnects, proxy errors and the SQLite
   volume. Back up the registry with a consistent SQLite snapshot. Preserve
   revocations when restoring a backup. A restored device record can re-enable
   old credentials. For an emergency stop, stop the gateway container, disable
   the vhost and remove the pilot group assignment. Offline PCs retry until
   remote control is disabled locally. Local terminals continue running.

## Protocol

`/auth/login` and `/auth/callback` use OIDC authorization code flow with PKCE,
state, nonce and ID token signature verification. Failures redirect to
`/sign-in-failed.html`. The browser lists registrations at `/api/devices`.
Same-origin JSON POSTs to `/api/enroll`, `/api/logout` and `/api/revoke` register
a PC, end the current browser session and unregister a PC respectively.
`GET /api/push` and POSTs to `/api/push/` handle [notifications](#notifications).
`/ws/desktop` and `/ws/browser` carry the relay traffic. Keep `/health` on loopback.

### Connection lifecycle

All fields and frames below are optional. Peers that do not send them keep the
earlier behavior, so gateway, phone page and desktop can be updated in any order.

| Frame | Meaning |
| --- | --- |
| Phone hello `tab`, `take`, `beats` | A random per-tab ID that a duplicated tab replaces, an explicit takeover, and support for heartbeats and separate close codes. |
| `online` and `joined` with `beats` | The gateway answers `{"kind":"ping"}` with `pong` and sends its own pings to the PC every five seconds. |
| `pong` with `quiet` | Milliseconds since the PC's own code last answered. The phone warns above 20 seconds. |
| `online` and `joined` with `push` | The gateway can send notifications. Only then the PC sends `notify` and the phone `visible`. |
| PC `notify` with `type` | `admin`, `waiting` or `account`, a random `wait` per request and optionally a chat reference (`notice`). |
| PC `settled` with `type` | Drops the deferred alert for that exact `wait`. Older PCs identify a chat or kind only. |
| PC hello `paired: false` | No phone is paired. The gateway deletes the PC's push subscriptions. |
| Phone `visible` | Whether the page is in view. A phone that never says counts as in view. |
| Phone `closed` | One report for the log: why the tab lost its last working connection and how many attempts it has made since. |

The gateway drops a PC after 18 seconds without a sign of life and a phone after
30. Any received byte counts, so a large frame on a slow connection is safe. The
phone asks after eight idle seconds and waits eight more, or four after returning
to the foreground. While history or media is loading it waits 20 and 10 seconds.
Behind a gateway without heartbeats, a request that ends after 20 seconds of
complete silence closes the phone's socket. The PC checks after 12 quiet seconds
and reconnects five later. It retries within 18 seconds during an outage. When
Windows reports a network it retries at once and abandons an attempt older than
three seconds. An unauthenticated socket is dropped after 8 seconds. The PC's
timers run in a worker (`src/remote/clock.ts`), because Chromium slows those of a
hidden window. Terminal output is still drawn there about once a second. Waits
for a redraw allow for it, and no key except an interrupt is sent before all
received output is drawn.

| Close code | Reason |
| --- | --- |
| 4001 | The PC left. |
| 4004 | The PC is offline or belongs to someone else. Older phones also get it for a busy PC. |
| 4005, 4006 | In use by another tab, or taken over by one. The phone waits for **Use here**. |
| 4007 | The browser session ended. |
| 4008 | The phone or the PC was too slow to receive. The log's `reason` tells which: `phone_buffer` or `pc_buffer`. |

The PC sends exactly one handshake value per `joined`. The gateway counts them and
forwards nothing for an earlier phone. The desktop decrypts in order and then runs
requests in five lanes (`src/remote/lanes.ts`): search, recent-session scan,
history, media and all writes. A request that waited 10 seconds is refused
unexecuted. One that runs for 30 seconds (60 for the scan) loses its permission to
act. An accepted ordinary fixed-account switch can wait while the original
connection remains live. Across reconnects it expires five minutes after
acceptance. A phone must get fresh account handles on reconnect.
An override always needs the original live connection.
Only the latest waiting search runs.
A subscription abandons a read after 30 seconds and tries again 30 seconds later.

The gateway ignores control frames it does not know, from the PC and from phones
with `beats`.

A visible phone suppresses its own informational pushes. When it leaves,
the gateway can release unresolved requests for that recipient. It holds
tokenized input requests for up to an hour, other tokenized requests for
five minutes and legacy untokenized alerts for 40 seconds.

### Notifications

A browser registers `public/sw.js` once per kind, under `/notify/admin/`,
`/notify/waiting/` and `/notify/account/`, and gets one push subscription
for each. Version 1 of the alerts extension advertises `alerts: 1`.
The gateway stores per-browser policies in `push_policy` and applies them
before delivery. Waiting subscriptions without a policy receive all input
requests. Account subscriptions require an explicit policy and encryption
keys. The PC uses the gateway's account subscription signal to gate account
frames. Filters, event types, threshold crossings and opaque profile
handles are visible to the gateway. Visible clients send endpoint hashes
so another browser can still receive alerts. Test pushes and
subscriptions without encryption keys use an empty payload. The gateway
uses subscription keys (`p256dh`, `auth`) from subscribe or authenticated
status to encrypt `{pc,wait}` for Web Push. A waiting chat may also include a
random `notice`, independent of the token for this question. Only a matching
pane in fresh paired inventory can open. The browser can optionally retain
workspace and chat labels in the local `remote-labels` database. Old clients
remain compatible. Deploy the gateway with its lockfile dependencies, the
web bundle including sw.js and the desktop. Open the updated app on each PC
connection to refresh existing subscriptions.

The worker always displays the push. A paired page checks displayed
notifications on connection, wake, push and changes to `noticesRevision`
in the encrypted inventory. It sends `notices.check` with
`checks: {pc,kind,waits}` over that same channel, up to 64 wait tokens per
request. The PC returns `settled: {pc,kind,waits}` containing only tokens
it knows have ended. The page closes those exact notifications if the
connection is still current. The desktop keeps its last 1,024 settled
tokens in memory and clears them on revocation. A closed page, unavailable
browser API, desktop restart or older client can leave an alert in place.
No cancellation push is sent.

| Request | Meaning |
| --- | --- |
| `GET /api/push` | The VAPID public key as `key` and `alerts: 1` for per-event filters. Gateways without push answer 403. |
| `POST /api/push/subscribe` | `id` (PC), `kind` and `endpoint`. At most 30 per PC. A new endpoint over capacity gets 409. |
| `POST /api/push/unsubscribe` | `endpoint` and `id`. Without `id` for every PC. Returns as `left` how many PCs still use the endpoint. |
| `POST /api/push/status` | Same fields as subscribe. Returns `on` and any saved `policy`. Does not extend the session. |
| `POST /api/push/test` | Same fields. Sends one push to this browser. 502 if the push service refused it, 429 above the limit. |

Subscriptions are in the table `push` of `remote.sqlite`. The VAPID key is
`vapid.pem` next to it, created at the first start with mode 0600. Losing it
invalidates every subscription: users turn notifications off and on again. If the
file is damaged, the gateway logs `push_disabled` and runs without notifications.
Remove the file to have a new key made.

**Deployment.** Deploy `gateway/` (with the new `push.mjs`) and `web/dist/`
(with `sw.js`) together. Compose file, volume, vhost and Content Security Policy
stay the same: the worker falls under `script-src 'self'`, and `no-store` keeps it
current. The container needs outbound HTTPS to the push services listed in
[PRIVACY.md](../PRIVACY.md#network-connections-made-by-the-application). Back up
`vapid.pem` with the registry and keep the copy as protected as the registry. An
older gateway leaves the table and file unused after a rollback.

### Installed app

The page can be installed from the browser. That needs only files in `web/dist/`:
no gateway, vhost or Content Security Policy change, no new endpoint.

- **Never change `id`, `scope` or `start_url`** in the manifest. Another `id` makes a
  second app. `/auth/callback` and `/signed-out.html` must stay in the scope.
- **No service worker for the page and no cache.** `sw.js` handles push only. Keep its
  registrations under `/notify/`, without a `fetch` handler. A page worker would see
  the URL fragment, which can hold a pairing secret, and could keep old code alive.
- **An app window can stay open for days.** It compares the names of its script and
  stylesheet with the deployed page when the user returns, and never reloads by
  itself. New fields must stay optional in both directions for every release.
- **iPhone keeps the app's storage apart from Safari.** A scanned link opens in Safari, so
  the app takes a pasted one. It must come from the same origin and then passes the same
  checks, time limits and approval on the PC as a scan. The field is emptied before the
  text is looked at. Do not log the text or put it in an error.
- **Deployment.** Replace `web/dist/` as a whole. Then check the content type of the
  manifest and of every PNG, not only the status: unknown paths answer with the content
  of `index.html`. Installed Android apps pick up a new name or icon late.

### Connection log

The gateway writes one JSON line per event to the container log: `start`, `stop`,
`session_created`, `sign_in_failed`, `upgrade_rejected`, `desktop_online`,
`phone_joined`, `join_refused`, `phone_closed` and `ws_close` with a `reason`,
`push` with a kind and counts, `push_failed` and `push_disabled`. Read
it with `docker compose logs gateway`. Events that need no sign-in or PC token are
logged at most once a minute per kind, with the number left out as `skipped`.
The desktop writes `online`, `joined`, `ready`, `left`, `closed`, `restart`, `notify`,
`slow_request`, `reply_too_large`, `watch_failed`, `watch_stuck` and
`credential_read_failed` to `diagnostics\remote-connection.log`, one old file kept.

### Registration and pairing

The first QR contains a short-lived enrollment handle and an independent
pairing secret in the URL fragment. The web client strips the fragment and
retains these values in the current tab across SSO. Only the handle goes
to `/api/enroll` after the user confirms registration. The browser waits
for the returned device to come online before requesting pairing. Neither
an authenticated SSO session nor a successful registration grants access
to the desktop's workspaces.

The phone and PC independently display a number derived from the proposed
replacement key (`src/remote/setup.ts`). The desktop operator must approve
the current request before the encrypted session can access the inventory.
Rejecting it, turning off access or letting the window expire cancels the
attempt. Opening or copying the sign-in link on the PC carries only the
registration handle. The separate **Pair a phone** QR and its existing
hexadecimal comparison code remain available.

### Operations

Use a fresh ID for each encrypted request. The desktop resolves targets from
its own state. Live pane actions require the current generation. A successful
send acknowledges delivery to the pane. Check the conversation before retrying
an uncertain send.

| Operations | Behavior |
| --- | --- |
| `tasks.get` | Read a PC and queue sample using only `id` and `op`. No workspace or pane target is accepted. |
| `workspace.list`, `pane.list`, unscoped `session.list` | Return open and saved inventory. `workspace.get` narrows it to a workspace. `pane.get`, `session.get` and `agent.status` select one pane. |
| `watch` | Replace the subscription. Supply workspace, pane, generation and `text` of `chat` or `live` for content. `workspace.changed`, `thread.updated` and `pane.output.changed` carry replacement snapshots. |
| `thread.get`, `pane.read` | Page through a transcript using `before`, or read up to 60,000 characters of live screen text. A page with `found: false` and `absent` belongs to a live conversation without a transcript yet. Without `absent` it is unavailable. |
| `account.refresh` | Request a rate-limited read of local Codex usage. The watch carries updated percentages, sample times and resets on launch choices. |
| `account.force` | Requires `pending.canForce`, the pending target, the current revision and explicit `confirmed: true` to override the displayed draft, subagents or set of background jobs. Consent expires on disconnect. |
| `account.switch`, `account.cancel` | Include the live pane target, action, agent, opaque account handle and current `accountRevision`. Switches use the PC scheduler and may wait for a safe restart. After the queue clears, an optional `recovery` reports `restarting`, `copying`, `resuming` or `attention`. |
| `pool.join`, `pool.leave`, `pool.rotate` | Same live target and `accountRevision` as an account switch, for Claude Code. Joining names `pool` and `poolRevision` from the `pools` of the launch choices. `rotate` is `switch`, `skip`, `pause`, `resume` or `cancel-wait`. The first two name the offered `account`. |
| `pool.save`, `pool.delete`, `pool.unblock` | Manage pools without a pane. `pool` and `poolRevision` bind the change to the version shown. Omit both to create a pool. Save sends `name`, `members` (account handles in order), `threshold` and `whenExhausted`, plus `confirmed` when `pools.risk` is set. |
| `file.search` | Search by `text` on a live pane and receive relative `path` and `directory` pairs. |
| `attachment.upload` | Send `name`, `size`, `offset` and base64 `data`. Echo the returned `handle` after the first chunk. Supply completed handles in `prompt.send.attachments`. |
| `media.read` | Read one chunk using `workspaceId`, `paneId`, `generation`, `mediaId` and byte `offset`. Start at zero without a `version`. Include the returned `version` on each continuation. If the reference has `small`, an optional `length` of 65,536 or 196,608 sets the chunk size and `offset` can be any multiple of 65,536. |
| `media.thumb` | Receive a small WebP preview of an image as `thumb` with `mime` and base64 `data`. Same target as `media.read`, without `offset`, `version` or `length`. |
| `workspace.create`, `workspace.rename`, `workspace.close`, `workspace.restore` | Create in an open workspace's folder, rename, close or restore a saved layout. Remote creation stops at 32 open workspaces. |
| `pane.create`, `session.create`, `pane.close` | Both create operations split a live workspace, up to 32 panes. Closing uses desktop guards. |
| `slash.send` | Send any valid single-line CLI command with the live pane target, agent and advertised `slash` value. Include `confirmed` for sensitive commands. |
| `command.list` | Ask what the installed CLI reports for this pane's folder and account. Returns `loading` at once while the CLI is being asked, then `catalog` with `commands` and `models`, or `null` if it cannot answer. |
| `menu.key` | Press a named `key` or type `text` in the pane's advertised `menu`. Echo its `id` as `menu` and its `view`. Include `confirmed` where the menu asks for it. Returns the redrawn `output` and `menu`. |
| `question.open`, `question.submit` | A Chat watch with `forms: true` can receive a `questionForm` for its selected live pane. Echo the pane target, agent and one-use `formToken`. Open activates the advertised Codex picker. Submit requires `confirmed: true` and an `answer` containing option `ids` and optional field text. Each page requires fresh consent. See [Answer a question in Chat](../docs/user-guide.md#answer-a-question-in-chat). |
| `prompt.send`, `agent.answer`, `agent.interrupt` | Send up to 16,000 characters, confirm a highlighted answer or interrupt work. Echo the last seen `action`. A message accepts the action of any recent chat interval, answers and interrupts only the current one. |
| `draft.send`, `draft.clear` | Submit or remove the unsent text that the pane advertises as `draft`. Echo its `id` as `draft`. Include `confirmed` unless it is `own`. |
| Workspace `session.list` with `forSplit`, then `session.split` | **New session → Resume existing** lists inactive chats with opaque launch account handles. The PC validates the original account, transcript, destination generation and pane limit before opening a background split. |
| Pane-scoped `session.list`, `thread.get`, `pane.resume` | Select **Resume session** on an idle pane, search its recent conversations and preview one. Confirm **Resume here** to stop that pane's agent and restart it with the chosen transcript, keeping its account, folder and launch mode. |
| Scoped `session.list`, `thread.get`, `session.resume` | Scan on request, preview or resume using `workspaceId` and the returned opaque `recentId`. A saved conversation uses its saved pane ID instead. Resume starts a background workspace. |

### Remote Tasks

A desktop advertising `taskControlAvailable` accepts `tasks.control` over the
paired channel. Paired devices default to all six grants. Turning them off restores anonymous monitoring.
The visible dashboard polls once per second after responses and pauses when
hidden. Session filters require a verified launch binding or a verified tool
receipt. Jobs without sufficient evidence remain in All sessions. Opaque handles
expire on disconnect. A preview binds the ordered queue and physical grants.
The phone confirms once before a change and checks its status after submission.
Task details show captured commands and recent output automatically, subject to separate viewing permissions.

In a conversation, use **⋯ → Search in chat**. A subagent has a search icon beside its breadcrumb. Search matches rendered user and agent text, including earlier pages. It skips tool output. Older messages load in batches of 24 reads. Use Continue search to go further, or refine a query with over 5,000 matches. Search terms stay in the browser.

Completed tasks are available across sessions under **Tasks → History** for seven days by default. The PC stores the verbatim command, recent console output and resource totals.

Older desktops advertise only `tasksAvailable`. The phone uses `tasks.get` for
anonymous monitoring. Without either capability it offers **Update PC for Tasks**.

The `tasks` response contains `sampledAtMs`, optional whole-PC `cpuPercent`,
`physicalTotalBytes` and `physicalAvailableBytes`, then the queue's logical
CPU `capacity` when known, `allocated`, `running`, `waiting`, `truncated`,
optional `uninitialized` and `rows`. Totals cover the whole local queue
for the Windows user and edition, including other workspaces. CPU and RAM
figures include processes outside the queue.

Up to 100 rows carry a connection-specific numeric `ticket`, `kind`,
`state`, `urgent`, `elapsedMs`, logical CPU count `cpus` and, when available,
`privateBytes` with `privateAgeMs`. The client hides stale memory samples
after ten seconds. These labels cannot be used to address a process or
approve or control a task. This operation omits local IDs, paths, command
text, history and approvals. Screens and chat transcripts remain separate
sources of potentially sensitive information.

See [the native paired-phone check](native/README.md#paired-phone-and-native-task-runner)
and the [runner guide](../docs/task-runner.md).

### Project references and phone files

Typing `@` sends a query of up to 128 characters to the paired PC. The
desktop searches relative paths below the live pane's configured folder.
It reads local `.gitignore` rules within a 128 KiB budget, ignores lines
it cannot parse and skips linked,
dot-prefixed, sensitive-looking and common generated entries. The scan
stops at 40 matches, 12,000 entries or about two seconds. It descends
up to 12 directory levels. Choosing a suggestion inserts an editable
reference, quoting paths with spaces. The CLI interprets this text.

The paperclip offers file selection and clipboard images for ordinary
idle and working messages. A draft can hold up to four files, each
nonempty and at most 8 MiB. Allowed extensions are PNG, JPG, JPEG, WebP,
PDF, TXT, MD, CSV, JSON and LOG. The tab uploads on Send, including
when there is no message text. Files cannot join a waiting reply or
slash command. A question in the pane or a lost connection during upload
can require a fresh send. There is no automatic retry.

The phone spaces application requests at least 40 ms apart on a shared
connection. Timed-out work still in the outgoing queue is discarded.
New desktops report delivery as `unsent`, `left` (text may remain on the PC),
`unknown` or `sent`. A successful upload only acknowledges that chunk.
Older desktops use the original error wording. Only a definite refusal
can return text for retry without an uncertainty warning.

The desktop stages sequential 64 KiB chunks in memory with up to eight
pending uploads. A further upload replaces the oldest. The last chunk may be shorter. Successful chunks renew the
five-minute idle deadline of handles in the same scope. A handle expires
after 30 minutes at most or immediately on peer reset. They are scoped to the
workspace, pane and generation. The message itself checks the field again.
The PC consumes handles before saving and appends quoted paths to the
prompt. Each copy has a random folder under the app's local data directory
and a generated filename. The PC stores the owning pane and a content hash.
The phone cannot request an arbitrary path. Inline handles come from transcript
pages and are independent of the twelve most recent gallery items.

Open panes retain their uploads through Remote reconnects and desktop restarts.
Closure starts a one-hour grace period. Reopening the same saved pane before
cleanup cancels removal. The desktop sweeps every 30 seconds while running.
At 2 GiB or 8,192 files the PC refuses new attachments instead of evicting an
open pane's files. The CLI or its provider may retain separate copies.

### Input and confirmation

The desktop advertises slash commands for eligible idle and working panes. The phone
can send any command that fits the grammar in `src/remote/slash.ts`: one
line, a slash, a name and optional arguments. The list only helps to find
one. It starts with what the installed CLI reports, followed by maintained
suggestions for commands the CLI does not report:

- Claude Code reports commands, the user's own commands and skills, models
  and effort levels. It omits commands that exist only in its terminal
  interface, such as `/permissions`, and prompts of MCP servers.
- Codex 0.179 reports skills, which it writes as `$name` in a message. It
  cannot report slash commands, so those are suggestions.

The PC keeps a list for two minutes per agent, account and folder, then
shows the old one while it refreshes. A failure leaves the suggestions.
Selection edits the draft. Send or Queue requests execution. The
PC checks the empty prompt, sends a bracketed paste and verifies the
visible text before writing Enter. Commands without arguments carry a
trailing space to dismiss completion except for Codex `/goal`, where a
space can highlight `clear`, and working Codex `/compact`, which uses
Tab to request the CLI’s own follow-up queue. Codex rejects Enter for that
command while busy. Claude Code chooses whether to queue a command.
Check Live output for the CLI’s result. A phone never automatically retries
a command after the pane changes or submission becomes uncertain.

In Live output, swipe down at the top or tap Earlier output to read rows
the terminal still retains. These reads use `pane.read` with the
`olderOutput` marker of the displayed viewport or preceding page as `offset`. They send
no keys and do not move the PC viewport. The phone holds the displayed
screen while reading. Latest returns to live updates. Expired markers,
cleared history and full-screen programs using the alternate buffer can
limit what is available. Remote does not save terminal output to disk.

When Claude shows a clipped dialog with a “more lines” count, Page up
and Page down send the CLI its own paging keys (`pageUp` and `pageDown`).
Both require a current menu ID, exact view and `pages` capability.
Claude replaces the choices with “Waiting for your answer” when paged up.
Only paging keys are available there. Page down to see the choices again. A CLI
that ignores these keys cannot reveal unrendered rows through scrollback.

Choose **Answer** in a running Claude Code or Codex session to control a
prompt even if the desktop did not recognize it. Check the live preview,
move with the arrows and confirm Enter to select. Enter may also grant
permission or submit a draft already on the PC. Tab, Space and Esc each
ask for confirmation. Closing Answer leaves the phone draft in place.
If the screen changes, check the selection again before pressing a key.

When Claude Code shows **Paste code here if prompted**, open **Answer**.
Tap **Paste** to read the clipboard, or long-press **Claude login code**
and paste there. When the field says “Code ready”, tap **Send code**. If the CLI is
still waiting for submission, use **Enter** and confirm. Claude may echo
the code in Live output. Keep it out of the chat composer. Remote clears
the masked field when the screen changes or the dialog closes.

The dialog requests a live `pane.read` with `manual: true`. The desktop
returns a single-use `manualView` for `menu.key` with `menu: "manual"` and
that token as `view`. The desktop also advertises
`codeEntry` on a verified empty Claude login screen. Only that screen
accepts confirmed manual text, one printable ASCII code without spaces
or line breaks, up to 2,048 characters. Each
key must target the same pane, process and screen. The desktop checks
again after drawing pending terminal output. Scrollback reads never issue
a token. During Claude's paged review, return to the choices first.

A pane advertises `menu` while its CLI shows a menu of its own, after the
PC has seen its empty prompt. The keys
are `up`, `down`, `left`, `right`, `enter`, `escape`, `tab`, `space` and
`backspace`. `up`, `down`, `tab` and `escape` need only the menu's
`id`. The others need the current `view` as well, so a choice applies to
the screen it was made on.

`held` marks a `menu` without that proof: something has taken the place of
the message field, whatever the pane's status says and maybe before the
phone connected. `request` is an approval of the agent, `dialog` a menu,
question or form, `other` a screen the PC does not know. Recognised requests
and dialogs allow `up`, `down` and separately confirmed `enter` with the
current menu ID and exact view. All three screen types accept `escape` with the menu's `id` and `confirmed`. In Codex's transcript
view the PC presses `q` instead, because Esc starts an edit there. The phone
opens Live output by itself when a command it sent opens a menu.

`model` on a pane holds the `name` and `effort` shown by the CLI's status
line, or recorded last in its transcript. The desktop omits what it does
not know. Older desktops omit `menu` and `model`, refuse the two new
operations and refuse commands outside their fixed list. Older phones
ignore the new fields and keep their own list.

Ordinary Send and steering are immediate. The desktop needs to see the
agent's message field, empty, before it pastes. It waits until the field
shows the text, sends Enter and waits until the field is empty again. Before
every key except an interrupt it waits up to three seconds until all received
output is drawn. It types nothing 12 seconds after the start and presses
nothing after 20, so it ends before the lane does. If a
menu covers the field after Enter, the delivery counts as unconfirmed. This
does not depend on the detected status. A pane with status `unknown`
advertises `input: message` while its empty field is visible, and
`phase` says whether the agent is `starting` or has `exited`. For a blocked
pane without that field the desktop recognizes specific free-text questions,
checks the form after any required navigation and verifies the pasted text
before submitting.

Chat shows outgoing messages immediately. A clock marks a pending request,
one check means the PC sent it to the pane, and two checks mean matching
text or a confirmed Codex image appeared in the conversation. For a single
image without a caption, the PC checks the new image record against the
recent upload. An ambiguous match keeps one check. Neither indicator
means the agent read or finished a task. A separate label shows when
the CLI reports a queued message. A message held on the phone stays in
the waiting list. An unknown delivery never triggers an automatic resend.
The tab keeps up to 100 recent receipts in memory, scoped to each pane
generation. Reloading clears those indicators and restores saved history.

The CLI can take the message but queue it until its next step. A newly
observed queue with a cleared message field sets `queued: true` on the
response. `cliQueue` on the pane advertises an opaque ID and, when shown,
the visible count. This is separate from a waiting message still on the
phone. With an active task and an explicit shortcut, **Send queued** asks
before interrupting the task to submit the CLI queue. `queue.steer`
requires the same pane, task, queue ID, empty field and confirmation.
Claude Code advertises Ctrl+X then Ctrl+S. Codex advertises Esc for messages
scheduled after the next tool call. A queue with no recognised shortcut
is read-only. This action never pastes another copy or presses Enter.

For an attachment, the phone uploads the file on Send and the PC adds a
quoted path to the text. An unreadable field after paste cannot prove that
the CLI queued anything. Check **Show screen** before using **Press Enter
anyway**. This fallback requires separate confirmation on the current
screen and is unavailable for recognised dialogs, menus or an active queue.

The phone uses the delivery outcome when present. For older desktops
only, these fixed prefixes apply. `Not sent`, `No text sent` and `Enter was not` at
the start prove that the agent did not get the message, so the phone keeps an
ordinary draft. After `Enter was not` the text is still in the field on the
PC. `Nothing changed` refuses a stale `draft`. Everything else counts as
unconfirmed. Unsent text in the field appears as `draft` on the pane, with
`own` if the phone put it there. `list` marks numbered text in Codex that
could also be a list. It accepts only `draft.clear`. If
delivery must wait, `waitingForInput` acknowledges that no input was sent.
The tab can release waiting messages only to the same conversation when
ordinary chat returns. Navigation, failure or disconnect disarms automatic
delivery. Highlighted answers require separate confirmation.

The phone focuses Cancel first on critical actions. The PC requires
`generation` for `workspace.close` (current workspace snapshot) and
`workspace.restore` (saved revision). `pane.close` also requires the
current `lastPane` flag and matching `action` when active. The PC rechecks
deferred desktop approvals. Saved `session.resume` echoes the saved pane's
`action`. Refresh older web clients after a desktop upgrade for close and
restore. Older desktops lack these checks and may omit history or input
capabilities. Pairing and SSO are unchanged.

### Inactive sessions

Only an explicit list request with an open workspace ID starts a scan. The PC
checks its folder and up to four Claude Code or Codex profiles represented by
its panes. Each profile walk is limited to 32,768 entries, 512 candidates, 64
sessions of the folder and 20 results. It reads up to 64 MiB of transcripts
of the folder and up to 64 MiB to tell which files belong to it. Files over
32 MiB, lines over 8 MiB, ambiguous identities and mismatched metadata are
excluded. A session must start in the workspace folder and may continue in
its subfolders. The reply carries a `note` if sessions of the folder could not be
checked, a limit was reached, an ID was ambiguous or a store could not be
read. Sessions that are already open are not counted. Recent previews
use this verified reader for every page.

The desktop returns up to 40 results, excluding open and potentially detached
sessions. Scans are spaced at least three seconds apart. A list expires after
two minutes or 60 read attempts for opening or resuming sessions. Only
the active preview can continue, using its exact next older cursor once.
This never extends resume rights. A new scan, peer change or change to the
workspace folder or profile set invalidates the old handles. Preview and
resume revalidate membership. Resume consumes its handle and checks for detached
conflicts again. Reopen Recent sessions after a disconnect.

A pane-scoped scan uses just that pane's agent, account and folder. Search
filters the returned titles on the phone. The PC checks the preview handle,
pane generation and idle token again after reading the transcript. A menu,
local draft, pending account switch, active subagent or changed target prevents
replacement. The old process loses input access before the restart. Phone
drafts from that generation remain in **Previous draft** for manual recovery.

## Security review before production

Review the pairing protocol, web delivery chain and operation permissions
independently. The QR fragment bootstraps a shared secret. Both endpoints
contribute random session nonces. Web Crypto HKDF-SHA-256 derives separate
AES-256-GCM keys per direction with ordered counters. The phone proposes a new
random persistent secret inside the initial encrypted session. Match the code
on both screens before accepting. A later connection uses the replacement key.
This design does not provide forward secrecy against disclosure of the shared
secret. Keep QR links out of screenshots, synced history and logs. A compromised
web origin can change the client script and read displayed information. Do not
allow untrusted scripts, analytics or user content on this origin.
