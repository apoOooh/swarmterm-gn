// Only the approved, directly launched CLI processes supplied by the supervisor.
// No shell, command, menu, attachment or arbitrary key operation is exposed.
import { Terminal } from '@xterm/headless'
import { setTimeout as sleep } from 'node:timers/promises'
import { random } from '../../src/remote/channel.ts'
import { draftRow } from '../../src/lib/prompt-draft.ts'
import { remoteInput, canReadBack } from '../../src/lib/remote-input.ts'
import { liveBoundary, readBufferHistory } from '../../src/lib/terminal-scrollback.ts'

function screen(term) {
  const b = term.buffer.active
  const line = i => b.getLine(b.baseY + i)
  return {
    cols: term.cols, cursor: b.cursorY,
    rows: Array.from({ length: term.rows }, (_, i) => line(i)?.translateToString(true) ?? ''),
    plain: i => line(i) ? draftRow(line(i), b.getNullCell()).text : '',
    drawnCursor: i => {
      const row = line(i), cell = b.getNullCell()
      let found
      for (let x = 0; row && x < row.length; x++) {
        if (!row.getCell(x, cell)?.isInverse()) continue
        if (found !== undefined) return undefined
        found = x
      }
      return found
    },
  }
}

function inspect(p, body) {
  if (!p.ready || p.pending || p.ended || !p.term.modes.bracketedPasteMode) return
  const view = screen(p.term)
  const field = remoteInput(p.spec.agentId, view, body)
  if (field.input !== 'message' || !field.composer || field.menu || field.queue) return
  if (body === undefined ? !field.composer.empty : field.composer.empty) return
  return field
}

function describe(p) {
  const field = !p.busy && inspect(p)
  if (field) {
    if (p.context !== field.context) p.action = random()
    p.context = field.context
  } else {
    p.context = p.action = undefined
  }
  return {
    id: p.spec.terminalId, name: p.spec.name, agent: p.spec.agentId, history: false,
    generation: p.generation, action: p.action, status: 'unknown',
    phase: p.ended ? 'exited' : !p.ready ? 'starting' : undefined,
    input: field ? 'message' : 'wait',
  }
}

const promptKeys = new Set(['id', 'op', 'workspaceId', 'paneId', 'generation', 'action', 'text'])

