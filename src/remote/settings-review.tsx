import { create } from 'zustand'
import { usePolicyStore } from '@/store/policy-store'
import { useBootSettings } from './BootSettings'
import { grants, validAccess, type TaskAccess } from './task-access'
import type { Request, Response } from './protocol'

type Owner = { tasks?: TaskAccess }
type Review = { description: string; decide: (yes: boolean) => void }
export const useReview = create<{ review?: Review }>(() => ({}))
export function cancelReview() {
  useReview.getState().review?.decide(false)
}
const keys = Object.keys(grants) as (keyof TaskAccess)[]
const boot = useBootSettings.getState
const blocked = () => usePolicyStore.getState().policy.disableRemoteControl
let lastRead = -Infinity
let applying = false
const states = new WeakMap<Owner, { revision: string; pending?: Request['change']; result?: string }>()
function snapshot(owner: Owner) {
  const permissions = Object.fromEntries(keys.map((k) => [k, owner.tasks?.[k] === true])) as TaskAccess
  const s = boot().status
  return {
    permissions,
    boot: s ? { installed: s.installed, enabled: s.enabled, running: s.running, ready: s.ready } : undefined,
  }
}
export function settingsReply(
  q: Request,
  owner: Owner,
  active: () => boolean,
  save: (v: TaskAccess) => Promise<void>,
): Response {
  const id = q.id
  const reject = { id, error: 'Settings changed or unavailable. Refresh and try again.' }
  if (!active() || blocked()) return reject
  let state = states.get(owner)
  if (!state) states.set(owner, (state = { revision: crypto.randomUUID() }))
  const current = state
  if (q.op === 'settings.get') {
    if (!current.pending && !boot().busy && !applying && performance.now() - lastRead > 30000) {
      lastRead = performance.now()
      void boot().run('status')
    }
  } else {
    if (!q.revision || q.revision !== current.revision || applying) return reject
    if (q.op === 'settings.cancel') {
      if (!current.pending) return reject
      cancelReview()
    } else {
      const action = q.change
      const before = snapshot(owner)
      if (q.op !== 'settings.request' || current.pending || useReview.getState().review || boot().busy)
        return reject
      let description: string
      let next: TaskAccess | undefined
      if (action === 'tasks') {
        if (!validAccess(q.permissions) || Object.keys(q.permissions).length !== keys.length) return reject
        next = { ...q.permissions }
        description = keys
          .filter((k) => before.permissions[k] !== next![k])
          .map((k) => (next![k] ? 'Allow' : 'Remove') + ' · ' + grants[k])
          .join('\n')
        if (!description) return reject
        description =
          'For this pairing across all workspaces. Commands and logs may contain secrets. Scheduling and stopping together allow changing retention and deleting older task history.\n' + description
      } else {
        const s = before.boot
        if (!s) return reject
        if (action === 'enable' && !s.enabled)
          description =
            'Install or repair Remote before sign-in. Only approve for phones trusted with administrator access. They can run commands as your Windows user before sign-in.'
        else if (action === 'disable' && (s.enabled || s.installed || s.running))
          description =
            'Remove Remote before sign-in. Background sessions may end and access after reboot will require sign-in.'
        else if (action === 'check' && s.enabled)
          description = 'Check local readiness for Remote before sign-in.'
        else return reject
        description += ' Approve any Windows prompts with this same account.'
      }
      current.pending = action
      current.result = undefined
      current.revision = crypto.randomUUID()
      const review: Review = {
        description,
        decide(yes) {
          if (useReview.getState().review !== review) return
          clearTimeout(timer)
          useReview.setState({ review: undefined })
          current.pending = undefined
          current.revision = crypto.randomUUID()
          if (
            !yes ||
            !active() ||
            blocked() ||
            boot().busy ||
            JSON.stringify(snapshot(owner)) !== JSON.stringify(before)
          ) {
            current.result = 'Request closed without changes.'
            return
          }
          applying = true
          current.result = 'Applying on PC…'
          void (async () => {
            try {
              if (next) await save(next)
              else if (action !== 'tasks') {
                await boot().run(action)
                if (
                  boot().error ||
                  !boot().status ||
                  (action !== 'check' && boot().status?.enabled !== (action === 'enable'))
                )
                  throw Error()
              }
              current.result = next ? 'Task permissions saved.' : 'Service status updated.'
            } catch {
              current.result = 'Could not confirm changes. Check Settings on the PC.'
            } finally {
              applying = false
            }
          })()
        },
      }
      const timer = setTimeout(() => review.decide(false), 120000)
      useReview.setState({ review })
    }
  }
  return { id, settings: { ...snapshot(owner), ...current, busy: applying || !!boot().busy } }
}

export function SettingsReview() {
  const review = useReview((s) => s.review)
  if (!review) return null
  return (
    <aside
      className="fixed bottom-6 right-6 z-[9999] max-w-sm rounded-xl border border-border bg-card p-5 text-sm shadow-xl"
      role="alert"
    >
      <strong>Paired phone requests a change</strong>
      <p className="my-3 whitespace-pre-line">{review.description}</p>
      <div className="flex justify-between gap-4">
        <button className="rounded border p-2" onClick={() => review.decide(false)}>
          Decline
        </button>
        <button className="rounded border p-2" onClick={() => review.decide(true)}>
          Approve on this PC
        </button>
      </div>
    </aside>
  )
}
