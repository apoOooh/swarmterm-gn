import { ArrowLeft, PanelsTopLeft, ChevronDown, Monitor, Plus, SquareTerminal } from 'lucide-react'
import type { Pane } from '../../src/remote/protocol'
import type { CreateIntent } from './create'
import { PaneState } from './directory'
import { ModelButton, type Commands } from './cli'

type SessionHeaderProps = {
  pc: string
  connection: 'Online' | 'Offline' | 'Connecting' | 'In use'
  workspace?: string
  pane?: Pane
  busy: boolean
  create: (intent: CreateIntent) => void
  back?: () => void
  previous?: () => void
  leave: (trigger: HTMLButtonElement) => void
  commands: Commands
  sendCommand: (text: string) => void
}

export function SessionHeader({
  pc, connection, workspace, pane, busy, create, back, previous, leave, commands, sendCommand,
}: SessionHeaderProps) {
  if (back) return (
    <header className="connection-header">
      {previous && <button className="connection-back" aria-label="Back" title="Back"
        disabled={busy} onClick={previous}><ArrowLeft size={20} aria-hidden="true" /></button>}
      <button className="connection-back" aria-label="Back to workspaces" title="Back to workspaces"
        disabled={busy} onClick={back}>
        {previous ? <PanelsTopLeft size={20} aria-hidden="true" /> : <ArrowLeft size={20} aria-hidden="true" />}
      </button>
      <div className={pane?.model ? 'title with-model' : 'title'}>
        {workspace && <small title={workspace}>{workspace}</small>}
        <b title={pane?.name}>{pane?.name ?? 'SwarmTerm'}</b>
        {pane && <ModelButton key={pane.id + pane.generation} pane={pane} commands={commands} busy={busy}
          send={sendCommand} />}
      </div>
      {pane ? <PaneState pane={pane} /> : <small>{connection}</small>}
      {pane && (
        <button className="workspace-add" aria-label="New session" title="New session or workspace"
          disabled={busy} aria-haspopup="dialog"
          onClick={(e) => create({ op: 'session.create', trigger: e.currentTarget, fromChat: true })}>
          <Plus aria-hidden="true" size={20} />
        </button>
      )}
    </header>
  )
  return (
    <header className="connection-header">
      <span className="brand"><SquareTerminal aria-hidden="true" size={22} />SwarmTerm</span>
      <button className="connection-device" title="Back to PCs" disabled={busy}
        onClick={(e) => leave(e.currentTarget)}>
        <Monitor className="device-icon" aria-hidden="true" size={16} />
        <span aria-hidden="true">PCs</span>
        <span className="pc-id">{pc.slice(0, 8)}</span>
        <span data-connection={connection}>{connection}</span>
        <ChevronDown aria-hidden="true" size={14} />
      </button>
    </header>
  )
}
