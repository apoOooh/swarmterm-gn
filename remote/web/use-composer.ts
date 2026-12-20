import { useLayoutEffect, useReducer, useRef, type RefObject } from 'react'
import { paneRequest, type Pane, type Workspace } from '../../src/remote/protocol'
import { parseSlash } from '../../src/remote/slash'
import type { Client } from './client'
import { acceptsMessages, canRelease, draftIdentity, drafts, initialDrafts, type Waiting } from './drafts'

type Props = {
  client: RefObject<Client | null>
  workspace?: Workspace
  pane?: Pane
  selected: () => boolean
  paused: boolean
  notify: (message: string) => void
  confirmSlash: (command: ReturnType<typeof paneRequest>, trigger: HTMLButtonElement, send: () => void) => void
}

// Session owns this hook so the tab can recover drafts even when the chat
// unmounts. Only the current authenticated inventory can release a message.
export function useComposer({ client, workspace, pane, selected, paused, notify, confirmSlash }: Props) {
  const [messages, dispatch] = useReducer(drafts, initialDrafts)
  const { active, previous, waiting } = messages
  const sending = !!active.pending || !!waiting[0]?.pending || previous.some((d) => d.pending)
  const latest = useRef<Workspace[]>(undefined)
  const inFlight = useRef<symbol>(undefined)
  const sequence = useRef(0)
  const origin = workspace && pane && draftIdentity(workspace.id + '/' + pane.id, pane.generation)

  function update(rows?: Workspace[]) {
    // Disarm on every disconnect, even if React batches it with a reconnect.
    latest.current = rows
    if (!rows) inFlight.current = undefined
    dispatch(rows ? { type: 'inventory', rows } : { type: 'stop' })
  }

  function currentPane() {
    if (!selected()) return
    const current = latest.current?.find((w) => w.id === workspace?.id && !w.saved)
    return pane && current?.panes.find((p) => p.id === pane.id && p.generation === pane.generation && p.agent === pane.agent)
  }

  async function send(item?: Waiting, trigger?: HTMLButtonElement, confirmed = false) {
    const draft = item ?? active
    const current = currentPane()
    if (paused || sending || inFlight.current || !client.current || !workspace || workspace.saved ||
      !pane || !acceptsMessages(pane) || !current ||
      !origin || draft.origin !== origin || !draft.text.trim()) return
    // Inventories are delivered before React updates the controls. A title
    // change is harmless, but a tap must never transfer to a different prompt.
    if (current.action !== pane.action || current.status !== pane.status || current.input !== pane.input ||
      current.question !== pane.question) {
      if (!item) notify('The input changed. Review it and tap Send again.')
      return
    }
    if (item && (item !== waiting[0] || !canRelease(item, workspace, pane))) return

    const slash = draft.text.trimStart().startsWith('/')
    const option = slash && parseSlash(pane.agent, draft.text)
    if (slash && (item || !option || !pane.slash || !pane.generation ||
        pane.status !== 'idle' || current.slash !== pane.slash)) return
    const command = paneRequest(workspace.id, pane, slash
      ? { op: 'slash.send', text: draft.text, agent: pane.agent, slash: pane.slash!, confirmed: confirmed || undefined }
      : { op: 'prompt.send', text: draft.text })
    if (option && option.confirm && !confirmed) {
      if (trigger) confirmSlash(command, trigger, () => void send(undefined, trigger, true))
      return
    }

    const id = Symbol()
    inFlight.current = id
    dispatch({ type: 'send', id, item })
    notify('')
    const response = await client.current.request(command)
    if (inFlight.current !== id) return
    inFlight.current = undefined
    // A missing acknowledgement, an old desktop's rejection or a partial
    // write must never authorize another send. Only this reply means no input.
    const hold = response.waitingForInput === true
    const waitingForInput = hold && item ? item :
      hold && !slash && pane.action && pane.generation && pane.status === 'blocked'
        ? { key: ++sequence.current, agent: pane.agent, action: pane.action } : undefined
    const ok = !response.error && (!hold || !!waitingForInput)
    dispatch({ type: 'result', id, ok, waiting: waitingForInput })
    if (!currentPane()) return
    if (response.error) notify(response.error)
    else if (slash && hold) notify('Command not sent. Review the pane before trying again.')
    else if (!hold && response.note) notify(response.note)
  }

  useLayoutEffect(() => {
    // Claim the head before a tap can race a new inventory. Recheck after
    // any other action or confirmation finishes, using the latest token.
    if (waiting.length) void send(waiting[0])
  }, [waiting, sending, paused, workspace, pane])

  return {
    messages, dispatch, sending, update,
    composer: {
      draft: active.text, sending: !!active.pending, waiting,
      edit(text: string) {
        if (origin && currentPane()) dispatch({ type: 'edit', origin, text })
      },
      send: (trigger: HTMLButtonElement) => void send(undefined, trigger),
      cancel: (item: Waiting) => dispatch({ type: 'cancel', item }),
    },
  }
}
