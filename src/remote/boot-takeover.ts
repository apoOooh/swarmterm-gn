import { getTerminalSpawnId, getTerminalStatus } from '@/lib/terminal-registry'
import { prepareWorkspaceHandoff, useSavedWorkspacesStore } from '@/store/saved-workspaces-store'
import { confirmQuit } from '@/tauri/app'
import { acceptDesktop, takeOverDesktop } from '@/tauri/remote-boot'
import { showWindow } from '@/tauri/window'
import { waitForStartup } from './boot-ready'
import { showRecovery, type Choice } from './boot-recovery'
import { deferBootWrites } from './boot-snapshot'
import { deferPhoneAccess, useRemote } from './desktop'

/** Panes that stay in the host keep running for the worker, which takes over
 * again because this desktop was never accepted. */
const giveBack = () => confirmQuit(true)

type Prepared = { expected: [string, string][] | null; commit?: () => void; forced?: true }

/** Settles only once there is something to mount. */
async function prepare(): Promise<Prepared> {
  let leased = false
  try {
    const expected = await takeOverDesktop()
    leased = true
    // A replacement generation must stop here, before React can open
    // workspaces, keep detached panes, or publish snapshots.
    return { expected, ...(expected ? { commit: await prepareWorkspaceHandoff(expected) } : {}) }
  } catch (error) {
    const reason = !leased && /lease/i.test(String(error)) ? 'lease' : 'mismatch'
    // The window is still hidden: App reveals it, and App is not mounted.
    void showWindow().catch(() => {})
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
    generation: () => undefined, acknowledge: () => acceptDesktop(), stalled: () => {},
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
      generation: id => getTerminalStatus(id).kind === 'running' ? getTerminalSpawnId(id) : undefined,
      acknowledge: async () => { await acceptDesktop(); accepted() },
      stalled: () => {
        if (done) return
        void showWindow().catch(() => {})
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
