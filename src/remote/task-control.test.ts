import { beforeEach, expect, test, vi } from 'vitest'
import { taskControl, clearControls } from './task-control'
import { resetTaskAccess } from './task-access'
import type { TaskControlRequest } from './task-control-protocol'
vi.mock('./task-binding', () => ({ taskOwnerAt: () => undefined }))
const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
const scope = { workspaceId: 'w', paneId: 'p', generation: 'gen' }
const pane = { ...scope, spawn: 'private-spawn', session: 'private-session', terminal: 'private-terminal' }
const all = { titles: true, origins: true, logs: true, commands: true, schedule: true, stop: true }
const send = (q: TaskControlRequest) =>
  taskControl(
    q,
    () => true,
    () => [pane],
  )
const sample = () => ({
  shared: 12,
  solo: 18,
  physicalCapacity: 20,
  owners: { 'private-0': [pane.terminal, pane.spawn] },
  rows: [0, 1, 2, 3].map((i) => ({
    key: 'private-' + i,
    kind: 'test',
    title: 'Project checks',
    mode: 'manual',
    minimum: 8,
    cores: i < 2 ? 10 : 0,
    urgent: false,
    cpus: 10,
    state: i < 2 ? 'running' : 'waiting',
    elapsedMs: 50,
    cwd: 'private-dir',
  })),
})
beforeEach(() => {
  resetTaskAccess(all)
  clearControls()
  invoke.mockReset().mockImplementation(async (_, { request: q }) => {
    if (q.op === 'history') return { rows:[{...sample().rows[0],endedAt:1234,cpuMs:800,outcome:'finished',exit:0}],days:7 }
    if (q.op === 'list') return sample()
    if (q.op === 'branches') return { 'private-0': ['A', 'B'] }
    if (q.op === 'schedule')
      return {
        running: [
          ['private-0', 10, null],
          ['private-1', 10, null],
        ],
        waiting: [
          ['private-2', false],
          ['private-3', false],
        ],
        revision: 'private-revision',
        changes: [{ id: 'private-1', cores: 8 }],
        warnings: [],
      }
    return { command: 'echo hello', state: 'live', chunks: [{ seq: 2, text: 'hello', stderr: true }], gap: true }
  })
})
test('paired monitoring defaults to anonymous, opaque ids and no mutations', async () => {
  resetTaskAccess()
  const { list } = await send({ kind: 'list' })
  expect(list?.rows).toHaveLength(4)
  expect(JSON.stringify(list)).not.toMatch(/private-|Project checks/)
  expect(list?.rows[0].actions).toEqual([])
  const id = list!.rows[0].id
  for (const kind of ['tail', 'command'] as const) expect(await send({ kind, id })).toHaveProperty('message')
  expect((await send({ kind: 'list', scope })).list?.rows).toEqual([])
  expect(invoke).toHaveBeenCalledTimes(1)
})
test('default details distinguish closed permissions from missing task data',async()=>{
  resetTaskAccess()
  const {list}=await send({kind:'list'})
  const result=await send({kind:'detail',id:list!.rows[0].id})
  expect(result.detail).toMatchObject({access:{titles:false,origins:false,schedule:false,stop:false,commands:false,logs:false},reveal:false,row:{actions:[]}})
  expect(JSON.stringify(result)).not.toMatch(/private-|echo hello|Project checks/)
})
test('session scope includes verified descendants but direct-only and stale generation exclude them', async () => {
  const { list } = await send({ kind: 'summary', scope })
  expect(list?.agentCount).toBe(1)
  expect(list?.rows[0]).toMatchObject({ branch: 'B', actions: [] })
  expect((await send({ kind: 'list', scope: { ...scope, branch: 'A' } })).list?.rows).toHaveLength(1)
  for (const extra of [{ branch: 'A', direct: true }, { generation: 'old' }, { direct: true }]) {
    expect((await send({ kind: 'list', scope: { ...scope, ...extra } })).list?.rows).toEqual([])
  }
})
test('details include authorized commands separately from output and invalidate on revoke', async () => {
  const id = (await send({ kind: 'list' })).list!.rows[0].id
  expect((await send({ kind: 'detail', id })).detail?.command).toBe('echo hello')
  expect(await send({ kind: 'command', id })).toEqual({ command: 'echo hello' })
  expect((await send({ kind: 'tail', id })).tail).toMatchObject({
    cursor: '2',
    gap: true,
    chunks: [{ sequence: 2, text: 'hello' }],
  })
  invoke.mockImplementationOnce(async () => {
    resetTaskAccess()
    return { command: 'secret' }
  })
  expect(await send({ kind: 'command', id })).toHaveProperty('message')
  expect(await send({ kind: 'detail', id })).toHaveProperty('message')
})
test('manual changes bind reviewed grants, consent, TTL, and a single submission', async () => {
  const { list } = await send({ kind: 'list' })
  const q = {
    kind: 'preview',
    revision: list!.revision,
    id: list!.rows[0].id,
    change: { action: 'cores', cores: 12 },
  } as const
  expect((await send({ ...q, revision: 'old' })).preview).toBeUndefined()
  const first = (await send(q)).preview!
  expect(first.crossSession).toBe(true)
  expect(JSON.stringify(first)).not.toContain('private-')
  const commit = {
    kind: 'commit',
    previewId: first.previewId!,
    operationId: 'test-operation-1',
    crossSession: false,
  } as const
  expect((await send(commit)).status).toBe('blocked')
  const next = { ...commit, crossSession: true, previewId: (await send(q)).preview!.previewId! }
  expect((await send(next)).status).toBe('accepted')
  expect((await send(next)).status).toBe('accepted')
  expect(invoke.mock.calls.filter(([, a]) => a.request.commit)).toHaveLength(1)
  expect(invoke).toHaveBeenLastCalledWith('remote_task_control', {
    request: expect.objectContaining({
      action: 'manual',
      id: 'private-0',
      value: 12,
      expected: 'private-revision',
    }),
  })
  clearControls()
  expect((await send(next)).status).toBe('blocked')
})
test('move requires both current neighbors and scoped read cannot fabricate a native id', async () => {
  const { list } = await send({ kind: 'list' })
  const q = {
    kind: 'preview',
    id: list!.rows[3].id,
    revision: list!.revision,
    change: { action: 'move', next: list!.rows[2].id },
  } as const
  expect((await send({ ...q, id: 'private-3' })).preview).toBeUndefined()
  expect((await send({ ...q, change: { ...q.change, previous: 'fake' } })).preview).toBeUndefined()
  expect((await send(q)).preview?.previewId).toBeTruthy()
  expect(invoke).toHaveBeenLastCalledWith('remote_task_control', {
    request: expect.objectContaining({ action: 'move', value: 1 }),
  })
})

