import { beforeEach, expect, test, vi } from 'vitest'
import { questionScreen, type QuestionScreen } from '@/lib/question-screen'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import type { Request } from './protocol'
import { clearQuestionForms, deliverQuestion, forgetQuestion, questionForm } from './questions'

const cli = vi.hoisted(() => ({
  agent: 'codex', hook: 0, screen: undefined as QuestionScreen | undefined,
  alive: vi.fn(), write: vi.fn(), composing: false, submitted: false, result: vi.fn(),
}))
vi.mock('@/lib/terminal-registry', () => ({
  getQuestionScreen: () => cli.screen,
  getQuestionResult: cli.result,
  getRemoteQuestions: () => cli.hook,
  getTerminalStatus: () => ({ kind: 'running' }),
  getTerminalAgentId: () => cli.agent,
  getTerminalDraftInfo: () => ({ composing: cli.composing, bracketed: true }),
  getTerminalSpawnId: () => 'spawn',
  resetTerminalInputSegment: () => {},
  terminalDrawn: async () => {},
}))
vi.mock('@/tauri/terminal', () => ({ isTerminalAgentAlive: cli.alive, writeTerminalChecked: cli.write }))

const target = {
  tid: 't', generation: 'g', spawn: 'spawn', guard: () => {},
  current: () => ({ action: 'a' }), consumeAnswer: vi.fn(),
}
const form = () => questionForm('t', 'g', 'a')
const request = (...ids: string[]): Request => ({
  id: 'r', op: 'question.submit', agent: cli.agent, generation: 'g', action: 'a',
  confirmed: true, formToken: form()!.token, answer: { ids },
})
const keys = () => cli.write.mock.calls.map(c => c[2])
function screen(selected = 0, page = 1, checked?: boolean[]): QuestionScreen {
  const multiple = !!checked
  const options = ['One', 'Two'].map((label, index) => ({
    label, id: String(index + 1), checked: checked?.[index],
  }))
  return {
    form: { mode: multiple ? 'multiple' : 'single', options, question: 'Where?', page, total: 2 },
    context: 'page' + page, view: JSON.stringify([page, selected, checked]), cols: 80, selected,
    toggle: multiple ? 'space' : undefined, confirm: multiple ? -1 : undefined,
    unanswered: 3 - page, priorAnswered: page > 1,
  }
}
beforeEach(() => {
  forgetQuestion('t')
  clearQuestionForms()
  cli.agent = 'codex'
  cli.hook = 0
  cli.screen = screen()
  cli.composing = false
  cli.submitted = false
  cli.result.mockReset().mockImplementation(() => cli.submitted)
  cli.write.mockReset()
  cli.alive.mockReset().mockResolvedValue(true)
  target.consumeAnswer.mockClear()
  useTerminalTypingStore.getState().clearTyping('t')
  useAgentStateStore.getState().publish('t', 'blocked', { paneWatched: false, nowMs: 111 })
})

test('Codex moves from no highlight and sends one Enter, even across identical page labels', async () => {
  cli.screen = screen(-1)
  const q = request('2')
  expect(form()?.token).toBe(q.formToken)
  cli.write.mockImplementationOnce(() => { cli.screen = screen(0) })
    .mockImplementationOnce(() => { cli.screen = screen(1) })
    .mockImplementationOnce(() => { cli.screen = screen(0, 2) })
  await expect(deliverQuestion(q, target)).resolves.toMatchObject({ delivery: 'sent' })
  expect(form()?.page).toBe(2)
  await expect(deliverQuestion(q, target)).rejects.toThrow()
  expect(keys()).toEqual(['\x1b[B', '\x1b[B', '\r'])
  expect(target.consumeAnswer).toHaveBeenCalledTimes(1)
})

