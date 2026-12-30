import { describe, expect, it } from 'vitest'
import { questionResult, questionScreen } from './question-screen'
import { detectorMessageField, heldScreen, remoteInput, remoteMenu, type RemoteScreen } from './remote-input'

const screen = (rows: string[], extra: Partial<RemoteScreen> = {}): RemoteScreen =>
  ({ rows, plain: i => rows[i].replace(/ (?:Add notes|Type your answer(?: \(optional\))?)$/, ''), cols: 100,
    cursor: rows.map(r => r.includes('›')).lastIndexOf(true), ...extra })
const codex = (rows: string[], paste?: string) => questionScreen('codex', screen(rows), paste)
const rule = '─'.repeat(100)
// Layouts from openai/codex rust-v0.180.0 tui/src/{bottom_pane,chatwidget}/**/snapshots.
const sync = ['  Question 1/2 (2 unanswered)', '  Pick a route.', '',
  '  › 1. Fast  Direct.', '    2. Slow  Includes stops.', '',
  '  tab to add notes | enter to submit answer', '  ←/→ to navigate questions | esc to interrupt']
const side = ['  1 of 2', '  Pick a route.', '', '  › 1. Fast',
  '    2. Slow', '       via the coast', '    3. Other', '',
  '  enter submit   ⌃] skip   ⇧→ main prompt   ⇧← next question']