test('native admission between a cached list and a move requires a fresh position', async () => {
  const { list } = await send({ kind: 'list' })
  invoke.mockResolvedValueOnce({ waiting: [['private-3', false]], revision: 'new', changes: [], warnings: [] })
  const reply = await send({
    kind: 'preview',
    id: list!.rows[3].id,
    revision: list!.revision,
    change: { action: 'move', next: list!.rows[2].id },
  })
  expect(reply.preview?.blocked).toContain('Queue changed')
  expect(reply.preview?.previewId).toBeUndefined()
})

test('main chat aggregates direct and nested running and waiting tasks but never another session', async () => {
  invoke.mockImplementation(async (_, { request: q }) => {
    if (q.op === 'list') return {
      ...sample(),
      owners: {
        'private-0': [pane.terminal, pane.spawn],
        'private-1': [pane.terminal, pane.spawn],
        'private-2': [pane.terminal, pane.spawn],
        'private-3': ['other-terminal', 'other-spawn'],
      },
    }
    if (q.op === 'branches') {
      expect(q.tickets).toEqual(['private-0', 'private-1', 'private-2'])
      return { 'private-0': [], 'private-1': ['A'], 'private-2': ['A', 'B'] }
    }
  })
  for (const kind of ['summary', 'list'] as const) {
    const { list } = await send({ kind, scope })
    expect(list).toMatchObject({ running: 2, waiting: 1, agentCount: 2 })
    expect(list?.rows.map(r => r.branch)).toEqual([undefined, 'A', 'B'])
  }
  expect((await send({ kind: 'list', scope: { ...scope, direct: true } })).list?.rows).toHaveLength(1)
  expect((await send({ kind: 'list', scope: { ...scope, branch: 'A' } })).list?.rows).toHaveLength(2)
})
test('history uses opaque read-only tickets, checks retention authority and respects revocation',async()=>{
  const {list}=await send({kind:'history',offset:0})
  expect(list?.retentionDays).toBe(7)
  expect(JSON.stringify(list)).not.toContain('private-')
  const id=list!.rows[0].id
  expect((await send({kind:'detail',id})).detail?.command).toBe('echo hello')
  expect((await send({kind:'tail',id})).tail?.chunks[0].text).toBe('hello')
  expect((await send({kind:'detail',id,scope})).detail).toBeUndefined()
  resetTaskAccess()
  expect((await send({kind:'tail',id})).tail).toBeUndefined()
  expect((await send({kind:'retention',days:1})).list).toBeUndefined()
  expect((await send({kind:'history',offset:0})).list?.rows[0].title).toBeUndefined()
  expect(invoke.mock.calls.some(([,arg])=>arg.request.op==='retention')).toBe(false)
})