test('Claude only toggles differences and verifies each before continuing', async () => {
  cli.agent = 'claude-code'
  cli.hook = 1
  cli.screen = screen(0, 1, [true, false])
  cli.write.mockImplementationOnce(() => { cli.screen = screen(0, 1, [false, false]) })
    .mockImplementationOnce(() => { cli.screen = screen(1, 1, [false, false]) })
    .mockImplementationOnce(() => { cli.screen = screen(1, 1, [false, true]) })
    .mockImplementationOnce(() => { cli.screen = screen(0, 2) })
  await expect(deliverQuestion(request('2'), target)).resolves.toMatchObject({ delivery: 'sent' })
  expect(keys()).toEqual([' ', '\x1b[B', ' ', '\x1b[C'])
})

test('invalid answers cannot issue a key or consume the valid view', async () => {
  const q = request('1')
  for (const change of [
    { confirmed: false }, { agent: 'claude-code' }, { action: 'old' }, { formToken: 'stale' },
    { answer: { ids: ['1', '1'] } }, { answer: { ids: [] } }, { answer: { ids: ['9'] } },
    { answer: { ids: ['1'], text: 'extra' } }, { answer: { ids: ['1'], key: 'enter' } },
  ]) await expect(deliverQuestion({ ...q, ...change }, target)).rejects.toThrow()
  expect(keys()).toEqual([])
  expect(form()?.token).toBe(q.formToken)
})

test('never follows a changing screen or a replaced watch during preflight', async () => {
  for (const change of [
    () => { cli.screen = screen(1) },
    () => { cli.hook++ },
    () => { useTerminalTypingStore.getState().clearTyping('t') },
    () => { clearQuestionForms() },
    () => { cli.composing = true },
  ]) {
    const q = request('2')
    cli.alive.mockImplementationOnce(async () => { change(); return true })
    await expect(deliverQuestion(q, target)).rejects.toThrow()
  }
  expect(keys()).toEqual([])
})

test('an unexpected approval before Enter stops a move and leaves delivery unknown', async () => {
  cli.write.mockImplementationOnce(() => { cli.screen = undefined })
  await expect(deliverQuestion(request('2'), target)).rejects.toMatchObject({ reason: 'questionUnverified' })
  expect(keys()).toEqual(['\x1b[B'])
})

test('even a failed write can reach the pane. Reconnecting cannot replay it', async () => {
  cli.write.mockRejectedValueOnce(Error('IPC'))
  const q = request('1')
  await expect(deliverQuestion(q, target)).rejects.toMatchObject({ reason: 'questionUnverified' })
  clearQuestionForms()
  expect(form()).toBeUndefined()
  cli.screen = { ...screen(1), cols: 120, context: 'resized page' }
  expect(form()).toBeUndefined()
  await expect(deliverQuestion(q, target)).rejects.toThrow()
  expect(keys()).toEqual(['\r'])
  cli.hook++
  expect(form()?.token).toBeTruthy()
})

test('opening a Codex side question sends only its shortcut', async () => {
  cli.screen = { ...screen(), form: { mode: 'opener', question: 'Pending', options: [] } }
  const q = { ...request(), op: 'question.open' as const, answer: undefined, confirmed: undefined }
  cli.write.mockImplementationOnce(() => { cli.screen = { ...screen(), async: true } })
  await expect(deliverQuestion(q, target)).resolves.toMatchObject({ note: 'Opened' })
  expect(keys()).toEqual(['\x1b[1;2D'])
  expect(target.consumeAnswer).not.toHaveBeenCalled()
})

