# Administrator policy

Swarmterm GN reads an administrator policy from the Windows registry. Organisations use it to switch off features
their security rules do not allow. Swarmterm enforces every policy in its backend at the point of action, not just
in the user interface, so neither the user nor an agent running in a pane can work around it from inside the app.
Locked controls are greyed out and marked "Managed by your administrator". Settings lists the active policies at the top.

The policy applies to both editions. **Swarmterm GN Corp** additionally has `DisableBypassModes`,
`DisableWarRoomExecute`, `DisableRemoteControl`, `DisableCompanion`, `DisableModelDownload` and `EnvPolicy=default` compiled in: the registry
can add locks on top but never lift those. See [Editions](editions.md).

## Where Swarmterm reads it

| Key | Who can usually write it |
|---|---|
| `HKLM\Software\Policies\SwarmtermGN` | Administrators, Group Policy, Intune. **This is the real lock.** |
| `HKCU\Software\Policies\SwarmtermGN` | User-class Group Policy. Windows normally gives users read-only access to `Software\Policies`, but anyone with admin rights on the machine (or a changed ACL) can write it. |

- Swarmterm reads both keys **once at start**. Changes apply after a restart (quit from the tray, then start again).
- **HKLM wins per value.** A value set under HKLM cannot be overridden from HKCU. HKCU can only add values that HKLM
  does not set. Lock settings under HKLM if users may have admin rights.
- Value names are case-insensitive. Unknown value names are ignored. A known value with the wrong type or invalid
  data **fails closed**: a `Disable*` value counts as `1`, an invalid or unreadable `EnvPolicy` (wrong type,
  unknown text) as `strict`; `EnvPolicy` may be `REG_SZ` or `REG_EXPAND_SZ`. `EnvAllow` should be `REG_MULTI_SZ`; a
  single `REG_SZ` name is accepted as a one-item list, any other type is ignored. If enumerating the key fails
  part-way, every known value not read yet is queried by name; one that cannot be read either counts as set
  (`Disable*` = `1`, `EnvPolicy` = `strict`), and an unreadable `EnvAllow` is ignored. Each case is logged to the app's stderr (`policy: …`).
- `EnvAllow` is the only value that widens access, so an HKCU `EnvAllow` is ignored whenever the filter is locked: HKLM
  sets `EnvPolicy`, or the edition locks it (Corp compiles in `EnvPolicy=default`). An HKLM `EnvAllow` still applies.
- With no key at all, Swarmterm behaves as before (unmanaged).

## Values

`REG_DWORD` `1` = on, `0` = off (same as not set).

