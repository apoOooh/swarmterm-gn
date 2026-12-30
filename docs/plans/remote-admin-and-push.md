# Remote: admin password requests and push notifications

User (2026-12-29): "I'm connected via Swarmterm remote, can you look into adding support for this use-case", then
"Add push notifications and add the feature". The use case: an agent needs root on a Linux server whose sudo asks for a
password. Today a console window opens on the PC, which the phone never sees. Nothing is released or deployed
without the user's OK.

## Package A: push (`feat/remote-push`)

- Web Push from the gateway: service worker, VAPID, subscribe/unsubscribe in the phone's Settings, off until the user taps.
- Two kinds, each with its own switch per browser: `admin` (an admin request waits) and `waiting` (an agent waits for an answer).
- The push text is fixed in the service worker per kind. No server, project, pane or agent name, reason or text ever goes into a push or
  to the gateway. The PC sends only `{kind:"notify",type:"admin"|"waiting"}` as a gateway control frame.
- The gateway sends only for the PC's registered owner, stores subscriptions per owner and PC, deletes them on revoke, unsubscribe,
  404/410, and caps their number. Endpoints: HTTPS and an allowlist of the known push services only (no SSRF), no redirects,
  timeout. Rate limit per PC. No push while the phone is attached and visible. If that phone hides or leaves within about
  40 seconds, the push follows, unless the PC reported meanwhile that nothing waits any more (`{kind:"settled",type}`).
- The PC sends `waiting` after a short delay. A new gateway connection repeats outstanding requests once because the
  old connection may have lost them. Waiting notifications replace the same tag silently. Admin requests alert again.
- Interface for package B: one function `notifyPhone(kind)` in `src/remote/`.
- Tapping opens the companion; signing in again may be needed.

## Package B: admin session (`feat/remote-admin`)

1. MCP tools `admin.request {host, reason, idleMinutes?}` (returns at once), `admin.status`, `admin.end`. `host` is the label of a
   server the user approved; an agent can never pass a target, port, command or key.
2. Servers are added only in the desktop settings (label, user@host, port, pinned host key). Off by default. Not in the
   Corp edition, and locked with `DisableRemoteControl`. Neither agents nor the phone can add or change servers.
3. The phone shows a card: label, user@host, reason (agent text, marked as such), requesting pane, duration, password, Deny. The desktop
   shows the same request, so it can also be answered at the PC.
4. The password travels as one typed operation in the sealed channel, bound to the single-use request ID. The PC hands it to Rust,
   which writes it to the stdin of its own `plink` child (absolute path, `-batch -agent -hostkey`) and wipes the buffer.
   It never reaches React state, stores, events, logs, transcripts, diagnostics, files, command lines, environment or an MCP reply.
5. Fixed remote command: absolute `sudo -k -S` running absolute python with a small bootstrap that reads the broker source from
   stdin. The broker is embedded in the app, so no user-writable file on the server decides what runs as root.
   It serves the socket protocol of the `sudo-session` skill, so the existing `sudo-run` client works unchanged.
   Must work with sudo and sudo-rs. The broker ends when stdin closes, on stop, after the idle limit and after 12 h at most.
6. One request at a time per PC, five minutes, three attempts, then a cool-down. Repeated requests from agents are refused.
   Taking requests back again and again costs 1, 5, then 15 minutes, until a session is granted or an hour passes without.
   Changing the pane or closing it cancels its request.
7. While it is open, phone and desktop show it with **End now**. Closing the app ends it.

## Accepted residual risks (told to the user)

- The gateway serves the phone page: whoever controls the VPS could change it and read a password.
- Processes of the same Windows user or of the server's login user can tamper with that account. This is no worse than today's window.
- **End now** stops the commands of the broker. Detached background processes (`nohup`, `setsid`) survive.
- During a session an agent can give itself lasting root, for example with a sudoers entry.

## Order

A and B in parallel worktrees, merge, targeted tests, final independent review (Opus 5.6, xhigh; user), fixes until approved, then
the full suite and the end-to-end test once. Then commit locally and deploy to the gateway and the user's PC, without a
GitHub release, push or tag (user, 2026-12-29).
