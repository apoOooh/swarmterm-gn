import { useLayoutEffect, useRef, useState } from 'react'
import type { Client } from './client'
import type { TaskControlResponse, TaskItem, TaskScope } from '../../src/remote/task-control-protocol'
import { control, duration, title, usage, validTitle } from './task-data'

type Props = { client: Client; id: string; scope?: TaskScope }
type Tail = NonNullable<TaskControlResponse['tail']>

function Output({ client, id, scope }: Props) {
  const box = useRef<HTMLPreElement>(null)
  const following = useRef(true)
  const [unread, count] = useState(0)
  const [wrap, toggle] = useState(true)
  const [query, search] = useState('')
  const [data, update] = useState<Tail>()
  const [message, report] = useState('')
  const [attempt, retry] = useState(0)
  const earlier = useRef(false)
  const prepend = useRef(0)
  useLayoutEffect(() => {
    let stop = false
    let timer: number
    let last: Tail | undefined
    async function read() {
      const older = earlier.current && last?.older
      earlier.current = false
      if (last?.ended && !older) {
        timer = window.setTimeout(read, 1000)
        return
      }
      const { tail, message } = await control(client, { kind: 'tail', id, scope, cursor: older || last?.cursor })
      if (stop) return
      if (!tail) {
        update(undefined)
        report(message || 'Output unavailable')
        return
      }
      const previous = last?.generation === tail.generation ? last : undefined
      const seen = new Set(previous?.chunks.map(c => c.sequence))
      const add = tail.chunks.filter(c => !seen.has(c.sequence))
      const chunks = [...(previous?.chunks ?? []), ...add].sort((a,b) => a.sequence - b.sequence)
      let size = 0
      let gap = previous?.gap || tail.gap || (!!last && !previous)
      for (let i = chunks.length - 1; i >= 0; i--) {
        size += chunks[i].text.length
        if (size > 512 * 1024 || chunks.length - i > 2048) {
          chunks.splice(0, i + 1)
          gap = true
          break
        }
      }
      if (older && previous) prepend.current = box.current?.scrollHeight ?? 0
      else if (!following.current) count(n => n + add.length)
      last = { ...tail, chunks, gap, ended: older && previous ? previous.ended : tail.ended, older: older || !previous ? tail.older : previous.older,
        cursor: older && previous ? previous.cursor : tail.cursor }
      update(last)
      timer = window.setTimeout(read, add.length && !tail.ended ? 500 : 1000)
    }
    void read()
    return () => { stop = true; clearTimeout(timer) }
  }, [client, id, scope, attempt])
  useLayoutEffect(() => {
    const node = box.current!
    if (prepend.current) node.scrollTop += node.scrollHeight - prepend.current
    else if (following.current) node.scrollTop = node.scrollHeight
    prepend.current = 0
  }, [data, wrap, query])
  const matches = data?.chunks.filter(c => c.text.toLowerCase().includes(query.toLowerCase()))
  return <>
    <h3>Output <small>{data?.ended ? 'Ended' : data ? 'Live' : message ? 'Unavailable' : 'Connecting…'}</small></h3>
    {!data && message && <button onClick={() => { report(''); retry(n => n + 1) }}>Retry output</button>}
    <div className="tc-tools">
      <input type="search" aria-label="Find in output" placeholder="Find in output" value={query} onChange={e => search(e.target.value)} />
      <button aria-pressed={wrap} onClick={() => toggle(!wrap)}>Wrap</button>
      <button onClick={async () => {
        const selection = window.getSelection()
        if (selection && !selection.isCollapsed && box.current?.contains(selection.anchorNode) && box.current.contains(selection.focusNode)) {
          try { await navigator.clipboard.writeText(selection.toString()); report('Selection copied') }
          catch { report('Clipboard unavailable') }
        } else report('Select some output first.')
      }}>Copy selection</button>
    </div>
    {message && <small role="status">{message}</small>}
    {data?.gap && <p>Some output was trimmed or lost.</p>}
    {data?.older && <button onClick={() => { following.current = false; earlier.current = true }}>Earlier output</button>}
    <pre ref={box} tabIndex={0} style={{ whiteSpace: wrap ? 'pre-wrap' : 'pre' }} onScroll={e => {
      const node = e.currentTarget
      following.current = node.scrollTop + node.clientHeight >= node.scrollHeight - 4
      if (following.current) count(0)
    }}>{matches?.length ? matches.map(c => <span key={c.sequence} className={c.stderr ? 'tc-warning' : ''}>
      {c.stderr && '[stderr] '}{c.text}</span>) : query ? 'No matches' : data?.ended || message ? 'No output' : 'Waiting for first output'}</pre>
    <button onClick={() => { following.current = true; count(0); box.current!.scrollTop = box.current!.scrollHeight }}>
      {unread ? 'Jump to latest · ' + unread : 'Latest output'}</button>
    <small>Observed stream order. Automatic masking may miss sensitive data.</small>
  </>
}

