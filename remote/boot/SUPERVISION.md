# Background worker lifecycle

The boot worker reads one supervisor-approved launch snapshot. Changing the
snapshot or pairing requires restarting the worker. It never accepts a shell
command or launch path from the browser.

* The paired connection starts first, before the terminal host and any
  session, and stays up whatever happens to them. The phone sees the reason
  while the host is retried. Without a live saved session a Recovery session
  starts after a minute.
* Every ten seconds the worker requests a terminal list if no other host
  request is pending. A 15-second timeout closes only the pipe bridge.
  The phone directory reports the outage while the worker reconnects.
  A permanently frozen host stays unavailable. The worker never kills it
  or retries an unconfirmed message.
* An acknowledged spawn indicates a live terminal. It cannot prove the CLI
  has finished loading, authenticated, or reached an editable prompt.
  Live output and menu keys remain available during prompts, but message
  input requires a recognized empty composer. An inverse cursor over Claude's dim
  placeholder is handled as in the desktop app.
* If only some panes are available, the worker reports partial connectivity.
  It rechecks missing
  and exited panes independently with increasing delays up to one minute.
  A restart gets a fresh terminal parser, generation and input authorization.
  An intentional CLI exit will also trigger a retry until the worker stops.
* The worker prints `alive` every five seconds. A worker that stays silent
  is ended and replaced. Time the PC spent asleep does not count.
* On supervisor EOF the worker immediately stops accepting phone messages.
  It waits for the current host operation and reports a single stdout line
  beginning with `drained ` followed by a JSON array of acknowledged
  terminal and spawn IDs. A lost create acknowledgment prevents a success
  report. The desktop validates adoption of the listed generations. One that
  its connected hosts no longer list has ended, also if that happens before
  its pane is attached. The same terminal with another generation, or a
  running worker host without a connection, is refused. A successful drain
  alone cannot establish desktop readiness.

The simulated-host regression suite covers retries, exits, shutdown during a
delayed creation and refusal to claim a drain after an uncertain creation.
It does not exercise a real Windows boot or guarantee profile availability.

## Desktop host recovery codes

The recovery dialog shows a fixed code. Record it before choosing Try again.
No code contains a path, process identifier, session identifier or raw error.

| Code | Where the desktop stopped |
| --- | --- |
| `host-discovery-timeout` | Initial discovery did not finish in 30 seconds. |
| `host-note` | The desktop could not locate its data directory or enumerate running hosts. |
| `host-settle` | A previously unreachable host could not be accounted for during rediscovery. |
| `host-hidden` | A host still has an unresolved discovery failure during verification. |
| `host-busy` | The desktop was attaching a pane when it needed a stable inventory. |
| `host-generation` | A reported terminal ID has a different live generation. |
| `host-invalid` | A discovered terminal or generation identifier failed validation. |
| `host-list-timeout`, `host-list-lost`, `host-list` | The list request timed out, lost its connection or failed for another reason, respectively. |
| `host-reconnect` | A lost connection could not be restored with a fresh inventory. |
| `host-retry-timeout`, `host-retry-lost`, `host-retry-list` | The list after reconnect timed out, disconnected or failed for another reason, respectively. |

The desktop checks the previous inventory for replacement generations before
rediscovery can overwrite it. During listing, only a confirmed dead connection
with a lost-connection error gets one automatic reconnect. The desktop then
checks the new inventory against the same report. It never starts anyway
without an explicit choice.

## Lost worker acknowledgment

The terminal host retains a ledger of admitted creates across authenticated
connections. A replacement client's inventory waits for those creates, even
when the worker closed its pipe before receiving a reply. New creates with
the same terminal ID are refused while the old one is pending. A superseded
connection cannot register a buffered create after the new hello succeeds.

A desktop with a pending handoff rejects failed discovery, including an
expired list deadline, even when no generation report survived the worker.
Trying again asks a worker host that did not answer once more. A forced start
does the same and ends a host that still does not answer, found by its
executable path. On a host that answers it closes the sessions the desktop
neither shows nor waits for, such as one it has started again. If any of this
fails, the desktop is not accepted.

If the connection to the worker's host breaks later, its panes end, the
desktop connects again until the host answers or has ended, and closes there
what no window shows or waits for.
A desktop that has not accepted ends by itself after 110 seconds, but never in
the middle of accepting. The two minutes after which unclaimed panes are
closed start with the acceptance.
Without a handoff the desktop starts as usual. Use the matching host binary
for this test. Earlier hosts lack the ledger.

## Files

All in local app data. Installer and upgrade use only the last two. The set-up
script also uses those that name it.

| File | Meaning |
|---|---|
| `boot-owner.lock` | Locked by the supervisor or the desktop, whoever owns the sessions |
| `boot-desktop.lock` | Locked by a desktop that wants to take over |
| `boot-worker.lock` | Locked while a handoff is pending |
| `boot-ready.lock` | Locked by a desktop that has accepted |
| `boot-drained.json` | Generations of the last worker, removed on acceptance |
| `boot-quit` | The user quit an accepted desktop: no worker until the next restart. Checked before every attempt. Holds the number Windows gave this start (`BootId`, 0 if none) and its uptime in milliseconds. Another number or a shorter uptime means a restart, and the file is removed. A new desktop removes it as well |
| `remote-boot.status` | Last state and reason, for people. The second line counts sessions that were left out |
| `remote-boot.json` | The set-up script's program paths. Without it the feature is off |
| `remote-boot.bin` | Copy of the pairing and the sessions to open. Written by the app |
| `remote-boot.check` | Result of the last check, codes only. Read by the app and the set-up script |
| `remote-boot.relaunched` | When a hung window was last started again |
| `remote-boot.hold` | Written by an installer or upgrade before it stops the service, deleted when it starts it again. The app does not start the service while the file is younger than 15 minutes |
| `remote-boot.running` | Held open by a live supervisor. A script that can delete it knows that none runs |
