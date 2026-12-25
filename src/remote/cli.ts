import { getRemoteInput, getRemoteQuestions, getRemoteScreen, outputBoundary, readScreenText } from '@/lib/terminal-registry'
import type { HeldScreen } from '@/lib/remote-input'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { remoteCommands, remoteModel, type TranscriptModel } from '@/tauri/remote-commands'
import type { FileTarget } from '@/tauri/remote-files'
import { random } from './channel'
import { ownField } from './delivery'
import type { CliCatalog, CliMenu, CliModel } from './protocol'

// What the CLI in a pane shows and offers beyond its conversation: an open
// menu, the current model and effort, and the commands it reports.

/** Panes seen with an empty prompt and no turn since. The detector also
 * reports idle for a screen it does not know, so its state alone proves
 * nothing: only the prompt itself does. An approval follows a turn. The
 * value is the pane generation, so a new process or session starts over. */
const settled = new Map<string, string>()
useAgentStateStore.subscribe((next, prev) => {
  if (next.byId === prev.byId) return
  for (const id of settled.keys()) {
    const state = next.byId[id]?.state
    if (state !== 'idle' && state !== 'blocked') settled.delete(id)
  }
  for (const id of unknownSince.keys()) if (!next.byId[id]) unknownSince.delete(id)
})

/** A redraw can hide the field for a frame. Wait before calling an unknown
 * screen a dead end. */
const UNKNOWN_MS = 1500
const unknownSince = new Map<string, number>()

/** What else has the pane. Based on the screen alone: the detector calls
 * every dialog it does not know idle, and it may be older than the phone's
 * connection. `redraw`: the CLI's own menu can be only half drawn. */
function heldKind(tid: string, held: HeldScreen | undefined, redraw: boolean, state?: string) {
  const starting = !state || state === 'unknown'
  if (!held || held.kind === 'request' || (held.kind === 'dialog' && !redraw) || (held.kind === 'other' && starting)) {
    unknownSince.delete(tid)
    return held?.kind === 'other' ? undefined : held?.kind
  }
  const since = unknownSince.get(tid) ?? Date.now()
  unknownSince.set(tid, since)
  return Date.now() - since >= UNKNOWN_MS ? held.kind : undefined
}

/** The live prompt is empty and ready, so no menu or request is open. */
export function atPrompt(tid: string) {
  if (useAgentStateStore.getState().byId[tid]?.state !== 'idle') return false
  const field = getRemoteInput(tid)
  return field?.input === 'message' && !field.menu && !field.question
}

type Open = { key: string; own: boolean; id: string; view: string; token: string }
const menus = new Map<string, Open>()

type Known = {
  generation: string
  shown?: CliModel
  /** Last transcript answer, to notice a change. */
  read?: string
  transcript?: CliModel
  checked: number
  identity: string
  screen?: CliModel
  refreshUntil?: number
  version?: string
  agentRevision?: number
}
const models = new Map<string, Known>()
const MODEL_MS = 10_000
const waiting = new Map<Known, Source>()
let reading = false

/** Ids and screen names in one spelling: "claude-opus-5-6" is "Opus 5.6". */
export function modelName(raw: string) {
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[\w+\])?$/.exec(raw)
  if (claude) return claude[1][0].toUpperCase() + claude[1].slice(1) + ' ' + claude[2] + (claude[3] ? '.' + claude[3] : '')
  if (/^gpt-/i.test(raw)) return 'GPT' + raw.slice(3).replace(/ /g, '-').replace(/-([a-z])/g, (_, c: string) => '-' + c.toUpperCase())
  return raw
}

function transcriptModel({ model, effort }: TranscriptModel): CliModel | undefined {
  return model ? { name: modelName(model), ...(effort ? { effort } : {}) } : undefined
}

type Source = { watched?: boolean; tid: string; generation: string; agent: string; sessionId?: string; accountId?: string }

