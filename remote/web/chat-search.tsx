import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ArrowLeft, ChevronDown, ChevronUp, List, Search, X } from 'lucide-react'
import type { useHistory } from './thread'
import { agentName } from './agent'
import { preserveReadingPosition } from './text-layout'
import './chat-search.css'

type Author = 'all' | 'assistant' | 'user'
type Hit = { id: string; key: string; role: Author; at?: string; text: string; start: number; end: number }

// Search rendered text so Markdown emphasis and inline code do not split words.
function body(row: HTMLElement) {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  const nodes: { node: Text; start: number }[] = []
  let text = ''
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (node.parentElement?.closest('small,button,svg,[aria-hidden=true]')) continue
    nodes.push({ node, start: text.length })
    text += node.data
  }
  return { text, nodes }
}

function locate(hit: Hit, row: HTMLElement) {
  const {nodes} = body(row)
  nodes.reverse()
  const first = nodes.find(n=>n.start<=hit.start)
  const last = nodes.find(n=>n.start<hit.end)
  if(!first || !last || last.node.length < hit.end-last.start) return
  const range = new Range()
  range.setStart(first.node,hit.start-first.start)
  range.setEnd(last.node,hit.end-last.start)
  return range
}

function excerpt(hit: Hit) {
  return <>{hit.start > 48 && '…'}{hit.text.slice(Math.max(0, hit.start-48),hit.start)}
    <mark>{hit.text.slice(hit.start,hit.end)}</mark>{hit.text.slice(hit.end,hit.end+72)}{hit.text.length > hit.end+72 && '…'}</>
}

