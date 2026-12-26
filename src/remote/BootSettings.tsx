import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { usePolicyStore } from '@/store/policy-store'
import { manageBoot, type BootAction, type BootStatus } from '@/tauri/remote-boot'

type Confirmation = 'enable' | 'disable' | null
interface Settings {
  status: BootStatus | null
  busy: BootAction | null
  error: string
  run: (action: BootAction) => Promise<void>
}

// A UAC prompt can outlive the settings panel. Keep one operation in flight
// across navigation, but never retain consent after leaving the panel.
export const useBootSettings = create<Settings>((set, get) => ({
  status: null, busy: null, error: '',
  async run(action) {
    if (get().busy) return
    set({ busy: action, error: '' })
    try {
      set({ status: await manageBoot(action) })
    } catch (reason) {
      const error = reason instanceof Error ? reason.message : String(reason)
      // A failed setup may still have installed part of the service.
      const status = action === 'status' ? null : await manageBoot('status').catch(() => null)
      set({ error, status })
    } finally {
      set({ busy: null })
    }
  },
}))

export function BootSettings({ paired }: { paired: boolean }) {
  const settings = useBootSettings()
  const blocked = usePolicyStore(s => s.policy.disableRemoteControl)
  const [confirm, ask] = useState<Confirmation>(null)
  useEffect(() => {
    ask(null)
    void settings.run('status')
  }, [paired, blocked, settings.run])
  return <BootControls {...settings} paired={paired} blocked={blocked} confirm={confirm} ask={ask} />
}

const progress = {
  status: 'Reading service status…', enable: 'Enabling before sign-in…',
  check: 'Checking readiness…', disable: 'Disabling before sign-in…',
}

export function BootControls({ paired, blocked, status, busy, error, confirm, ask, run }: Settings & {
  paired: boolean
  blocked: boolean
  confirm: Confirmation
  ask: (choice: Confirmation) => void
}) {
  const present = status && (status.installed || status.enabled || status.running)
  const canEnable = !blocked && paired && status && !status.enabled
  const choice = confirm === 'enable' ? canEnable && confirm : present && confirm
  const state = !status ? 'Status unavailable' : !present ? 'Off'
    : !status.enabled ? 'Setup incomplete' : status.running ? 'On · Running' : 'On · Stopped'
  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="font-semibold">Remote before sign-in</h3>
        <span role="status" className="rounded-full bg-muted px-3 py-1 text-xs font-medium">
          {busy ? progress[busy] : state}
        </span>
      </div>
      {blocked ? (
        <p>Remote control is disabled by administrator policy.</p>
      ) : (
        <p className="text-muted-foreground">
          Off by default. After a restart, a Windows service lets your paired phone control agents
          before you sign in. {!paired && 'Pair a phone above to enable or repair this feature. '}
          Sign in to each agent CLI first. Use a local Windows administrator account
          and approve Windows prompts for setup and removal with that same account.
        </p>
      )}
      {!blocked && !busy && status && (
        <p role="status">
          {status.ready !== null && <strong>{status.ready ? 'Local checks passed. ' : 'Not ready. '}</strong>}
          {status.message}
          {status.ready && ' This check does not verify phone delivery or provider authentication.'}
        </p>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {!busy && (choice ? (
        <>
          <p>
            {choice === 'enable'
              ? 'Only enable this for a phone you trust with administrator access to this PC. Anyone with access to it could run commands as your Windows user before sign-in. Approve the administrator prompt on this PC to install or repair the service.'
              : 'Remove the Windows service? This stops remote access before sign-in and may end background sessions. Approve the administrator prompt on this PC.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => ask(null)}>Cancel</Button>
            <Button variant={choice === 'disable' ? 'destructive' : 'default'}
              onClick={() => { ask(null); void run(choice) }}>
              {choice === 'enable' ? 'Confirm enable' : 'Confirm disable'}
            </Button>
          </div>
        </>
      ) : (
        <div className="flex flex-wrap gap-2">
          {canEnable && (
            <Button onClick={() => ask('enable')}>{present ? 'Repair before sign-in' : 'Enable before sign-in'}</Button>
          )}
          {!blocked && status?.enabled && <Button variant="outline" onClick={() => void run('check')}>Check readiness</Button>}
          <Button variant="outline" onClick={() => void run('status')}>Refresh status</Button>
          {present && <Button variant="outline" onClick={() => ask('disable')}>Disable before sign-in</Button>}
        </div>
      ))}
    </div>
  )
}
