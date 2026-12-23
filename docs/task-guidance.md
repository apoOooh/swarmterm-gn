# Task runner guidance for agents

On Windows, start a new agent pane after installing or updating Swarmterm. In **Settings → MCP**, enable the Swarmterm entry for the selected profile. A connected agent can call `tasks.help` with no arguments to check whether the pane has queue guidance. Discovery is shared across panes. Actual instructions depend on the caller's current pane and profile.

The help tool returns text. It cannot run commands, read the queue, reveal paths or stop jobs. Shell submissions use the agent’s existing sandbox and approvals. Project rules for a particular build wrapper take precedence. Never put one queue inside another. If a sandbox refuses a submission, stop and report the error. Approve only that exact invocation if appropriate. A standing approval for arbitrary `-Run` strings would allow arbitrary commands.

For PowerShell in a new agent pane, print the short instruction with `$env:SWARMTERM_TASK_HELP` and copy it manually if needed. A plain shell can use `& $env:SWARMTERM_TASK_RUNNER -Help` independently of MCP. An inherited variable cannot guarantee an agent will see or follow its contents.

## MCP execution requires a desktop decision

An agent can use a separate MCP route to request one command with `tasks.execute`. This requests a decision in **Tasks** on the PC. An approval runs the exact command through cmd.exe as the signed-in desktop user **outside the CLI sandbox**. Review the full command, directory and limits. Deny anything unexpected. Only approve the displayed command for this request. A pending request has not run. Requests expire after two minutes without approval.

The request needs a unique requestId, a kind of build or test, one printable command and maxRunMinutes from 1 to 120. Optional settings include waitMinutes from 1 to 360, Idle or BelowNormal priority, urgent for a lead-authorized priority request and noRebalance for fixed benchmarks. The memGB compatibility hint is ignored. The working folder starts at the configured pane directory or a relative subfolder. It does not restrict filesystem access. The job has no interactive input or captured output. Use explicit file redirection for logs.

Use tasks.status with the returned taskId to follow approval and completion. Reusing the requestId with identical arguments returns the original job during this app session. A changed payload is rejected. Never automatically resubmit after an app restart or loss of contact. The local Tasks window remains the place to check running work.

The agent can use tasks.list and tasks.history for its own jobs, and tasks.resources for aggregate PC utilization. Control applies only to work requested by this pane generation. Use tasks.cancel before a start or tasks.abort for a running tree. A state conflict requires a new decision. Closing or restarting the pane changes its identity.

## Coverage

| Pane | Automatic guidance when enabled | Fallback and limitations |
| --- | --- | --- |
| Claude Code | Existing [SessionStart hook](https://code.claude.com/docs/en/hooks#sessionstart) and Swarmterm MCP via stdio | Requires the CLI to run the hook. User-owned MCP entries are preserved. |
| Codex | Existing [SessionStart hook](https://developers.openai.com/codex/hooks/) and Swarmterm MCP via stdio or the existing HTTP pin | Codex may require review in `/hooks`. Swarmterm never grants trust. MCP remains separately available. |
| Qwen Code | Existing MCP entry with per-process placeholders | No SessionStart injection. |
| OpenCode | Existing per-process MCP configuration | An existing `OPENCODE_CONFIG_CONTENT` wins. |
| Copilot, Amp, Gemini, Cursor Agent, Antigravity, OMP | Short environment hint | Use the War Room manual MCP connection instructions for clients that support it. No model-visible context is assumed. |
| Plain shell | Runner and queue identity | No agent profile or automatic guidance. |

The last six clients were unavailable on the test PC. Their launch environments are covered by capture tests. No unverified command-line flags are inserted. [Copilot's session MCP flag](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference) can override a server of the same name. [Gemini's server allowlist](https://geminicli.com/docs/cli/cli-reference/) selects existing entries. [Antigravity](https://antigravity.google/docs/settings/?tab=cli) describes user and workspace configuration files. [OMP](https://github.com/can1357/oh-my-pi/blob/main/docs/cli-reference.md) offers a system-prompt override or append. None of those mechanisms establishes an additive, conflict-free integration for an unknown installed version. We have no verified compatible per-launch connector for Amp or Cursor Agent.

## When guidance is unavailable

- Turning the profile off stops future tool and hook answers immediately. Restart the pane to clear its inherited hint. Earlier context already delivered to the agent cannot be recalled.
- An administrator's DisableMcp policy suppresses announcements. The local utility remains available subject to normal shell policy.
- Restart a pane created before this feature. A reattached pane must still have its verified executable, original profile and queue. Check local app data permissions or repair the install if staging fails.
- Tools remain unavailable outside a live pane. Never publish or copy the pane's bearer into a project file.

## Isolated verification

Use the Windows debug build and disposable profile procedure in [the native test setup](../remote/native/README.md). Run each check separately through the workspace build/test wrapper. Never aim it at a live install.

```powershell
node scripts/check-task-guidance-native.mjs src-tauri/target/debug/swarmterm.exe
node scripts/check-task-guidance-native.mjs src-tauri/target/debug/swarmterm.exe --host
```

These checks use the actual desktop, HTTP MCP endpoint, stdio relay and both hook entry points. They exercise concurrent enabled and disabled profiles, live opt-out, stale generations, missing variables, unauthorized requests, browser rejection and outside-pane behavior. A fixture inside each disposable shell records only the check stage. This verifies Swarmterm's transport independently of an installed agent's trust settings or model behavior.

### Installed client observations on 24 December 2026

Claude Code 2.1.357 and Codex CLI 0.179.0 each connected through the actual Swarmterm stdio relay using a disposable profile and a loopback test server. Both initialized MCP, listed tools, and included the neutral discovery text and task tool in an outgoing request to a local test provider. Claude Code also ran the SessionStart hook and included its fixed context. Codex did not invoke the hook in that fresh profile. Its hook output was verified separately through the native desktop test, without changing CLI trust. The local test provider intentionally returned HTTP 400 after capture, so the two clients exited with code 1. This test measures discovery only.

The local and hosted ConPTY checks passed with the native HTTP server, stdio relay, enabled and disabled Codex profiles, live opt-out and a plain shell. All ten catalog entries passed the environment capture. These checks do not establish that other installed CLI versions will use the guidance.
