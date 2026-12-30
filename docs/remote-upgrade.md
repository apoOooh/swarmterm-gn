# Upgrading a PC that is only reachable through Swarmterm remote

Use this procedure when a Windows PC must be upgraded while nobody sits at it and the
only way in is Swarmterm remote (phone → `swarmterm.rudelbruder.de` → desktop app). An
upgrade restarts the app, and the app is the remote endpoint, so a failed upgrade would lock
the user out. The script `scripts/remote-upgrade/Upgrade-Swarmterm.ps1` performs the upgrade
unattended from a scheduled task. It checks that the link comes back and that the terminal panes
survive, waits for the user to confirm from the phone, and rolls back to the installed build on
any failure.

First used on 2026-12-22 to upgrade the 1.33.0 remote pilot to 1.34.1, with a machine-specific
copy of this script. All six live panes survived, the link was back within a second, and the
user confirmed from the phone. This generic version was then checked with a real dry run and a
real scheduled-task run (scenario `task-run`).

Scope: the Standard edition, current-user NSIS install (`%LOCALAPPDATA%\Swarmterm GN`). Never
the Corp edition, which has remote disabled and is installed per machine.

## How it works

| Step | What happens |
|---|---|
| Preflight | Not elevated; installed version and file hashes equal the build of the rollback installer; both installers match their SHA-256; remote credential present; exactly one main `swarmterm.exe`; exactly one app socket to the gateway; gateway answers `/api/devices` with 401. Any failure aborts with nothing changed. |
| Backup | `swarmterm.exe`, `swarmterm-host.exe`, `swarmterm-task.exe` from 1.35.14 onward, `uninstall.exe`, `remote-control.bin`, Start-menu and desktop shortcuts, HKCU uninstall and product keys, checked by hash. |
| Schedule | One-time Task Scheduler task for the current user (Interactive, Limited, 3 h limit) that runs the script with `-Mode Run`. The run must not be a child of the app, because the install kills the app. |
| Quiet moment | Waits until no transient `swarmterm.exe` helpers (Claude/Codex hooks, status line) have run for 10 s. |
| Install (≤ 2 attempts) | Stops every `swarmterm.exe` from the install folder and waits for the app's WebView2 processes. Renames the installed app and any task runner aside, so a hook started in between cannot lock the target. Runs the installer `/S` (without `/R`). Success requires exit 0, the exact new payload hashes and the new `DisplayVersion`. |
| Verify | Starts the app through `explorer.exe`. The first link must appear within 75 s; otherwise the app is killed before the host's 120 s keep deadline, and the script rolls back. The same socket must then stay up for 60 s. At 180 s the recorded pane processes (pid plus start time) must not all be gone. The credential must still be present. For targets newer than 1.37.0 the renderer must also verify the open workspaces and original pane generations before confirmation. |
| Confirm | Result `awaiting-confirmation`. The user reloads the phone tab (in the installed app: **Settings → App → Reload app**) and sends any message. Whoever receives it (the agent session the user talks to, or the user in any pane) creates `<run dir>\confirmed`. Only a file written after this point counts. Without one within 30 min the script rolls back. This is the end-to-end proof (phone → gateway → PC). |
| Rollback | Stops the app and restores files, shortcuts, registry and then the credential (restored when missing or different; a changed file is kept aside as `remote-control.bin.changed-*`). Starts the app; the link must come back within 10 min and one socket must stay up 20 s, with up to 2 app reconnects allowed. Otherwise it runs the old installer `/S` and checks the link again. If the gateway is down while the old build runs, it keeps that build and reports an outage. |