export function createPanes(panes, write) {
  const entries = new Map()
  let closed = false
  for (const spec of panes) {
    const { terminalId, agentId, cols, rows } = spec
    if (!terminalId || entries.has(terminalId) || !['codex', 'claude-code'].includes(agentId) ||
      !Number.isInteger(cols) || cols < 12 || cols > 320 || !Number.isInteger(rows) || rows < 3 || rows > 120)
      throw Error('Invalid boot pane')
    reset(spec)
  }
  function reset(spec) {
    const old = entries.get(spec.terminalId)
    if (old) {
      old.ended = true
      old.term.dispose()
    }
    entries.set(spec.terminalId, { spec, generation: random(), pending: 0,
      term: new Terminal({ cols: spec.cols, rows: spec.rows, scrollback: 5000, allowProposedApi: true }) })
  }

  // Replay can precede ensure(). Bind once and never reuse a parser across spawns.
  function bind(id, spawn) {
    const p = entries.get(id)
    if (!p || !spawn || closed) return
    p.spawn ??= spawn
    if (p.spawn === spawn && !p.ended) return p
  }
  function onAttach(id, spawn, cols, rows) {
    if (closed) return
    const p = bind(id, spawn)
    // The desktop may already have resized a surviving PTY before
    // relinquishing it. Replay in its current geometry, not the boot layout.
    if (!p || p.pending || p.ready || !Number.isInteger(cols) || cols < 2 || cols > 1024 ||
        !Number.isInteger(rows) || rows < 1 || rows > 512) throw Error('Invalid attachment')
    p.term.resize(cols, rows)
  }
  function onData(id, spawn, bytes) {
    const p = bind(id, spawn)
    if (!p || !bytes.length) return
    p.action = p.context = undefined
    p.pending += bytes.length
    if (p.pending > 16 * 1024 * 1024) {
      p.ended = true
      return
    }
    p.term.write(bytes, () => { p.pending -= bytes.length })
  }
  function ready(id, spawn) {
    const p = bind(id, spawn)
    if (!p) throw Error('Boot pane exited or changed')
    p.ready = true
  }
  function onExit(id, spawn) {
    const p = bind(id, spawn)
    if (p) p.ended = true
  }
  function unavailable(id) {
    const p = entries.get(id)
    if (p) p.ended = true
  }
  function inventory() {
    const groups = new Map()
    for (const p of entries.values()) {
      const { workspaceId: id, workspaceName: name } = p.spec
      if (!groups.has(id)) groups.set(id, { id, name, saved: false, panes: [] })
      groups.get(id).panes.push(describe(p))
    }
    return { workspaces: [...groups.values()], note: 'Before sign-in · Live output and short messages only.' }
  }
  function target(q) {
    const p = entries.get(q.paneId)
    if (p && p.spec.workspaceId === q.workspaceId && q.generation === p.generation) return p
  }
  function live(p) {
    const text = screen(p.term).rows.join('\n')
    return { generation: p.generation, output: text.slice(-60000),
      olderOutput: text.length <= 60000 ? liveBoundary(p.term) : undefined }
  }
  function watch(q, active) {
    if (closed || !active()) return []
    const frames = [{ id: 'inventory', event: 'workspace.changed', ...inventory() }]
    const p = target(q)
    if (p && q.text === 'live') frames.push({
      id: 'content', target: q.workspaceId + '/' + q.paneId, ...live(p),
    })
    return frames
  }
  async function execute(q, active) {
    const id = q.id
    const denied = { id, error: 'Unavailable before sign-in. Check Live output.' }
    if (closed || !active()) return denied
    if (q.op === 'workspace.list') return { id, ...inventory() }
    const p = target(q)
    if (!p) return denied
    if (q.op === 'pane.read') {
      if (q.offset === undefined) return { id, ...live(p) }
      const page = readBufferHistory(p.term, q.offset)
      return page ? { id, generation: p.generation, ...page } : denied
    }
    if (q.op !== 'prompt.send' || p.busy || !q.action || q.action !== p.action ||
        Object.keys(q).some(k => !promptKeys.has(k))) return denied
    const body = q.text
    const field = inspect(p)
    if (!field || field.context !== p.context || typeof body !== 'string' || !body ||
        /^\s*[!/#]/.test(body) || /[\p{C}\p{Zl}\p{Zp}]/u.test(body) ||
        body.length > field.cols - 10 || !canReadBack(field, body))
      return { id, error: 'Not sent. Use a short single-line message at an empty CLI prompt.' }
    p.busy = true
    p.action = p.context = undefined
    const uncertain = { id, error: 'Check Live output before retrying. The CLI may contain a draft or have received the message.' }
    try {
      await write(q.paneId, p.spawn, '\x1b[200~' + body + '\x1b[201~')
      const deadline = performance.now() + 2500
      while (performance.now() < deadline) {
        await sleep(50)
        if (!active() || closed || p.ended) return uncertain
        if (p.pending) continue
        const current = inspect(p, body)
        if (!current) {
          if (inspect(p)?.context !== field.context) return uncertain
          continue
        }
        if (current.context !== field.context) return uncertain
        await write(q.paneId, p.spawn, '\r')
        return { id }
      }
      return uncertain
    } catch {
      return uncertain
    } finally {
      p.busy = false
    }
  }
  function close() {
    closed = true
    for (const p of entries.values()) p.term.dispose()
    entries.clear()
  }
  const isLive = id => entries.get(id)?.ready && !entries.get(id)?.ended
  return { onAttach, onData, onExit, unavailable, ready, watch, execute, close, reset, live: isLive }
}
