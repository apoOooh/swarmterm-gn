import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const lists = f => f.requests.filter(q => q.op === 'session.list')
const splits = f => f.requests.filter(q => q.op === 'session.split')
const row = { id: 'one', name: 'Earlier project', agent: 'claude-code', updatedAtMs: 1800000000000 }
const original = { ...row, account: 'pro', accounts: ['pro'] }
const shared = { ...row, shared: true, accounts: ['default', 'pro'] }

async function picker(f, list) {
  const { page } = f
  await page.setViewportSize({ width: 320, height: 680 })
  const snapshot = inventory()
  snapshot.workspaces[0].name = 'Project'
  snapshot.splitResumeAvailable = snapshot.resumeCatalogAvailable = true
  snapshot.launch = [
    { agent: 'codex', accounts: [{ id: 'codex', name: 'Default' }] },
    { agent: 'claude-code', accounts: ['Default', 'One', 'Two', 'Three', 'Four', 'Pro']
      .map(name => ({ name, id: name.toLowerCase() })) },
  ]
  f.respond = q => q.op === 'session.list' ? list(q) : { error: 'Refresh to try again.' }
  f.snapshot = snapshot
  await f.push(snapshot)
  await button(page, 'New session in Project').tap()
  const dialog = page.getByRole('dialog', { name: 'New session' })
  await button(dialog, 'Resume existing').tap()
  return dialog
}

