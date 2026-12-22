/**
 * Requests run in lanes, so a slow history scan cannot hold up a message and
 * one stuck request cannot stop the rest. Anything that changes the PC shares
 * the input lane, in the order it arrived. Unlisted operations go there too.
 */
export const WAIT_LIMIT_MS = 10000
export const RUN_LIMIT_MS = 30000
const SCAN_LIMIT_MS = 60000
const HANDOVER_MS = 3000
const QUEUE_LIMIT = 8

type Lane = 'search' | 'history' | 'media' | 'input'
const reads = new Map<string, Lane>([
  ['file.search', 'search'],
  ['thread.get', 'history'],
  ['tool.get', 'history'],
  ['session.list', 'history'],
  ['command.list', 'history'],
  ['media.read', 'media'],
  ['media.thumb', 'media'],
])

/**
 * `superseded`: a newer search replaced this one. `busy`: never started.
 * `timeout`: started, then lost its permission to act.
 */
export type Refusal = 'superseded' | 'busy' | 'timeout'
export type Outcome<T> = { value: T } | { error: unknown } | { refused: Refusal }
export type Timing = { waited: number; ran: number }

type Job = { op: string; at: number; start: (live: () => boolean) => Promise<unknown>; settle: (o: Outcome<never>, t: Timing) => void }
type Queue = { waiting: Job[]; running?: { op: string; since: number; stop: (reason?: Refusal) => void } }

export function createLanes() {
  const lanes: Record<Lane, Queue> = {
    search: { waiting: [] }, history: { waiting: [] }, media: { waiting: [] }, input: { waiting: [] },
  }

  function next(lane: Queue) {
    if (lane.running) return
    const job = lane.waiting.shift()
    if (!job) return
    const since = Date.now()
    const waited = since - job.at
    // The phone may already have given up. Never act on a stale request.
    if (waited > WAIT_LIMIT_MS) {
      job.settle({ refused: 'busy' }, { waited, ran: 0 })
      return next(lane)
    }
    let live = true
    const finish = (outcome?: Outcome<never>) => {
      if (!live) return
      live = false
      clearTimeout(timer)
      lane.running = undefined
      if (outcome) job.settle(outcome, { waited, ran: Date.now() - since })
      next(lane)
    }
    const timer = setTimeout(() => finish({ refused: 'timeout' }), job.op === 'session.list' ? SCAN_LIMIT_MS : RUN_LIMIT_MS)
    lane.running = { op: job.op, since, stop: reason => finish(reason && { refused: reason }) }
    job.start(() => live).then(value => finish({ value: value as never }), error => finish({ error }))
  }

  return {
    run<T>(op: string, start: (live: () => boolean) => Promise<T>, settle: (outcome: Outcome<T>, timing: Timing) => void) {
      const name = reads.get(op) ?? 'input'
      const lane = lanes[name]
      if (name === 'search') {
        for (const old of lane.waiting.splice(0)) old.settle({ refused: 'superseded' }, { waited: Date.now() - old.at, ran: 0 })
      }
      if (lane.waiting.length >= QUEUE_LIMIT) return settle({ refused: 'busy' }, { waited: 0, ran: 0 })
      lane.waiting.push({ op, at: Date.now(), start, settle })
      next(lane)
    },
    /**
     * The phone left. Drop its requests. A write in progress keeps the input
     * lane for a moment, so the next phone cannot interleave with it.
     */
    reset() {
      for (const [name, lane] of Object.entries(lanes)) {
        lane.waiting = []
        const { running } = lane
        if (!running) continue
        if (name === 'input') setTimeout(() => running.stop(), HANDOVER_MS)
        else running.stop()
      }
    },
    /** What is running, for the connection log. */
    active() {
      const running = Object.values(lanes).flatMap(lane => lane.running ?? [])
      const oldest = running.sort((a, b) => a.since - b.since)[0]
      return {
        waiting: Object.values(lanes).reduce((sum, lane) => sum + lane.waiting.length, 0),
        op: oldest?.op, op_ms: oldest && Date.now() - oldest.since,
      }
    },
  }
}
