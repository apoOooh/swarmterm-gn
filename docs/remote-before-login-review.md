# Remote before sign-in · independent review

Reviewed c95d5d8..a634547 with Astra 6.3 High in a fresh context. This was a static review. Keep startup disabled on a remote-only PC.

## Review disposition

Independent delta reviews cleared all seven code findings after corrections.
The isolated worker suite passed 24 checks, including Claude and Codex
phone interactions, delayed starts and recovery of a resized terminal.
The supervisor fixture exercised pairing interruption, recovery and desktop
handoff. These checks used local fixtures. The cold-boot gate at the end of
this report remains open. See [the operating notes](remote-before-login.md).

The findings below describe the original review at a634547.

## Critical risks

1. The desktop stops the worker before the WebView and terminal host are ready. If startup stalls, the phone can lose its only connection. Require a readiness handshake with rollback. Test an early login, a stalled WebView and a failed desktop launch. See src-tauri/src/lib.rs lines 115–138 and 239 and src-tauri/src/remote_boot.rs lines 214–221 and 280–301.
2. A transient pairing read failure or lock conflict can look like an intentional shutdown. A successful exit bypasses scheduler retries. The supervisor probe can also race the desktop's single lock attempt. Retry contention and suspend access while pairing is uncertain. Verify that revocation stays effective. See remote_boot.rs lines 41 and 280–301 and scripts/remote-boot/RemoteBoot.ps1 lines 29–37.
3. Snapshot replacement deletes the previous copy before the new one is validated. The 512 KiB snapshot allowance exceeds the 64 KiB protection limit. Failed hydration can save an empty workspace and shutdown can skip pending writes. Validate protected size, replace atomically, prevent reuse of revoked permissions, surface failures and await the final write. Test interrupted saves and failed hydration. See remote_boot.rs lines 112–133, remote.rs lines 120–125, src/remote/boot-snapshot.ts and src/store/saved-workspaces-store.ts.

## Other release blockers

4. A successful pane creation does not guarantee a live CLI. Missing folders or profiles and an exited last pane can leave Remote online but unusable. Supervise live panes and test recovery beyond the three scheduled retries. See remote/boot/runtime.mjs lines 34–48 and panes.mjs lines 71–88.
5. The worker strips default CODEX_HOME and CLAUDE_CONFIG_DIR and omits the desktop Codex --no-daemon check. Share launch policy and verify account identity for default and custom profiles. See remote/boot/host.mjs lines 168–173, remote_boot.rs lines 145–178, pty.rs and hook/codex.rs.
6. Pending creates may outlive worker shutdown. Desktop discovery can cache an empty result after three seconds. Drain pending creation before handoff and verify that delayed panes retain their PIDs without duplicate resumes. See remote/boot/main.mjs, runtime.mjs, src-tauri/host/src/server.rs and src-tauri/src/host_client/mod.rs.
7. Claude's inverse cursor may look like text in an empty input because the worker omits drawnCursor. Reuse desktop cursor handling and test realistic terminal output. See remote/boot/panes.mjs lines 10–17 and src/lib/remote-input.test.ts lines 490–495.

Before enabling startup, verify a cold boot in an isolated Windows VM with password-based task startup, user-profile decryption, real CLI sessions, paired phone control before sign-in and same-process adoption after sign-in. Retain an independent recovery route throughout the trial.