describe('Codex question screen', () => {
  it('distinguishes steps, notes and the final submit action', () => {
    const first = codex(sync)!
    expect(first).toMatchObject({ selected: 0, unanswered: 2, form: { mode: 'single', page: 1, total: 2, notes: true } })
    expect(first.form.options[1]).toEqual({ id: '2', label: 'Slow', description: 'Includes stops.' })
    const note = [...sync.slice(0,6), '  › Add notes', '  tab or esc to clear notes | enter to submit answer']
    expect(codex(note)).toMatchObject({ notesActive: true, context: first.context })
    note[6] = '  › arrive early'
    expect(codex(note)).toBeUndefined()
    expect(codex(note, 'arrive early')).toMatchObject({ context: first.context, text: 'arrive early' })
    const text = ['Question 2/2 (1 unanswered)', 'Destination?', '', '  › Type your answer (optional)', '',
      'enter to submit all | ⌃p / ⌃n change question | esc to interrupt']
    expect(codex(text)?.form).toMatchObject({ mode: 'text', page: 2, total: 2, all: true })
    expect(codex(['Question 2/2 (2 unanswered)', ...text.slice(1)])).toBeUndefined()
  })
  it('reads asynchronous choices with their own Other row', () => {
    const live = codex(side)!
    expect(live).toMatchObject({ async: true, form: { mode: 'single', page: 1, total: 2, other: true } })
    expect(live.form.options.map(o => o.label)).toEqual(['Fast', 'Slow via the coast'])
    const free = [...side.slice(0,3),'  Type your answer','',side[8]]
    expect(questionScreen('codex', screen(free, {cursor: 3}))?.form.mode).toBe('text')
    expect(codex(side.map(r => r.replace('1. Fast','1. Other').replace('3. Other','3. Other (write an answer)')))?.form.options[0].label).toBe('Other')
    const other = side.map(r => r.replace('› 1.', '  1.').replace('  3.', '› 3.'))
    expect(codex(other)?.selected).toBe(2)
    expect(codex(other, 'Other')).toBeUndefined()
    const changed = other.map(r => r.replace('Other', 'Train'))
    expect(codex(changed)).toBeUndefined()
    expect(codex(changed, 'Train')).toMatchObject({ text: 'Train', context: live.context })
    expect(questionScreen('codex', screen(free, {cursor: 3}), 'Type your answer')).toBeUndefined()
  })
  it('requires a current side banner and a proven ordinary composer for opening', () => {
    const sidePane = ['1 question', 'shift+← to answer', '• Running tools', rule, '› Ask Codex to do anything', rule,
      rule, 'GPT-6.3 Astra medium · weekly 75% left · 197K used · 23.9M', 'in · 55K out [Main] [default]',
      rule, '────────────────────────────', '← for agents · ? for shortcuts', '⚠ 1 warning  f2 to view']
    expect(questionScreen('codex', screen(sidePane, { cols: 60, cursor: 4, plain: i => i === 4 ? '›' : sidePane[i] }))?.form.mode).toBe('opener')
    const rows = ['• Queued follow-up inputs', '  ? 2 questions', '    ⇧← to answer', rule, '›', rule, '? for shortcuts']
    expect(codex(rows)?.form.mode).toBe('opener')
    expect(remoteInput('codex', screen(rows)).input).toBe('message')
    expect(codex(rows.slice(0,3))).toBeUndefined()
    expect(codex(rows.map(r => r.replace('⇧←','⇧↑')))).toBeUndefined()
  })
  it('rejects clipping, ambiguous, stale and mixed prompts and guards message paths', () => {
    for (const bad of [sync.slice(1), sync.slice(0,-1), [...sync, 'Allow command?'],
      sync.map(r=>r.replace('Slow','Fast')), sync.map(r=>r.replace('Slow','S\u202elow')),
      sync.map(r=>r.replace('enter','⌃j')), sync.map(r=>r.replace('unanswered)','unanswered) · auto-resolves in 3s')),
      side.map(r=>r.replace('    2.','  › 2.')), side.map(r=>r.replace('2.','3.')),
      side.map(r=>r.replace('⇧→','option 1/4  ⇧→')), [...side,'› draft', '? for shortcuts']])
      expect(codex(bad)).toBeUndefined()
    for (const rows of [sync, side, side.slice(0,-1), sync.slice(0,-2)]) {
      const current = screen(rows)
      expect(remoteInput('codex',current).composer).toBeUndefined()
      expect(heldScreen('codex',current)?.kind).toBe('dialog')
      expect(remoteMenu('codex',current)).toBeUndefined()
    }
  })
  it('pins the entire active side panel and falls back on partial or requested screens', () => {
    const make = (tick: string, rows = side, cols = 100) => screen([tick, '', ...rows], { cols })
    const key = (view: RemoteScreen) => remoteInput('codex', view).context
    const a = make('Working'), b = make('More output')
    expect(key(a)).toBe(key(b))
    expect(heldScreen('codex', a)?.view).toBe(key(a))
    expect(heldScreen('codex', a, true)?.view).not.toBe(heldScreen('codex', b, true)?.view)
    expect(key(a)).not.toBe(key(make('Working', side, 96)))
    expect(key(a)).not.toBe(key(make('Working', side.map(s => s.replace('route', 'file')))))
    expect(key(a)).not.toBe(key(make('Working', side.map(s => s.replace('1 of 2', '1 of 3')))))
    const partial = side.slice(0, -1)
    expect(key(make('Working', partial))).not.toBe(key(make('More output', partial)))
  })
  it('requires new matching Codex side receipts even when question and answer wrap', () => {
    const result = ['? Pick a', '  route.', '  • Slow via', '    the coast']
    const check = (rows: string[], old: string[] = []) =>
      questionResult(rows, codex([...old, '', ...side])!, ['Slow via the coast'])
    expect(check(result)).toBe(true)
    expect(check(result.slice(0,-1))).toBe(false)
    expect(check([...result.slice(0,-1), '    the city'])).toBe(false)
    expect(check(result, ['? Pick a route.', '  • Slow via the coast'])).toBe(false)
    expect(check(result, result)).toBe(false)
  })
  it('requires fresh matching answer evidence', () => {
    const one = ['Question 1/1 (1 unanswered)', ...sync.slice(1,6), 'tab to add notes | enter to submit answer | esc to interrupt']
    const result = ['• Questions 1/1 answered','  • Pick a route.', '    answer: Fast']
    expect(questionResult(result, codex(one)!, ['Fast'])).toBe(true)
    expect(questionResult(result, codex(one)!, ['Slow'])).toBe(false)
    expect(questionResult(result, codex([...result,...one])!, ['Fast'])).toBe(false)
    expect(questionResult(result, codex([...result.slice(0,2),'answer: Slow',...one])!, ['Fast'])).toBe(true)
    expect(questionResult(['›','? for shortcuts'], codex(one)!, ['Fast'])).toBe(false)
  })
  it('matches all the answers and their order in a Codex 0.180.0 batch receipt', () => {
    const page = codex(['Question 2/2 (1 unanswered)', 'Second route?', '', '  › 1. Fast               Direct.',
      '    2. Slow               Includes stops.', '    3. None of the above  Optionally, add details in notes (tab)', '',
      '  tab to add notes | enter to submit all | ←/→ to navigate questions | esc to interrupt'])!
    const result = ['• Questions 2/2 answered','  • First route?', '    answer: Slow', '  • Second route?', '    answer: Fast']
    const batch = [{ question: 'First route?', labels: ['Slow'] }, { question: 'Second route?', labels: ['Fast'] }]
    expect(questionResult(result, page, ['Fast'], batch)).toBe(true)
    expect(questionResult(result, page, ['Fast'])).toBe(false)
    expect(questionResult(result, page, ['Fast'], batch.slice().reverse())).toBe(false)
    expect(questionResult(result.map(r => r.replace('Slow','Fast')), page, ['Fast'], batch)).toBe(false)
  })
})

// Sanitized 100-column captures from Claude Code 2.1.358 against an offline model.
const header = '  Ask  Destination ✔   Extras   Submit'
const multiple = [rule,header,'','  What should it include?', '  ❯ 1. [ ] Summary', '           First option here',
  '    2. [ ] Charts', '           Second option here', '    3. [ ] Type something else', '       Next', '',
  '  ↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel']
const shape = [{ options: 2, multiSelect: false }, { options: 2, multiSelect: true }]
const claude = (rows: string[], active = 'Extras', choice = shape) =>
  questionScreen('claude-code', screen(rows, { activeTab: () => active, choice }))

