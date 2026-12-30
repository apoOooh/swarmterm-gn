import { create } from 'zustand'
import { useAppStore, visibleLeaves } from '@/store/app-store'
import { collectLeaves } from '@/lib/layout-tree'
import { adminAnswer, adminDeny, adminEnd, adminState, onAdminChanged, type AdminSnapshot } from '@/tauri/admin'
import { random } from './channel'
import { outcomeText, passwordProblem, problemText, type RemoteAdmin } from './admin-text'
import { notifyPhone, settlePhone } from './desktop'
import type { Request, Response } from './protocol'

export const useAdmin = create<{ admin?: AdminSnapshot }>(() => ({}))
const current = () => useAdmin.getState().admin

let asking: { id: string; ticket: string } | undefined
let notified = false
let reading: Promise<void> | undefined
let again = false
/** Rust owns the state. Events only say that it changed. */
export function refreshAdmin(): Promise<void> {
  if (reading) {
    again = true
    return reading
  }
  reading = (async () => {
    do {
      again = false
      // The Corp edition refuses. That is the same as switched off.
      const admin = await adminState().catch(() => undefined)
      useAdmin.setState({ admin })
      // A failed read cannot establish that an earlier request is over.
      if (!admin) continue
      // Without a ticket someone is answering it right now.
      const request = admin.request
      if (asking && (request?.id !== asking.id || request.ticket !== asking.ticket)) {
        asking = undefined
        notified = false
        settlePhone('admin')
      }
      if (request?.ticket && !notified) {
        asking = { id: request.id, ticket: request.ticket }
        notified = notifyPhone('admin')
      }
    } while (again)
  })().finally(() => { reading = undefined })
  return reading
}
/** After every reconnect: the last notification may have been lost with the old
 * connection. A second one replaces the first on the phone. */
export function remindPhone() {
  notified = false
  return refreshAdmin()
}
export async function startAdmin() {
  await onAdminChanged(() => void refreshAdmin())
  await refreshAdmin()
}

/** Workspace and number, as on the PC. Never the title an agent has set. */
export function adminPane(terminalId: string) {
  for (const w of useAppStore.getState().workspaces) {
    const pane = collectLeaves(w.layout).find(p => p.terminalId === terminalId)
    if (!pane) continue
    const number = visibleLeaves(w).findIndex(p => p.id === pane.id) + 1
    return w.name + (number ? ' · Pane ' + number : ' · Parked pane') + (pane.agentId ? ' · ' + pane.agentId : '')
  }
  return 'Closed pane'
}

// The phone gets random handles that exist for its connection only. One
// answer uses a handle up, whatever becomes of it.
type Issued = { handle: string; id: string; ticket: string }
let answerable: Issued | undefined
let deniable: Issued | undefined
let endable: Issued | undefined
export function clearAdmin() {
  answerable = deniable = endable = undefined
}
function issue(old: Issued | undefined, id: string, ticket = ''): Issued {
  return old?.id === id && old.ticket === ticket ? old : { handle: random(), id, ticket }
}

/** Part of the watched inventory, without a clock so it only changes with the state. */
export function adminView(): RemoteAdmin | undefined {
  const admin = current()
  if (!admin?.enabled) {
    clearAdmin()
    return
  }
  const { request, session, outcome } = admin
  answerable = request?.ticket ? issue(answerable, request.id, request.ticket) : undefined
  deniable = request ? issue(deniable, request.id) : undefined
  endable = session ? issue(endable, session.id) : undefined
  return {
    request: request ? {
      handle: used.has(answerable?.handle ?? '') ? undefined : answerable?.handle,
      deny: deniable!.handle,
      label: request.label, target: request.target, fingerprint: request.fingerprint,
      reason: request.reason, pane: adminPane(request.pane), idleMinutes: request.idleMinutes,
      attempts: request.attempts, problem: request.problem ? problemText(request.problem) : undefined,
    } : undefined,
    session: session ? {
      handle: endable!.handle, label: session.label, target: session.target, pane: adminPane(session.pane),
      idleMinutes: session.idleMinutes, jobs: session.jobs, ending: session.ending || undefined,
    } : undefined,
    outcome: outcome ? { id: outcome.id, text: outcomeText(outcome.label, outcome.code) } : undefined,
  }
}
const used = new Set<string>()

const stale = 'This admin request has changed. Check it and try again. Nothing was sent to the server.'
/** Never through the lanes, their log or `execute`: an answer runs now or not
 * at all. All errors are fixed texts. */
export async function adminReply(q: Request, active: () => boolean): Promise<Response> {
  const id = q.id
  const password = q.admin?.password
  const unsent = (error = stale): Response => ({ id, error, delivery: 'unsent' })
  if (q.admin) delete q.admin.password
  const handle = q.admin?.handle
  const fields = Object.keys(q).every(k => k === 'id' || k === 'op' || k === 'admin') &&
    Object.keys(q.admin ?? {}).every(k => k === 'handle')
  if (!active() || !fields || typeof handle !== 'string') return unsent()
  if (q.op === 'admin.end') {
    if (password !== undefined || endable?.handle !== handle) return unsent('This session is already closed.')
    return adminEnd(endable.id).then(() => ({ id }), () => unsent('This session is already closed.'))
  }
  if (q.op === 'admin.deny' && deniable?.handle === handle) {
    if (password !== undefined) return unsent()
    const { id: request } = deniable
    deniable = undefined
    return adminDeny(request).then(() => ({ id }), () => unsent())
  }
  const target = answerable
  if (target?.handle !== handle || used.has(handle)) return unsent()
  // Pages from before `deny` use the handle for an answer.
  if (q.op === 'admin.deny') {
    if (password !== undefined) return unsent()
    used.clear()
    used.add(handle)
    return adminDeny(target.id).then(() => ({ id }), () => unsent())
  }
  if (q.op !== 'admin.answer' || typeof password !== 'string' || passwordProblem(password)) return unsent()
  used.clear()
  used.add(handle)
  // Rust refuses a ticket that is not current, so a failure here means that
  // nothing was started.
  return adminAnswer(target.id, target.ticket, password).then(() => ({ id }), () => {
    if (answerable === target) answerable = undefined
    return unsent()
  })
}
