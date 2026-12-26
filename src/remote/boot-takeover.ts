import { getTerminalSpawnId, getTerminalStatus } from '@/lib/terminal-registry'
import { prepareWorkspaceHandoff, useSavedWorkspacesStore } from '@/store/saved-workspaces-store'
import { confirmQuit } from '@/tauri/app'
import { acceptDesktop, takeOverDesktop } from '@/tauri/remote-boot'
import { showWindow } from '@/tauri/window'
import { takeoverFailure } from './boot-failure'
import { waitForStartup } from './boot-ready'
import { showProgress, showRecovery, type Choice } from './boot-recovery'
import { deferBootWrites } from './boot-snapshot'
import { deferPhoneAccess, useRemote } from './desktop'

/** Panes that stay in the host keep running for the worker, which takes over
 * again because this desktop was never accepted. */
const giveBack = () => confirmQuit(true)

/** An ordinary start is quicker and must not flash a message. */
const PROGRESS_MS = 1500

type Prepared = { expected: [string, string][] | null; commit?: () => void; forced?: true }

/** The window is still hidden: App reveals it, and App is not mounted. */
const reveal = () => { void showWindow().catch(() => {}) }

/** Says what is going on if `work` takes long. Gone when it settles. */
async function withProgress<T>(work: () => Promise<T>): Promise<T> {
  let hide: (() => void) | undefined
  const timer = setTimeout(() => { reveal(); hide = showProgress() }, PROGRESS_MS)
  try { return await work() } finally {
    clearTimeout(timer)
    hide?.()
  }
}

/** Settles only once there is something to mount. */
async function prepare(): Promise<Prepared> {
  try {
    return await withProgress(async () => {
      const expected = await takeOverDesktop()
      // A replacement generation must stop here, before React can open
      // workspaces, keep detached panes, or publish snapshots.
      return expected ? prepareWorkspaceHandoff(expected) : { expected }
    })
  } catch (error) {
    // Only the user repeats this. One attempt can use up much of the
    // watchdog's time, and a changed generation must not be asked away.
    const reason = takeoverFailure(error)
    reveal()
    return new Promise(resolve => {
      const hide = showRecovery(reason, async (choice: Choice) => {
        if (choice === 'close') return giveBack()
        if (choice === 'anyway') await acceptDesktop(true)
        hide()
        resolve(choice === 'anyway' ? { expected: null, forced: true } : prepare())
      })
    })
  }
}

/** Takes the sessions over from the worker that ran before sign-in. Returns
 * what App calls once its workspaces are wired. */
export async function takeOver(root: HTMLElement): Promise<(() => () => void) | undefined> {
  const { expected, commit, forced } = await prepare()
  if (forced) return
  if (!expected) return () => waitForStartup({
    expected, workspace: useSavedWorkspacesStore.getState, remote: useRemote.getState,
    generation: () => undefined, waiting: async () => [], acknowledge: () => acceptDesktop(), stalled: () => {},
  })
  root.inert = true
  const allowPhone = deferPhoneAccess()
  const release = deferBootWrites()
  let hide: (() => void) | undefined
  let done = false
  function accepted() {
    if (done) return
    done = true
    allowPhone()
    commit?.()
    release()
    root.inert = false
    hide?.()
  }
  return () => {
    const cancel = waitForStartup({
      expected, workspace: useSavedWorkspacesStore.getState, remote: useRemote.getState,
      // A CLI that ended after its pane was attached was taken over as well.
      generation: id => ['running', 'exited'].includes(getTerminalStatus(id).kind) ? getTerminalSpawnId(id) : undefined,
      // Asking again also reaches a host whose connection was lost.
      waiting: async () => await takeOverDesktop() ?? [],
      acknowledge: async () => { await acceptDesktop(); accepted() },
      stalled: () => {
        if (done) return
        reveal()
        hide = showRecovery('stalled', async choice => {
          if (choice === 'close') return giveBack()
          await acceptDesktop(true)
          cancel()
          accepted()
        })
      },
    })
    return cancel
  }
}