async function readTranscript(known: Known, { tid: knownTid, agent, sessionId, accountId, watched }: Source) {
  known.checked = Date.now()
  const screenAtStart = known.screen
  try {
    const found = await remoteModel(agent, sessionId!, accountId, known.version, !!watched, header => {
      known.version = header.version
      if (header.dirty) known.agentRevision = (known.agentRevision ?? 0) + 1
    })
    if (!found) return
    if (agent === 'claude-code') {
      // Only a transition is news. The footer can stay frozen across a
      // /model command, even when it still contains a valid effort.
      const next = transcriptModel(found)
      const read = JSON.stringify(next ?? null)
      // Even if a newer footer won the race, remember this baseline so
      // the same delayed result cannot undo that footer on the next poll.
      if (read !== known.read && known.screen === screenAtStart) {
        // A missing effort can be an explicit /effort auto reset.
        known.shown = next
      }
      known.read = read
      known.transcript = next
      return
    }
    const read = JSON.stringify(found)
    const changed = known.read !== undefined && known.read !== read
    const first = known.read === undefined
    known.read = read
    known.transcript = transcriptModel(found)
    // Keep the baseline even when a complete Codex footer wins this read.
    const live = getRemoteScreen(knownTid)?.model
    if (live && (live.effort || modelName(live.name) !== known.transcript?.name)) return
    // The status line is newer than the first record this reader ever sees.
    if (changed || (first && (!known.shown ||
      (!known.shown.effort && known.shown.name === known.transcript?.name)))) known.shown = known.transcript
  } catch {
    // Optional metadata. Keep what is known and ask again later.
  }
}

/** One file at a time, in the order the panes became due. */
async function readWaiting() {
  if (reading) return
  reading = true
  for (const [known, source] of waiting) {
    waiting.delete(known)
    await readTranscript(known, source)
  }
  reading = false
}

/** Briefly check more often after a potential CLI selection, without
 * treating a key press as proof of the selected model. */
export function refreshClaudeModel(tid: string, generation: string) {
  const known = models.get(tid)
  if (known?.generation === generation) known.refreshUntil = Date.now() + MODEL_MS
}

function currentModel(source: Source, screen?: CliModel) {
  const { tid, generation } = source
  let known = models.get(tid)
  const identity = JSON.stringify([source.agent, source.sessionId, source.accountId])
  if (known?.generation !== generation || known.identity !== identity) {
    if (known) waiting.delete(known)
    known = { generation, identity, checked: -Infinity }
    models.set(tid, known)
  }
  const claude = source.agent === 'claude-code'
  // A clipped effort is not a switch. An effort-only repaint of an
  // obsolete footer must not resurrect its superseded model either.
  if (screen && (!claude || known.screen?.name !== screen.name ||
      (screen.effort && screen.effort !== known.screen.effort && known.shown?.name === screen.name))) {
    const name = modelName(screen.name)
    const retained = !claude && known.shown?.name === name ? known.shown.effort : undefined
    const effort = screen.effort ?? retained ?? (known.transcript?.name === name ? known.transcript.effort : undefined)
    known.shown = { name, ...(effort ? { effort } : {}) }
    if (claude) known.screen = { ...screen }
  }
  const interval = source.watched ? 900 : (known.refreshUntil ?? 0) > Date.now() ? 1500 : MODEL_MS
  if ((source.watched || claude || !screen?.effort) && source.sessionId && Date.now() - known.checked >= interval) {
    waiting.set(known, source)
    void readWaiting()
  }
  return known.shown
}

