import { Component, createRef, useEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import type { Response } from '../../src/remote/protocol'
import { history, initialHistory } from './history'
import { Messages } from './messages'

// Paging never takes the action lock: the user can still steer, interrupt
// or leave a pane while an older read is crossing the network.
export function useHistory(request: (before: string) => Promise<Response>) {
  const [state, dispatch] = useReducer(history, initialHistory)
  // Keep only a key and offset across an offline unmount. Holding a DOM
  // reference here would also retain the entire old rendered transcript.
  const position = useRef<{ key: string; top: number; width: number } | null>(null)
  function clear() {
    position.current = null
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
  return { ...state, dispatch, clear, position, delayed: stale && delayed }
}

type Props = {
  agent: string
  history: ReturnType<typeof useHistory>
  children?: ReactNode
}
type Anchor = { node: Element; top: number }

// Measure at commit time, after any scrolling during the read but before
// React changes the DOM. A scrollHeight delta would also count live appends.
function anchor(el: HTMLElement): Anchor | null {
  const top = el.getBoundingClientRect().top
  const nodes = el.children
  let start = 0, end = nodes.length
  while (start < end) {
    const mid = (start + end) >>> 1
    if (nodes[mid].getBoundingClientRect().bottom <= top) start = mid + 1
    else end = mid
  }
  for (let i = start; i < nodes.length; i++) {
    const node = nodes[i]
    if (node.hasAttribute('data-message')) return { node, top: node.getBoundingClientRect().top - top }
  }
  return null
}

// getSnapshotBeforeUpdate is the React hook into the pre-mutation phase.
// The parent remounts this view on pane, generation and mode changes.
export class Thread extends Component<Props, { away: boolean }, Anchor | null> {
  state = { away: !!this.props.history.position.current }
  private scroll = createRef<HTMLDivElement>()
  private lastTop = 0
  private width = 0
  private visible: Anchor | null = null
  private resize?: ResizeObserver
  private touch?: number

  componentDidMount() {
    const el = this.scroll.current!
    this.width = el.clientWidth
    const saved = this.props.history.position.current
    if (saved) {
      const node = Array.from(el.children).find((row) => row.getAttribute('data-message') === saved.key)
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
    return this.state.away && previous.history.sections !== this.props.history.sections
      ? anchor(this.scroll.current!) : null
  }
  componentDidUpdate(previous: Props, state: { away: boolean }, saved: Anchor | null) {
    const el = this.scroll.current!
    if (el.clientWidth !== this.width) this.resized()
    else if (saved) this.restore(saved)
    if (state.away !== this.state.away || previous.history.sections !== this.props.history.sections ||
      previous.children !== this.props.children) {
      this.follow()
      this.remember()
    }
  }
  private remember() {
    this.visible = this.state.away ? anchor(this.scroll.current!) : null
    this.props.history.position.current = this.visible ? {
      key: this.visible.node.getAttribute('data-message')!, top: this.visible.top, width: this.width,
    } : null
  }
  private restore({ node, top }: Anchor, reflow = false) {
    const el = this.scroll.current!
    if (!el.contains(node)) return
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
              <Messages sections={sections} agent={agent} pending={sections.length > 1 && !!pending} earlier={this.earlier} />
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
