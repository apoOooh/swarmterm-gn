import { ChatSearch } from './chat-search'
import { Component, createRef, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import type { Response, ThreadRead } from '../../src/remote/protocol'
import { history, initialHistory } from './history'
import type { Receipts } from './receipts'
import { Messages } from './messages'
import { anonymousResult, timeline, toggleRun } from './activity'
import type { ToggleTools } from './activity-rows'
import { ToolDetails, useToolDetails } from './tool-details'
import { preserveReadingPosition } from './text-layout'

type RowLocation = { key: string; item: boolean }

// Paging never takes the action lock: the user can still steer, interrupt
// or leave a pane while an older read is crossing the network.
export function useHistory(request: (read: ThreadRead) => Promise<Response>, child = false) {
  const [searching, search] = useState(false)
  const [state, dispatch] = useReducer(history, initialHistory)
  // Keep only a key and offset across an offline unmount. Holding a DOM
  // reference here would also retain the entire old rendered transcript.
  const position = useRef<RowLocation & { top: number; width: number } | null>(null)
  const [choices, setChoices] = useState(() => new Map<string, boolean>())
  const rows = useMemo(() => timeline(state.sections, choices), [state.sections, choices])
  const { clear: closeTools, ...tools } = useToolDetails(request, state.sections)
  function snapshot() {
    return { previous: state, anchor: position.current, choices }
  }
  function restore(saved: ReturnType<typeof snapshot>) {
    position.current = saved.anchor
    setChoices(saved.choices)
    dispatch({ type: 'restore', previous: saved.previous })
  }
  function clear() {
    search(false)
    closeTools()
    position.current = null
    setChoices(new Map())
    dispatch({ type: 'reset' })
  }
  const { pending, stale } = state
  const [delayed, warn] = useState(false)
  useEffect(() => {
    if (!pending) return
    // One effect per read, even when inventory or the watch changes the
    // request closure. The reducer drops replies from superseded views.
    void request({ op: 'thread.get', before: pending.before })
      .then((response) => dispatch({ type: 'reply', read: pending, response }))
  }, [pending])
  useEffect(() => {
    warn(false)
    if (!stale) return
    // The PC checks for changes every three seconds. Let a transient file
    // read recover, including a retry that sends the same good page again.
    const timer = window.setTimeout(() => warn(true), 6500)
    return () => clearTimeout(timer)
  }, [stale])
  return { ...state, child, searching, search, dispatch, clear, snapshot, restore, position, rows, setChoices, tools, delayed: stale && delayed }
}

type Props = {
  working?: boolean
  receipts?: Receipts
  agent: string
  history: ReturnType<typeof useHistory>
  children?: ReactNode
}
type Anchor = { node: Element; top: number; height?: number }
type Snapshot = { visible: Anchor | null; focused: Element | null }

// Measure at commit time, after any scrolling during the read but before
// React changes the DOM. A scrollHeight delta would also count live appends.
function firstVisible(nodes: HTMLCollection, top: number) {
  let start = 0, end = nodes.length
  while (start < end) {
    const mid = (start + end) >>> 1
    if (nodes[mid].getBoundingClientRect().bottom <= top) start = mid + 1
    else end = mid
  }
  return start
}

function anchor(el: HTMLElement): Anchor | null {
  const top = el.getBoundingClientRect().top
  const nodes = el.querySelector('.thread-content')!.children
  for (let i = firstVisible(nodes, top); i < nodes.length; i++) {
    let node = nodes[i]
    if (!node.hasAttribute('data-message')) continue
    // When reading inside an expanded run, a prepend can add rows inside
    // that same disclosure. Pin the visible item, not the offscreen title.
    if (node instanceof HTMLDetailsElement && node.open) {
      const list = node.querySelector('ol')
      if (list && list.getBoundingClientRect().top <= top) {
        const entry = list.children[firstVisible(list.children, top)]
        // The viewport can start in the padding below the final item.
        // In that case the next message is the first readable content.
        if (!entry) continue
        node = entry
      }
    }
    const rect = node.getBoundingClientRect()
    return { node, top: rect.top - top, height: rect.height }
  }
  return null
}

function locationOf(node: Element): RowLocation {
  const item = node.hasAttribute('data-tool')
  return { item, key: node.getAttribute(item ? 'data-tool' : 'data-message')! }
}

// getSnapshotBeforeUpdate is the React hook into the pre-mutation phase.
// The parent remounts this view on pane, generation and mode changes.
export class Thread extends Component<Props, { away: boolean }, Snapshot | null> {
  state = { away: !!this.props.history.position.current }
  private origin?: { anchor: Anchor | null; away: boolean }
  private scroll = createRef<HTMLDivElement>()
  private content = createRef<HTMLDivElement>()
  private lastTop = 0
  private width = 0
  private visible: Anchor | null = null
  private resize?: ResizeObserver
  private stopReading?: () => void
  private touch?: number
  private toggled?: HTMLDetailsElement
  // The row the reader just opened, until its content has arrived.
  private opened?: { key: string; reveal: boolean }

  componentDidMount() {
    const el = this.scroll.current!
    this.width = el.clientWidth
    const saved = this.props.history.position.current
    if (saved) {
      const node = this.findAnchor(saved)
      if (node) this.restore({ node, top: saved.top }, saved.width !== this.width)
      else this.setState({ away: false })
    }
    this.follow()
    this.remember()
    this.resize = new ResizeObserver(this.resized)
    this.resize.observe(el)
    // Late font, media and text reflow can change the transcript height
    // without resizing the scrollport or triggering another React commit.
    this.resize.observe(this.content.current!, { box: 'border-box' })
    this.stopReading = preserveReadingPosition(() => {
      // Changing text size can rewrap every row without changing clientWidth.
      // Anchor to the actual row, including a tool inside an expanded run.
      const visible = this.state.away || this.props.history.searching ? anchor(el) : null
      return () => {
        if (visible) this.restore(visible, true)
        this.follow()
        this.remember()
      }
    })
  }
  componentWillUnmount() {
    this.resize?.disconnect()
    this.stopReading?.()
  }
  getSnapshotBeforeUpdate(previous: Props) {
    if (!previous.history.searching && this.props.history.searching) {
      this.origin = {anchor: anchor(this.scroll.current!), away:this.state.away}
    }
    const { sections, tools } = this.props.history
    if (previous.working === this.props.working && previous.receipts === this.props.receipts && previous.history.sections === sections && previous.history.tools.open === tools.open) return null
    const el = this.scroll.current!
    const group = document.activeElement?.closest('.tool-entry[data-tool], details[data-message]')
    return {
      visible: this.state.away || this.props.history.searching ? anchor(el) : null,
      focused: group && el.contains(group) ? group : null,
    }
  }
  componentDidUpdate(previous: Props, state: { away: boolean }, saved: Snapshot | null) {
    const el = this.scroll.current!
    if (previous.history.searching && !this.props.history.searching && this.origin) {
      const {anchor: prior,away}=this.origin
      this.origin=undefined
      if(away && prior) this.restore(prior, true)
      else {el.scrollTop=el.scrollHeight;this.lastTop=el.scrollTop}
      if (away!==this.state.away) this.setState({away})
      else this.remember()
      return
    }
    // Both sides of a gap could be open. Only one summary survives the join,
    // and an open row moves into the surviving group.
    if (saved?.focused && !el.contains(saved.focused)) {
      this.findAnchor(locationOf(saved.focused))
        ?.querySelector<HTMLElement>('summary, .tool-entry > button')?.focus({ preventScroll: true })
    }
    if (el.clientWidth !== this.width) this.resized()
    else if (saved?.visible) this.restore(saved.visible)
    // Measure the newly mounted contents after the native toggle and the
    // React commit. Following the tail now would skip the start of the list.
    const toggled = this.toggled
    if (toggled && previous.history.rows !== this.props.history.rows) {
      this.toggled = undefined
      if (el.contains(toggled)) return this.revealTools(toggled)
    }
    // Read an opened row from its start.
    const { open } = this.props.history.tools
    const before = previous.history.tools.open
    if (before !== open && this.opened) {
      const { key, reveal } = this.opened
      const entry = open.get(key)
      const row = reveal && this.findAnchor({ key, item: true })
      if (!entry || entry.content || entry.error) this.opened = undefined
      if (entry && row && row.matches('.tool-entry')) this.reveal(row, 240)
      return this.settle()
    }
    // A result can arrive for a row that was open already. Hold still if its
    // title is in view, otherwise treat it as live content and follow it.
    if (before !== open && [...open].some(([key, entry]) =>
      entry.content !== before.get(key)?.content && this.inView(key))) return this.settle()
    if (previous.working !== this.props.working || before !== open || state.away !== this.state.away || previous.receipts !== this.props.receipts ||
      previous.history.sections !== this.props.history.sections || previous.children !== this.props.children) {
      this.follow()
      this.remember()
    }
  }
  private remember() {
    if(this.props.history.searching)return
    this.visible = this.state.away ? anchor(this.scroll.current!) : null
    this.props.history.position.current = this.visible ? {
      ...locationOf(this.visible.node), top: this.visible.top, width: this.width,
    } : null
  }
  private findAnchor({ key, item }: RowLocation) {
    const el = this.scroll.current!
    const row = (id: string) => el.querySelector(':scope > .thread-content > [data-message="' + CSS.escape(id) + '"]')
    const match = item ? el.querySelector('[data-tool="' + CSS.escape(key) + '"]') : row(key)
    if (match) return match
    // A gap read can merge two groups; closed groups have no item DOM.
    for (const section of this.props.history.rows) {
      for (const run of section.rows) {
        if (run.kind !== 'tools') continue
        const entry = run.items.find((i) => i.key === key)
        if (!entry) continue
        const group = row(run.key)
        // A joined run keeps just one count for anonymous results. The
        // surviving count may have a different key from the pinned one.
        if (item && anonymousResult(entry)) return group?.querySelector('[data-receipts]') ?? group
        return group
      }
    }
  }
  private restore({ node, top, height }: Anchor, reflow = false) {
    const el = this.scroll.current!
    if (!el.contains(node)) {
      const replacement = this.findAnchor(locationOf(node))
      if (!replacement) return
      node = replacement
    }
    const rect = node.getBoundingClientRect()
    // Preserve the exact reading offset when leaving search. Only clamp
    // if reflow shortened the row or its previous height is unavailable.
    const shrank = height === undefined || rect.height < height
    const offset = reflow && shrank ? Math.max(top, Math.min(0, 24 - rect.height)) : top
    el.scrollTop += rect.top - el.getBoundingClientRect().top - offset
    this.lastTop = el.scrollTop
  }
  private resized = () => {
    const el = this.scroll.current
    if (!el) return
    if (el.clientWidth !== this.width) {
      this.width = el.clientWidth
      if (this.visible && this.state.away) this.restore(this.visible, true)
      this.remember()
    }
    this.follow()
  }
  private follow = () => {
    const el = this.scroll.current
    // The editor can collapse and resize the transcript in the same frame
    // as Tab focuses Earlier. Its scroll event has not set away yet.
    if (this.state.away || this.props.history.searching || !el || el.querySelector('.earlier:focus')) return
    el.scrollTop = el.scrollHeight
    this.lastTop = el.scrollTop
  }
  private earlier = (before = this.props.history.sections[0]?.older) => {
    const { pending, dispatch } = this.props.history
    if (!before || pending || this.props.history.searching) return
    this.setState({ away: true })
    dispatch({ type: 'earlier', before })
  }
  private toggleTools: ToggleTools = (group, run) => {
    this.toggled = group
    const open = group.open
    this.props.history.setChoices((current) => toggleRun(current, run, open))
  }
  private toggleTool = (key: string, handle: string) => {
    this.opened = { key, reveal: true }
    this.props.history.tools.toggle(key, handle)
  }
  // Rows compare this by identity, so an unrelated render can skip them.
  private rowTools = { ...this.props.history.tools, toggle: this.toggleTool }
  private currentTools() {
    const { tools } = this.props.history
    if (this.rowTools.open !== tools.open) this.rowTools = { ...tools, toggle: this.toggleTool }
    return this.rowTools
  }
  private revealTools(group: HTMLDetailsElement) {
    if (group.open) this.reveal(group, 96)
    this.settle()
  }
  // A disclosure near the composer needs just enough room for its first
  // contents. Don't scroll to the end of a long newly opened run or row.
  private reveal(node: Element, room: number) {
    const el = this.scroll.current!
    const title = node.firstElementChild!.getBoundingClientRect()
    const bounds = el.getBoundingClientRect()
    const space = Math.min(room, node.getBoundingClientRect().height - title.height)
    el.scrollTop += Math.max(0, Math.min(title.top - bounds.top, title.bottom + space - bounds.bottom))
  }
  private inView(key: string) {
    const title = this.findAnchor({ key, item: true })?.firstElementChild?.getBoundingClientRect()
    const bounds = this.scroll.current!.getBoundingClientRect()
    return !!title && title.bottom > bounds.top && title.top < bounds.bottom
  }
  // Stay where the reader is after a change of height and stop following
  // the tail if it is no longer in view.
  private settle() {
    const el = this.scroll.current!
    this.lastTop = el.scrollTop
    const away = el.scrollHeight - el.clientHeight - el.scrollTop > 1 || (this.state.away && !!this.props.history.pending)
    if (away !== this.state.away) this.setState({ away })
    else this.remember()
  }
  private track = () => {
    const el = this.scroll.current!
    // Layout can clamp scrollTop before ResizeObserver runs. Don't mistake
    // that for a gesture or overwrite the pre-rotation reading position.
    if (this.props.history.searching) return
    if (el.clientWidth !== this.width) return this.resized()
    // WebKit can deliver a queued scroll after the viewport shrinks,
    // before ResizeObserver. A larger gap alone is not a scroll up.
    const movement = el.scrollTop - this.lastTop
    this.lastTop = el.scrollTop
    // Never pull a reader back who scrolled on while a row was loading.
    if (movement && this.opened) this.opened.reveal = false
    const gap = el.scrollHeight - el.clientHeight - el.scrollTop
    if (movement < 0 && gap > 1) {
      if (gap >= 48 && !this.state.away) this.setState({ away: true })
      // Focusing Earlier scrolls it into view. Loading immediately would
      // disable or remove the button before the user can activate it.
      if (el.scrollTop <= 120 && !el.querySelector('.earlier:focus')) this.earlier()
    } else if (movement > 0 && gap < 48 && this.state.away) {
      // On a short screen Tab can scroll the last Reply into view less
      // than a button from the end. Snapping to the tail then hides it.
      if (gap > 1 && document.activeElement !== el && el.contains(document.activeElement)) return this.remember()
      this.setState({ away: false })
    }
    if (this.state.away && movement) this.remember()
  }
  render() {
    const { history: { sections, pending, absent, delayed, error }, agent, children } = this.props
    const first = sections[0]
    const outgoing = this.props.receipts?.some(receipt => !receipt.matched)
    return (
      <>
        {this.props.history.searching && <ChatSearch thread={this.scroll} history={this.props.history} agent={agent}/>}
        <div
          className="thread"
          aria-busy={!!pending}
          ref={this.scroll}
          onScroll={this.track}
          // A short page cannot scroll. A wheel-up or one deliberate
          // downward swipe still requests history; mounting never does.
          onWheel={(e) => {
            if (e.deltaY < 0 && e.currentTarget.scrollTop <= 0) this.earlier()
          }}
          onTouchStart={(e) => {
            this.touch = e.touches.length === 1 && e.currentTarget.scrollTop <= 0
              ? e.touches[0].clientY : undefined
          }}
          onTouchMove={(e) => {
            if (this.touch !== undefined && e.touches.length === 1 && e.touches[0].clientY > this.touch + 24) {
              this.touch = undefined
              this.earlier()
            }
          }}
        >
          <div className="thread-content" ref={this.content}>
            {children ?? (
              <>
                {first?.older && (
                  <button className="earlier" disabled={!!pending || this.props.history.searching} onClick={() => this.earlier()}>
                    Earlier messages
                  </button>
                )}
                {sections.some((s) => s.truncated) && <p>Some messages are unavailable.</p>}
                {!outgoing && first?.found && !first.messages.length && !first.older && <p>No messages yet.</p>}
                {!first && (!outgoing || delayed) && (absent ? <p>No messages yet.</p> : delayed ? <p role="alert">History unavailable. Check the conversation on your PC.</p>
                  : <p>Reading conversation…</p>)}
                <ToolDetails.Provider value={this.currentTools()}>
                  <Messages sections={this.props.history.rows} agent={agent} pending={sections.length > 1 && !!pending}
                    earlier={this.earlier} toggle={this.toggleTools} receipts={this.props.receipts} />
                </ToolDetails.Provider>
              </>
            )}
            {this.props.working && !error && !this.props.history.stale && (
              <span className="working-bubble" role="status" aria-label="Working" title="Working">
                <i /><i /><i />
              </span>
            )}
          </div>
        </div>
        {this.state.away && !this.props.history.searching && (
          <button className="latest" onClick={() => this.setState({ away: false })}>↓ Latest</button>
        )}
        {(error || (delayed && first)) && (
          <div className="session-notices">
            <div className={error ? "notice-text" : "notice-text stale-history"} role={error ? 'alert' : 'status'}>
              {error || 'Showing the last conversation received. Waiting for the PC…'}
            </div>
          </div>
        )}
      </>
    )
  }
}
