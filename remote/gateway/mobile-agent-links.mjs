import assert from 'node:assert/strict'
import { history, inventory } from './mobile-fixture.mjs'

const card = (key, name) => ({
  key, role: 'tool', text: 'Subagent', activity: { kind: 'subagent', action: 'spawn', state: 'requested', name },
})
const first = 'a'.repeat(64)
const nested = 'b'.repeat(64)

export function registerAgentLinks(mobile) {
  for (const agent of ['codex', 'claude-code']) {
    const snapshot = inventory()
    Object.assign(snapshot.workspaces[0].panes[1], { agent, agentTree: true })
    const codex = agent === 'codex'
    const name = codex ? 'review' : 'Review permissions'
    const model = codex ? 'gpt-6.3-astra' : 'claude-opus-4-6'
    const agents = [
      { id: first, model, effort: 'high', title: codex ? 'review (Ada)' : name, state: 'completed' },
      { id: nested, model: 'child-only', parent: first, title: 'Nested', state: 'running' },
      { id: 'c'.repeat(64), model: 'ambiguous', title: 'Repeat', state: 'completed' },
      { id: 'd'.repeat(64), title: 'Repeat', state: 'running' },
    ]
    mobile(agent + ' cards open completed and nested agents only for unique direct children', async f => {
      const { page } = f
      f.content = (_, data) => ({ ...data, page: { found: true, truncated: false, messages: [
        card('1', name), card('2', 'Nested'), card('3', 'Repeat'), card('4'), card('5', 'Ada'),
      ] } })
      await page.getByText('Remote access', { exact: true }).tap()
      const open = title => page.getByRole('button', { name: 'Open agent ' + title, exact: true })
      await open(name).waitFor()
      assert.equal(await open(name).getAttribute('aria-description'), model + ' · high')
      assert.equal(await page.locator('.subagent-settings').first().textContent(), model + ' · high')
      assert.equal(await page.getByText('ambiguous', { exact: true }).count(), 0)
      assert.equal(await page.getByText('child-only', { exact: true }).count(), 0)
      assert.equal(await page.locator('.subagent-event button').count(), codex ? 3 : 2)
      if (codex) await open('Ada').waitFor()
      await page.getByRole('button', { name: 'Choose agent Repeat' }).tap()
      const dialog = page.getByRole('dialog', { name: 'Agents' })
      await dialog.getByRole('button', { name: 'Repeat', exact: true }).nth(1).waitFor()
      agents[2].title = 'Reassigned'
      agents.push({ id: 'e'.repeat(64), title: 'Repeat', role: 'New match', state: 'running' })
      await dialog.getByRole('button', { name: 'Refresh agents' }).tap()
      await dialog.getByText('New match', { exact: true }).waitFor()
      assert.equal(await dialog.getByRole('button', { name: 'Reassigned' }).count(), 0)
      await dialog.getByRole('button', { name: 'Close agents' }).tap()
      await open(name).tap()
      await open('Nested').waitFor()
      assert.equal(await open('Nested').getAttribute('aria-description'), 'child-only')
      await open('Nested').tap()
      await page.getByText('Nested conversation', { exact: true }).waitFor()
      assert.equal(await page.locator('textarea').count(), 0)
    }, { snapshot, respond(q) {
      assert.equal(q.op, 'agent.tree')
      if (!q.branch) return { agents, partial: true }
      if (q.branch === first) return { agents, page: { found: true, truncated: false, messages: [card('6', 'Nested')] } }
      assert.equal(q.branch, nested)
      return { agents, ...history('Nested conversation', '7') }
    } })
  }
}