test('a 44-column Codex side picker verifies a long custom answer before a single Enter', async () => {
  const answer = 'Please compare acting and craft awards before deciding which films should appear. '.repeat(2).trim()
  const panel = (selected: number, pasted?: string, total = 4) => {
    const rows = ['  1 of ' + total, '  Which films should qualify for the Oscar', '  row?', '',
      '    1. All winners, including films with', '       acting or craft wins, excluding', '       nominations',
      '    2. Best Picture winners only', '    3. All winners and nominees', '    4. Other']
    rows[[4, 7, 8, 9][selected]] = rows[[4, 7, 8, 9][selected]].replace('    ', '  › ')
    if (pasted) rows.splice(9, 1, ...pasted.match(/.{1,34}(?: |$)|.{34}/g)!.map((s, i) => (i ? '       ' : '  › 4. ') + s))
    rows.push('', '  enter submit   ctrl+] skip', '  shift+→ main prompt', '  shift+← next question')
    return questionScreen('codex', { rows, cols: 44, cursor: 9, plain: i => rows[i] }, pasted)!
  }
  cli.screen = panel(0)
  expect(form()?.answerArea).toEqual({ columns: 34, rows: 8 })
  const numbered = 'a'.repeat(34) + ' 1. Example'
  expect(panel(3, numbered)?.text).toBe(numbered)
  const q = request()
  await expect(deliverQuestion({ ...q, answer: { ids: [], text: 'x'.repeat(273) } }, target))
    .rejects.toMatchObject({ reason: 'answerLength' })
  const wrapped = Array(9).fill('a'.repeat(20)).join(' ')
  await expect(deliverQuestion({ ...q, answer: { ids: [], text: wrapped } }, target))
    .rejects.toMatchObject({ reason: 'answerLength' })
  expect(keys()).toEqual([])
  for (const index of [1, 2, 3]) cli.write.mockImplementationOnce(() => { cli.screen = panel(index) })
  cli.write.mockImplementationOnce(() => { cli.screen = panel(3, answer) })
    .mockImplementationOnce(() => { cli.screen = panel(0, undefined, 3) })
  await expect(deliverQuestion({ ...q, answer: { ids: [], text: answer } }, target))
    .resolves.toMatchObject({ note: 'Next question' })
  expect(keys()).toEqual(['\x1b[B', '\x1b[B', '\x1b[B', '\x1b[200~' + answer + '\x1b[201~', '\r'])
})

test('Codex notes read back exactly on a chosen answer before Enter', async () => {
  const initial = screen()
  initial.form.notes = true
  cli.screen = initial
  const q = { ...request(), answer: { ids: ['1'], text: 'arrive early' } }
  const note = { ...initial, notesActive: true, view: 'empty note' }
  cli.write.mockImplementationOnce(() => { cli.screen = note })
    .mockImplementationOnce(() => { cli.screen = { ...note, view: 'filled', text: 'arrive early' } })
    .mockImplementationOnce(() => { cli.screen = screen(0, 2) })
  await expect(deliverQuestion(q, target)).resolves.toMatchObject({ note: 'Next question' })
  expect(keys()).toEqual(['\t', '\x1b[200~arrive early\x1b[201~', '\r'])
})

test('text control bytes and misread paste cannot trigger Enter', async () => {
  const current = { ...screen(), form: { ...screen().form, mode: 'text' as const, options: [] } }
  cli.screen = current
  const q = request()
  for (const text of ['a\nb', '\x1b[201~', ' x', '🙂'.repeat(800), 'Type your answer', 'Other', 'Other (write an answer)', 'Type something else']) {
    await expect(deliverQuestion({ ...q, answer: { ids: [], text } }, target)).rejects.toThrow()
  }
  cli.write.mockImplementationOnce(() => { cli.screen = { ...current, view: 'other', text: 'wrong' } })
  await expect(deliverQuestion({ ...q, answer: { ids: [], text: 'safe' } }, target))
    .rejects.toMatchObject({ reason: 'questionUnverified' })
  expect(keys()).toEqual(['\x1b[200~safe\x1b[201~'])
})

