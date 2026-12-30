import { useLayoutEffect, useReducer, useRef, type RefObject } from 'react'
import { MAX_PROMPT_LENGTH, leftOnPc, notSent, paneRequest, type Pane, type Workspace, type Response } from '../../src/remote/protocol'
import { parseSlash } from '../../src/remote/slash'
import { allowsFiles, canStageFiles, fileProblem, uploadFiles } from './composer-files'
import type { Client } from './client'
import { useReceipts } from './receipts'
import { acceptsMessages, answering, canRelease, draftIdentity, drafts, initialDrafts, sendOffer, type Waiting } from './drafts'

type Props = {
  client: RefObject<Client | null>
  workspace?: Workspace
  pane?: Pane
  selected: () => boolean
  paused: boolean
  notify: (message: string | ((previous: string) => string)) => void
  /** Ask first. The dialog fits the command. */
  confirm: (command: ReturnType<typeof paneRequest>, trigger: HTMLButtonElement, send: () => void) => void
  /** A command is on its way (true) and arrived or failed. It can open a menu. */
  expectMenu: (pending: boolean, ok?: boolean) => void
}

// Session owns this hook so the tab can recover drafts even when the chat
// unmounts. Only the current authenticated inventory can release a message.
export function useComposer({ client, workspace, pane, selected, paused, notify, confirm, expectMenu }: Props) {
  const [messages, dispatch] = useReducer(drafts, initialDrafts)
  const { active, previous, waiting } = messages
  const editor = useRef(messages)
  useLayoutEffect(() => { editor.current = messages }, [messages])
  const sending = !!active.pending || !!waiting[0]?.pending || previous.some((d) => d.pending)
  const latest = useRef<Workspace[]>(undefined)
  const inFlight = useRef<symbol>(undefined)
  const submitted = useRef<symbol>(undefined)
  const uploading = useRef<(() => boolean) | undefined>(undefined)
  const fileInput = useRef<HTMLInputElement>(null)
  const selection = useRef<{ origin: string; selected: () => boolean }>(undefined)
  const sequence = useRef(0)
  const origin = workspace && pane && draftIdentity(workspace.id + '/' + pane.id, pane.generation)
  const uncertainNotice = useRef<{ id: symbol; message: string }>(undefined)
  const { receipts, record, observe } = useReceipts(origin)

  useLayoutEffect(() => {
    const notice = uncertainNotice.current
    if (notice && receipts.some(r => r.id === notice.id && r.matched)) {
      uncertainNotice.current = undefined
      notify(previous => previous === notice.message ? '' : previous)
    }
    for (const draft of [active, ...previous]) {
      if (draft.status === 'unknown' && draft.uncertainId &&
          receipts.some(r => r.id === draft.uncertainId && r.matched)) {
        dispatch({ type: 'delivered', id: draft.uncertainId })
      }
    }
  }, [active, previous, receipts, notify])

  // A queue can drain between polls, leaving no inventory change to deliver.
  // Recheck the latest snapshot once after the acknowledgement in that case.
  const followUps = useRef(new Set<number>())
  useLayoutEffect(() => {
    const timers = followUps.current
    return () => { for (const timer of timers) window.clearTimeout(timer); timers.clear() }
  }, [])
  function reconcileQueues(rows?: Workspace[], only?: symbol) {
    const live = new Map<string, string>()
    for (const w of rows ?? []) for (const p of w.panes) {
      if (!w.saved && p.cliQueue) live.set(draftIdentity(w.id + '/' + p.id, p.generation), p.cliQueue.id)
    }
    record({ type: 'queues', live, only })
  }
  function update(rows?: Workspace[]) {
    // Disarm on every disconnect, even if React batches it with a reconnect.
    latest.current = rows
    reconcileQueues(rows)
    if (!uploading.current?.()) uploading.current = undefined
    if (rows) return dispatch({ type: 'inventory', rows })
    const unsent = submitted.current === inFlight.current ? undefined : inFlight.current
    inFlight.current = undefined
    record({ type: 'stop', unsent })
    dispatch({ type: 'stop', unsent })
  }

  function currentPane() {
    if (!selected()) return
    const current = latest.current?.find((w) => w.id === workspace?.id && !w.saved)
    return pane && current?.panes.find((p) => p.id === pane.id && p.generation === pane.generation && p.agent === pane.agent)
  }

  async function send(item?: Waiting, trigger?: HTMLButtonElement, confirmed = false, anyway?: string) {
    const draft = item ?? active
    const files = item ? undefined : active.files
    const attached = !!files?.length
    const current = currentPane()
    // The confirmation holds the original send closure. A late receipt,
    // queued item or file selection can still change its source underneath.
    if (anyway && (active !== editor.current.active || (item && item !== editor.current.waiting[0]))) {
      notify('The draft changed. Review it before trying again.')
      return
    }
    const sameOffer = (p?: Pane) => {
      const offer = sendOffer(p)
      return !!offer && !offer.own && offer.id === anyway && offer.pinned === pane?.anyway?.pinned
    }
    if (paused || sending || inFlight.current || !client.current || !workspace || workspace.saved ||
      !pane || !(anyway ? sameOffer(current) : acceptsMessages(pane)) || !current ||
      !origin || draft.origin !== origin || (!attached && !draft.text.trim())) return
    // Inventories are delivered before React updates the controls. A new title
    // or task is harmless: a message is for the conversation. A tap must never
    // transfer to a question, and a command only fits the same prompt and task interval.
    const quote = item ? undefined : active.quote
    const text = (quote ?? '') + draft.text
    if (quote && !answering(current) && (current.input === 'answer' || current.question || current.menu || draft.text.trimStart().startsWith('/'))) {
      notify('Cancel the reply before answering a prompt or sending a slash command.')
      return
    }
    if (text.length > MAX_PROMPT_LENGTH) {
      notify('Shorten the message or remove the quote before sending.')
      return
    }
    const slash = draft.text.trimStart().startsWith('/')
    // A verified Claude choice can still accept prompt.send as a text answer.
    // A message held from the composer must never take that path.
    if (answering(current) || answering(pane)) {
      if (item || anyway || attached || slash) return
      if (!current.action || !answering(current) || current.questionForm?.token !== pane.questionForm?.token) {
        notify('The question changed. Review it before sending.')
        return
      }
      dispatch({ type: 'hold', item: { origin, text, key: ++sequence.current, agent: current.agent, action: current.action } })
      return
    }
    // The offer to send anyway is tied to its own screen instead.
    if (!anyway && (current.input !== pane.input || current.question !== pane.question || current.menu?.id !== pane.menu?.id ||
      (pane.status === 'blocked' && current.action !== pane.action) || (slash && current.slash !== pane.slash))) {
      if (!item) notify('Not sent. The input changed. Review it and tap Send again.')
      return
    }
    if (item && (item !== waiting[0] || !(anyway || canRelease(item, workspace, current)))) return

    if (attached && (slash || !allowsFiles(current) || !allowsFiles(pane))) return
    const option = slash && parseSlash(pane.agent, draft.text)
    if (slash && (item || anyway || !option || !pane.slash || !pane.generation ||
        (pane.status !== 'idle' && pane.status !== 'working') || current.slash !== pane.slash)) return
    const command = paneRequest(workspace.id, current, slash
      ? { op: 'slash.send', text: draft.text, agent: pane.agent, slash: pane.slash!, confirmed: confirmed || undefined }
      : { op: 'prompt.send', text, ...(anyway ? { anyway, confirmed: true as const } : {}) })
    if (option && option.confirm && !confirmed) {
      if (trigger) confirm(command, trigger, () => void send(undefined, trigger, true))
      return
    }
    if (anyway && !confirmed) {
      if (trigger) confirm(command, trigger, () => void send(item, trigger, true, anyway))
      return
    }

    const id = Symbol()
    inFlight.current = id
    let imageHandle: string | undefined
    const onSent = () => {
      submitted.current = id
      if (!slash) record({ type: 'submitted', id, origin, started: Date.now(), imageHandle })
    }
    dispatch({ type: 'send', id, item })
    if (!slash) record({ type: 'start', item: {
      id, origin, key: ++sequence.current, status: attached ? 'Uploading' : 'Sending',
      text, previews: files, files: files?.map(f => f.name) ?? [],
    } })
    uncertainNotice.current = undefined
    notify('')
    if (slash) expectMenu(true)
    let response: Response
    let refused = false
    if (attached) {
      // Tasks can end between chunks. Never resume an old transfer after a
      // disconnect, in another session or behind a question.
      const connection = client.current
      const valid = () => {
        const live = currentPane()
        return inFlight.current === id && client.current === connection && allowsFiles(live) && (!anyway || sameOffer(live))
      }
      uploading.current = valid
      const changed = { id: '', error: 'Not sent. The input changed. Review the attachments and send again.' }
      const result = await uploadFiles(files, async chunk => uploading.current === valid && valid()
        ? connection.request(paneRequest(workspace.id, pane, chunk)) : changed)
        .catch(() => ({ error: 'Could not read the file. Select it again.' }))
      if (inFlight.current !== id) return
      const ready = uploading.current === valid && valid()
      uploading.current = undefined
      if (pane.agent === 'codex' && !text.trim() && 'handles' in result && result.handles?.length === 1)
        imageHandle = result.handles[0]
      response = !ready ? changed : 'handles' in result && result.handles
        ? await connection.request({ ...command, attachments: result.handles }, onSent)
        : { id: '', error: result.error }
      refused = !ready || !('handles' in result)
    } else {
      response = await client.current.request(command, onSent)
    }
    if (inFlight.current !== id) return
    inFlight.current = undefined
    // A missing acknowledgement, an old desktop's rejection or a partial
    // write must never authorize another send. Only this reply means no input.
    const hold = response.waitingForInput === true
    const waitingForInput = hold && item ? item :
      hold && !slash && !attached && pane.action && pane.generation && pane.status === 'blocked'
        ? { key: ++sequence.current, agent: pane.agent, action: pane.action } : undefined
    const ok = !response.error && (!hold || !!waitingForInput)
    if (!slash) record({
      type: 'reply', id, queuedId: response.queuedId,
      status: hold || refused || notSent(response) ? undefined
        : !ok ? 'Delivery unknown'
        : response.queued ? 'Queued in CLI' : 'Sent to pane',
    })
    if (ok && !slash && response.queued) {
      const timer = window.setTimeout(() => {
        followUps.current.delete(timer)
        reconcileQueues(latest.current, id)
      }, 3000)
      followUps.current.add(timer)
    }
    dispatch({
      type: 'result', id, ok, waiting: waitingForInput,
      unsent: !ok && (refused || hold || notSent(response)), left: leftOnPc(response),
    })
    if (!currentPane()) return
    if (slash) expectMenu(false, ok && !hold)
    if (response.error) {
      uncertainNotice.current = !slash && !refused && !notSent(response) ? { id, message: response.error } : undefined
      notify(response.error)
    }
    else if (slash && hold) notify('Command not sent. Review the pane before trying again.')
    else if (!hold && response.note && !response.queued) notify(response.note)
  }

  useLayoutEffect(() => {
    // Claim the head before a tap can race a new inventory. Recheck after
    // any other action or confirmation finishes, using the latest token.
    if (waiting.length) void send(waiting[0])
  }, [waiting, sending, paused, workspace, pane])

  return {
    messages, dispatch, sending, update, observe,
    finishSelection(field: HTMLInputElement) {
      const owner = selection.current
      selection.current = undefined
      const picked = Array.from(field.files ?? [])
      field.value = ''
      if (!picked.length) return
      // The editor can unmount on disconnect while the OS chooser is open.
      // Stage locally only against the original pane and generation. Inventory
      // will park the draft if that generation disappeared while offline.
      if (!owner?.selected() || active.pending || (active.origin && active.origin !== owner.origin)) {
        notify('The draft changed. Choose the files again.')
        return
      }
      const files = [...active.files ?? [], ...picked]
      const problem = fileProblem(files)
      if (problem) notify(problem)
      else dispatch({ type: 'files', origin: owner.origin, files })
    },
    composer: {
      receipts,
      fileInput,
      beginSelection() {
        selection.current = origin ? { origin, selected } : undefined
      },
      // Pending content belongs to the receipt. Keep the reducer copy for
      // recovery until this exact upload or send is acknowledged.
      files: active.pending ? undefined : active.files,
      attachMarked(copy: File, original?: File): string | undefined {
        if (!origin || !canStageFiles(currentPane()) || active.pending || (active.origin && active.origin !== origin))
          return 'The draft changed. Download a copy or return to the original message.'
        const files = [...(active.files ?? [])]
        if (original) {
          const index = files.indexOf(original)
          if (index < 0) return 'The attachment changed. Open the image again.'
          files[index] = copy
        } else files.push(copy)
        const problem = fileProblem(files)
        if (problem) return problem
        dispatch({ type: 'files', origin, files })
      },
      setFiles(files: File[]) {
        if (origin && currentPane()) dispatch({ type: 'files', origin, files })
        else notify('The pane changed. Review attachments and try again.')
      },
      notify,
      async search(text: string): Promise<Response> {
        if (!workspace || !pane || !canStageFiles(currentPane()) || !client.current) return { id: '', matches: [] }
        return client.current.request(paneRequest(workspace.id, pane, { op: 'file.search', text }))
      },
      draft: active.pending ? '' : active.text, sending: !!active.pending, waiting,
      quote: active.pending ? undefined : active.quote,
      reply(quote?: string) {
        if (origin && currentPane() && !active.pending) dispatch({ type: 'quote', origin, quote })
      },
      edit(text: string) {
        if (origin && currentPane()) dispatch({ type: 'edit', origin, text })
      },
      send: (trigger: HTMLButtonElement) => void send(undefined, trigger),
      /** The message in the editor, or else the first one that waits. */
      sendAnyway: (trigger: HTMLButtonElement) => {
        const offer = sendOffer(pane)
        if (!offer || offer.own) return
        const item = active.text.trim() || active.files?.length ? undefined : waiting[0]
        void send(item, trigger, false, offer.id)
      },
      cancel: (item: Waiting) => dispatch({ type: 'cancel', item }),
    },
  }
}