function currentMenu(tid: string, generation: string, live: ReturnType<typeof getRemoteScreen>): CliMenu | undefined {
  const state = useAgentStateStore.getState().byId[tid]?.state
  // Two successive approvals can render the same text and cursor.
  const base = JSON.stringify([generation, useTerminalTypingStore.getState().inputRev[tid],
    getRemoteQuestions(tid), live?.requestedAt])
  let open = menus.get(tid)
  // Only a menu that followed an empty prompt is known to be the CLI's own.
  const settledHere = settled.get(tid) === generation && (state === 'idle' || state === 'blocked')
  // Our own numbered text can look like a list.
  const shown = live && (live.menu || live.held) && !ownField(tid) ? live : undefined
  const own = settledHere ? shown?.menu : undefined
  // Once a turn started, the same picture is no redraw. It can be a request
  // of the agent and loses the menu keys at once.
  const held = heldKind(tid, own ? undefined : shown?.held, settledHere && !!open?.own && open.key === base, state)
  if (!own && !held) {
    // A half-drawn frame is not the end of the menu. The message field is.
    if (open && getRemoteInput(tid)?.composer) menus.delete(tid)
    return
  }
  const view = own?.view ?? live!.held!.view
  const key = base + (held ?? '')
  if (open?.key !== key) menus.set(tid, open = { key, own: !!own, id: random(), view, token: random() })
  else if (open.view !== view) Object.assign(open, { view, token: random() })
  return {
    id: open.id, view: open.token,
    ...(live?.held?.review ? { pages: true, review: true } : live?.pages ? { pages: true } : {}),
    ...(held || own?.confirm ? { confirm: true } : {}),
    ...(held ? { held } : {}),
  }
}

export function cliState(source: Source): { menu?: CliMenu; model?: CliModel; agentRevision?: number } {
  const live = getRemoteScreen(source.tid)
  if (!live?.menu && atPrompt(source.tid)) settled.set(source.tid, source.generation)
  return { menu: currentMenu(source.tid, source.generation, live), model: currentModel(source, live?.model),
    agentRevision: models.get(source.tid)?.agentRevision }
}

/** The menu right now, for the check before a key is written. */
export function openMenu(tid: string, generation: string) {
  return currentMenu(tid, generation, getRemoteScreen(tid))
}

export function liveOutput(tid: string) {
  const text = readScreenText(tid, true)
  // A truncated viewport no longer begins at the buffer marker.
  const olderOutput = text.length <= 60000 ? outputBoundary(tid) : undefined
  return { output: text.slice(-60000), ...(olderOutput ? { olderOutput } : {}) }
}

type Listing = { catalog?: CliCatalog | null; checked: number; pending?: boolean }
const listings = new Map<string, Listing>()
const FRESH_MS = 120_000
const FAILED_MS = 30_000
const MAX_LISTINGS = 32

/** Never waits: the phone's requests are handled one after another, and
 * starting a CLI can take seconds. Shows the last list while it refreshes. */
export function commandList(agent: string, target: FileTarget, generation: string, accountId?: string) {
  // Starting the CLI in this folder is the user's decision. A prompt seen in
  // this pane shows that its startup and trust questions are answered.
  const started = settled.get(target.terminalId) === generation
  const key = JSON.stringify([agent, accountId, target.expectedCwd])
  if (!started && !listings.has(key)) return { catalog: null }
  const listing: Listing = listings.get(key) ?? { checked: -Infinity }
  listings.delete(key)
  listings.set(key, listing)
  for (const old of listings.keys()) {
    if (listings.size <= MAX_LISTINGS) break
    listings.delete(old)
  }
  const ttl = listing.catalog ? FRESH_MS : FAILED_MS
  if (started && !listing.pending && Date.now() - listing.checked >= ttl) {
    listing.pending = true
    void remoteCommands(target, agent, accountId).catch(() => null).then(catalog => {
      // Keep the last good answer when a later one fails.
      listing.catalog = catalog ?? listing.catalog ?? null
      listing.checked = Date.now()
      listing.pending = false
    })
  }
  return listing.catalog === undefined ? { loading: true } : { catalog: listing.catalog }
}

/** Forget what was issued to a departing controller. */
export function clearCli() {
  menus.clear()
  unknownSince.clear()
  models.clear()
  waiting.clear()
}
