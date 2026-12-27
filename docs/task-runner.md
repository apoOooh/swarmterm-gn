# Running builds and tests in Swarmterm

**Tasks** shares CPU cores between long-running commands on Windows x64. Start a command from a new pane, then open **Tasks** in the title bar to watch it. One queue serves all panes, worktrees, sessions and agent profiles for the same Windows user and Swarmterm edition. The standard and Corp editions have separate state. The runner does not intercept ordinary shell commands.

**Follow your project's existing wrapper rules first.** Do not nest the task runner inside another queue or use two independent queues for the same work. See [sharing a legacy queue](#sharing-a-legacy-queue) before switching.

## Start a command

Run these examples from a project that defines the corresponding npm scripts. In PowerShell, check the installed runner and start a test suite.

```powershell
& $env:SWARMTERM_TASK_RUNNER -Help
& $env:SWARMTERM_TASK_RUNNER -Kind test -Cwd . -MaxRunMinutes 10 -Run 'npm test'
$LASTEXITCODE
```

To capture both output streams, put redirection inside the single command string. The log is relative to the selected working directory.

```powershell
& $env:SWARMTERM_TASK_RUNNER -Kind build -Cwd 'C:\My project' -WaitMinutes 30 -MaxRunMinutes 20 -Run 'npm run build > build.log 2>&1'
```

From Command Prompt, quote the executable path and the command separately.

```bat
"%SWARMTERM_TASK_RUNNER%" -Kind test -MaxRunMinutes 10 -Run "npm test"
```

From Git Bash, disable MSYS path conversion for this invocation so it leaves inner arguments alone.

```bash
MSYS2_ARG_CONV_EXCL='*' "$SWARMTERM_TASK_RUNNER" -Kind test -MaxRunMinutes 10 -Run 'npm test'
```

The runner passes `-Run` to the Windows system `cmd.exe /d /s /c`. Use cmd syntax for pipes, chaining and redirection, even from PowerShell or Bash. The outer shell parses its own quotes first. Use a local directory that exists. The default is the calling shell's current folder. A command can access other locations allowed by its permissions.

The shell waits while the task queues and runs. It receives the command's output and exit code. For background work use the shell tool's existing background option and redirect output to a log. The runner owns a Windows Job Object and stops remaining descendants when the root finishes. Work handed to an external service is outside that process tree. Closing the pane can stop shell-launched work. Keeping a hosted pane alive over quit keeps its shell running.

Swarmterm sets `SWARMTERM_TASK_RUNNER` to a verified executable copy and `SWARMTERM_TASK_QUEUE_ID` to the expected queue identity. An external shell can invoke the installed `swarmterm-task.exe` by absolute path under the same Windows user. No PATH change is needed.

## Name a task and share output

Use a short action and target with `-Title` or the optional MCP `title`. The limit is 80 graphemes and 320 UTF-8 bytes. Control characters and bidirectional overrides are rejected. Keep titles free of private information. A title can appear in the local queue even with command previews disabled.

To keep a local log and allow an authorized Remote viewer to follow it, choose a **new** file. A relative name uses the task working folder.

```powershell
& $env:SWARMTERM_TASK_RUNNER -Kind test -Title "Test parser" -MaxRunMinutes 10 -LogFile parser-check.log -Run 'npm test'
```

- All CLI and MCP tasks capture the submitted command and recent stdout and stderr in memory. Authorized phones see them when opening task details. The legacy `-ShareCommand` and `-CaptureOutput` switches are accepted for compatibility. `SWARMTERM_TASK_CAPTURE_OUTPUT=0` no longer disables capture.
- `-LogFile` also sends both streams to a new local file. Local bytes are unmasked. A simple trailing redirect to a literal .log, .out or .txt file, including `> build.log 2>&1`, is mirrored during execution. For complex command chains use `-LogFile` and leave both streams connected. Remote never reads an arbitrary file by path.
- Programs can buffer output, stay silent or write directly to files. The viewer receives completed lines including carriage-return progress. Long or binary lines can be omitted. A fast producer can cause gaps. Commands are stored and shown verbatim. Suspected secrets in output are masked. Avoid credentials in commands.