describe('Claude Code question screen', () => {
  it('lets the detector retire a stale hook after Esc without giving Remote early access', () => {
    const active = screen(multiple, { choice: shape })
    expect(detectorMessageField('claude-code', active)).toBe(false)
    const after = screen([rule, '❯ ', rule, '? for shortcuts'], { choice: shape, cursor: 1 })
    expect(detectorMessageField('claude-code', after)).toBe(true)
    expect(remoteInput('claude-code', after).composer).toBeUndefined()
    expect(heldScreen('claude-code', after)?.kind).toBe('dialog')
    expect(remoteInput('claude-code', { ...after, choice: undefined }).composer?.empty).toBe(true)
  })
  it('pins the active tab and toggles only the checked set', () => {
    const current = claude(multiple)!
    expect(current).toMatchObject({ toggle: 'space', confirm: -1, selected: 0, priorAnswered: true,
      form: { mode: 'multiple', page: 2, total: 2, question: 'What should it include?' } })
    const checked = multiple.map(r => r.replace('Extras', 'Extras ✔').replace('[ ] Charts','[✔] Charts'))
    const after = claude(checked, 'Extras ✔')!
    expect(after.context).toBe(current.context)
    expect(after.view).not.toBe(current.view)
    expect(after.form.options[1]).toMatchObject({ label: 'Charts', checked: true, description: 'Second option here' })
    expect(claude(multiple,'Destination ✔')).toBeUndefined()
    expect(claude(multiple, 'Extras', [])).toBeUndefined()
    expect(claude(multiple.slice(0,-1))).toBeUndefined()
    expect(claude(multiple.map(r => r.replace('2. [ ] Charts','3. [ ] Charts')))).toBeUndefined()
  })
  it('uses the dedicated Submit row for a standalone checkbox question', () => {
    const one = multiple.map(r => r.replace(header, '  Ask · Extras').replace('←/→ to switch · ','').replace('Next','Submit'))
    const active = one.map(r => r.replace('❯ 1. [ ]','  1. [✔]').replace('       Submit','  ❯    Submit')
      .replace('space to toggle','enter to confirm'))
    const current = claude(one, '', shape.slice(1))!
    expect(current.confirm).toBe(3)
    expect(claude(active, '', shape.slice(1))).toMatchObject({ selected: 3, context: current.context })
  })
  it('shows only a complete review with Submit selected and matches the receipt', () => {
    const review = [rule, header.replace('Extras','Extras ✔'), '', '  Destination:  Downloads',
      '  Extras:       Summary, Charts', '', '  ❯ 1. Submit answers', '    2. Cancel', '',
      '  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel']
    const current = claude(review, 'Submit')!
    expect(current).toMatchObject({ priorAnswered: true, form: { mode: 'review', all: true } })
    expect(claude(review.filter(r => !r.includes('Downloads')), 'Submit')).toBeUndefined()
    expect(claude(review.map(r => r.replace('❯ 1.', '  1.').replace('  2.', '❯ 2.')), 'Submit')).toBeUndefined()
    const result = ["● Answered Claude's questions:", '  ⎿  · Where should the report go? → Downloads',
      '     · What should it include? → Summary, Charts']
    const batch = [{ question: 'Where should the report go?', labels: ['Downloads'] },
      { question: 'What should it include?', labels: ['Summary', 'Charts'] }]
    expect(questionResult(result, current, [])).toBe(false)
    expect(questionResult(result, current, [], batch)).toBe(true)
    expect(questionResult(result, current, [], batch.slice(0,1))).toBe(false)
    expect(questionResult(result.slice(0,2), current, [], batch)).toBe(false)
  })
  it('keeps only the real options, including the legacy layout', () => {
    const rows = [rule,'  Ask · Destination', '', '  Where should the report go?', '  ❯ 1. Downloads',
      '       First option here', '    2. Desktop', '       Second option here', '    3. Type something else',
      '', '  ↑/↓ to navigate · enter to select · esc to cancel']
    expect(claude(rows, '', shape.slice(0,1))?.form.options.map(o => o.label)).toEqual(['Downloads','Desktop'])
    const first = rows.map(r => r.replace('Ask · Destination', 'Ask  Destination   Extras   Submit')
      .replace('enter to select', '←/→ to switch · enter to select'))
    expect(claude(first, ' Destination ')).toMatchObject({ selected: 0, headers: ['Destination', 'Extras'], form: { page: 1, total: 2 } })
    expect(claude(first, '')).toBeUndefined()
    const legacy = [rule, ' ☐ Auth', 'Which approach?', '❯ 1. JWT', '     Stateless tokens', '  2. Session', '  3. Type something.',
      rule, '  4. Chat about this', 'Enter to select · ↑/↓ to navigate · Esc to cancel']
    expect(claude(legacy, '', shape.slice(0,1))?.form.options).toHaveLength(2)
  })
})
