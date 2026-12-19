import { ArrowLeft, ChevronDown, Monitor, SquareTerminal } from 'lucide-react'
import type { Pane } from '../../src/remote/protocol'
import { PaneState } from './directory'

type SessionHeaderProps = {
  pc: string
  connection: 'Online' | 'Offline' | 'Connecting'
  workspace?: string
  pane?: Pane
  busy: boolean
  back?: () => void
  leave: () => void
}

export function SessionHeader({ pc, connection, workspace, pane, busy, back, leave }: SessionHeaderProps) {
  if (back) return (
    <header className="connection-header">
      <button className="connection-back" aria-label="Back to workspaces" title="Back to workspaces"
        disabled={busy} onClick={back}>
        <ArrowLeft size={20} aria-hidden="true" />
      </button>
      <div className="title">
        {workspace && <small title={workspace}>{workspace}</small>}
        <b title={pane?.name}>{pane?.name ?? 'SwarmTerm'}</b>
      </div>
      {pane ? <PaneState pane={pane} /> : <small>{connection}</small>}
    </header>
  )
  return (
    <header className="connection-header">
      <span className="brand"><SquareTerminal aria-hidden="true" size={22} />SwarmTerm</span>
      <button className="connection-device" title="Back to PCs" disabled={busy} onClick={leave}>
        <Monitor className="device-icon" aria-hidden="true" size={16} />
        <span className="pc-id">{pc.slice(0, 8)}</span>
        <span data-connection={connection}>{connection}</span>
        <ChevronDown aria-hidden="true" size={14} />
      </button>
    </header>
  )
}
