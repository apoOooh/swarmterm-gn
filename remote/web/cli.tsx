import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronDown, CornerDownLeft, Delete, Keyboard, SlidersHorizontal, X,
} from 'lucide-react'
import {
  MAX_MENU_TEXT, NAVIGATION, paneRequest, type CliCatalog, type CliMenu, type MenuKey, type Pane, type Workspace,
} from '../../src/remote/protocol'
import type { Client } from './client'
import { useDialog } from './dialog'
import { useUnsaved } from './unsaved'
import './cli.css'

export type Commands = {
  catalog?: CliCatalog
  loading: boolean
  /** Ask the CLI again. Shows the last answer until a new one arrives. */
  load: () => void
}

/** What the CLI in this pane reports. Never required for sending. */
export function useCommands(client: RefObject<Client | null>, workspace?: Workspace, pane?: Pane): Commands {
  const key = workspace && pane && JSON.stringify([workspace.id, pane.id, pane.generation])
  const [state, set] = useState<{ key?: string; catalog?: CliCatalog; loading: boolean }>({ loading: false })
  const latest = useRef(key)
  latest.current = key
  const running = useRef<string>(undefined)
  const load = useCallback(async () => {
    const link = client.current
    if (!key || !workspace || !pane || !link || running.current === key) return
    running.current = key
    const valid = () => latest.current === key && client.current === link
    set(old => ({ key, catalog: old.key === key ? old.catalog : undefined, loading: true }))
    let catalog: CliCatalog | null | undefined
    // The desktop answers at once and says so while the CLI is still starting.
    for (let i = 0; i < 25 && valid(); i++) {
      const reply = await link.request(paneRequest(workspace.id, pane, { op: 'command.list', agent: pane.agent }))
      catalog = reply.catalog
      if (!reply.loading) break
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    if (running.current === key) running.current = undefined
    if (latest.current === key) set(old => ({ key, catalog: catalog ?? old.catalog, loading: false }))
  }, [key])
  return state.key === key ? { catalog: state.catalog, loading: state.loading, load } : { loading: false, load }
}

type ModelProps = {
  pane: Pane
  commands: Commands
  busy: boolean
  send: (text: string) => void
}

/** The current model and effort, and the direct way to change them. */
export function ModelButton({ pane, commands, busy, send }: ModelProps) {
  const [trigger, show] = useState<HTMLButtonElement>()
  const { model } = pane
  const known = !!model
  useEffect(() => {
    if (!known) show(undefined)
  }, [known])
  if (!model) return null
  return (
    <>
      <button className="model-button" aria-haspopup="dialog" title="Change model or effort"
        aria-label={'Model ' + model.name + (model.effort ? ', effort ' + model.effort : '') + '. Change'}
        onClick={e => { show(e.currentTarget); commands.load() }}>
        <SlidersHorizontal size={18} /><b>Model &amp; effort</b>
        <span>{model.name}</span>
        {model.effort && <span>{model.effort}</span>}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {trigger && <ModelPicker pane={pane} commands={commands} busy={busy} trigger={trigger}
        close={() => show(undefined)} send={text => { show(undefined); send(text) }} />}
    </>
  )
}

function ModelPicker({ pane, commands, busy, trigger, close, send }: ModelProps & {
  trigger: HTMLButtonElement
  close: () => void
}) {
  const dialog = useDialog(trigger, 'h2')
  const model = pane.model
  const codex = pane.agent === 'codex'
  const models = commands.catalog?.models ?? []
  const current = models.find(row => row.name === model?.name)
  const efforts = current ? current.efforts : [...new Set(models.flatMap(row => row.efforts))]
  const available = !busy && !!pane.slash && (pane.status === 'idle' || pane.status === 'working')
  return (
    <dialog ref={dialog} className="remote-dialog model-picker" aria-labelledby="model-title"
      onCancel={close} onClose={close} onClick={e => { if (e.target === e.currentTarget) close() }}>
      <div className="model-heading">
        <h2 tabIndex={-1} id="model-title">Model and effort</h2>
        <button aria-label="Close model and effort" onClick={close}><X size={20} /></button>
      </div>
      <div className="model-choices">
        <p>Now {model ? model.name + (model.effort ? ' · ' + model.effort : '') : 'unknown'}</p>
        {!available && <p role="status">Wait until the agent is idle to change this.</p>}
        {models.length > 0 && (
          <section aria-label="Models">
            <h3>Model</h3>
            {models.map(row => (
              <button key={row.value} disabled={!available} aria-pressed={row === current}
                onClick={() => send('/model ' + row.value)}>
                <bdi>{row.name || row.value}</bdi><code>{row.value}</code>
              </button>
            ))}
          </section>
        )}
        {efforts.length > 0 && (
          <section aria-label="Effort">
            <h3>Effort</h3>
            <div className="effort-row">
              {efforts.map(effort => (
                <button key={effort} disabled={!available} aria-pressed={effort === model?.effort}
                  onClick={() => send('/effort ' + effort)}>{effort}</button>
              ))}
            </div>
          </section>
        )}
        {!codex && !models.length && commands.loading && <p role="status">Asking the CLI for its models…</p>}
        <section aria-label="CLI menus">
          <button disabled={!available} onClick={() => send('/model')}>
            {codex ? 'Choose model and effort in the CLI' : 'Open the CLI’s model menu'}
          </button>
          {!codex && <button disabled={!available} onClick={() => send('/effort')}>Open the CLI’s effort menu</button>}
        </section>
        {!codex && <p>The CLI may also keep your choice as the default for new sessions.</p>}
      </div>
    </dialog>
  )
}

export type MenuInput = { key: MenuKey } | { text: string }
type MenuProps = {
  menu: CliMenu
  /** A key is on its way. Choices wait for the screen it leads to. */
  pending: boolean
  busy: boolean
  live: boolean
  /** Unsent text waits behind the menu. */
  draft: boolean
  open: () => void
  press: (input: MenuInput, trigger: HTMLButtonElement, done?: () => void) => void
}

const keys: [key: MenuKey, name: string, icon?: typeof ArrowUp][] = [
  ['escape', 'Esc'], ['tab', 'Tab'], ['up', 'Up', ArrowUp], ['space', 'Space'], ['backspace', 'Backspace', Delete],
  ['left', 'Left', ArrowLeft], ['down', 'Down', ArrowDown], ['right', 'Right', ArrowRight],
  ['enter', 'Enter', CornerDownLeft],
]

/** Takes the place of the message field while the CLI has a menu open. */
export function MenuControls({ menu, pending, busy, live, draft, open, press }: MenuProps) {
  const [typing, type] = useState(false)
  const [text, edit] = useState('')
  useUnsaved(!!text)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (typing) field.current?.focus()
  }, [typing])
  if (!live) return (
    <footer className="menu-controls">
      <p>
        The CLI has a menu open.{draft && ' Your message is kept.'}
      </p>
      <button className="primary" onClick={open}>Open menu</button>
    </footer>
  )
  return (
    <footer className="menu-controls" aria-label="CLI menu keys">
      {typing && (
        <div className="menu-text">
          <input ref={field} value={text} maxLength={MAX_MENU_TEXT} aria-label="Text for the menu"
            placeholder="Type into the menu" autoCapitalize="none" autoCorrect="off" autoComplete="off"
            onChange={e => edit(e.target.value)} />
          <button disabled={busy || pending} aria-haspopup={menu.confirm ? 'dialog' : undefined}
            onClick={e => { if (text) press({ text }, e.currentTarget, () => edit('')) }}>Type</button>
        </div>
      )}
      <div className="menu-keys">
        {keys.map(([key, name, Icon]) => (
          <button key={key} data-key={key} aria-label={name}
            className={key === 'enter' ? 'primary' : undefined}
            disabled={busy || (pending && !NAVIGATION.includes(key))}
            aria-haspopup={menu.confirm && !NAVIGATION.includes(key) ? 'dialog' : undefined}
            onMouseDown={e => e.preventDefault()}
            onClick={e => press({ key }, e.currentTarget)}>
            {Icon ? <Icon size={20} aria-hidden="true" /> : name}
          </button>
        ))}
        <button data-key="text" aria-label="Keyboard" aria-expanded={typing} onClick={() => type(open => !open)}>
          <Keyboard size={20} aria-hidden="true" />
        </button>
      </div>
    </footer>
  )
}