| Value | Type | Effect | Enforced in |
|---|---|---|---|
| `DisableBypassModes` | DWORD | Refuses any pane whose launch line switches an agent's approval prompts or sandbox off. Recognised: any `--dangerously-*` / `--allow-dangerously-*` flag (e.g. `--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`), `--yolo`; Claude `--permission-mode bypassPermissions` or `auto` (Auto mode) and inline `--settings` JSON with `defaultMode` `bypassPermissions`/`auto`; Codex `-s`/`--sandbox danger-full-access`, `-a`/`--ask-for-approval never`, `-c`/`--config approval_policy=never` or `sandbox_mode=danger-full-access` (also `-ckey=value`, `--config=key=value`); Gemini/Qwen `-y` (also via `npx @google/gemini-cli` / `@qwen-code/qwen-code`) and `--approval-mode yolo`; Copilot `--allow-all-tools` / `--allow-all`; Cursor `-f`/`--force`. The line is read with each shell's quoting and as plain words. Red launch modes are greyed out, and spawned workers do not inherit them (the `workersInheritBypass` setting is overridden). A guard against mistakes, not a sandbox: a settings file passed by path (`--settings <file>`), an alias, a launcher with the agent beyond its sixth word, a wrapper script or a flag a CLI adds later is not recognised (see `docs/editions.md`). | `pty.rs` (`spawn_terminal`), `agent_policy` override |
| `DisableWarRoomExecute` | DWORD | Agents cannot run prompts in other panes (War Room `execute`). Probes and the user's own War Room sends still work. | `mcp/tools/warroom.rs` |
| `DisableWarRoom` | DWORD | Turns the War Room off: panes cannot be added to a room, the user's War Room messages are refused, and every `war_room.*` MCP tool (`list_peers`, `send`, `read_inbox`, `read_peer`, `wait_peer`) is refused. The War Room tab shows "Managed by your administrator". Implies `DisableWarRoomExecute`. | `mcp/server.rs` (`war_room_caller`), `commands.rs` (`war_room_join`, `war_room_moderator_send`) |
| `DisableWorktreeSpawn` | DWORD | The `worktree.spawn` MCP tool is refused. | `mcp/tools/worktree.rs` |
| `DisableMcp` | DWORD | The local MCP server is not started, and Swarmterm removes its own entries from the agents' MCP configuration at start (entries it does not recognise as its own are never touched). The Settings → MCP switches stay off. This disables task guidance and all task MCP tools. The `/hook` and `/status` routes live on the same local server, so they go too: Claude Code hook events (agent state from hooks) and the status line's `mcp`/`ctx` reports stop, and panes fall back to reading the screen. | `lib.rs`, `mcp/toggle.rs` |
| `DisableRemoteControl` | DWORD | Blocks remote control and admin requests on restart. Corp always enforces this lock. | `remote.rs`, `admin/mod.rs` |
| `DisableCompanion` | DWORD | No install or update of the buzzkey voice companion, no update checks, and its Windows autostart cannot be turned on (turning it off still works). An installed buzzkey can still be started and quit. | `voice/companion/mod.rs` |
| `DisableModelDownload` | DWORD | No speech-model downloads for built-in dictation. Already downloaded models stay usable. | `voice/mod.rs` (`voice_model_download`) |
| `DisableRoutineCommands` | DWORD | Blocks shell command routines, MCP `tasks.execute` submissions and launch of approved MCP jobs. Agent routines and informational task tools remain available. | `commands.rs` (`run_routine_command`), `task_api.rs` |
| `DisablePreviewBrowser` | DWORD | The built-in web preview (embedded browser) cannot be opened by the user or by agents (`browser.open_preview`). | `preview.rs`, `mcp/tools/browser.rs` |
| `DisablePromptResubmit` | DWORD | A Claude Code prompt that data-shield blocked is never put back into the pane in its masked form (`POST /resubmit` only reports the block). | `policy.rs` `apply_agent`, `mcp/server.rs` `resubmit_handler` |
| `DisablePromptResubmitSend` | DWORD | The masked prompt is put back but never sent; the user presses Enter. Built into Corp. | same |
| `DisableHangDumps` | DWORD | No minidump is written when the window stops responding, and the Settings → Terminal → Diagnostics switch is greyed out. The `swarmterm --dump-ui` entry point refuses too (exit code 1, no file). The always-on stall log (time and duration only) is not affected. | `policy.rs` (`Lock::HangDumps`), `diagnostics.rs`, `dump_ui.rs` |
| `DisableTeamPackage` | DWORD | No team package source can be set, fetched or run (install, update, remove, check); Settings → Terminal → Team package is greyed out. Files a package already installed stay; remove them with the package's own uninstall before setting the value. Built into the Corp edition. | `policy.rs` (`Lock::TeamPackage`), `team_package/mod.rs` |
| `DisableAccountPool` | DWORD | No account pools: creating, changing or deleting a pool and recording an account's limit block are refused, and the pool list reads as empty, so no pane rotates through several Claude Code subscriptions. The pool file is left unchanged and comes back when the value is removed. Settings → Accounts → Pools, the pool choice in the workspace composer and the pool items in a pane's account menu are greyed out. Built into the Corp edition. | `policy.rs` (`Lock::AccountPool`), `commands.rs` (`list/save/delete_account_pool`, `set_account_block`), `account_pools.rs` (`visible`) |
| `EnvPolicy` | SZ `default` \| `strict` | Forces the terminal environment filter on: panes, command routines and every other child process Swarmterm starts (git, editors, probes; see `docs/security-model.md`) never get secrets from Swarmterm's environment. Recommended for corporate use: `strict`. `default` withholds secret-looking names; `strict` passes only the Windows variables a shell needs, plus `__PSLockdownPolicy`, proxies without credentials and CA bundle variables (`docs/security-model.md`). A stricter user choice is kept. The user's own allow list is **ignored** while this is set. | `policy.rs` `apply_env` (via `env_policy_snapshot`) |
| `EnvAllow` | MULTI_SZ | Names that always pass the filter (case-insensitive, a trailing `*` matches a prefix). Merged with the user's list when `EnvPolicy` is not set, and the only allow list when it is. | same |

