import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const tasks = page => page.getByRole('dialog', { name: 'Tasks' })
const reads = f => f.requests.filter(q => q.op === 'tasks.get')
const capable = () => ({ snapshot: { ...inventory(), tasksAvailable: true } })
const row = ticket => ({ ticket, kind: 'build', state: 'running', urgent: true,
  cpus: 6, elapsedMs: 125000, privateBytes: 512 * 1024 ** 2, privateAgeMs: 1500 })
const sample = (fields = {}) => ({ tasks: {
  sampledAtMs: Date.now(), cpuPercent: 37.5, physicalTotalBytes: 16 * 1024 ** 3,
  physicalAvailableBytes: 6 * 1024 ** 3, capacity: 26, allocated: 6,
  running: 1, waiting: 0, truncated: false, rows: [row(1)], ...fields,
} })
const empty = () => sample({ running: 0, allocated: 0, rows: [] })
const open = async page => {
  await button(page, 'Tasks').tap()
  await tasks(page).waitFor()
  return tasks(page)
}

async function visible(page, show) {
  await page.evaluate(show => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: !show })
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: show ? 'visible' : 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  }, show)
}

export function registerTasks(mobile) {
  mobile('tasks require a fresh capability and cover empty and saved workspaces', async f => {
    const { page } = f
    await page.getByText('Update PC for Tasks').waitFor()
    assert.equal(await button(page, 'Tasks').count(), 0)
    await button(page, 'Update PC for Tasks').tap()
    await page.getByText(/Update SwarmTerm on the connected PC/).waitFor()
    await button(page, 'Close instructions').tap()
    assert.equal(reads(f).length, 0)
    await f.push({ ...f.snapshot, tasksAvailable: true, workspaces: [] })
    f.respond = () => empty()
    const dialog = await open(page)
    await dialog.getByText('No running or waiting tasks.').waitFor()
    await button(dialog, 'Close tasks').tap()
    await f.push({ ...inventory(undefined, true), tasksAvailable: true })
    await page.locator('.workspace-scope [aria-label="Saved"][aria-pressed=true]').waitFor()
    f.respond = () => sample({ running: 0, allocated: 0, rows: [], uninitialized: true })
    await open(page)
    await dialog.getByText('The task runner has not been used yet.').waitFor()
    await f.push(f.snapshot)
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await button(page, 'Tasks').count(), 0)
    assert.equal(reads(f).length, 2)
    assert.ok(f.requests.every(q => q.op === 'watch' || q.op === 'tasks.get'))
    for (const q of reads(f)) assert.deepEqual(Object.keys(q).sort(), ['id', 'op'])
  })

  mobile('tasks show distinct PC and runner readings and a bounded list at narrow and landscape sizes', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    const waiting = Array.from({ length: 99 }, (_, i) => ({
      ticket: i + 2, kind: 'test', state: 'waiting', urgent: false, cpus: 0, elapsedMs: 12000,
    }))
    f.respond = () => sample({ rows: [row(1), ...waiting], waiting: 114, truncated: true })
    await f.push({ ...f.snapshot, workspaces: [...f.snapshot.workspaces,
      { id: 'more', name: 'Another workspace', saved: false, panes: [] }] })
    await button(page, 'Collapse all workspaces').waitFor()
    const heading = page.locator('.workspace-heading')
    assert.ok(await heading.evaluate(el => el.scrollWidth <= el.clientWidth &&
      [...el.querySelectorAll('button')].every(button => button.offsetWidth >= 44 && button.offsetHeight >= 44)))
    const dialog = await open(page)
    await dialog.getByText('Showing 100 of 115 tasks.').waitFor()
    const cpu = await page.evaluate(() => (37.5).toLocaleString() + '%')
    for (const label of [cpu, '10 GiB of 16 GiB', '6 of 26', '1 running', '114 waiting', 'Urgent', '2m 5s · 6 logical CPUs'])
      await dialog.getByText(label, { exact: true }).waitFor()
    assert.match(await dialog.locator('li').first().innerText(), /Private memory · 512 MiB/)
    const queued = await dialog.locator('li').nth(1).innerText()
    assert.match(queued, /Waiting 12s/)
    assert.doesNotMatch(queued, /Private memory|logical CPUs/)
    assert.equal(await dialog.getByRole('listitem').count(), 100)
    if (process.env.REMOTE_TASKS_SCREEN) await page.screenshot({ path: process.env.REMOTE_TASKS_SCREEN })
    for (const [width, height] of [[320, 640], [640, 320]]) {
      await page.setViewportSize({ width, height })
      await dialog.locator('li').last().scrollIntoViewIfNeeded()
      const fit = await dialog.evaluate(el => {
        const area = el.querySelector('.tasks-body')
        const end = el.querySelector('li:last-child').getBoundingClientRect()
        const close = el.querySelector('button').getBoundingClientRect()
        const limit = el.querySelector('.tasks-timestamp strong').getBoundingClientRect()
        const body = area.getBoundingClientRect()
        return [el, area].every(node => node.scrollWidth <= node.clientWidth) &&
          body.height >= 120 && end.bottom <= body.bottom + 1 && close.top >= 0 &&
          close.height >= 44 && close.right <= innerWidth && limit.top >= body.bottom - 1 &&
          limit.bottom <= innerHeight && el.getBoundingClientRect().bottom <= innerHeight
      })
      assert.ok(fit, width + 'px')
    }
    await button(dialog, 'Close tasks').tap()
    assert.ok(await button(page, 'Tasks').evaluate(el => el === document.activeElement))
  }, capable())

  mobile('tasks never invent missing or stale statistics and retry an unavailable queue', async f => {
    const { page } = f
    f.respond = () => ({ error: 'Task monitor busy. Try again.' })
    const dialog = await open(page)
    await dialog.getByText('Task monitor busy. Try again.').waitFor()
    f.respond = () => sample({ cpuPercent: undefined, physicalAvailableBytes: undefined, capacity: undefined,
      rows: [{ ...row(1), privateAgeMs: 10001 }, { ...row(2), privateAgeMs: undefined }], running: 2 })
    await button(dialog, 'Retry').tap()
    await dialog.getByText('6 · capacity unavailable').waitFor()
    assert.equal(await dialog.getByText('Unavailable', { exact: true }).count(), 2)
    assert.equal(await dialog.getByText('Private memory · Unavailable', { exact: true }).count(), 2)
    assert.doesNotMatch(await dialog.innerText(), /512 MiB|0%|NaN/)
  }, capable())

  mobile('tasks preserve the draft and pane across Back and Escape in the wide directory', async f => {
    const { page } = f
    await page.setViewportSize({ width: 1024, height: 680 })
    await page.getByText('Remote access', { exact: true }).tap()
    await page.getByText('All tests passed.').waitFor()
    const field = page.getByLabel('Message codex')
    await field.fill('Stay in this pane')
    f.respond = () => sample()
    const dialog = await open(page)
    await dialog.getByText('Build #1').waitFor()
    await page.goBack()
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await field.inputValue(), 'Stay in this pane')
    await open(page)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    assert.ok(await button(page, 'Tasks').evaluate(el => el === document.activeElement))
    assert.equal(await field.inputValue(), 'Stay in this pane')
    assert.ok(f.requests.every(q => q.op === 'watch' || q.op === 'tasks.get'))
  }, capable())

  mobile('tasks ignore a closed dialog response, avoid overlapping reads and yield to messages', async f => {
    const { page } = f
    await page.setViewportSize({ width: 1024, height: 680 })
    await page.getByText('Remote access', { exact: true }).tap()
    await page.getByText('All tests passed.').waitFor()
    const first = Promise.withResolvers()
    f.respond = q => {
      if (q.op !== 'tasks.get') return {}
      if (reads(f).length === 1) { first.resolve(q); return }
      return empty()
    }
    const dialog = await open(page)
    await dialog.getByText('Reading tasks…').waitFor()
    const request = await first.promise
    await button(dialog, 'Close tasks').tap()
    await page.getByLabel('Message codex').fill('Still responsive')
    await button(page, 'Send').tap()
    await page.waitForFunction(() => document.querySelector('textarea').value === '')
    assert.equal(f.requests.filter(q => q.op === 'prompt.send').length, 1)
    await open(page)
    await dialog.getByText('Reading tasks…').waitFor()
    assert.equal(reads(f).length, 1)
    await f.push({ id: request.id, ...sample() })
    await dialog.getByText('No running or waiting tasks.').waitFor()
    assert.equal(await dialog.getByText('Build #1').count(), 0)
    assert.equal(reads(f).length, 2)
  }, capable())

  mobile('tasks poll after completion, pause in background, time out and retain the original timestamp', async f => {
    const { page } = f
    await page.clock.install()
    f.respond = () => sample()
    const dialog = await open(page)
    await dialog.getByText('Build #1').waitFor()
    const original = await dialog.locator('time').getAttribute('datetime')
    await visible(page, false)
    await page.clock.fastForward(5000)
    assert.equal(reads(f).length, 1)
    const pending = Promise.withResolvers()
    f.respond = q => { pending.resolve(q) }
    await visible(page, true)
    const request = await pending.promise
    await page.clock.fastForward(4000)
    assert.equal(reads(f).length, 2)
    await page.clock.fastForward(6500)
    await dialog.getByText(/Task update timed out/).waitFor()
    assert.equal(await dialog.locator('time').getAttribute('datetime'), original)
    await dialog.getByText('Private memory · Unavailable').waitFor()
    await f.push({ id: request.id, ...empty() })
    f.respond = () => sample({ rows: [row(2)] })
    await button(dialog, 'Retry').tap()
    await dialog.getByText('Build #2').waitFor()
    assert.equal(reads(f).length, 3)
    f.respond = () => empty()
    await page.clock.fastForward(3100)
    await dialog.getByText('No running or waiting tasks.').waitFor()
    assert.equal(reads(f).length, 4)
    await button(dialog, 'Close tasks').tap()
    await page.clock.fastForward(4000)
    assert.equal(reads(f).length, 4)
  }, capable())

  mobile('tasks pause on a quiet PC and discard readings and capability after disconnect', async f => {
    const { page } = f
    await page.clock.install()
    f.respond = () => sample()
    const dialog = await open(page)
    await dialog.getByText('Build #1').waitFor()
    f.rewrite = frame => JSON.parse(frame).kind === 'pong' ? JSON.stringify({ kind: 'pong', quiet: 30000 }) : frame
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await dialog.getByText(/Updates paused/).waitFor()
    await page.clock.fastForward(3400)
    assert.equal(reads(f).length, 1)
    f.rewrite = undefined
    await f.push(f.snapshot)
    await dialog.getByText(/Updates paused/).waitFor({ state: 'detached' })
    delete f.snapshot.tasksAvailable
    f.disconnect()
    await dialog.waitFor({ state: 'detached' })
    await page.getByText('Update PC for Tasks').waitFor()
    assert.equal(await page.getByText('Build #1').count(), 0)
    assert.equal(await button(page, 'Tasks').count(), 0)
  }, { ...capable(), fast: true })
}
