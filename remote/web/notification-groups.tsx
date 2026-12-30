import type { Response } from '../../src/remote/protocol'
import { groups, recommended, type Group, type Policy, type Policies } from './notification-policy'

type Props = {
  pc: string
  policies: Policies
  accounts: NonNullable<Response['alertAccounts']>
  busy: boolean
  change: (next: Policies) => void
}

function toggle<T>(values: T[], key: T) {
  return values.includes(key) ? values.filter(value => value !== key) : [...values, key]
}

// These opaque preferences remember which switches to restore after a group
// is muted. The gateway remains the only source of active subscription state.
function saved(pc: string, group: Group, value?: string[]) {
  const key = 'swarmterm.muted.' + pc + '.' + group.name
  try {
    if (value) localStorage.setItem(key, JSON.stringify(value))
    const events = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (Array.isArray(events)) return Object.keys(group.choices).filter(event => events.includes(event))
  } catch { /* Optional convenience on this installation. */ }
  return []
}

function Levels({ window, policy, change, busy }: {
  window: 'five' | 'week'
  policy: Policy
  change: (next: Policy) => void
  busy: boolean
}) {
  const levels = policy[window] ?? recommended.account![window]!
  const label = window === 'five' ? 'Five-hour warning levels' : 'Weekly warning levels'
  return <details className="alert-levels">
    <summary>{label} · {levels.map(value => value + '%').join(', ')}</summary>
    <p>Choose one or more levels. One alert covers all levels crossed in one update.</p>
    <div role="group" aria-label={label}>
      {Array.from({ length: 19 }, (_, i) => (i + 1) * 5).map(value =>
        <button key={value} type="button" aria-pressed={levels.includes(value)}
          disabled={busy || (levels.length === 1 && levels.includes(value))}
          onClick={() => change({ ...policy, [window]: toggle(levels, value).sort((a, b) => a - b) })}>
          {value}%
        </button>)}
    </div>
  </details>
}

function Choices({ pc, group, policies, change, busy }: Props & { group: Group }) {
  const policy = policies[group.kind] ?? { events: [] }
  const keys = Object.keys(group.choices)
  const enabled = keys.filter(event => policy.events.includes(event))
  const apply = (next: Policy) => change({ [group.kind]: next })
  const mute = () => {
    if (enabled.length) saved(pc, group, enabled)
    const restore = saved(pc, group)
    const outside = policy.events.filter(event => !keys.includes(event))
    apply({ ...policy, events: enabled.length ? outside : outside.concat(restore.length ? restore : keys) })
  }
  return <details className="alert-group">
    <summary>{group.name} <span>{enabled.length} of {keys.length} enabled</span></summary>
    <label>
      {enabled.length ? 'Group enabled' : saved(pc, group).length ? 'Restore group' : 'Enable group'}
      <input type="checkbox" aria-label={group.name + ' notifications'}
        checked={enabled.length > 0} onChange={mute} disabled={busy} />
    </label>
    {group.note && <p>{group.note}</p>}
    {keys.map(event => <div key={event}>
      <label>{group.choices[event]}
        <input type="checkbox" disabled={busy} checked={enabled.includes(event)}
          onChange={() => apply({ ...policy, events: toggle(policy.events, event) })} />
      </label>
      {enabled.includes(event) && (event === 'fiveWarn' || event === 'weekWarn') &&
        <Levels window={event === 'fiveWarn' ? 'five' : 'week'} policy={policy} change={apply} busy={busy} />}
    </div>)}
  </details>
}

export function NotificationGroups(props: Props) {
  const { policies, accounts, busy, change } = props
  const excluded = policies.account?.excluded ?? []
  const missing = excluded.filter(id => !accounts.some(account => account.id === id))
  return <>
    <details className="alert-group">
      <summary>Recommended settings</summary>
      <p>Enable all agent and administrator requests, usage limits, pool shortages, failed or unverified
        changes and account action alerts. Mute early warnings, normal switches, recoveries and usage
        availability changes. Keep your warning levels and account exclusions.</p>
      <button disabled={busy} onClick={() => change({
        ...recommended, account: { ...policies.account, events: recommended.account!.events },
      })}>Apply recommended settings</button>
    </details>
    {groups.map(group => <Choices key={group.name} {...props} group={group} />)}
    {policies.account && <details className="alert-group">
      <summary>Accounts <span>{excluded.length ? excluded.length + ' excluded' : 'All included'}</span></summary>
      <p>Choose which accounts can send usage, switching and health alerts. New accounts are included.
        Agent and administrator requests are separate.</p>
      {!accounts.length && <p>No accounts reported yet.</p>}
      {accounts.map(({ id, name, agent }) => <label key={id}>
        <span><bdi>{name}</bdi> · {agent === 'claude-code' ? 'Claude Code' : 'Codex'}</span>
        <input type="checkbox" disabled={busy || (excluded.length >= 16 && !excluded.includes(id))}
          checked={!excluded.includes(id)}
          onChange={() => change({ account: { ...policies.account!, excluded: toggle(excluded, id) } })} />
      </label>)}
      {excluded.length >= 16 && <p>Up to 16 accounts can be excluded.</p>}
      {!!missing.length && <button disabled={busy} onClick={() => change({
        account: { ...policies.account!, excluded: excluded.filter(id => !missing.includes(id)) },
      })}>Clear exclusions for {missing.length} unavailable accounts</button>}
    </details>}
  </>
}