### Task permissions

Both editions enable Swarmterm MCP by default for each agent profile. Users can opt out under **Settings → MCP**. With MCP enabled and no command restriction, an agent in a live pane can request a [task](task-guidance.md#mcp-execution-requires-a-desktop-decision). Every command requires a separate approval in the focused desktop window. Approved commands run as the signed-in user, outside the agent's CLI sandbox. The War Room execute setting is independent.

Use `DisableRoutineCommands` to block this execution route while retaining other MCP tools. Use `DisableMcp` to turn off the whole local server. Neither setting blocks use of the [runner executable](task-runner.md) by a shell that already has permission to run it. The paired phone's read-only Tasks dashboard requires Remote access, which is disabled in Corp and by `DisableRemoteControl`.

### Limits

- `DisableBypassModes` checks the command Swarmterm starts a pane with against a list of known flags; a flag an agent
  CLI adds later is not covered until Swarmterm lists it. A user can still type such a flag by hand
  into a plain shell pane. Pair the policy with the agents' own managed settings (for example Claude Code's
  managed settings `permissions.disableBypassPermissionsMode` and `permissions.disableAutoMode`, both
  `"disable"`) if that matters.
- The policy restricts Swarmterm. It does not sandbox the agents or the shell.

## Group Policy

1. Copy `docs/admin/SwarmtermGN.admx` to `C:\Windows\PolicyDefinitions\` (or the domain's Central Store,
   `\\<domain>\SYSVOL\<domain>\Policies\PolicyDefinitions\`), and `docs/admin/en-US/SwarmtermGN.adml` to the
   `en-US` subfolder.
2. In the Group Policy Management Editor, go to *Computer Configuration → Administrative Templates → Swarmterm GN*
   (machine policy, HKLM, recommended) or the same path under *User Configuration* (HKCU).
3. Enable the policies you need. `gpupdate /force`, then restart Swarmterm.

## Intune

Either import the ADMX (*Devices → Configuration → Import ADMX*, then a profile from the imported template), or deploy a
PowerShell script / `.reg` file that writes the values under `HKLM\Software\Policies\SwarmtermGN`.

## .reg example

```reg
Windows Registry Editor Version 5.00

[HKEY_LOCAL_MACHINE\Software\Policies\SwarmtermGN]
"DisableBypassModes"=dword:00000001
"DisableWarRoomExecute"=dword:00000001
"DisableWarRoom"=dword:00000001
"DisableWorktreeSpawn"=dword:00000001
"DisableCompanion"=dword:00000001
"DisableModelDownload"=dword:00000001
"DisableRoutineCommands"=dword:00000001
"DisablePreviewBrowser"=dword:00000001
"DisableHangDumps"=dword:00000001
"EnvPolicy"="strict"
; REG_MULTI_SZ "CORP_PROXY", "HTTPS_PROXY" (UTF-16LE, double-NUL terminated)
"EnvAllow"=hex(7):43,00,4f,00,52,00,50,00,5f,00,50,00,52,00,4f,00,58,00,59,00,00,00,48,00,54,00,54,00,50,00,\
  53,00,5f,00,50,00,52,00,4f,00,58,00,59,00,00,00,00,00
```

## PowerShell example

```powershell
$key = 'HKLM:\Software\Policies\SwarmtermGN'
New-Item -Path $key -Force | Out-Null
New-ItemProperty -Path $key -Name DisableBypassModes -PropertyType DWord -Value 1 -Force | Out-Null
New-ItemProperty -Path $key -Name DisableMcp -PropertyType DWord -Value 1 -Force | Out-Null
New-ItemProperty -Path $key -Name EnvPolicy -PropertyType String -Value 'strict' -Force | Out-Null
New-ItemProperty -Path $key -Name EnvAllow -PropertyType MultiString -Value @('CORP_PROXY', 'HTTPS_PROXY') -Force | Out-Null
```

Remove everything again with `Remove-Item -Path 'HKLM:\Software\Policies\SwarmtermGN' -Recurse`.