Each run writes `upgrade.log` and `result.json` (written atomically) into
`%LOCALAPPDATA%\Swarmterm GN upgrade runs\run-<timestamp>\` (`-RunRoot` changes this).

| Outcome | Meaning |
|---|---|
| `dry-run-ok` | Preflight and backup passed; nothing changed. |
| `scheduled` / `schedule-error` | Task registered / an error after the task was registered (it will still run). |
| `aborted-preflight`, `aborted-not-quiet`, `aborted-lock-held` | Nothing changed. |
| `awaiting-confirmation` | New build running with a link; waiting for `confirmed`. |
| `upgraded` | Confirmed by the user. |
| `rolled-back`, `rolled-back-installer` | Old build back with a link (files restored / old installer reinstalled). |
| `rollback-failed` | Old build in place but no link. "gateway unreachable" means a gateway or network outage; retry later. |

Worst case about 90 min, well under the task's 3 h limit.

## Run it

You need PowerShell 7 and 7-Zip (`7z` on `PATH`, or `-SevenZip <path>`). The script reads the
expected installed files from the two installers' payloads; without 7-Zip every mode stops at
`aborted-preflight` with nothing changed, unless `-OldHashes` and `-NewHashes` are given. You
also need:

- the new installer, with its SHA-256 (from the release's `SHA256SUMS.txt`);
- the installer of the exact build installed now (the rollback), with its SHA-256.

```powershell
$up = @{
    OldVersion = '1.34.1'; NewVersion = '1.35.0'
    Installer = 'D:\dl\Swarmterm.GN_1.35.0_x64-setup.exe'; InstallerSha256 = '<sha256>'
    RollbackInstaller = 'D:\dl\Swarmterm.GN_1.34.1_x64-setup.exe'; RollbackInstallerSha256 = '<sha256>'
}
pwsh -File scripts\remote-upgrade\Upgrade-Swarmterm.ps1 -Mode DryRun @up     # changes nothing
pwsh -File scripts\remote-upgrade\Upgrade-Swarmterm.ps1 -Mode Schedule @up   # starts in 120 s
```

Run both as the normal user (not elevated), from a pane in the app. `-Mode Schedule` saves every
effective parameter to `<run dir>\params.json`, and the task runs `-Mode Run -ParamFile` with it;
`-Mode Run` is only for the scheduled task. A missing required parameter stops any mode at
`aborted-preflight`.

Version 1.35.14 adds a third installed executable. For each installer the script requires
SHA-256 hashes for exactly `swarmterm.exe` and `swarmterm-host.exe` on older versions
and both of those plus `swarmterm-task.exe` from 1.35.14 onward. This applies to
`-OldHashes` and `-NewHashes` too. A missing runner fails verification on newer builds.
Rolling back to an older build must leave no runner in the install directory.

### Before scheduling

Check **Tasks** if available. Resolve pending approvals and let work finish before an
upgrade. The app restart clears the in-memory MCP request list. The installer backup
does not include task data or the per-build runner copies in local app data. A pane
kept alive by the terminal host retains its original environment. Open a new pane
after upgrading to use the new [task runner](task-runner.md).


1. Keep each live pane in a saved workspace. Deploy with the upgrade script from the target build.
   For targets newer than 1.37.0 the script asks the desktop to restore the previous tabs
   by saved ID, including unpinned workspaces. Startup pins remain unchanged. An older
   source build has no tab list, so the first upgrade matches surviving terminal IDs to
   saved layouts. It cannot infer the former selection or recover unsaved layouts.
   On subsequent deployments the desktop also restores the recorded tab order and selection.
   The renderer checks each surviving pane against the terminal host's original spawn ID.
   A missing or stale receipt or fewer verified panes than surviving shells causes rollback.
   For older targets, pin the workspace receiving confirmation before deploying.
2. Brief the user, and wait for an explicit go:
   - check a second way in (RustDesk or similar), but note that it may run through the same server;
   - copy any unsent text in the phone tab or app;
   - the PC is offline for about 1–3 minutes (longer if a rollback runs);
   - after about 3 minutes, reload the remote page (in the installed app: **Settings → App →
     Reload app**) and send any message within 30 minutes, or
     the upgrade rolls back.
3. The agent that schedules the task stays idle until the result is `awaiting-confirmation`.

### Remote before sign-in

If the PC uses [Remote before sign-in](remote-before-login.md), the script
stops its service after the app and starts it again once the app is up, also
after a rollback or an error. The marker `remote-boot.hold` keeps the app from
starting the service in between. The two files of the feature are backed up and
restored together with the app. While the service is installed the script refuses

- to run from a pane that began before sign-in. Open a new one;
- a rollback installer or a new version that does not know the service: after
  the next restart nobody could reach the PC.

### After a final outcome

1. Read `result.json` and `upgrade.log`.
2. Remove the task: `Unregister-ScheduledTask -TaskName 'Swarmterm GN upgrade <version>' -Confirm:$false`.
3. Delete the credential copies (`<run dir>\remote-control.bin`, any `remote-control.bin.changed-*`
   in `%LOCALAPPDATA%\com.apooooh.swarmterm.gn`) and any `swarmterm.exe.*-<digits>` left in the
   install folder.
4. Agent sessions lose the Swarmterm MCP server when the app restarts: reconnect with `/mcp`.

If the agent session that should confirm is gone after the restart, the user starts a new
session from the phone and points it at the run folder. Without a confirmation the script
still rolls back by itself.

## App behaviour the script relies on

The script depends on these properties of the app. A change to any of them must update the
script and this page in the same change.

- **The credential survives install.** `remote-control.bin` (DPAPI, current user) lives in the
  data folder, which the installer does not touch. Only disable, revoke or a gateway `revoked`
  frame deletes it (`src/remote/desktop.ts`).
- **Reconnect on start.** `startRemote()` runs right after render, independent of the setup
  wizard, with a 1 s backoff doubling to 15 s (±20 %).
- **The gateway drops an unauthenticated desktop socket within 8 s** (`remote/gateway/relay.mjs`).
  A socket that stays up longer was accepted.
- **Silent NSIS install.** Kills every `swarmterm.exe` of the user by name and overwrites in
  place; the downgrade check is compiled out (`allowDowngrades`). `/R` would start the app as a
  child of the installer, inside the task's job, so the script starts it via `explorer.exe`.
- **Panes live in `swarmterm-host.exe`** (`docs/adr/0001-terminal-host-process.md`), which
  the installer does not kill. A new app adopts older hosts.
- **The 120 s keep deadline** (`host_client/mod.rs` `KEEP_DEADLINE`). Without the renderer's
  `keep` report, every detached pane is closed. `keep` lists the panes of saved workspaces.
- **Never open the host pipe while testing.** A second client's `hello` kicks the app's own
  connection (`host/src/server.rs`).
- **WebView2 processes are children of `explorer.exe`, not of the app.** The script finds the
  app's processes by `--user-data-dir=<data>\EBWebView` plus `--webview-exe-name=swarmterm.exe`,
  and counts only their sockets to the gateway created after the new start. The gateway's
  server also serves other sites.

## Tests

```powershell
pwsh -File scripts\remote-upgrade\Test-Upgrade.ps1             # all scenarios
pwsh -File scripts\remote-upgrade\Test-Upgrade.ps1 -SkipLive   # without a running app
pwsh -File scripts\remote-upgrade\Test-Upgrade.ps1 -Scenario happy
pwsh -File scripts\remote-upgrade\Test-Upgrade.ps1 -Scenario payload
```

The file-only `payload` scenario checks the two- and three-executable formats,
missing, unexpected or mismatched runner hashes and rollback across the version boundary.

The simulated installer scenarios build a fake install with a fake exe (compiled with the .NET Framework `csc.exe`)
and fake installers under `%TEMP%\swarmterm-upgrade-test`. They write test keys under
`HKCU\Software\SwarmtermUpgradeTest` and replace the link, gateway and pane probes. Covered:

- install failures: a locked exe, a second install attempt, an installer that writes nothing,
  a bad exit code, a hang;
- missing confirmation, and a confirmation written too early;
- link problems: no new link, no link at all, a socket swap, a reconnect during rollback;
- gateway outage, and gateway outage combined with a failed restore;
- a deleted or changed credential, and closed panes;
- preflight aborts; errors before and after the change and inside the rollback; a held lock;
- a real scheduled task that runs the script with the saved parameters (`task-run`);
- that cleanup never deletes the installed exe.

`live-*` scenarios only read the running app. `Probe-TaskContext.ps1 -Register` proves the task
context on a machine: user, session, no elevation, link check, an `explorer.exe` launch that
outlives the task. It registers a task and removes it again.

Not covered by tests: the real NSIS installer on a locked file (the rename prevents it, the
hash check catches it), and a forced stop of the task.
