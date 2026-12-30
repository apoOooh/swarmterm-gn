import { valid } from '../../src/remote/channel'
import { trail, type Route } from './navigation'

const key = 'remote.return.v1'
export function remember(route: Route) {
  try {
    sessionStorage.removeItem(key)
    if (!route.pc) {
      sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), home: true }))
      return
    }
    if (!valid(route.pc)) return
    // A recent-list scope includes workspace names. Rebuild it on the new
    // connection. Never carry a resume permission across a reload.
    const { pc, saved, target, generation, live, branch, recent } = route
    sessionStorage.setItem(key, JSON.stringify({
      at: Date.now(), pc, saved, target, generation, live, branch,
      recentId: recent && !recent.resume ? recent.id : route.recentId, notice: route.notice,
    }))
  } catch { /* Storage may be disabled. Reload is still available. */ }
}

export function reloadView() {
  remember(trail.current)
  location.reload()
}

export function takeReturn(): Route | undefined {
  try {
    const raw = sessionStorage.getItem(key)
    sessionStorage.removeItem(key)
    if (!raw) return
    const { at, home, pc, saved, target, generation, live, branch, recentId, notice } = JSON.parse(raw)
    const age = Date.now() - at
    if (!Number.isFinite(at) || age < 0 || age > 300000) return
    if (home === true) return {}
    if (!valid(pc) ||
        [target, generation, branch, recentId].some(v => v !== undefined && (typeof v !== 'string' || !v || v.length > 512)) ||
        [live, saved].some(v => v !== undefined && typeof v !== 'boolean') ||
        (target && !generation) || (notice !== undefined && !valid(notice))) return
    return { pc, saved, target, generation, live, branch, recentId, notice, reloading: true }
  } catch { return }
}

export function fromNotification(hash: unknown): Route | undefined {
  const match = typeof hash === 'string' && /^#input=([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(hash)
  if (match) return { pc: match[1], notice: match[2] }
}