export function TaskDetail({ client, id, scope, manage, actions, alias, rename }: Props & {
  alias?: string; rename: (name: string) => void
  manage: () => void; actions: (row: TaskItem) => void
}) {
  const [draft, enter] = useState<string>()
  const [detail, show] = useState<TaskControlResponse['detail']>()
  const [command, reveal] = useState<string>()
  const [message, report] = useState('')
  const allowed = useRef(false)
  const [detailAttempt, retryDetail] = useState(0)
  useLayoutEffect(() => {
    let stop = false
    let timer: number
    async function read() {
      const result = await control(client, { kind: 'detail', id, scope })
      if (stop) return
      const next = result.detail?.row.id === id ? result.detail : undefined
      allowed.current = !!next?.reveal && !next.outcome
      if (!allowed.current) reveal(undefined)
      show(next)
      if (!next) report(result.message || 'Task unavailable or history expired.')
      else timer = window.setTimeout(read, 1000)
    }
    void read()
    return () => { stop = true; allowed.current = false; clearTimeout(timer) }
  }, [client, id, scope, detailAttempt])
  if (!detail) return <p role="status">{message || 'Reading task…'}
    {message && <button onClick={() => { report(''); retryDetail(n => n + 1) }}>Retry details</button>}</p>
  const { row, outcome, exitCode, masked, output } = detail
  return <>
    <div role="status">{outcome ?? row.state}{exitCode != null && ' · Exit ' + exitCode} · {duration(row.elapsedMs)}</div>
    <h3>{alias || title(row)} <small>#{row.ticket}</small></h3>
    {!outcome && !scope && (draft == null
      ? <button onClick={() => enter(alias ?? '')}>Rename here</button>
      : <article>
        <input aria-label="Local task name" placeholder={title(row)} value={draft} onChange={e => enter(e.target.value)} />
        <small>Only in this view until closed. Clear to restore the original name.</small>
        {!!draft && !validTitle(draft.trim()) && <p>Use up to 80 characters without control codes.</p>}
        <button disabled={!!draft && !validTitle(draft.trim())} onClick={() => { rename(draft.trim()); enter(undefined) }}>Save name</button>
        <button onClick={() => enter(undefined)}>Cancel</button>
      </article>)}
    <p>{[row.origin,usage(row)].filter(Boolean).join(' · ')}</p>
    {row.reason && !outcome && <p>{row.reason}</p>}
    {!outcome && (scope ? <button onClick={manage}>Manage in All sessions</button> :
      !!row.actions?.length && <button onClick={() => actions(row)}>Task actions</button>)}
    <article>
      <h3>Command</h3>
      <code>{command ?? masked ?? 'Command sharing unavailable'}</code>
      {detail.reveal && !outcome && (command ? <>
        <button onClick={() => reveal(undefined)}>Hide command</button>
        <button onClick={async () => {
          try { await navigator.clipboard.writeText(command); report('Command copied') }
          catch { report('Clipboard unavailable') }
        }}>Copy command</button>
      </> : <button onClick={async () => {
        const result = await control(client, { kind: 'command', id, scope })
        if (allowed.current) { reveal(result.command); report(result.command ? '' : result.message || 'Command unavailable') }
      }}>Show command</button>)}
      <small role="status">{message}</small>
    </article>
    {output === 'live' || output === 'finished' ? <Output {...{ client, id, scope }} /> : <p>Output · {output}</p>}
  </>
}