export function registerResume(mobile) {
  mobile('resume picker searches all accounts including profiles with no pane', async f => {
    const dialog = await picker(f, ({ resumeQuery: query }) =>
      query?.search === 'project' && query.account === 'pro' ? { recent: [original] } : { recent: [] })
    await f.untilRequest(rows => rows.some(q => q.op === 'session.list'))
    assert.deepEqual(lists(f)[0].resumeQuery, { refresh: true })
    assert.equal(await dialog.getByLabel('Filter by account').inputValue(), '')
    assert.equal(await dialog.getByLabel('Filter by agent').inputValue(), '')
    await dialog.getByLabel('Filter by agent').selectOption('claude-code')
    await dialog.getByLabel('Filter by account').selectOption('pro')
    await dialog.getByLabel('Search recent sessions').fill('project')
    await dialog.getByRole('button', { name: /Earlier project.*Pro/ }).tap()
    assert.deepEqual(lists(f).at(-1).resumeQuery, { agent: 'claude-code', account: 'pro', search: 'project' })
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
    await button(dialog, 'Resume in new pane').tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'session.split'))
    const [request] = splits(f)
    assert.deepEqual(request, { id: request.id, op: 'session.split', workspaceId: 'w', paneId: 'other',
      generation: 'g2', agent: 'claude-code', recentId: 'one', account: 'pro' })
  })

  mobile('resume picker keeps a verified account independent of the filter and confirms transfer', async f => {
    const dialog = await picker(f, ({ resumeQuery }) => ({
      recent: resumeQuery.account ? [{ ...shared, account: 'pro', transferable: true }] : [],
    }))
    await dialog.getByLabel('Filter by account').selectOption('default')
    await dialog.getByRole('button', { name: /Pro \(original\)/ }).tap()
    const account = dialog.getByLabel('Launch account')
    const resume = button(dialog, 'Resume in new pane')
    assert.equal(await account.inputValue(), 'pro')
    assert.ok(await resume.isEnabled())
    await account.selectOption('default')
    assert.ok(await resume.isDisabled())
    await dialog.getByLabel('Confirm resuming with Default').check()
    assert.ok(await resume.isEnabled())
    await account.selectOption('four')
    assert.ok(await resume.isDisabled())
    await dialog.getByText(/Conversation history may be shared/).waitFor()
    await dialog.getByLabel('Confirm transferring this conversation to Four').check()
    await dialog.getByText('Launch with Four').waitFor()
    await resume.tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'session.split'))
    assert.equal(splits(f)[0].account, 'four')
    assert.equal(splits(f)[0].confirmed, true)
  })

  mobile('resume picker requires explicit shared account choice and never offers unchecked destinations', async f => {
    const dialog = await picker(f, () => ({ recent: [shared] }))
    await dialog.getByRole('button', { name: /Shared · Default, Pro/ }).tap()
    const account = dialog.getByLabel('Launch account')
    const resume = button(dialog, 'Resume in new pane')
    assert.deepEqual(await account.locator('option').allTextContents(), ['Choose an account', 'Default', 'Pro'])
    assert.equal(await account.inputValue(), '')
    assert.ok(await resume.isDisabled())
    await account.selectOption('pro')
    assert.ok(await resume.isDisabled())
    await dialog.getByLabel('Confirm resuming with Pro').check()
    await resume.tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'session.split'))
    assert.equal(splits(f)[0].account, 'pro')
    assert.equal(splits(f)[0].confirmed, true)
    await dialog.getByText('Refresh the list before resuming.').waitFor()
    assert.ok(await resume.isDisabled())
    await button(dialog, 'Refresh').tap()
    await f.untilRequest(rows => rows.filter(q => q.resumeQuery?.refresh).length === 2)
    await dialog.getByRole('button', { name: /Shared · Default, Pro/ }).tap()
    assert.equal(await account.inputValue(), '')
    assert.ok(await resume.isDisabled())
  })

  mobile('resume picker merges new memberships beyond forty while retaining divergent conversations', async f => {
    const first = Array.from({ length: 39 }, (_, i) => ({ ...original, id: 'old' + i, name: 'Session ' + i }))
    const dialog = await picker(f, ({ resumeQuery }) => resumeQuery.cursor ? {
      recent: [shared, { ...original, id: 'divergent' }, { ...row, id: 'large', name: 'Size', unavailable: 'Too large to verify.' }],
      resumeProgress: { scanned: 44, skipped: 1, complete: true },
    } : {
      recent: [...first, original], note: 'Skipped one unreadable file.',
      resumeProgress: { scanned: 41, skipped: 1, complete: false, cursor: 'next' },
    })
    await dialog.getByLabel('Filter by account').selectOption('pro')
    await dialog.getByText('Skipped one unreadable file.').waitFor()
    await dialog.getByText(/41 scanned · 1 skipped/).waitFor()
    const titles = dialog.getByRole('button', { name: /Earlier project/ })
    await titles.tap()
    await button(dialog, 'Load more').tap()
    await dialog.getByText(/44 scanned · 1 skipped/).waitFor()
    assert.deepEqual(lists(f).at(-1).resumeQuery, { account: 'pro', cursor: 'next' })
    assert.equal(await titles.count(), 2)
    assert.equal(await dialog.getByRole('button', { name: /Session \d/ }).count(), 39)
    assert.equal(await button(dialog, 'Load more').count(), 0)
    assert.ok(await button(dialog, 'Resume in new pane').isDisabled())
    assert.ok(await dialog.getByRole('button', { name: /Too large to verify/ }).isDisabled())
    await titles.last().tap()
    await button(dialog, 'Resume in new pane').tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'session.split'))
    assert.equal(splits(f)[0].recentId, 'divergent')
  })

  mobile('resume picker keeps searching through empty filtered pages, with pause and continuation', async f => {
    const empty = (cursor, scanned) => ({
      recent: [], resumeProgress: { scanned, skipped: 0, cursor, complete: false },
    })
    const dialog = await picker(f, ({ resumeQuery: q }) => {
      if (!q.search) return { recent: [original] }
      if (!q.cursor) return empty('first', 10)
      if (q.cursor === 'first') return undefined
      if (q.cursor === 'second') return empty('third', 30)
      return { recent: [original], resumeProgress: { scanned: 40, skipped: 0, complete: true } }
    })
    await dialog.getByLabel('Filter by account').selectOption('pro')
    await dialog.getByLabel('Search recent sessions').fill('earlier')
    await f.untilRequest(rows => rows.some(q => q.resumeQuery?.cursor === 'first'))
    await dialog.getByText(/10 scanned/).waitFor()
    await button(dialog, 'Pause').tap()
    await f.push({ id: lists(f).at(-1).id, ...empty('second', 20) })
    await dialog.getByText(/20 scanned/).waitFor()
    await button(dialog, 'Load more').tap()
    await dialog.getByText(/40 scanned/).waitFor()
    await dialog.getByRole('button', { name: /Earlier project/ }).waitFor()
    assert.deepEqual(lists(f).slice(-3).map(q => q.resumeQuery),
      ['first', 'second', 'third'].map(cursor => ({ account: 'pro', search: 'earlier', cursor })))
  })

  mobile('resume picker ignores late search responses and keeps the original expiry time', async f => {
    await f.page.clock.install()
    const dialog = await picker(f, ({ resumeQuery: q }) => q.search === 'old' ? undefined : { recent: [original] })
    await dialog.getByRole('button', { name: /Earlier project/ }).waitFor()
    await f.page.clock.fastForward(65000)
    const search = dialog.getByLabel('Search recent sessions')
    await search.fill('old')
    await f.untilRequest(rows => rows.some(q => q.resumeQuery?.search === 'old'))
    const old = lists(f).at(-1).id
    await search.fill('earlier')
    await dialog.getByRole('button', { name: /Earlier project/ }).tap()
    const resume = button(dialog, 'Resume in new pane')
    assert.ok(await resume.isEnabled())
    await f.push({ id: old, recent: [shared] })
    await f.page.clock.fastForward(56000)
    await dialog.getByText('Refresh the list before resuming.').waitFor()
    assert.equal(await dialog.getByText(/Shared ·/).count(), 0)
    assert.ok(await resume.isDisabled())
  })

  mobile('resume picker honors the remaining lifetime reported by the PC on continuation', async f => {
    await f.page.clock.install()
    const dialog = await picker(f, ({ resumeQuery: q }) => q.cursor ? {
      recent: [original], resumeProgress: { scanned: 50, skipped: 0, remainingMs: 18000, complete: true },
    } : {
      recent: [shared], resumeProgress: { scanned: 40, skipped: 0, remainingMs: 120000, cursor: 'next', complete: false },
    })
    await button(dialog, 'Load more').tap()
    await dialog.getByText(/50 scanned/).waitFor()
    await dialog.getByRole('button', { name: /Earlier project/ }).tap()
    assert.ok(await button(dialog, 'Resume in new pane').isEnabled())
    await f.page.clock.fastForward(19000)
    await dialog.getByText('Refresh the list before resuming.').waitFor()
    assert.ok(await button(dialog, 'Resume in new pane').isDisabled())
  })

  mobile('resume picker navigates only to the current pane generation without a new launch', async f => {
    const target = { ...row, agent: 'codex', account: 'codex', open: { workspaceId: 'w', paneId: 'p', generation: 'g1' } }
    const dialog = await picker(f, () => ({ recent: [target, {
      ...target, id: 'stale', name: 'Replaced pane', open: { ...target.open, generation: 'old' },
    }] }))
    await dialog.getByText('Go to pane').waitFor()
    assert.ok(await dialog.getByRole('button', { name: /Replaced pane.*Pane changed/ }).isDisabled())
    await dialog.getByText('Go to pane').tap()
    await dialog.waitFor({ state: 'hidden' })
    await f.page.getByText('All tests passed.').waitFor()
    const watch = f.requests.findLast(q => q.op === 'watch')
    assert.equal(watch.paneId, 'p')
    assert.equal(watch.generation, 'g1')
    assert.equal(splits(f).length, 0)
  })

  mobile('resume picker revocation invalidates the chosen account instead of launching Default', async f => {
    const dialog = await picker(f, () => ({ recent: [original] }))
    await dialog.getByRole('button', { name: /Earlier project/ }).tap()
    f.snapshot.launch[1].accounts.pop()
    await f.push(f.snapshot)
    await dialog.waitFor({ state: 'hidden' })
    await f.page.getByText(/Accounts changed/).waitFor()
    assert.equal(splits(f).length, 0)
  })

  mobile('resume picker still asks for an unknown owner with one compatible account', async f => {
    const dialog = await picker(f, () => ({ recent: [
      { ...row, accounts: ['pro'] },
      { ...original, id: 'stale', name: 'Stale', accounts: ['pro', 'removed'], transferable: true },
    ] }))
    await dialog.getByRole('button', { name: /Owner unknown/ }).tap()
    const account = dialog.getByLabel('Launch account')
    assert.equal(await account.inputValue(), '')
    assert.ok(await dialog.getByRole('button', { name: /Stale.*Account unavailable/ }).isDisabled())
    await account.selectOption('pro')
    assert.ok(await button(dialog, 'Resume in new pane').isDisabled())
    await dialog.getByLabel('Confirm resuming with Pro').check()
    assert.ok(await button(dialog, 'Resume in new pane').isEnabled())
  })
}
