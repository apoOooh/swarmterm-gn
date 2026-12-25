import { bootFindingsEntry } from '@/lib/backend-alerts'
import { useNotificationCenterStore } from '@/store/notification-center-store'
import { bootPulse, bootReport } from '@/tauri/remote-boot'
import { resyncBoot } from './boot-snapshot'

/** The native side gives up on this window after ten minutes without one. */
const PULSE_MS = 30_000
/** The service's check starts a minute after the app and takes up to two. */
const FIRST_REPORT_MS = 5 * 60_000
const REPORT_MS = 60 * 60_000

/** Remote before sign-in must be repaired while somebody is at the PC. After
 * the restart it is too late, so its daily check speaks up in the bell. */
export function watchBoot() {
  let on = false
  // Set-up can switch it on while this window runs. The copy for the worker
  // must not wait until a workspace changes.
  const pulse = () => void bootPulse().then(now => {
    if (now && !on) resyncBoot()
    on = now
  }).catch(() => {})
  let shown = ''
  async function report() {
    const codes = await bootReport().catch(() => undefined)
    if (!codes || codes.join() === shown) return
    shown = codes.join()
    if (codes.length) useNotificationCenterStore.getState().add(bootFindingsEntry(codes, Date.now()))
  }
  pulse()
  const timers = [setInterval(pulse, PULSE_MS), setInterval(() => void report(), REPORT_MS)]
  const first = setTimeout(() => void report(), FIRST_REPORT_MS)
  return () => { timers.forEach(clearInterval); clearTimeout(first) }
}