[Task privacy and retention](../PRIVACY.md#task-data-and-command-visibility) describes the separate desktop permissions and masking limits.

## Choose limits

| Option | Effect |
| --- | --- |
| `-Kind build` or `-Kind test` | Required label for scheduling records and memory estimates. Both use the same queue. Use the closest label for a render or benchmark. |
| `-MaxRunMinutes 1..120` | Required run budget, starting when the command launches. |
| `-WaitMinutes 1..360` | Separate queue budget, default 180 minutes. |
| `-Priority Idle` or `-Priority BelowNormal` | Idle by default. A parent job may impose tighter limits. |
| `-NoRebalance` | Wait for the full eligible performance-core grant and keep it fixed. Useful for benchmarks. |
| `-Urgent` | Move ahead of normal waiters. Use only with lead authorization. The shell flag relies on that convention. |
| `-MemGB` | Accepted numeric compatibility value. It is ignored. There is no RAM limit or RAM admission check. |

The queue orders waiters by urgency and arrival. Only the first eligible position can start. A fixed benchmark waiting for enough performance cores can hold up the queue even when other cores are idle. Short commands can run directly unless the project requires otherwise.

## Inspect and stop tasks

Open **Tasks → Queue**, or use a second pane while the first is busy. **Copy build example** and **Copy test example** copy text to the clipboard. Review and run it yourself.

```powershell
& $env:SWARMTERM_TASK_RUNNER -Status
& $env:SWARMTERM_TASK_RUNNER -ShowConfig -Json
& $env:SWARMTERM_TASK_RUNNER -History -Lines 25
& $env:SWARMTERM_TASK_RUNNER -Version
```

`-Status`, `-ShowConfig` and `-History` support `-Json`. **History** shows recent events. The CLI returns the last 20 events in the current log by default. A missing history file is normal. History is best effort, so consult the shell's output and exit code as well.

Use **Cancel queued task** for a waiter. For running work, select **Abort…**, verify the task and directory, then **Confirm abort**. This stops its job tree and can leave partial files. In the CLI, use the runner PID shown in a fresh status report. Replace the sample IDs.

```powershell
& $env:SWARMTERM_TASK_RUNNER -Cancel 1234 5678
& $env:SWARMTERM_TASK_RUNNER -Abort 9012
```

The runner checks the actual ticket and state. If the task started while you were cancelling it, review the new state before deciding whether to abort. Controls accept comma- or space-separated IDs and return the highest result code across them.

| Operation | Exit codes |
| --- | --- |
| Run | The command's own exit code after a natural finish. The runner uses 1 for setup errors, 96 for abort, 97 for cancellation, 98 for run timeout and 99 for wait timeout. Check the outcome label because a command can return the same number. |
| Cancel or abort | 0 confirmed, 2 unknown or finished, 3 wrong state, 4 still unconfirmed after 20 seconds, 5 unavailable or busy. Check status again before taking further action. |

For a separate agent-requested command, see **Tasks → Approvals** and [the MCP approval rules](task-guidance.md#mcp-execution-requires-a-desktop-decision). Those requests use opaque task IDs. Shell invocations keep their normal permissions.

## Understand CPU and memory figures

**Tasks → CPU pool** shows logical CPU IDs, desktop reservations and excluded processors. The runner asks Windows for physical cores, their logical siblings and performance classes. It uses complete cores in processor group 0 within inherited affinity and allocation limits. Other groups are excluded. It will refuse a launch when it cannot verify containment or a usable CPU set.

- On CPUs with one class, every usable core qualifies for benchmarks. Automatic allocation leaves up to two physical cores for the desktop while retaining at least one for tasks.
- On hybrid CPUs, the highest performance class supplies the P cores. The runner generally reserves up to two P and two efficiency cores for the desktop, keeping a P core available. A single physical core can run work with no desktop reserve.
- By default a lone task can use up to 80% of the pool rounded down, at least the shared cap. The shared cap is 40% rounded up. With several tasks, the target share also accounts for waiters and never falls below one core. Grants can shrink while others wait and grow or move to faster cores when the queue clears.
- **Desktop CPU IDs** accepts comma-separated logical IDs. Reserving one sibling excludes its whole core. The shared and solo caps are physical core counts. Use positive values with shared ≤ solo ≤ usable cores. Drain the queue and disable legacy sharing before changing settings. Leave fields blank for automatic values. **Reset to automatic** also turns off command previews.

Child processes receive fixed thread hints through `CARGO_BUILD_JOBS`, `GOMAXPROCS`, `RAYON_NUM_THREADS` and `HEAVY_THREADS`. An adjustable task can have more threads than its current CPU grant. For shell jobs the runner preserves existing nonempty `SCCACHE_DIR` and `SCCACHE_CACHE_SIZE` values or supplies a local cache directory and `80G`. It does not install sccache or allocate that space in advance.

Current task memory is private memory sampled from job members. Peak is the Windows job peak. Estimates learn from completed runs by kind and working folder, including commands that exit nonzero. A first build estimates 1 GiB per thread up to 12 GiB. Tests start at 2 GiB. A later run uses 120% of the recorded peak, with a 0.5 GiB floor before applying a cap of total physical memory less 6 GiB when known. This is an estimate only. Treat missing values as unavailable.

**Tasks → History** shows completed jobs across all sessions, newest first.
Open an entry for its command, recent output, exit code, queue delay, elapsed
runtime, CPU time (user plus kernel across the Windows job) and peak committed
job memory. The live capture buffer is bounded to 1 MiB. Older lines can be
trimmed. This archive starts with tasks run by the updated runner. Redirected
log files remain separate. Keep history for 1, 3, 7 (default), 14, 30, 60 or
90 days. Changing this requires both schedule and stop permissions.

Tap the log to expand it. Back returns to the same task. Free space is
reported for the Windows system drive and local drives containing the
configured folders of running panes. A shell directory change or a separate
job working directory can use another drive.

On a paired phone, **Tasks** refreshes every second. CPU and RAM include the whole PC. Queue totals cover this user and edition. [Remote settings](user-guide.md#check-pc-usage-and-queued-tasks) control access to titles, session filters, shared commands, captured output, scheduling and stopping tasks. Old owners and legacy sharing can prevent scheduling.

Use `-Restartable` only for local, repeatable shell jobs. The supervisor permits one restart with the remaining time budget. Restarting loses progress and may repeat side effects. It is unavailable with `-LogFile`, MCP and SSH. Use the global queue to adjust core grants. These change process affinity, not thread counts already chosen by running tools.

## Sharing a legacy queue

Native mode starts independently and never scans projects for scripts. Only use **Tasks → CPU pool → Legacy heavy.ps1 compatibility** for the exact workspace v1 wrapper. Its approved SHA-256 is `2fd162ced4363d7ad45fce67a697544d52bf428eeb5949e48ed99232cd3ea1f3`. Swarmterm reads the script to check it. It does not execute or update the script.

1. Pause submissions from all programs using either queue and wait for all tasks and old slots to finish.
2. Check that every writer uses the same workspace v1 CPU mapping and directory, including overrides. The supported layout has eight P pairs on logical IDs 0–15 and sixteen E singles on 16–31, reserves 0–3 and 16–17, and uses caps 8 and 16. The portable heavy skill uses a different mapping. Drain it and switch all writers together instead of sharing its files.
3. Enter the absolute path to the existing private queue directory and the full script path. Use local fixed storage owned by your Windows user with no links or junctions. Verify both paths and every writer's mapping before confirming **Enable compatibility**.
4. Check `-ShowConfig` for `workspace-v1` and the selected state directory. To disconnect, pause all writers again, drain both queues and choose **Disable compatibility**.

The original wrapper can record complete commands even when Swarmterm previews are off. Legacy writers cannot verify all native CPU claims after a reset. Never reset a shared queue while any writer is active.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Runner variable is empty | Open a new pane. If staging failed, check local app data permissions or repair the install. Existing hosted panes keep their launch environment. |
| Access denied or identity mismatch | Verify the Windows account and sandbox. Keep the original queue identity. Report the refusal instead of trying an alternate queue or an ungoverned retry. |
| Cores appear free while a task waits | Check queue position, fixed P-core demand, inherited CPU limits, old slot reservations, recovery and pending controls. Active native owners hold independent claims through job cleanup, so a missing queue row does not make those cores available. |
| Busy or recovering | Wait for owner updates and refresh. Never delete locks, markers or queue files to force a start. An empty display immediately after a failure does not prove all work has stopped. |
| CPU topology changed | Drain the queue. Disable legacy sharing if necessary, reset to automatic and check the new pool before reapplying overrides. |
| Legacy script changed or disappeared | Keep submissions paused. With the original directory still verifiable and both queues drained, use **Disable legacy sharing** in the CPU pool error view. Re-enroll only with the verified script and supported layout. |
| Legacy directory is missing, replaced or inaccessible | Restore access to the original folder and volume at the original path. Swarmterm checks folder identity and ownership even to disconnect. Recreating an empty folder with the same name will not work. If the original is gone, leave writers stopped and ask the workspace administrator to reconcile outstanding work and the saved binding. There is no automatic fallback. |
| Approval expired, execution state unknown or control unconfirmed | Check the desktop queue and history. A command may already be running. Do not retry automatically. |

**Tasks → CPU pool → Store command previews in queue events** is off by default. It affects new shell jobs, leaves existing records in place and cannot remove commands recorded by other programs. Read [privacy and retention](../PRIVACY.md#task-data-and-command-visibility) before enabling them.

## Remove retained task data

1. Stop new submissions. Check all panes, external shells and any legacy
   writers. Wait until both queues are empty and all worker processes
   have exited. Resolve pending approvals. If sharing is enabled, disconnect
   through **Tasks → CPU pool** before removing local settings.
2. Close all panes, including hosted panes, then quit Swarmterm from the tray.
   In the [local app data folder for your edition](editions.md#installers-and-identity),
   open `tasks`. Remove the `archive` folder to clear completed tasks and reset history retention. Remove `heavy-history.log`, `heavy-history.1.log`,
   `heavy-mem.json` and any `heavy-pool.invalid-*` copies to discard past
   events, estimates and damaged snapshots. Leave active state, locks and
   markers alone. This does not erase logs in a separate legacy directory.
   Coordinate their removal with the other owners.
3. You can remove unused copies under `task-binaries` once no pane or
   external process uses them. New panes stage the installed runner again.
   Leave the installed executable in place.
4. sccache manages compiler artifacts independently. By default the runner
   suggests `tasks\sccache`. A configured `SCCACHE_DIR` can point elsewhere
   and other projects may share that cache. Check the actual cache location
   and stop all its users and the sccache server before clearing it.
   Removing task logs does not remove compiler artifacts.
