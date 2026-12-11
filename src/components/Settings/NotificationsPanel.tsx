import type { ReactElement } from 'react'
import { MANAGED_LABEL } from '@/lib/policy'
import { AgentIcon } from '@/components/AgentIcon'
import { manifestForAgent } from '@/lib/agent-state/manifests'
import { agentNotificationsEnabled } from '@/lib/notification-pref'
import { LONG_COMMAND_MS } from '@/lib/shell-marks'
import { TEMPLATES, templateById } from '@/lib/templates'
import { cn } from '@/lib/utils'
import { useNotificationPrefStore } from '@/store/notification-pref-store'

interface ToggleRowProps {
  label: string
  description?: string
  checked: boolean
  onChange: (on: boolean) => void
  icon?: ReactElement
  /** Locked by the admin policy: the switch is disabled and says so. */
  managed?: boolean
}

export function ToggleRow({ label, description, checked, onChange, icon, managed }: ToggleRowProps): ReactElement {
  return (
    <div className="flex items-center justify-between gap-4 py-2">
      <div className="flex min-w-0 items-center gap-2">
        {icon}
        <div className="min-w-0">
          <div className="text-sm text-foreground">{label}</div>
          {description && <div className="text-xs text-muted-foreground">{description}</div>}
          {managed && <div className="text-xs font-medium text-amber-500">{MANAGED_LABEL}</div>}
        </div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={managed}
        onClick={() => onChange(!checked)}
        className={cn(
          'disabled:cursor-not-allowed disabled:opacity-50',
          'relative h-5 w-9 shrink-0 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background',
          checked ? 'bg-primary' : 'bg-muted'
        )}
      >
        <span
          aria-hidden
          className={cn(
            'absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-background shadow transition-transform',
            checked ? 'translate-x-4' : 'translate-x-0'
          )}
        />
      </button>
    </div>
  )
}

/** Agent templates that have a state detector — one row each; the plain shell gets its own row below. */
const AGENT_TEMPLATES = TEMPLATES.filter((t) => manifestForAgent(t.id) !== undefined)

/**
 * Plain shells notify too since S14.2, but only for long commands and only
 * once the user's shell emits OSC 133 marks — the description says so, since
 * an "on" toggle that never fires would otherwise look broken.
 */
const TERMINAL_TEMPLATE = templateById('terminal')

export function NotificationsPanel(): ReactElement {
  const prefs = useNotificationPrefStore((s) => s.prefs)
  const { setSound, setSystem, setAgentEnabled, setPoolEnabled } = useNotificationPrefStore.getState()

  return (
    <div className="space-y-8">
      <section>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Notifications
        </h1>
        <p className="mt-2 max-w-prose text-sm leading-relaxed text-muted-foreground">
          When a background agent pane needs your input or finishes — or a plain Terminal pane
          finishes a command that ran over 10 s — Swarmterm plays a short chime — and shows a
          system notification if the window is unfocused.
        </p>
        <div className="mt-4">
          <ToggleRow label="Sound" description="Chime when a background pane blocks or finishes." checked={prefs.sound} onChange={setSound} />
          <ToggleRow label="System notifications" description="Only shown while the Swarmterm window is unfocused." checked={prefs.system} onChange={setSystem} />
        </div>
      </section>

      <section>
        <h2 className="mb-1 text-sm font-semibold text-foreground">Per agent</h2>
        <p className="mb-2 text-xs text-muted-foreground">Turn off both channels for a specific agent, or for plain Terminal panes.</p>
        {AGENT_TEMPLATES.map((t) => (
          <ToggleRow
            key={t.id}
            label={t.name}
            checked={agentNotificationsEnabled(prefs, t.id)}
            onChange={(on) => setAgentEnabled(t.id, on)}
            icon={<AgentIcon template={t} className="h-4 w-4" />}
          />
        ))}
        <ToggleRow
          label={TERMINAL_TEMPLATE.name}
          description={`Commands over ${LONG_COMMAND_MS / 1000} s — needs shell integration.`}
          checked={agentNotificationsEnabled(prefs, TERMINAL_TEMPLATE.id)}
          onChange={(on) => setAgentEnabled(TERMINAL_TEMPLATE.id, on)}
          icon={<AgentIcon template={TERMINAL_TEMPLATE} className="h-4 w-4" />}
        />
      </section>

      <section id="account-pool-notifications">
        <h2 className="mb-1 text-sm font-semibold text-foreground">Account pool</h2>
        <p className="mb-2 text-xs text-muted-foreground">Chime and system notification for panes that rotate through a pool (Settings → Accounts). The notification center always records these events.</p>
        <ToggleRow label="Switched account" description="A pane moved to the next account of its pool." checked={prefs.pool.switched} onChange={(on) => setPoolEnabled('switched', on)} />
        <ToggleRow label="All accounts used up" description="No account of the pool is free; the pane waits for a reset or only notifies." checked={prefs.pool.exhausted} onChange={(on) => setPoolEnabled('exhausted', on)} />
        <ToggleRow label="Resumed after reset" description="A waiting pane continued once an account was free again." checked={prefs.pool.resumed} onChange={(on) => setPoolEnabled('resumed', on)} />
      </section>
    </div>
  )
}
