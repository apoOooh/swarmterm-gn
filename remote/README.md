# SwarmTerm Remote · pilot

The companion connects a single paired phone to a running Windows desktop. It is
off by default. Local operation and local MCP do not depend on the gateway.
The pilot needs a separate deployment. Building the desktop alone does not
publish a service.

## Architecture and review

The editable drawings describe the design. This file describes the pilot code.

- [Product overview](https://draw.rudelbruder.de/editor/eecad73e-4fb3-4da9-9cfb-403eb6d7eb84)
- [System architecture](https://draw.rudelbruder.de/editor/fa3aab29-bebd-4eab-a5e4-71007035c903)
- [Authentication and pairing](https://draw.rudelbruder.de/editor/a30dcd5d-83a0-418f-bf7c-dbed48a1f42a)
- [API and data model](https://draw.rudelbruder.de/editor/01e5586a-8fcb-44e0-a9f8-8aa1ce553a11)
- [Conversation flow](https://draw.rudelbruder.de/editor/94b9f74c-66be-4743-81d7-2ab478b54408)
- [Mobile navigation](https://draw.rudelbruder.de/editor/7b67c6f7-05c3-4bd4-9590-15ec65134546)

The Tauri main window opens the outbound WSS connection. Rust gates access to
credentials with registry policy and Windows DPAPI. The adapter exposes only
typed operations over an encrypted socket. Browser input never selects an
arbitrary path, command line, terminal handle or Tauri command. The only
supported interactive agents are Claude Code and Codex. Other panes offer
live read-only text. Existing desktop close guards still apply.

The gateway runs on Node 24, stores device metadata in SQLite and keeps sessions
in memory. It pairs connections by OIDC issuer, subject and computer ID. One
browser at a time can attach. A gateway restart requires browser SSO and
desktop reconnection. Browser sessions last at most 15 minutes or until the ID
token expires. The Authentik application group controls issuance. For urgent
removal, revoke the PC too. A group change alone does not kill a live socket.

The desktop polls state once per second while subscribed. It checks transcript
metadata about every three seconds, parses the bounded tail when changed and
sends the latest page only if it differs. This is message-level sync, without
token streaming. A page contains up to 60 messages. The existing thread reader
caps history at 8 MiB and 1,500 messages. The phone can request earlier pages
within that window. Activity and live output can appear ahead of saved history.

## Build and verification

Run in the SwarmTerm checkout on Windows with Node 24, Chromium for Playwright
and the existing desktop prerequisites.

```powershell
npm ci
npm ci --prefix remote/gateway
npm run remote:build
npm --prefix remote/gateway test
npm test
npm run build
npm run test:rust:no-speech -- --lib
npm run test:rust:corp
```

The Chromium test uses an in-memory loopback gateway, a simulated PC and test
identity. The desktop suite also tests pairing, generation checks, local typing
and prompt framing. These do not replace testing against real Authentik,
WebView2, agent CLIs, Safari and Android before widening access.

## Restricted rollout

1. Confirm DNS ownership, available RAM, port 3080 and the existing Apache and
   Authentik configuration. Back up files before changing them. Check for an
   existing SwarmTerm provider before importing the template.
2. Provision the swarmterm.rudelbruder.de DNS record and certificate using the
   VPS conventions. Install the blueprint in deploy/swarmterm.yaml on the
   Authentik host. Supply the same high-entropy SWARMTERM_OIDC_SECRET to
   Authentik and Compose through protected environment files. Never commit it.
   Require MFA on the sign-in flow and assign only pilot accounts to the
   swarmterm group. Verify issuer discovery and the exact callback URI.
3. Copy gateway/, deploy/ and the compiled web/dist/ under /opt/swarmterm-remote
   on the VPS. Exclude node_modules, tests and local credentials. From deploy/
   run `docker compose config --quiet`, then `docker compose up -d --build`.
   Confirm container health and the loopback binding on 127.0.0.1:3080.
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

Gateway routes are /auth/login, /auth/callback, /api/devices, /api/enroll,
/api/logout, /api/revoke, /ws/desktop and /ws/browser. Only /health is for
loopback monitoring. Authenticated mutations require same-origin JSON POST.

The source of truth for application RPC is src/remote/protocol.ts. Every request
uses a fresh ID. The watch operation takes an optional workspaceId and paneId,
and text set to chat or live. A new watch replaces the previous selection.
The desktop pushes workspace.changed, thread.updated and pane.output.changed.
Each is a replacement snapshot. Message keys reconcile overlapping pages.
An action response acknowledges local delivery, never actual agent completion.
On uncertain delivery inspect the conversation before submitting again.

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

