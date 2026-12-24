# Task runner guidance for agents

On Windows, start a new agent pane after installing or updating Swarmterm. Swarmterm MCP is on by default for each profile unless an administrator disables it. Check the selected profile in **Settings → MCP**. A connected agent can call `tasks.help` with no arguments to check whether the pane has queue guidance. Discovery is shared across panes. Actual instructions depend on the caller's current pane and profile.

The help tool returns text. It cannot run commands, read the queue, reveal paths or stop jobs. Submissions through the [shell runner](task-runner.md) use the agent’s existing sandbox and approvals. Project rules for a particular build wrapper take precedence. Never put one queue inside another. If a sandbox refuses a submission, stop and report the error. Approve only that exact invocation if appropriate. A standing approval for arbitrary `-Run` strings would allow arbitrary commands. Never try another route to get around a denial.

For PowerShell in a new agent pane, print the short instruction with `$env:SWARMTERM_TASK_HELP` and copy it manually if needed. A plain shell can use `& $env:SWARMTERM_TASK_RUNNER -Help` independently of MCP. An inherited variable cannot guarantee an agent will see or follow its contents.

## MCP execution requires a desktop decision

An agent can request a command with `tasks.execute`. A pending request has not run. Only a user in the focused main desktop window can approve it. Open **Tasks → Approvals → Review** and inspect the requesting pane, full command, starting folder and limits. Click **Approve once** to allow just that request. Enter cannot approve. Deny anything unexpected. Closing the review denies it. Unanswered requests expire after two minutes. Urgent work also requires your confirmation of lead authorization.

**An approved command runs as your Windows user in cmd.exe outside the CLI sandbox.** It can access files outside the starting folder. The runner receives a limited environment with system and user paths, temporary folders, PATH and compiler cache settings. It does not inherit the pane's interactive shell setup. The command gets no interactive input. The agent gets status and an exit code when available. Redirect output explicitly to a file if needed.

A minimal request for a project that defines an npm test script looks like this.

```json
{"requestId":"suite-1","kind":"test","command":"npm test","maxRunMinutes":10}
```

- Choose a fresh `requestId` of 1–64 ASCII letters, digits, hyphens or underscores. Use `build` or `test` for `kind`. Send one printable command line of at most 4,096 UTF-8 bytes and set `maxRunMinutes` to 1–120.
- The default folder is the pane's configured startup folder, even after a shell `cd`. Optional `cwd` selects a relative subfolder. Avoid links, junctions, network paths and `..`.
- Optional `waitMinutes` is 1–360 and defaults to 180. Set `priority` to `Idle` (default) or `BelowNormal`. Set `urgent` only with lead authorization. Reserve `noRebalance` for fixed-core benchmarks. The numeric `memGB` compatibility hint is ignored.

Use the returned `taskId` with `tasks.status`. Registration alone does not mean work has started. `tasks.list` shows active requests. `tasks.history` returns the last 20 outcomes by default and accepts `lines` from 1 to 100. `tasks.cancel` applies to pending approval and queued work. `tasks.abort` stops a running tree. Recheck the state after a control conflict. These tools cover only this pane's own MCP requests during its current lifetime. `tasks.resources` reports aggregate PC and queue usage.

Swarmterm accepts up to four active requests per pane, 16 across the app and 4,096 total in one app session. For an identical retry in the same pane session, the same request ID returns the existing status. Changed arguments are rejected. Closing or restarting a pane changes its identity. An app restart clears the in-memory request list. If the result is `unknown`, contact is lost or the app restarts, check the desktop queue and history before deciding what to do. Never resubmit automatically.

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

## Image sharing

The MCP server also supplies fixed instructions for [sharing finished images](user-guide.md#read-replies-and-preview-media). Claude Code and Codex receive the same text alongside the queue hint when the existing SessionStart checks pass. The hook accepts no instruction text from the server. These instructions grant no file access and do not change hook trust, profile settings or queue eligibility. A client that skips the hook can still read the MCP instructions.

## When guidance is unavailable

- Turning the profile off stops future tool and hook answers immediately. Restart the pane to clear its inherited hint. Earlier context already delivered to the agent cannot be recalled.
- In both editions, an administrator's `DisableMcp` policy suppresses announcements and access to task tools. Separately, `DisableRoutineCommands` blocks `tasks.execute` and approval of new work. Both policies default to allowing access. Shell runner access remains subject to ordinary shell permissions.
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

Claude Code 2.1.357 and Codex CLI 0.179.0 each connected through the actual Swarmterm stdio relay using a disposable profile and a loopback test server advertising only `tasks.help`. Both initialized MCP, listed tools, and included the neutral discovery text and task tool in an outgoing request to a local test provider. Claude Code also ran the SessionStart hook and included its fixed context. Codex did not invoke the hook in that fresh profile. Its hook output was verified separately through the native desktop test, without changing CLI trust. The local test provider intentionally returned HTTP 400 after capture, so the two clients exited with code 1. This test measures discovery only.

The local and hosted ConPTY checks passed with the native HTTP server, stdio relay, enabled and disabled Codex profiles, live opt-out and a plain shell. All ten catalog entries passed the environment capture. These checks do not establish that other installed CLI versions will use the guidance.

### Installed shell checks on 24 December 2026

A separate test harness used the same installed clients, the Windows debug runner, fresh profiles, a private queue and a local provider that requested a harmless fixture through each client's own shell tool. It granted a one-time approval only in cases marked approved. No standing approvals or changes to installed profiles were required.

| Shell and policy | Observed result |
| --- | --- |
| Claude Code default Bash, approved once | Ran to completion |
| Claude Code default Bash, denied | No worker or queue files |
| Codex PowerShell with Windows mxc and workspace-write, no approval | Access denied opening the queue lock |
| Same Codex settings, approved once | Ran to completion |
| Same Codex settings, denied | No worker or queue files |
| Fresh Codex profile with no Windows mode configured, approved once | Codex reported read-only and the approved command completed |
| Codex read-only, no approval | Access denied opening the queue lock |

All three successful invocations produced both expected output streams, propagated fixture exit code 7, had a matching live ticket and one finish event, and left no worker or queue entries behind. Neither lock refusal launched a worker or created queue files. These are shell permission checks. They do not exercise desktop approval of `tasks.execute`.
