import { SettingsButton } from './settings'
import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useDialog } from './dialog'
import { useUnsaved } from './unsaved'
import { Maximize2, ArrowLeft, Cpu, Ellipsis, LockKeyhole, Pause, Play, Settings2, ShieldCheck } from 'lucide-react'
import type { Client } from './client'
import type { TaskChange, TaskControlResponse, TaskItem, TaskScope } from '../../src/remote/task-control-protocol'
import { control, bytes, duration, title, validTitle } from './task-data'

type Props = { client: Client; id: string; scope?: TaskScope }
type Tail = NonNullable<TaskControlResponse['tail']>

function ExpandedOutput({ trigger, content, close }: {
  trigger: HTMLButtonElement; content: HTMLDivElement; close: () => void
}) {
  const ref = useDialog(trigger,'button')
  const host = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const original = content.parentElement!
    host.current!.append(content)
    return () => { original.append(content) }
  }, [content])
  return <dialog ref={ref} className="remote-dialog tc td-full" aria-label="Task output"
    onCancel={e=>{e.preventDefault();e.stopPropagation();close()}}>
    <button className="td-return" onClick={close}><ArrowLeft size={20}/>Back to task</button>
    <div ref={host} className="tc-detail" />
  </dialog>
}

function Output({ client, id, scope }: Props) {
  const box = useRef<HTMLPreElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const inline = useRef<HTMLDivElement>(null)
  const [full, expand] = useState(false)
  const [content] = useState(() => document.createElement('div'))
  useLayoutEffect(() => {
    inline.current!.append(content)
    return () => content.remove()
  },[content])
  useLayoutEffect(() => {
    const node=box.current
    if(node && following.current) node.scrollTop=node.scrollHeight
  },[full])
  const following = useRef(true)
  const [paused, pause] = useState(false)
  const pausedRef = useRef(false)
  const [atEnd, setEnd] = useState(true)
  function follow(value:boolean) {
    pausedRef.current=!value
    pause(!value)
    following.current=value
    if(value){
      count(0)
      setEnd(true)
      box.current!.scrollTop=box.current!.scrollHeight
    }
  }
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
        if (size > 1024 * 1024 || chunks.length - i > 2048) {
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
    <div ref={inline} />
    {full && <ExpandedOutput content={content} trigger={trigger.current!} close={()=>expand(false)}/>}
    {createPortal(<>
    <h3 className="td-line">Output <small className="td-state">{data?.ended ? 'Ended' : data ? 'Live' : message ? 'Unavailable' : 'Connecting…'}</small>
      <button ref={trigger} hidden={full} aria-label="Expand output" onClick={()=>expand(true)}><Maximize2 size={20}/></button>
    </h3>
    {!data && message && <button onClick={() => { report(''); retry(n => n + 1) }}>Retry output</button>}
    {data?.gap && <p>Some output was trimmed or lost.</p>}
    {data?.older && <button onClick={() => { following.current = false; earlier.current = true }}>Earlier output</button>}
    <pre ref={box} tabIndex={0} aria-label="Task log"
      onClick={()=>{if(!full && !window.getSelection()?.toString()) expand(true)}}
      onKeyDown={e=>{if(!full && e.key==='Enter'){e.preventDefault();expand(true)}}} style={{ whiteSpace: wrap ? 'pre-wrap' : 'pre' }} onScroll={e => {
      const node = e.currentTarget
      const end = node.scrollTop + node.clientHeight >= node.scrollHeight - 4
      setEnd(end)
      following.current = !pausedRef.current && end
      if (following.current) count(0)
    }}>{matches?.length ? matches.map(c => <span key={c.sequence} className={c.stderr ? 'tc-warning' : ''}>
      {c.stderr && '[stderr] '}{c.text}</span>) : query ? 'No matches' : data?.ended || message ? 'No output' : 'Waiting for first output'}</pre>
    <div className="td-line td-follow">
      {!paused && atEnd && !unread ? <span>{data?.ended ? 'End of output' : 'Following latest'}</span> :
        <button onClick={() => follow(true)}>Jump to latest{unread ? ' · '+unread : ''}</button>}
      {!data?.ended && <button aria-label={paused ? 'Resume following' : 'Pause following'} onClick={() => follow(paused)}>
        {paused ? <Play size={18}/> : <Pause size={18}/>}</button>}
    </div>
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
    <small>Observed stream order. Automatic masking may miss sensitive data.</small>
    </>,content)}
  </>
}

export function TaskDetail({ client, id, scope, manage, actions, alias, rename }: Props & {
  alias?: string; rename: (name: string) => void
  manage: () => void; actions: (row: TaskItem, trigger: HTMLButtonElement, change?: TaskChange) => void
}) {
  const [draft, enter] = useState<string>()
  useUnsaved(!!draft)
  const [detail, show] = useState<TaskControlResponse['detail']>()
  const [manual, reveal] = useState<string>()
  const [hidden, hide] = useState(false)
  const command = hidden ? undefined : detail?.command ?? manual
  const [message, report] = useState('')
  const permissions=useRef<HTMLDetailsElement>(null)
  function explain(){
    if(!permissions.current)return
    permissions.current.open=true
    permissions.current.scrollIntoView({block:'nearest'})
    permissions.current.querySelector('summary')?.focus({preventScroll:true})
  }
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
  const { row, outcome, exitCode, output, access } = detail
  const canAdjust = !scope && row.actions?.includes('cores')
  const mode = row.mode === 'manual' ? 'Manual' : row.mode === 'auto' ? 'Automatic' : row.mode === 'fixed' ? 'Fixed' : 'Legacy'
  const note = row.mode === 'fixed' ? 'This task requires a fixed core grant.' :
    row.mode === 'legacy' ? 'This runner supports monitoring only.' :
    access?.schedule === false ? 'Scheduling is off for this phone.' : 'The runner cannot change this grant right now.'
  const unavailable = access?.schedule===false ? 'Enable scheduling on the PC.' : 'Unavailable for this task.'
  const stopReason = access?.stop===false ? 'Enable stopping tasks on the PC.' : 'Unavailable for this task.'
  const restrictions:TaskItem['restrictions'] = row.state==='running'
    ? { cores:note, abort:stopReason, requeue:'Requires a restartable task, scheduling and stop access.' }
    : { cores:note, start:unavailable, move:unavailable, [row.urgent?'normal':'urgent']:unavailable, cancel:stopReason }
  const outputHint:Record<string,string> = {
    disabled:'Capture was disabled when this task started. Earlier output cannot be recovered.',
    interactive:'Output goes directly to an interactive terminal. Open Live output in its chat.',
    unavailable:'No output buffer is available for this task.',
    waiting:row.state==='waiting' ? 'Output starts when the task runs.' : 'No output received yet. The program may be silent, buffering, or writing to a separate file.',
  }
  return <>
    <div className="td-line">
      <span className="td-state" role="status">{outcome ?? (row.state==='running'?'Running':'Queued')}{exitCode != null && ' · Exit ' + exitCode} · {duration(row.elapsedMs)}</span>
      {!outcome && <button aria-label="Task actions" onClick={e => scope ? manage() : actions({...row,restrictions},e.currentTarget)}>
        <Ellipsis size={22}/></button>}
    </div>
    {row.endedAt && <article>
      <strong>Finished {new Date(row.endedAt).toLocaleString()}</strong>
      <div>Runtime {(row.elapsedMs/1000).toFixed(2)} s · Queued {((row.waitMs ?? 0)/1000).toFixed(2)} s</div>
      <div>Total CPU {row.cpuMs == null ? 'unavailable' : (row.cpuMs/1000).toFixed(3)+' s'}</div>
      <div>Peak RAM {row.peakBytes == null ? 'unavailable' : bytes(row.peakBytes)}</div>
    </article>}
    <h3 className="td-title"><bdi>{alias || title(row)}</bdi> <small>#{row.ticket}</small></h3>
    <div className="td-line td-meta">
      <small>{[row.origin, alias||row.title ? (row.kind==='test'?'Test':'Build') : access?.titles===false ? 'Task titles are private' : 'No title supplied', row.privateBytes!=null && (row.privateAgeMs??Infinity)<10000 && bytes(row.privateBytes)+' private',row.urgent&&'Urgent'].filter(Boolean).join(' · ')}</small>
    {!outcome && !scope && (draft == null
      ? <button onClick={() => enter(alias ?? '')}>Rename here</button>
      : <article className="td-rename">
        <input aria-label="Local task name" placeholder={title(row)} value={draft} onChange={e => enter(e.target.value)} />
        <small>Only in this view until closed. Clear to restore the original name.</small>
        {!!draft && !validTitle(draft.trim()) && <p>Use up to 80 characters without control codes.</p>}
        <button disabled={!!draft && !validTitle(draft.trim())} onClick={() => { rename(draft.trim()); enter(undefined) }}>Save name</button>
        <button onClick={() => enter(undefined)}>Cancel</button>
      </article>)}
    </div>
    {row.reason && !outcome && <p className="tc-warning">{row.reason}</p>}
    {scope && !outcome && <button onClick={manage}>Manage in All sessions</button>}
    <article className="td-resources">
      <div className="td-line">
        <strong><Cpu size={18}/>{row.state==='waiting'?'Queued':row.cores!=null?row.cores+' cores':row.cpus+' logical CPUs'}{row.mode && ' · '+mode}</strong>
        {!outcome && !scope && <button onClick={e => canAdjust ? actions(row,e.currentTarget,{action:'cores',cores:row.target??null}) : explain()}>
          {canAdjust ? <Settings2 size={16}/> : <LockKeyhole size={15}/>} Adjust cores</button>}
      </div>
      <small>{[row.target!=null && row.target!==row.cores && 'Target '+row.target,!!row.threads && row.threads+' threads',
        row.minimum!=null && row.maximum!=null && row.maximum>=row.minimum && row.mode!=='fixed' && row.minimum+'–'+row.maximum+' cores',
        !!row.runLimitMinutes && row.runLimitMinutes+' min limit'].filter(Boolean).join(' · ')}</small>
      {!scope && !outcome && !canAdjust && <small>{note}</small>}
      <div className="td-line td-command"><strong>Command</strong>
        {detail.command && hidden && <button onClick={() => hide(false)}>Show command</button>}
        {!detail.command && !outcome && detail.reveal && !command && <button onClick={async () => {
          const result = await control(client, { kind: 'command', id, scope })
          if (allowed.current) { reveal(result.command); report(result.command ? '' : result.message || 'Command unavailable') }
        }}>Show command</button>}
        {command && <>
        <button onClick={() => { hide(!!detail.command); reveal(undefined) }}>Hide command</button>
        <button onClick={async () => {
          try { await navigator.clipboard.writeText(command); report('Command copied') }
          catch { report('Clipboard unavailable') }
        }}>Copy command</button>
        </>}
      </div>
      {command && <code>{command}</code>}
      <small className="td-hint"><ShieldCheck size={16}/>{detail.command || command ? 'Commands are shown verbatim and may contain secrets.' : outcome ? 'No retained command.' : detail.reveal
        ? 'No recorded command yet. Older runners may require manual sharing.'
        : 'Command sharing is off for this phone.'}</small>
      <small role="status">{message}</small>
    </article>
    {(output==='live'||output==='finished') ? <Output {...{ client,id,scope }}/> :
      <><h3 className="td-line">Output <small>{output==='waiting'?'Waiting':outputHint[output]?'Unavailable':'Private'}</small></h3>
        <article className="td-empty">{outputHint[output] || 'Live output is not shared with this phone.'}
          {!outputHint[output] && <button onClick={explain}>View task permissions</button>}
        </article></>}
    <details ref={permissions} className="td-access">
      <summary>Task permissions · Read only</summary>
      <p>To change access, open SwarmTerm on the PC and go to Settings → Remote control → Tasks on the paired device.</p>
      {access && Object.entries({titles:'Show task titles',origins:'Link tasks to chats and agents',logs:'Stream captured output',commands:'Reveal shared commands',schedule:'Reorder, start and resize tasks',stop:'Cancel, abort and restart eligible tasks'}).map(([key,label])=>
        <div className="td-line" key={key}>{label}<b>{access[key as keyof typeof access]?'On':'Off'}</b></div>)}
      <SettingsButton />
      <p>Only the PC can grant access. Tasks launched before the update may lack a command or output buffer.</p>
      {!outcome && <p>Stop and requeue requires an explicitly restartable task.</p>}
    </details>
  </>
}