export function ChatSearch({ history, thread, agent }: {
  history: ReturnType<typeof useHistory>; thread: RefObject<HTMLDivElement | null>; agent: string
}) {
  const [query, type] = useState('')
  const [all, list] = useState(false)
  const [filter, select] = useState<Author>('all')
  const [selected, choose] = useState<string>()
  const [limit, show] = useState(60)
  const [counts, count] = useState({user:0,assistant:0})
  const limited = (filter==='all' ? counts.user+counts.assistant : counts[filter])>5000
  const [matches, update] = useState<Hit[]>([])
  const [budget, extend] = useState(24)
  const visited = useRef(new Set<string>())
  const input = useRef<HTMLInputElement>(null)
  const listButton = useRef<HTMLButtonElement>(null)
  const needle = query.trim()
  const { sections, dispatch, pending, error, stale } = history
  const older = sections.find(s=>s.older)?.older
  const blocked = older && (visited.current.has(older) || visited.current.size >= budget)
  const lastJump = useRef<string | undefined>(undefined)
  const index = Math.max(0,matches.findIndex(h=>h.id===selected))
  const active = matches[index]
  const move = (delta:number) => {
    if (matches.length) choose(matches[(index+delta+matches.length)%matches.length].id)
  }
  function back() {
    if (!all) return history.search(false)
    if (document.activeElement?.closest('.find-results')) listButton.current?.focus({ preventScroll: true })
    list(false)
  }
  useLayoutEffect(() => {
    const panel = input.current?.closest('.chat-panel')
    input.current?.focus({ preventScroll: true })
    // The header becomes visible only after the search bar unmounts.
    return () => queueMicrotask(() => {
      if (panel?.isConnected && document.activeElement === document.body) {
        panel.querySelector<HTMLElement>('.agent-bar [aria-label="Search in chat"], .session-more')
          ?.focus({ preventScroll: true })
      }
    })
  }, [])
  useEffect(()=>{
    if (!needle || !older || blocked || pending || error || stale || limited) return
    const delay = window.setTimeout(()=>{
      visited.current.add(older)
      dispatch({type:'earlier',before:older})
    },history.child ? 1350 : 240)
    return ()=>clearTimeout(delay)
  },[needle,older,blocked,pending,error,stale,dispatch,history.child,limited])

  useLayoutEffect(()=>{
    if(!all)return
    const panel=thread.current?.closest('.chat-panel')
    if(!panel)return
    const covered=[...panel.children].filter((el):el is HTMLElement=>el instanceof HTMLElement &&
      !el.inert && !el.matches('.chat-search, dialog'))
    for(const node of covered)node.inert=true
    return ()=>{for(const node of covered)node.inert=false}
  },[all,thread])
  useLayoutEffect(()=>{
    const root = thread.current
    if (!root || !needle) {update([]);count({user:0,assistant:0});return}
    const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu')
    const messages = new Map(sections.flatMap(s=>s.messages.map(m=>[m.key,m] as const)))
    const found:Hit[]=[]
    const highlights = typeof Highlight === 'function' && CSS.highlights ? new Highlight() : undefined
    const rows = [...root.querySelectorAll<HTMLElement>(':scope > .thread-content > [data-message]')].reverse()
    const totals={user:0,assistant:0}
    for (const row of rows) {
      const key = row.dataset.message!
      const m = messages.get(key)
      if(!m || m.role==='tool') continue
      const {text,nodes} = body(row)
      const group:Hit[]=[]
      let n=0
      for(const match of text.matchAll(pattern)){
        totals[m.role]++
        if (found.length + group.length >= 5000 || (filter!=='all' && filter!==m.role)) continue
        const start = match.index
        const end = start+match[0].length
        const id = JSON.stringify([key,start])
        group.push({id,key,role:m.role,at:m.at,text,start,end})
        if(!highlights || highlights.size>=300) continue
        while(n+1<nodes.length && nodes[n+1].start<=start)n++
        const range = new Range()
        range.setStart(nodes[n].node,start-nodes[n].start)
        while(n+1<nodes.length && nodes[n+1].start<end)n++
        range.setEnd(nodes[n].node,end-nodes[n].start)
        highlights.add(range)
      }
      found.push(...group.reverse())
    }
    if(highlights) CSS.highlights.set('chat-hits',highlights)
    update(found)
    count(totals)
    return ()=>{
      CSS.highlights?.delete('chat-hits')
    }
  },[sections,needle,thread,filter])
  useLayoutEffect(()=>{
    const root=thread.current
    if(!root || !active || all) {lastJump.current=undefined;return}
    if(!selected)choose(active.id)
    const row=root.querySelector<HTMLElement>('[data-message="'+CSS.escape(active.key)+'"]')
    if(!row)return
    const range=locate(active,row)
    if(!range)return
    if(typeof Highlight==='function' && CSS.highlights) {
      const current=new Highlight(range)
      current.priority=2
      CSS.highlights.set('chat-current',current)
    } else row?.classList.add('search-current')
    const revealColumn = () => {
      const scroller=range.startContainer.parentElement?.closest<HTMLElement>('pre,.table-scroll')
      if (!scroller) return
      const rect=range.getBoundingClientRect()
      const area=scroller.getBoundingClientRect()
      if(rect.left<area.left || rect.right>area.right) scroller.scrollLeft+=rect.left-area.left-16
    }
    revealColumn()
    if(lastJump.current!==active.id) {
      root.scrollTop+=range.getBoundingClientRect().top-root.getBoundingClientRect().top-root.clientHeight*.42
      lastJump.current=active.id
    }
    // A hit can be many lines into its message. Keep the highlighted text
    // in view when changing size, unless the reader already scrolled past.
    const stop = preserveReadingPosition(() => {
      const rect = range.getBoundingClientRect()
      const bounds = root.getBoundingClientRect()
      if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) return
      const offset = rect.top - bounds.top
      return () => {
        revealColumn()
        const after = range.getBoundingClientRect()
        const height = Math.max(0, root.clientHeight - after.height)
        root.scrollTop += after.top - root.getBoundingClientRect().top - Math.min(Math.max(0, offset), height)
      }
    })
    return ()=>{
      stop()
      CSS.highlights?.delete('chat-current')
      row?.classList.remove('search-current')
    }
  },[active,all,thread])
  const scanning = needle && !limited && (pending || older && !blocked && !error && !stale)
  return <section className="chat-search" aria-label="Search in chat" onKeyDown={e=>{
    if(e.key==='Escape'){e.preventDefault();back()}
  }}>
    <div className="find-line">
      <label><Search size={18}/><input ref={input} aria-label="Search messages" placeholder="Search in chat"
        value={query} maxLength={256} autoComplete="off" autoCapitalize="off" spellCheck={false}
        onChange={e=>{type(e.target.value);choose(undefined);select('all');show(60)}}
        onKeyDown={e=>{if(e.key==='Enter' && !e.nativeEvent.isComposing){e.preventDefault();move(e.shiftKey?1:-1);list(false)}}}/>
        {query && <button aria-label="Clear search" onClick={()=>{type('');choose(undefined);select('all');input.current?.focus()}}><X size={18}/></button>}
      </label>
      <button className="find-cancel" data-search-back={!all?'':undefined} onClick={()=>history.search(false)}>Cancel</button>
    </div>
    <div className="find-line">
      <button ref={listButton} data-search-back={all?'':undefined} onClick={()=>list(!all)}>{all?<><ArrowLeft size={18}/>Back to chat</>:<><List size={18}/>All results</>}</button>
      <span role="status">{!needle?'':matches.length ? (all ? matches.length+(matches.length===1?' match':' matches') : (index+1)+' of '+matches.length) : scanning?'Searching…':'No matches'}</span>
      {!all && <><button disabled={!active} aria-label="Older match" onClick={()=>move(1)}><ChevronUp/></button>
      <button disabled={!active} aria-label="Newer match" onClick={()=>move(-1)}><ChevronDown/></button></>}
    </div>
    {limited && <div className="find-status">First 5,000 matches shown. Refine your search.</div>}
    {needle && <div className="find-status">
      {error || stale ? 'Search incomplete' : blocked && !pending ? 'More history available' : scanning?'Searching earlier messages…':sections.some(s=>s.truncated)?'Some messages unavailable':''}
      {!!older && !pending && !stale && (blocked || error) && <button onClick={()=>{
        visited.current.clear()
        extend(b=>b+1)
        dispatch({type:'earlier',before:older})
      }}>{error?'Retry':'Continue search'}</button>}
    </div>}
    {all && <div className="find-results">
      <div className="find-filters">{(['all','user','assistant'] as const).map(author=>
        <button key={author} aria-pressed={filter===author} onClick={()=>{select(author);choose(undefined);show(60)}}>
          {author==='all'?'All':author==='user'?'You':'Agent'} {author==='all'?counts.user+counts.assistant:counts[author]}
        </button>)}</div>
      <div className="find-matches" onFocus={e=>{
        // Firefox leaves a partially visible match clipped when tabbing back.
        if(e.target.matches(':focus-visible')) e.target.scrollIntoView({block:'nearest'})
      }}>
        {matches.slice(0,limit).map(hit=><button key={hit.id} className="find-hit" aria-current={hit.id===active?.id}
          onClick={()=>{choose(hit.id);back();input.current?.blur()}}>
          <strong>{hit.role==='user'?'You':agentName(agent)} <time>{hit.at}</time></strong>
          {excerpt(hit)}
        </button>)}
        {matches.length>limit && <button onClick={()=>show(n=>n+60)}>Show more results</button>}
      </div>
    </div>}
  </section>
}
