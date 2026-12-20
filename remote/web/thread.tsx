import { Component, createRef, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import type { Response } from '../../src/remote/protocol'
import { history, initialHistory } from './history'
import { Messages } from './messages'
import { anonymousResult, timeline, toggleRun } from './activity'
import type { ToggleTools } from './activity-rows'

type RowLocation = { key: string; item: boolean }

// Paging never takes the action lock: the user can still steer, interrupt
// or leave a pane while an older read is crossing the network.
export function useHistory(request: (before: string) => Promise<Response>) {
  const [state, dispatch] = useReducer(history, initialHistory)
  // Keep only a key and offset across an offline unmount. Holding a DOM
  // reference here would also retain the entire old rendered transcript.
  const position = useRef<RowLocation & { top: number; width: number } | null>(null)
  const [choices, setChoices] = useState(() => new Map<string, boolean>())
  const rows = useMemo(() => timeline(state.sections, choices), [state.sections, choices])
  function clear() {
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
    void request(pending.before).then((response) => dispatch({ type: 'reply', read: pending, response }))
  }, [pending])
  useEffect(() => {
    warn(false)
    if (!stale) return
    // The PC checks for changes every three seconds. Let a transient file
    // read recover, including a retry that sends the same good page again.
    const timer = window.setTimeout(() => warn(true), 6500)
    return () => clearTimeout(timer)
  }, [stale])
  return { ...state, dispatch, clear, position, rows, setChoices, delayed: stale && delayed }
}

type Props = {
  agent: string
  history: ReturnType<typeof useHistory>
  children?: ReactNode
}
type Anchor = { node: Element; top: number }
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
  const nodes = el.children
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
    return { node, top: node.getBoundingClientRect().top - top }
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
  private scroll = createRef<HTMLDivElement>()
  private lastTop = 0
  private width = 0
  private visible: Anchor | null = null
  private resize?: ResizeObserver
  private touch?: number
  private toggled?: HTMLDetailsElement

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
  }
  componentWillUnmount() {
    this.resize?.disconnect()
  }
  getSnapshotBeforeUpdate(previous: Props) {
    if (previous.history.sections === this.props.history.sections) return null
    const el = this.scroll.current!
    const group = document.activeElement?.closest('details[data-message]')
    return {
      visible: this.state.away ? anchor(el) : null,
      focused: group && el.contains(group) ? group : null,
    }
  }
  componentDidUpdate(previous: Props, state: { away: boolean }, saved: Snapshot | null) {
    const el = this.scroll.current!
    // Both sides of a gap could be open. Only one summary survives the join.
    if (saved?.focused && !el.contains(saved.focused)) {
      this.findAnchor(locationOf(saved.focused))?.querySelector('summary')?.focus({ preventScroll: true })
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
    if (state.away !== this.state.away || previous.history.sections !== this.props.history.sections ||
      previous.children !== this.props.children) {
      this.follow()
      this.remember()
    }
  }
  private remember() {
    this.visible = this.state.away ? anchor(this.scroll.current!) : null
    this.props.history.position.current = this.visible ? {
      ...locationOf(this.visible.node), top: this.visible.top, width: this.width,
    } : null
  }
  private findAnchor({ key, item }: RowLocation) {
    const el = this.scroll.current!
    const row = (id: string) => el.querySelector(':scope > [data-message="' + CSS.escape(id) + '"]')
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
  private restore({ node, top }: Anchor, reflow = false) {
    const el = this.scroll.current!
    if (!el.contains(node)) {
      const replacement = this.findAnchor(locationOf(node))
      if (!replacement) return
      node = replacement
    }
    const rect = node.getBoundingClientRect()
    // At a wider width, the same negative offset could hide an entire
    // formerly long message. Keep at least one line visible.
    const offset = reflow ? Math.max(top, Math.min(0, 24 - rect.height)) : top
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
    if (this.state.away || !el) return
    el.scrollTop = el.scrollHeight
    this.lastTop = el.scrollTop
  }
  private earlier = (before = this.props.history.sections[0]?.older) => {
    const { pending, dispatch } = this.props.history
    if (!before || pending) return
    this.setState({ away: true })
    dispatch({ type: 'earlier', before })
  }
  private toggleTools: ToggleTools = (group, run) => {
    this.toggled = group
    const open = group.open
    this.props.history.setChoices((current) => toggleRun(current, run, open))
  }
  private revealTools(group: HTMLDetailsElement) {
    const el = this.scroll.current!
    if (group.open) {
      // A disclosure near the composer needs just enough room for the
      // first entries. Don't scroll to the end of a long newly opened run.
      const summary = group.firstElementChild!.getBoundingClientRect()
      const bounds = el.getBoundingClientRect()
      const space = Math.min(96, group.offsetHeight - summary.height)
      el.scrollTop += Math.max(0, Math.min(summary.top - bounds.top, summary.bottom + space - bounds.bottom))
    }
    this.lastTop = el.scrollTop
    const away = el.scrollHeight - el.clientHeight - el.scrollTop > 1 || (this.state.away && !!this.props.history.pending)
    if (away !== this.state.away) this.setState({ away })
    else this.remember()
  }
  private track = () => {
    const el = this.scroll.current!
    // Layout can clamp scrollTop before ResizeObserver runs. Don't mistake
    // that for a gesture or overwrite the pre-rotation reading position.
    if (el.clientWidth !== this.width) return this.resized()
    // WebKit can deliver a queued scroll after the viewport shrinks,
    // before ResizeObserver. A larger gap alone is not a scroll up.
    const movement = el.scrollTop - this.lastTop
    this.lastTop = el.scrollTop
    const gap = el.scrollHeight - el.clientHeight - el.scrollTop
    if (movement < 0 && gap > 1) {
      if (gap >= 48 && !this.state.away) this.setState({ away: true })
      if (el.scrollTop <= 120) this.earlier()
    } else if (movement > 0 && gap < 48 && this.state.away) {
      this.setState({ away: false })
    }
    if (this.state.away && movement) this.remember()
  }
  render() {
    const { history: { sections, pending, delayed, error }, agent, children } = this.props
    const first = sections[0]
    return (
      <>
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
          {children ?? (
            <>
              {first?.older && (
                <button className="earlier" disabled={!!pending} onClick={() => this.earlier()}>
                  Earlier messages
                </button>
              )}
              {sections.some((s) => s.truncated) && <p>Some messages are unavailable.</p>}
              {first?.found && !first.messages.length && !first.older && <p>No messages yet.</p>}
              {!first && (delayed ? <p role="alert">History unavailable. Check the conversation on your PC.</p>
                : <p>Reading conversation…</p>)}
              <Messages sections={this.props.history.rows} agent={agent} pending={sections.length > 1 && !!pending}
                earlier={this.earlier} toggle={this.toggleTools} />
            </>
          )}
        </div>
        {(error || (delayed && first)) && (
          <div className="session-notices">
            <div className="notice-text" role={error ? 'alert' : 'status'}>
              {error || 'Showing the last conversation received. Waiting for the PC…'}
            </div>
          </div>
        )}
        {this.state.away && (
          <button className="latest" onClick={() => this.setState({ away: false })}>↓ Latest</button>
        )}
      </>
    )
  }
}
