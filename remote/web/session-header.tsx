import type { ReactNode } from 'react'
import { ArrowLeft, ChevronRight, CircleX, History, MessagesSquare, Monitor, PanelsTopLeft, Plus, SquareTerminal, Users, X, ChevronDown } from 'lucide-react'
import { supported, type Pane } from '../../src/remote/protocol'
import type { CreateIntent } from './create'
import type { AgentChoices } from './activity-rows'
import { PaneState } from './directory'
import { ModelButton, type Commands } from './cli'
import { MediaButton } from './media'
import { useDialog } from './dialog'
import './session-sheet.css'

export function AgentButton({ tree, busy, trigger, close }: {
  tree?: AgentChoices
  busy: boolean
  trigger?: HTMLButtonElement
  close?: () => void
}) {
  if (!tree) return null
  const count = tree.nodes.filter(a => a.state !== 'completed').length
  const label = count ? `Agents (${count})` : tree.nodes.length ? 'Agents (0 active)' : 'Agents'
  return <button className="agent-pill" aria-haspopup="dialog" aria-label={label} disabled={busy}
    onClick={e => { close?.(); tree.choose(trigger ?? e.currentTarget) }}>
    <Users size={18} aria-hidden="true" />
    {trigger ? <><b>Agents</b><span>{count} active</span><ChevronRight size={16} /></> : count}
  </button>
}

type SheetProps = {
  trigger: HTMLButtonElement
  close: () => void
  pane: Pane
  workspace: string
  saved: boolean
  readLive: boolean
  setMode: (live: boolean) => void
  resumeHere: () => void
  busy: boolean
  pressing: boolean
  tree?: AgentChoices
  children: ReactNode
  create: (intent: CreateIntent) => void
  back: () => void
  previous?: () => void
  act: (op: 'session.resume' | 'pane.close') => void
  commands: Commands
  sendCommand: (text: string) => void
}

export function SessionSheet({
  trigger, close, pane, workspace, saved, readLive, setMode, resumeHere, busy, pressing,
  tree, children, create, back, previous, act, commands, sendCommand,
}: SheetProps) {
  const ref = useDialog(trigger, 'h2')
  function mode(live: boolean) {
    close()
    setMode(live)
  }
  return <dialog ref={ref} className="remote-dialog session-sheet" aria-label="Session actions"
    onCancel={e => { if (e.target === e.currentTarget) close() }}
    onClick={e => { if (e.target === e.currentTarget) close() }}>
    <div className="session-controls">
      <header className="connection-header">
        <div className="title">
          <h2 tabIndex={-1}>{pane.name}</h2>
          <small>{workspace}</small>
        </div>
        <PaneState pane={pane} />
        <button aria-label="Hide session controls" onClick={close}><X size={20} /></button>
      </header>
      {(pane.history || !saved) && <nav aria-label="Session view">
        {(pane.history || (!saved && supported(pane.agent))) && <button aria-pressed={!readLive} onClick={() => mode(false)}>
          <MessagesSquare size={17} />Chat
        </button>}
        {!saved && <button aria-pressed={readLive} onClick={() => mode(true)}>
          <SquareTerminal size={17} />Live output
        </button>}
      </nav>}
      {children}
      <ModelButton pane={pane} commands={commands} busy={busy} send={text => { close(); sendCommand(text) }} />
      <AgentButton tree={tree} busy={busy || pressing} trigger={trigger} close={close} />
      {!saved && <div className="sheet-media" onClick={close}><MediaButton /></div>}
      <hr />
      {!saved && pane.resumeHere && <button disabled={busy || pressing} onClick={resumeHere}>
        <History size={19} />Resume session
      </button>}
      {saved && pane.history && <button className="primary" disabled={busy} aria-haspopup="dialog"
        onClick={() => { close(); act('session.resume') }}>Resume</button>}
      <button aria-label="New session" disabled={busy} aria-haspopup="dialog"
        onClick={() => { close(); create({ op: 'session.create', trigger, fromChat: true }) }}>
        <Plus size={19} />New session
      </button>
      {previous && <button disabled={busy} onClick={() => { close(); previous() }}>
        <ArrowLeft size={19} />Back
      </button>}
      <button disabled={busy} onClick={() => { close(); back() }}>
        <PanelsTopLeft size={19} />Back to workspaces
      </button>
      {!saved && <>
        <hr />
        <button className="danger" disabled={busy} aria-haspopup="dialog"
          onClick={() => { close(); act('pane.close') }}><CircleX size={19} />Close pane</button>
      </>}
    </div>
  </dialog>
}

export function SessionHeader({ pc, connection, busy, leave, back }: {
  back?: () => void
  pc: string
  connection: 'Online' | 'Offline' | 'Connecting' | 'In use'
  busy: boolean
  leave: (trigger: HTMLButtonElement) => void
}) {
  return (
    <header className="connection-header">
      {back && <button className="connection-back" aria-label="Back to workspaces" disabled={busy}
        onClick={back}><ArrowLeft size={20} aria-hidden="true" /></button>}
      <span className="brand"><SquareTerminal aria-hidden="true" size={22} />SwarmTerm</span>
      <button className="connection-device" title="Back to PCs" disabled={busy}
        onClick={(e) => leave(e.currentTarget)}>
        <Monitor className="device-icon" aria-hidden="true" size={16} />
        <span aria-hidden="true">PCs</span>
        <span className="pc-id">{pc.slice(0, 8)}</span>
        <span data-connection={connection}>{connection === 'Connecting' ? 'Connecting to PC' : connection}</span>
        <ChevronDown aria-hidden="true" size={14} />
      </button>
    </header>
  )
}
