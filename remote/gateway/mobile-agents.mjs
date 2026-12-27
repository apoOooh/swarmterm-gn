import assert from 'node:assert/strict'
import { history, inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const item = (page, text) => page.getByText(text, { exact: true })
const menu = page => page.getByRole('dialog', { name: 'Agents' })
const trail = page => page.getByRole('navigation', { name: 'Agent breadcrumb' })
const first = 'a'.repeat(64)
const second = 'b'.repeat(64)
const third = 'c'.repeat(64)
const nodes = () => [
  { id: first, title: 'Review permissions', role: 'Reviewer', model: 'gpt-6.3-astra', effort: 'medium',
    startedAt: Date.now() - 124000, state: 'running' },
  { id: second, parent: first, title: 'Check inherited access', state: 'completed',
    startedAt: Date.now() - 100000, endedAt: Date.now() - 58000 },
  { id: third, title: 'Another task', state: 'unknown' },
]
function paired(agent = 'codex') {
  const snapshot = inventory()
  Object.assign(snapshot.workspaces[0].panes[1], { agent, agentTree: true })
  const agents = nodes()
  return { snapshot, respond(q) {
    assert.equal(q.op, 'agent.tree')
    assert.equal(q.workspaceId, 'w')
    assert.equal(q.paneId, 'p')
    assert.equal(q.generation, 'g1')
    if (!q.branch) return { agents }
    if (q.before) {
      assert.equal(q.before, 'older')
      assert.equal(q.branch, first)
      return { agents, ...history('Earlier child response', '1') }
    }
    assert.ok([first, second, third].includes(q.branch))
    return { agents, ...history(q.branch === first ? 'Parent agent reply' : 'Nested reply', '2',
      q.branch === first ? 'older' : undefined) }
  } }
}
async function enter(page) {
  await page.setViewportSize({ width: 320, height: 640 })
  await item(page, 'Remote access').tap()
  await item(page, 'All tests passed.').waitFor()
}
async function visit(page, count, name) {
  await button(page, count ? 'Agents (' + count + ')' : 'Agents (0 active)').tap()
  if (name === 'Check inherited access') {
    if (!count) await item(menu(page), 'All agents completed.').waitFor()
    await menu(page).getByRole('switch', { name: 'Show completed' }).tap()
  }
  await button(menu(page), name).tap()
}
export function registerAgents(mobile) {
  mobile('search in chat follows the active subagent only', async ({page})=>{
    await enter(page)
    await visit(page,2,'Review permissions')
    await button(page,'Search in chat').tap()
    await page.getByLabel('Search messages').fill('earlier child')
    await page.getByText('1 of 1',{exact:true}).waitFor()
    await button(page,'All results').tap()
    await item(page,'Earlier child').waitFor()
    await page.goBack()
    await page.locator('.find-results').waitFor({state:'detached'})
    await page.setViewportSize({width:320,height:320})
    await button(page,'All results').tap()
    const cancel=button(page,'Cancel')
    const bounds=await cancel.boundingBox()
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=320 && bounds.y>=0 && bounds.y+bounds.height<=320)
    await cancel.tap()
    await trail(page).waitFor()
  },paired())
  mobile('quoted reply from a read-only subagent returns to the main draft', async f => {
    const {page} = f
    await enter(page)
    const field = page.getByLabel('Message codex')
    await field.fill('Keep this parent draft')
    await visit(page, 2, 'Review permissions')
    await button(page, 'Quote in main chat').tap()
    await page.locator('.reply-preview').getByText('Parent agent reply').waitFor()
    assert.match(await page.locator('.reply-preview').innerText(), /Review permissions/)
    assert.equal(await field.inputValue(), 'Keep this parent draft')
    assert.ok(!f.requests.some(q=>q.op==='prompt.send'))
  }, paired())
  for (const agent of ['codex', 'claude-code']) mobile(agent + ' live header follows starts and completions without opening controls', async f => {
    const { page, snapshot } = f
    const pane = snapshot.workspaces[0].panes[1]
    await enter(page)
    await button(page, 'Agents (2)').waitFor()
    snapshot.launch = [{ agent, usageAvailable: true, accounts: [{ id: 'b', name: 'Work account' }] }]
    pane.account = { revision: 'r', current: 'b', canSwitch: true }
    pane.model = { name: 'New model', effort: 'high' }
    pane.status = 'working'
    f.respond = () => ({ agents: nodes().map(a => ({ ...a, state: 'completed' })) })
    pane.agentRevision = 1
    await f.push(snapshot)
    await button(page, 'Agents (0 active)').waitFor({ timeout: 3000 })
    assert.match(await page.locator('.session-meta').textContent(), /Work account.*New model · high/)
    f.respond = () => ({ agents: nodes().slice(0, 1) })
    pane.agentRevision++
    await f.push(snapshot)
    await button(page, 'Agents (1)').waitFor({ timeout: 3000 })
    assert.equal(await menu(page).count(), 0)
  }, paired(agent))


  mobile('agent tree shows metadata, pages a read-only chat and navigates grandchildren without losing a draft', async f => {
    const { page } = f
    await enter(page)
    const field = page.getByLabel('Message codex')
    await field.fill('Keep this parent draft')
    await button(page, 'Agents (2)').tap()
    const dialog = menu(page)
    await button(dialog, 'Review permissions').waitFor()
    const toggle = dialog.getByRole('switch', { name: 'Show completed' })
    assert.equal(await toggle.isChecked(), false)
    const done = button(dialog, 'Check inherited access')
    assert.equal(await done.count(), 0)
    await toggle.tap()
    await done.waitFor()
    await toggle.tap()
    assert.equal(await done.count(), 0)
    await toggle.tap()
    if (process.env.AGENT_SCREEN) await page.screenshot({ path: process.env.AGENT_SCREEN + '-list.png' })
    const list = await dialog.innerText()
    for (const word of ['Reviewer', 'gpt-6.3-astra', 'medium', 'Running', '2m', 'Completed', '42s']) {
      assert.ok(list.toLowerCase().includes(word.toLowerCase()), word)
    }
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
    await dialog.getByRole('searchbox').fill('permission')
    assert.equal(await button(dialog, 'Another task').count(), 0)
    await button(dialog, 'Review permissions').tap()
    await item(page, 'Parent agent reply').waitFor()
    assert.equal(await field.isVisible(), false)
    await button(page, 'Earlier messages').tap()
    await item(page, 'Earlier child response').waitFor()
    await visit(page, 0, 'Check inherited access')
    await item(page, 'Nested reply').waitFor()
    assert.equal(await item(page, 'Parent agent reply').count(), 0)
    if (process.env.AGENT_SCREEN) await page.screenshot({ path: process.env.AGENT_SCREEN + '-child.png' })
    assert.ok(await trail(page).evaluate(el => el.scrollWidth <= el.clientWidth &&
      [...el.querySelectorAll('button')].every(b => b.getBoundingClientRect().left >= el.getBoundingClientRect().left)))
    assert.equal(await trail(page).locator('[aria-current=page]').innerText(), 'Check inherited access')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(window.history.state)), /permission|inherited|aaaaaa|draft/i)
    await page.goBack()
    await item(page, 'Parent agent reply').waitFor()
    await page.goForward()
    await item(page, 'Nested reply').waitFor()
    await button(trail(page), 'Review permissions').tap()
    await item(page, 'Parent agent reply').waitFor()
    await button(trail(page), 'Main chat').tap()
    await item(page, 'All tests passed.').waitFor()
    assert.equal(await field.inputValue(), 'Keep this parent draft')
    assert.ok(f.requests.every(q => ['watch', 'agent.tree'].includes(q.op)))
  }, paired())

  mobile('agent tree opens a Claude descendant directly and handles a missing transcript with retry', async f => {
    const { page } = f
    await enter(page)
    const original = f.respond
    f.respond = q => q.branch ? { error: 'Unavailable' } : original(q)
    await visit(page, 2, 'Check inherited access')
    await item(page, 'Agent conversation unavailable.').waitFor()
    f.respond = original
    await button(page, 'Retry').tap()
    await item(page, 'Nested reply').waitFor()
    await button(trail(page), 'Review permissions').tap()
    await item(page, 'Parent agent reply').waitFor()
    await button(trail(page), 'Main chat').tap()
    await page.getByLabel('Message claude-code').waitFor()
  }, paired('claude-code'))

  mobile('agent tree refreshes metadata and active child text, then ignores a late reply after leaving', async f => {
    const { page } = f
    await enter(page)
    await button(page, 'Agents (2)').tap()
    const original = f.respond
    f.respond = q => {
      const result = original(q)
      result.agents[0].title = 'Revised title'
      return result
    }
    await button(menu(page), 'Refresh agents').tap()
    await button(menu(page), 'Revised title').tap()
    await item(page, 'Parent agent reply').waitFor()
    f.respond = q => ({ ...original(q), ...history('Updated reply', '3') })
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await item(page, 'Updated reply').waitFor()
    const pending = Promise.withResolvers()
    f.respond = q => {
      if (!q.branch) return original(q)
      pending.resolve(q)
    }
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    const q = await pending.promise
    await button(trail(page), 'Main chat').tap()
    await item(page, 'All tests passed.').waitFor()
    await f.push({ id: q.id, ...original(q), ...history('Stale branch answer', '4') })
    await button(page, 'Agents (2)').waitFor()
    assert.equal(await item(page, 'Stale branch answer').count(), 0)
    assert.equal(await trail(page).count(), 0)
  }, paired())

  mobile('agent tree keeps verified text on a timeout and clears it on a refusal', async f => {
    const { page } = f
    await enter(page)
    await visit(page, 2, 'Review permissions')
    await item(page, 'Parent agent reply').waitFor()
    f.respond = () => ({ error: 'The PC did not answer. Try again.' })
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await item(page, 'Showing the last agent conversation received.').waitFor()
    assert.ok(await item(page, 'Parent agent reply').isVisible())
    f.respond = () => ({ error: 'No longer available' })
    await button(page, 'Retry').tap()
    await item(page, 'Agent conversation unavailable.').waitFor()
    assert.equal(await item(page, 'Parent agent reply').count(), 0)
  }, paired())

  mobile('agent tree tolerates a partial list and ignores a replaced pane on Forward', async f => {
    const { page, snapshot } = f
    const original = f.respond
    f.respond = () => ({ agents: [], partial: true })
    await enter(page)
    await button(page, 'Agents').tap()
    await item(menu(page), 'Some agents may be missing.').waitFor()
    f.respond = original
    await button(menu(page), 'Refresh agents').tap()
    await button(menu(page), 'Review permissions').tap()
    await item(page, 'Parent agent reply').waitFor()
    await page.goBack()
    await item(page, 'All tests passed.').waitFor()
    await button(page, 'Agents (2)').waitFor()
    const pane = snapshot.workspaces[0].panes[1]
    pane.generation = 'replacement'
    delete pane.agentTree
    await f.push(snapshot)
    await item(page, 'Session changed. Check the conversation before sending.').waitFor()
    await page.goForward()
    await item(page, 'Remote access').waitFor()
    assert.equal(await item(page, 'Parent agent reply').count(), 0)
    assert.equal(await trail(page).count(), 0)
  }, paired())

  mobile('agent tree scopes a new selection to the replacement generation', async f => {
    const { page, snapshot } = f
    await enter(page)
    await button(page, 'Agents (2)').waitFor()
    snapshot.workspaces[0].panes[1].generation = 'g2'
    f.respond = q => {
      assert.equal(q.generation, 'g2')
      return { agents: nodes(), ...(q.branch ? history('New generation', '5') : {}) }
    }
    await f.push(snapshot)
    await item(page, 'Session changed. Check the conversation before sending.').waitFor()
    await visit(page, 2, 'Review permissions')
    await item(page, 'New generation').waitFor()
    await button(trail(page), 'Main chat').tap()
    await page.getByLabel('Message codex').waitFor()
  }, paired())

  mobile('agent tree leaves older PCs alone and shows zero active agents for an empty tree', async f => {
    const { page, snapshot } = f
    await enter(page)
    assert.equal(f.requests.filter(q => q.op === 'agent.tree').length, 0)
    const requested = Promise.withResolvers()
    f.respond = () => {
      requested.resolve()
      return { agents: [] }
    }
    snapshot.workspaces[0].panes[1].agentTree = true
    await f.push(snapshot)
    await requested.promise
    await page.getByLabel('Message codex').fill('Still editable')
    const agents = page.getByRole('button', { name: 'Agents', exact: true })
    await agents.waitFor()
    assert.equal(await agents.innerText(), '0')
    await agents.tap()
    await page.getByRole('dialog', { name: 'Agents' }).waitFor()
  })
}
