import type { RotationEvent } from './pool-notify'

// Optional observer. Phone delivery must never delay or change rotation.
let limitListener: ((account: string | undefined, window: 'weekly' | 'five-hour', identity: string, until: number) => void) | undefined
export function observeLimitAlerts(next: typeof limitListener) { limitListener = next }
export function reportLimitAlert(...args: Parameters<NonNullable<typeof limitListener>>) {
  limitListener?.(...args)
}
let listener: ((tid: string, event?: RotationEvent) => void) | undefined
export function observePoolAlerts(next: typeof listener) { listener = next }
export function reportPoolAlert(tid: string, event?: RotationEvent) {
  listener?.(tid, event)
}
