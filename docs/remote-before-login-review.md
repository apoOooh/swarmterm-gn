# Remote before sign-in: review history

The reviews were static plus local fixtures. None included a real restart of
Windows. That check is part of the
[manual checklist](manual-smoke-tests.md#remote-before-windows-sign-in).

## First review (c95d5d8..a634547)

Seven findings, all corrected: takeover without a readiness handshake, a
transient pairing error treated as shutdown, unsafe snapshot replacement,
panes that exited unnoticed, a different launch environment than the app,
terminal creations that outlive the worker, and a cursor read as typed text.

## Second review (3590717)

Not approved. The main findings and their corrections:

| Finding | Correction |
|---|---|
| A revoked or disabled Remote kept the user out of the desktop | Only terminal generations and saved workspaces decide |
| Reopening the app within two seconds failed | The worker lease is released on acceptance |
| A failed host lookup blocked a desktop without a worker | The lookup runs only for a pending handoff |
| No way out of a failed takeover | Recovery dialog, retries and a watchdog that ends only a pending handoff |
| Sessions lacked the app's environment | One shared environment function |
| New desktop panes ran in session 0 | Separate terminal host for the worker |
| A hung worker was never replaced | Heartbeat, restart and a reason in the status file |
| The phone could not answer permission dialogs | Same key rules and confirmations as the app |
| No return after a crash, no clean stop for upgrades | Resume rules, stop request and running marker |
| Manual task import, worker file not in the installer | Install and Disable modes, packaged and verified file |
