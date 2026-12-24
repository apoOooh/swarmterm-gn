import { later } from './clock'

/**
 * Requests run in lanes, so a slow history scan cannot hold up a message and
 * one stuck request cannot stop the rest. Anything that changes the PC shares
 * the input lane, in the order it arrived. Unlisted operations go there too.
 */
export const WAIT_LIMIT_MS = 10000
export const RUN_LIMIT_MS = 30000
export const SCAN_LIMIT_MS = 60000
const HANDOVER_MS = 3000
const QUEUE_LIMIT = 8

type Lane = 'search' | 'scan' | 'history' | 'media' | 'input'
const reads = new Map<string, Lane>([
  ['file.search', 'search'],
  ['session.list', 'scan'],
  ['thread.get', 'history'],
  ['agent.tree', 'history'],
  ['tasks.get', 'history'],
  ['tool.get', 'history'],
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

type Job = {
  op: string
  at: number
  start: (permitted: () => boolean) => Promise<unknown>
  settle: (o: Outcome<never>, t: Timing) => void
  /** Stops the clock that refuses this job while it waits. */
  started: () => void
}
type Queue = { waiting: Job[]; running?: { op: string; since: number; stop: () => void } }

export function createLanes() {
  const lanes: Record<Lane, Queue> = {
    search: { waiting: [] }, scan: { waiting: [] }, history: { waiting: [] }, media: { waiting: [] }, input: { waiting: [] },
  }

  function refuse(job: Job, refused: Refusal) {
    job.started()
    job.settle({ refused }, { waited: Date.now() - job.at, ran: 0 })
  }

  function next(lane: Queue) {
    if (lane.running) return
    const job = lane.waiting.shift()
    if (!job) return
    const since = Date.now()
    const waited = since - job.at
    // The phone may already have given up. Never act on a stale request, even
    // if its own clock is late after sleep.
    if (waited > WAIT_LIMIT_MS) {
      refuse(job, 'busy')
      return next(lane)
    }
    job.started()
    let done = false
    let revoked = false
    function finish(outcome?: Outcome<never>) {
      if (done) return
      done = true
      // An answered request can still have work ahead that it was allowed to
      // start, such as an account switch waiting for the agent or a close
      // waiting for a click on the PC. Only a lost request loses that right.
      revoked = !outcome || 'refused' in outcome
      cancel()
      lane.running = undefined
      if (outcome) job!.settle(outcome, { waited, ran: Date.now() - since })
      next(lane)
    }
    const cancel = later(() => finish({ refused: 'timeout' }), job.op === 'session.list' ? SCAN_LIMIT_MS : RUN_LIMIT_MS)
    lane.running = { op: job.op, since, stop: () => finish() }
    job.start(() => !revoked).then(value => finish({ value: value as never }), error => finish({ error }))
  }

  return {
    /**
     * `permitted` stays true after a normal end, so work the request left
     * behind may finish. It turns false on a timeout and when the phone leaves
     * during the run. The caller checks for a changed phone itself.
     */
    run<T>(op: string, start: (permitted: () => boolean) => Promise<T>, settle: (outcome: Outcome<T>, timing: Timing) => void) {
      const name = reads.get(op) ?? 'input'
      const lane = lanes[name]
      if (name === 'search') for (const old of lane.waiting.splice(0)) refuse(old, 'superseded')
      if (lane.waiting.length >= QUEUE_LIMIT) return settle({ refused: 'busy' }, { waited: 0, ran: 0 })
      const job: Job = {
        op, at: Date.now(), start, settle,
        started: later(() => {
          lane.waiting = lane.waiting.filter(x => x !== job)
          refuse(job, 'busy')
        }, WAIT_LIMIT_MS),
      }
      lane.waiting.push(job)
      next(lane)
    },
    /**
     * The phone left. Drop its requests. A write in progress keeps the input
     * lane for a moment, so the next phone cannot interleave with it.
     */
    reset() {
      for (const [name, lane] of Object.entries(lanes)) {
        for (const job of lane.waiting.splice(0)) job.started()
        const { running } = lane
        if (!running) continue
        if (name === 'input') later(running.stop, HANDOVER_MS)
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
