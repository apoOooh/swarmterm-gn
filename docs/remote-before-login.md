# Remote before Windows sign-in

Experimental, Windows x64, Standard edition only. After a restart the paired
phone reaches the PC while Windows still shows the sign-in screen. **Nobody
has to sign in, and no password or PIN is typed or stored.** A small Windows
service starts a background worker with your limited rights. The worker
connects Remote, reopens your saved Codex and Claude Code sessions and lets
the phone start new ones. When someone signs in, the desktop app takes the
running sessions over.

The Standard installer includes the service and its private Node.js runtime.
The service stays off until you enable it in Settings. Read [what it cannot do](#what-no-software-can-solve)
before you make it your only way in.

## Set up

You need:

- the Standard edition with a paired phone, running, and the terminal host
  switched on (Settings → Terminal, the default);
- `claude.exe` or `codex.exe` on your PATH with
  a signed-in account. Launchers such as `claude.cmd` do not work;
- a **local** Windows account that is itself an **administrator** of the PC.
  Set-up and removal need administrator rights of this same account. A standard
  account is not supported: entering another administrator's name and password
  when Windows asks does not help, the step is then refused. Accounts linked to a Microsoft account, and
  domain and Entra accounts, are refused: Windows cannot start them this way,
  or nobody has tested what happens to their saved passwords.

Open **Settings → Remote control** and choose **Enable before sign-in**.
Only continue if you [trust the paired phone with administrator access](#rights-of-the-worker)
to this PC, even while it is locked. Saved sessions can reopen in Bypass or YOLO mode.
Confirm on the PC and approve the Windows administrator prompt. Use
**Check readiness** before relying on remote access. If setup is incomplete,
use **Repair before sign-in** or disable it and try again.

## Advanced setup from PowerShell

Settings needs no separate Node.js installation or repository. The script
also prefers the bundled runtime. Use `-Node` to override it.

Run the script from a copy of this repository, in PowerShell 7 or Windows
PowerShell 5.1, as yourself and not as administrator. A pane in Swarmterm
works, also through Remote. If that pane began before sign-in, open a new one.

1. See what the script can do. This changes nothing:

   ```powershell
   pwsh -File scripts\remote-boot\RemoteBoot.ps1
   ```

2. Set it up. Programs that are not on `PATH` are named with `-Node`, `-Claude`
   and `-Codex` and their full paths:

   ```powershell
   pwsh -File scripts\remote-boot\RemoteBoot.ps1 -Mode Install
   ```

   One step needs administrator rights. Windows asks for them **on the screen
   of the PC**, unless its account control is set not to ask. Confirm with your
   own account, not another one. If a step fails, everything is set back.

   The background check verifies the pairing copy, Node, terminal host and
   WebSocket upgrade on the desktop gateway route. It sends no device credentials
   and leaves the active connection in place. The gateway keeps its HTTP health
   endpoint private. At least one CLI must report its version and have readable
   login data in the same profile. A `Ready.` result cannot verify that the
   provider accepts that login or that your phone can send a prompt.

3. Try it with the phone, without a restart:

   ```powershell
   pwsh -File scripts\remote-boot\RemoteBoot.ps1 -Mode Rehearse -ConfirmRehearse
   ```

   This closes the app for five minutes. The worker takes the connection, the
   phone shows a workspace named Recovery, and you send a prompt there. Your
   open sessions keep running unseen. The app comes back by itself, after
   90 seconds if the phone cannot be reached. `-Mode Status` shows the result.

Swarmterm repeats the check a minute after each start and once a day. The bell
tells you when something would not work after a restart.

**After an update of Swarmterm** nothing has to be done. If release notes ask
for it, run Install again. That updates the service.

## What the phone can do before sign-in

- See Live output and scrollback of the sessions.
- Send single-line prompts when the message field is recognised and empty.
- Answer recognised menus and permission dialogs. The phone cannot tell
  when a turn is running before sign-in, so Interrupt is unavailable.
- **Start new sessions** and workspaces, with each installed CLI and each
  account set up in Swarmterm. This is the way out when a login has expired, a
  usage limit is reached or a provider is down. New sessions always start in the
  careful mode, never in Bypass or YOLO, and in the folder of an existing
  workspace. At most 16 new sessions run at the same time.

The keys and the code field in the **Answer** dialog need the desktop app, it
only shows the screen before. Use the ordinary menu keys instead.

Closing panes, renaming or closing workspaces, files, media, account
switching, pools, the slash command list, the transcript view and pairing
another phone need the desktop app. The phone may still show some of these
buttons, the worker then refuses. A new login of a CLI also needs you at the
PC.

**Reopened sessions.** The worker reopens up to 64 Codex and Claude Code
sessions with recorded session IDs from workspaces pinned under **Open on
startup**. **Restore previous session on startup** applies only to the
desktop app after sign-in.
Worktree panes and plain terminals are skipped. The conversation is resumed.
Work that was only in memory does not survive a restart.

Each comes back in the launch mode you chose for its pane, otherwise in your
default for that agent. **That includes Bypass and YOLO:** such a session
works without asking, also while nobody is signed in. If your administrator
[blocks these modes](admin-policy.md), the session is not reopened.

**Recovery.** The workspace Recovery on your home folder is always there. If
no saved session runs a minute after the start, the worker opens one there by
itself and tries your CLIs and accounts in turn. A broken session list, folder
or account therefore costs sessions, never the connection.

**Saved passwords.** Windows unlocks your saved passwords only when you sign
in. Until then the credential manager, browsers and the saved login of Git
are not available to these sessions, and they cannot change them. CLIs that
keep their login in a file, as Claude Code and Codex do on Windows, work.

## When you sign in

The desktop takes over the running sessions: same processes, nothing typed
twice, one connection to the gateway. If this takes a moment, a message says
so. A session that has ended in the meantime does not hold anything up. A pane
whose workspace no longer opens on start keeps running and is attached when
you open that workspace. A session you changed with `/clear` or
`/resume` is still recognised. If the takeover does not work, a dialog appears:

| Code in the dialog | Meaning | Buttons | Without a choice |
|---|---|---|---|
| `lease` | The background worker has not handed over yet | Try again, Close | Waits. The worker keeps running and the phone stays connected |
| `worker` | The worker's state or report could not be read | Try again, Start anyway, Close | The app ends after about two minutes |
| `host-generation` | The running session has been replaced. Check which sessions are still open before continuing. | as above | as above |
| Other [`host-*` codes](../remote/boot/SUPERVISION.md#desktop-host-recovery-codes) | The desktop could not verify the terminal host or its sessions. The dialog identifies the failed step. | as above | as above |
| `list`, `missing` | The app's list of running sessions could not be read, or lacks a session | as above | as above |
| `storage` | The saved workspaces could not be read | as above | as above |
| `generation` | A session was replaced or is listed twice | as above | as above |
| `workspace`, `owner` | A session does not belong to exactly one saved workspace, or its agent, account or folder differs | as above | as above |
| `unexpected` | Any other error | as above | Automatic closure depends on whether the app acquired the desktop lease. Choose Close to return control to the worker. |
| `stalled` | Opening the sessions takes longer than expected | Start anyway, Close | The app ends after about two minutes |

Note the code when you report a problem. It contains no names or paths. The app
can reconnect once if the host disconnects while listing sessions. Once the
dialog appears, only you can choose Try again or Start anyway.

- **Try again** asks the worker and its terminal host again.
- **Start anyway** opens the app without the match. Sessions that no saved
  workspace contains are closed. So that none runs twice, a session the app
  has already started again is first closed in the worker's terminal host. If
  that host does not answer, it is ended with all its sessions. You can resume
  them. If that fails, the dialog stays. Restart a pane that shows an error.
- **Close** ends the app.

When the app ends, the worker continues, so a stuck start cannot cut off the
phone. Remote does not have to be connected or paired for the takeover.

Sessions that started before sign-in stay in Windows session 0 until you
restart the pane. Until then:

- programs they start cannot show windows, open a browser for a login or use
  your clipboard;
- the Swarmterm MCP tools and the usage display do not work before you sign
  in. Afterwards they work if the app could take over the same local port.
  Claude Code is told to load the tools within about 30 seconds. Codex does
  not reload tools: restart its pane to get them. The instructions for
  sharing generated images come with these tools.

**Move to desktop.** After sign-in, a pane that started in the worker
shows a notice on the PC and in the phone's session controls. Choose
**Move to desktop** there to restart the CLI in your Windows desktop
and resume the same saved conversation with its account and launch mode.
Save any in-memory work first. Undetected background processes can stop.
The original process keeps running until you confirm the move. A pane
must be idle with an empty message field, no detected background work
and a verified session. If a check fails, clear the hold and try again.
Moving a pane does not sign you in to Windows or require your PIN.

Panes you open yourself after sign-in run in your own session as usual.

Sessions the phone started appear as saved workspaces. They keep running and
are attached when you open the workspace.

## When the worker returns

| What happened | Worker |
|---|---|
| Worker, supervisor or service crashed or hangs | Restarted within seconds, at most minutes. Sessions keep running and are attached again |
| Gateway or network lost, also at the start | Keeps trying, every 15 seconds at most |
| Terminal host exits | The worker starts a new host and restores sessions where possible |
| Terminal host stops responding | The phone shows that the host is unavailable. The worker tries to reconnect and preserves running sessions. If the host stays frozen, the sessions remain unavailable. Check live output before resending a prompt. |
| You signed out | Returns |
| App crashed, or its window hangs for ten minutes | The app starts itself again once. Otherwise the worker returns with new sessions. Saved ones follow when the app's terminal host has ended, so no session runs twice |
| Installer or [remote upgrade](remote-upgrade.md) ran | The service is stopped for that time and started again |
| You chose Quit in the tray | Stays off until the next restart of Windows |
| The gateway does not know this PC (pairing revoked) | Asks again every 15 minutes |
| Administrator policy, terminal host switched off, set-up file removed | Off as long as that lasts |

`-Mode Status` shows the service, the last state of the worker, the last check
and the service's log. The state is never proof of a working connection.

## Restart, shut down, sleep

- **Restart** is the tested way, also one by Windows Update.
- **Shut down** with Windows Fast Startup switched on is closer to
  hibernation. Whether the service then runs again after the power button is
  not known: Windows may resume the earlier state instead of starting its
  services. If you used **Quit** in Swarmterm, the service was stopped, and a
  shut down afterwards may leave Remote off until a real restart. Use
  Restart, or switch Fast Startup off, if the PC must come back by itself.
  This has not been tested.
- The PC does not fall asleep by itself while the worker is in charge. Someone
  can still send it to sleep. The worker reconnects when it wakes.

## What no software can solve

The phone cannot reach a PC that is switched off, that has hung, or that has
no network before sign-in. Check these once, best before you leave:

- The network: a cable works. A Wi-Fi or VPN that only connects after sign-in
  does not.
- A BitLocker PIN or a firmware password that is asked at the start.
- The gateway at `swarmterm.rudelbruder.de` has to run.

If all of this is out of your hands and the PC matters, keep a second way in.

## Rights of the worker

The worker runs as you, without the administrator group, with six harmless
privileges and medium integrity, like your desktop. Windows services, remote
registry, scheduled tasks and the Windows folder refuse it.

One limit remains, because your account is an administrator. When a program connects to
the file sharing of its own PC, Windows answers with the full token it saved for
the logon, and the only password-free logons Windows offers (network and batch)
have a full token for an administrator. A program in the worker, such as an
agent that the phone starts, can reach administrator rights this way. Your
desktop is held back only by the question that Windows asks, and not at all
if it is set not to ask. Whoever is paired is therefore as trusted as an
administrator of this PC.

Swarmterm cannot close this path itself. You can **turn off file sharing**: set
the Windows service "Server" (`LanmanServer`) to Disabled and restart. In our
test this closed the path. Other devices can then no longer open folders or
printers that this PC shares. The set-up does not change this service. It
closes the one path we found and is no proof that there is no other.

A standard Windows account is not a way around this: the set-up does not
support one, and we have not measured how the worker behaves there. Do not turn
your account into a standard account while the feature is set up, because
Disable would then be refused.

Programs in the worker must not rely on secrets that Windows protects with your
password (user-scope DPAPI). In our tests with the current build, saving one
before sign-in failed. With an earlier build it succeeded once, and the secret
could not be read after sign-in. That your own secrets of this kind stay
readable after sign-in is not yet confirmed for the current build.

## Turn off or roll back

Choose **Disable before sign-in** in **Settings → Remote control** and confirm.
You can also use PowerShell.

```powershell
pwsh -File scripts\remote-boot\RemoteBoot.ps1 -Mode Disable -ConfirmDisable
```

This asks for administrator rights again, of the same account that set it up.
It removes the service and its
folder, the start of the app at sign-in, the set-up file, the copy of the
pairing and the state files (not the empty `boot-*.lock` files). The pairing and your sessions stay. If Windows
refuses the rights, nothing has changed.

The folder `host\<version>-<hash>-boot` with a copy of `swarmterm-host.exe`
stays, because sessions may still run from it. Swarmterm deletes it at a later
start, once nothing runs there.

Run Disable **before** you uninstall Swarmterm: the uninstaller has no
administrator rights to remove the service. A service left behind finds no app,
does nothing, and keeps the PC awake for ten minutes after each start, no
longer. To remove it later, install Swarmterm again and run Disable.

## How it works

- **Service.** `SwarmtermGNBoot` runs
  `%ProgramFiles%\Swarmterm GN Boot\swarmterm-boot-service.exe`, which only
  administrators can change. VNC and similar programs start the same way.
  Windows lets a service log a user on without a password (S4U). The service
  does so for the one account that was set up, takes the administrator
  rights and nearly all privileges out of the result, checks that, and starts
  the installed `swarmterm.exe --remote-boot` with it. Nothing of Swarmterm,
  Node or a CLI runs as SYSTEM or administrator.
- **Logon type.** It is a network logon, like that of Windows' own SSH server.
  Such a logon [has no store of saved passwords](https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credreadw).
  With a batch logon, as scheduled tasks use it, one attempt to read a saved
  password before sign-in made Windows delete the stored ones.
- **Contract.** The service starts only an app that contains the marker
  `swarmterm-remote-boot-contract:1;`. The app is updated without
  administrator rights and the service is not, so they share nothing else than
  two arguments, a pipe that ends the worker when it closes, and exit codes.
- **Supervisor and worker.** `swarmterm.exe --remote-boot` refuses
  administrator rights, checks the admin policy and the terminal host switch,
  and passes the pairing and the sessions to a Node process over a private
  pipe. That process, `swarmterm-boot.mjs`, opens the same outbound encrypted
  gateway connection as the app **first** and then starts the terminal host.
  Nothing listens on the network. The file must have the version of the app.
- **Copy of the pairing.** Windows cannot unlock `remote-control.bin` without
  your password. While the feature is set up, the app keeps a copy of the
  pairing with the list of sessions in `remote-boot.bin`, at most 64 KiB,
  encrypted for this PC instead of for you. Only you and Windows may read the
  file. Someone who takes the disk of a PC without BitLocker can decrypt it,
  as they can read the login files of the CLIs. If that happens, revoke the PC
  on the phone.
- **Phone requests.** For a new session the phone picks from a list the
  supervisor has built. It never sends a program, an argument or a path.
- **Environment.** The supervisor builds each session's environment with the
  same code as the app, including the environment filter, the account folder,
  Git Bash and the usage reports of Claude Code. The desktop's task runner is
  not offered in these sessions.
- **Separate host.** The worker's terminal host runs from its own
  `host\<version>-<hash>-boot` folder. The app attaches to it only to take
  over its panes and never starts new ones there.
- **Ownership.** A running session belongs to its pane: terminal id, agent,
  folder and account. The recorded session id may change while it runs.
- **Launch modes.** The session list holds the id of a mode, never arguments.
  The supervisor has its own fixed table and checks the admin policy at every
  start. A session with a mode it does not know is left out.
- **Takeover.** The worker stops accepting phone input, waits for unfinished
  terminal creations and reports terminal and generation ids. The app shows
  its window but stays locked until every reported pane is attached with the
  same generation, or its host confirms that it has ended, and the saved
  workspaces are open. Only then does it accept.
  See the [worker lifecycle](../remote/boot/SUPERVISION.md).

## Tests

| Command | Checks |
|---|---|
| `cargo test -p swarmterm-boot-service` in `src-tauri` | The limited token, the start contract, retries |
| `npm run remote:boot:test` | Worker logic. With `SW_TEST_HOST` (a built `swarmterm-host.exe`) and `SW_TEST_RUNTIME` (`remote\boot\dist\runtime.mjs`) also a real host, simulated CLIs and a phone in Chromium. Run `npm ci` in `remote/gateway` and `npm run remote:build` first |
| `cargo test --lib -- --ignored isolated_supervisor` in `src-tauri` with `SW_BOOT_TEST_NODE` | Supervisor with a real worker process |
| `scripts\remote-boot\Test-RemoteBoot.ps1` | Set-up, check, rehearsal and removal, with a stand-in for Windows' services |
| `scripts\remote-boot\Test-Installer.ps1` | The installer and uninstaller hooks |
| `scripts\remote-upgrade\Test-Upgrade.ps1` | Among others the scenarios `boot-*` |

CI runs the first four on Windows and fails instead of skipping. The release
runs the installer test and checks that the Standard installer contains
exactly the built worker and service files and the Corp installer none.

None of these restarts Windows. Before a release that changes the feature,
follow the [manual checklist](manual-smoke-tests.md#remote-before-windows-sign-in)
on a virtual or spare PC.