test('Claude review requires its own consent and matching receipt', async () => {
  cli.agent = 'claude-code'
  cli.write.mockImplementationOnce(() => { cli.screen = screen(1, 2) })
    .mockImplementationOnce(() => {
      cli.screen = {
        ...screen(0, 3),
        form: { mode: 'review', question: 'First: One\nSecond: Two', options: [], page: 3, total: 2, all: true },
      }
    })
  await deliverQuestion(request('1'), target)
  await deliverQuestion(request('2'), target)
  const q = request()
  await expect(deliverQuestion({ ...q, confirmed: undefined }, target)).rejects.toThrow()
  cli.write.mockImplementationOnce(() => { cli.screen = undefined; cli.submitted = true })
  await expect(deliverQuestion(q, target)).resolves.toMatchObject({ note: 'Submitted' })
  expect(cli.result.mock.calls[0][3]).toEqual([
    { question: 'Where?', labels: ['One'] }, { question: 'Where?', labels: ['Two'] },
  ])
  expect(keys()).toEqual(['\r', '\r', '\r'])
})

test('a concurrent watch poll reveals no intermediate controls and cannot cancel the current answer', async () => {
  const q = request('2')
  cli.alive.mockImplementation(async () => {
    expect(form()).toBeUndefined()
    return true
  })
  cli.write.mockImplementationOnce(() => { cli.screen = screen(1) })
    .mockImplementationOnce(() => { cli.screen = screen(0, 2) })
  await expect(deliverQuestion(q, target)).resolves.toMatchObject({ note: 'Next question' })
  expect(keys()).toEqual(['\x1b[B', '\r'])
})

test('an unchanged Codex side prompt after Enter does not prove acceptance', async () => {
  const initial = { ...screen(), async: true }
  cli.screen = initial
  cli.write.mockImplementationOnce(() => {
    cli.screen = { ...screen(), view: 'side', form: { mode: 'opener', question: 'Pending', options: [] } }
  })
  await expect(deliverQuestion(request('1'), target)).rejects.toMatchObject({ reason: 'questionUnverified' })
  expect(keys()).toEqual(['\r'])
})

test('a tab advances only after the actual checked set matches the requested set', async () => {
  cli.agent = 'claude-code'
  cli.screen = screen(0, 1, [false, false])
  cli.write.mockImplementationOnce(() => { cli.screen = screen(0, 1, [true, true]) })
  await expect(deliverQuestion(request('1'), target)).rejects.toMatchObject({ reason: 'questionUnverified' })
  expect(keys()).toEqual([' '])
})

test('a local key during navigation invalidates the response, even if the screen looks right', async () => {
  cli.write.mockImplementationOnce(() => {
    cli.screen = screen(1)
    useTerminalTypingStore.getState().noteInput('t', '\x1b[B')
  })
  await expect(deliverQuestion(request('2'), target)).rejects.toMatchObject({ reason: 'questionUnverified' })
  expect(keys()).toEqual(['\x1b[B'])
})

test('a checked Claude review cannot substitute an earlier pick', async () => {
  cli.agent = 'claude-code'
  cli.write.mockImplementationOnce(() => { cli.screen = screen(0, 2) })
  await deliverQuestion(request('1'), target)
  cli.write.mockImplementationOnce(() => {
    cli.screen = {
      ...screen(0, 3), form: { mode: 'review', page: 3, total: 2, options: [], question: 'First: Two\nSecond: One' },
    }
  })
  await expect(deliverQuestion(request('1'), target)).rejects.toMatchObject({ reason: 'questionUnverified' })
  expect(form()).toBeUndefined()
  expect(keys()).toEqual(['\r', '\r'])
})

test.each([false, true])('receipt check carries earlier choices only for this watch (reset=%s)', async reset => {
  cli.write.mockImplementationOnce(() => { cli.screen = screen(1, 2) })
  await deliverQuestion(request('1'), target)
  if (reset) clearQuestionForms()
  cli.write.mockImplementationOnce(() => { cli.screen = undefined; cli.submitted = true })
  await deliverQuestion(request('2'), target)
  expect(cli.result.mock.calls[0][3]).toEqual(reset ? undefined : [
    { question: 'Where?', labels: ['One'] }, { question: 'Where?', labels: ['Two'] },
  ])
})
