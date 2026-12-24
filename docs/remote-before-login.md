# Remote before Windows sign-in

Experimental, Windows x64, Standard edition only. After a restart of the PC a
background worker reopens your saved Codex and Claude Code sessions and
connects Remote while Windows still shows the sign-in screen. When you sign
in, the desktop app takes the running sessions over.

**Do not rely on this as the only way back into a PC.** A real cold boot has
not been verified yet ([open checks](#before-you-rely-on-it)). Keep a second
way in, such as RustDesk or someone at the console.

Installing or starting Swarmterm registers nothing. The feature is off until
you run the setup script.

## Set up

You need the Standard edition with Remote paired, the terminal host switched
on (Settings → Terminal, the default), [Node 24 or later](https://nodejs.org),
and a Windows account with a password. A PIN is not enough. Run the script
from a copy of this repository in PowerShell 7 or Windows PowerShell 5.1.

1. See what the script would do. This changes nothing:

   ```powershell
   pwsh -File scripts\remote-boot\RemoteBoot.ps1
   ```

2. Stage the configuration and the two task definitions. Give the full paths
   of `node.exe` and of `claude.exe`, `codex.exe` or both. Launchers such as
   `claude.cmd` do not work:

   ```powershell
   pwsh -File scripts\remote-boot\RemoteBoot.ps1 -Mode Stage `
     -Node 'C:\Program Files\nodejs\node.exe' -Claude <path>\claude.exe -Codex <path>\codex.exe `
     -OutputDirectory <new folder>
   ```

3. Quit Swarmterm from the tray and start it again. It now saves an encrypted
   copy of the sessions to open. Check that Remote still shows as paired.
4. In an **administrator console of the same Windows user**, register the tasks:

   ```powershell
   pwsh -File scripts\remote-boot\RemoteBoot.ps1 -Mode Install -OutputDirectory <the same folder>
   ```

   Windows itself asks for your password. The script never sees it. If you
   change the password later, run Disable, Stage and Install again: the
   boot task cannot start with the old one.

Two tasks are registered. "Swarmterm GN Boot" starts 30 seconds after Windows,
with limited rights. "Swarmterm GN Desktop" opens the app when you sign in.

## What the phone can do before sign-in

- See Live output and scrollback of the reopened sessions.
- Send single-line prompts when the message field is recognised and empty.
- Answer menus and permission dialogs and interrupt an agent with the same
  keys and the same confirmations as with the desktop app.

The keys and the code field in the **Answer** dialog need the desktop app, it
only shows the screen before. Use the ordinary menu keys instead.

Creating sessions, closing panes, renaming or closing workspaces, files,
media, account switching, pools, the slash command list, the transcript view
and pairing another phone need the desktop app. The phone may still show some
of these buttons, the worker then refuses. An expired CLI login also needs you
at the PC.

Only Codex and Claude Code sessions in saved workspaces that open on start and
have a recorded session id are reopened, at most 64. Worktree panes and plain
terminals are skipped. The conversation is resumed. Work that was only in
memory does not survive a restart.

Each session starts in the launch mode you chose for its pane, otherwise in
your default for that agent. **That includes Bypass and YOLO:** such a session
works without asking, also while nobody is signed in. If your administrator
[blocks these modes](admin-policy.md), the session is not reopened.

## When you sign in

The desktop takes over the running sessions: same processes, nothing typed
twice, one connection to the gateway. If this takes a moment, a message says
so. A session that has ended in the meantime does not hold anything up. A pane
whose workspace no longer opens on start keeps running and is attached when
you open that workspace. A session you changed with `/clear` or
`/resume` is still recognised. If the takeover does not work, a dialog appears:

| The dialog says | Buttons | Without a choice |
|---|---|---|
| The background worker has not handed over yet | Try again, Close | Waits. The worker keeps running and the phone stays connected |
| The sessions could not be matched | Try again, Start anyway, Close | The app ends after about two minutes |
| Opening the sessions takes longer than expected | Start anyway, Close | The app ends after about two minutes |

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

Panes you open yourself run in your own session as usual.

## When the worker returns

| What happened | Worker |
|---|---|
| Worker crashed or stopped answering | Restarted after 1 to 30 seconds |
| Gateway or network lost | Stays, reconnects with increasing delays |
| You signed out | Returns once the app's own terminal host has ended, so no session runs twice |
| App crashed | Stays off while the app's own terminal host still holds sessions, which can last until you sign out. Start Swarmterm again |
| You chose Quit in the tray after a takeover | Stays off until the next restart of Windows |
| Installer or [remote upgrade](remote-upgrade.md) ran | Stays off until the next restart of Windows |
| Pairing revoked | Stops |

`remote-boot.status` in `%LOCALAPPDATA%\com.apooooh.swarmterm.gn` holds the
last state with its reason. "Desktop sessions still running" is the crash case
above. A second line tells how many saved sessions were left out and why, such
as a missing account or a blocked launch mode. The file is never proof of a
working connection.

## Restart, shut down, sleep

- Use **Restart**. **Shut down** with Windows Fast Startup switched on is
  closer to hibernation. Whether the boot task then runs has not been tested.
  Switch Fast Startup off if you depend on it.
- The worker does not keep the PC awake. While the PC sleeps or hibernates it
  cannot be reached. The worker reconnects when it wakes.
- "Until the next restart" follows Windows' own count of its starts and how
  long it has been running, so a corrected clock changes nothing.

## Turn off or roll back

```powershell
pwsh -File scripts\remote-boot\RemoteBoot.ps1 -Mode Disable -ConfirmDisable
```

Run it from an administrator console of the same Windows user. It stops the
worker, removes both tasks and deletes the configuration, the session list and
the state files. The pairing stays. Nothing is changed if the tasks cannot be
checked, belong to another user, or the worker does not stop within 90 seconds.
If Windows refuses to remove a task, the files are gone anyway, the task does
nothing, and the script names it.

The folder `host\<version>-<hash>-boot` with a copy of `swarmterm-host.exe`
stays, because sessions may still run from it. Swarmterm deletes it at a later
start, once nothing runs there.

Run Disable **before** uninstalling Swarmterm: the uninstaller cannot remove
the tasks.

## How it works

- **Account.** The boot task runs as you with a
  [password logon](https://learn.microsoft.com/windows/win32/api/taskschd/ne-taskschd-task_logon_type)
  in session 0. An interactive token does not exist before sign-in, and S4U
  has no access to DPAPI data or the network. Windows is never signed in
  automatically.
- **Supervisor and worker.** `swarmterm.exe --remote-boot` checks the admin
  policy, the terminal host switch, the pairing and the encrypted list of
  sessions. It passes them to a Node process over a private pipe. That
  process, `swarmterm-boot.mjs`, starts the terminal host and opens the same
  outbound encrypted gateway connection as the app. Nothing listens on the
  network. The file must have the version of the app, otherwise the worker
  refuses to start.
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
- **Session list.** `remote-boot.bin` is protected with DPAPI, bound to the
  pairing and at most 64 KiB. The app writes it at start, when saved
  workspaces or the default launch modes change and after a new pairing.
  `remote-boot.pending` marks an unfinished write and blocks the worker, so
  old permissions are never used. An unusable entry is left out and counted.
  If saving fails, the app warns. Fix the cause and save again. Do not delete
  the marker by hand.

## Tests

| Command | Checks |
|---|---|
| `npm run remote:boot:test` | Worker logic. With `SW_TEST_HOST` (a built `swarmterm-host.exe`) and `SW_TEST_RUNTIME` (`remote\boot\dist\runtime.mjs`) also a real host, simulated CLIs and a phone in Chromium. Run `npm ci` in `remote/gateway` and `npm run remote:build` first |
| `cargo test --lib -- --ignored isolated_supervisor` in `src-tauri` with `SW_BOOT_TEST_NODE` | Supervisor with a real worker process |
| `scripts\remote-boot\Test-RemoteBoot.ps1` | Stage, Install and Disable with a fake `schtasks` |
| `scripts\remote-boot\Test-Installer.ps1` | The installer and uninstaller hooks |

CI runs the first three on Windows and fails instead of skipping. The release
runs the last one and checks that the Standard installer contains exactly the
built worker file and the Corp installer none.

## Before you rely on it

None of these tests restarts Windows. Use a test PC with a separate pairing
and console access, and follow the
[manual checklist](manual-smoke-tests.md#remote-before-windows-sign-in).
