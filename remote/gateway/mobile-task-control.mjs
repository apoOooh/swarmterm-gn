import { discard, standalone } from './mobile-pwa.mjs'
import assert from 'node:assert/strict'
import { history, inventory } from './mobile-fixture.mjs'

const shot = async (page,name) => {
  if (process.env.TASK_SHOTS) await page.screenshot({path:process.env.TASK_SHOTS+'/'+name+'.png'})
}
const button = (page, name) => page.getByRole('button', { name, exact: true })
const branch = 'a'.repeat(64)
const nested = 'b'.repeat(64)
const jobs = ['Remote browser tests','Windows build','Desktop checks','API tests'].map((title,i) => ({
  id: 'opaque-' + i, ticket: i+1, kind: 'test', state: i < 2 ? 'running' : 'waiting', title,
  branch: [undefined, branch, nested][i], origin: ['Main','Build','Build › Verify','Gateway'][i],
  rank: i > 1 ? i - 1 : undefined, previous: i === 3 ? 'opaque-2' : undefined,
  next: i === 2 ? 'opaque-3' : undefined, urgent: false, elapsedMs: 48000, cpus: 10,
  cores: i < 2 ? 10 : 0, target: i < 2 ? 10 : undefined, mode: 'manual',
  minimum: i < 2 ? 8 : 1, maximum: 12, actions: i < 2 ? ['cores','abort','requeue'] : ['start','move','cancel'],
}))
function paired() {
  const snapshot = { ...inventory(), tasksAvailable: true, taskControlAvailable: true }
  snapshot.workspaces[0].panes[1].agentTree = true
  return { snapshot, fast: true, respond(q) {
    if (q.op === 'agent.tree') return { agents: [{ id: branch, title: 'Build', state: 'running' }],
      ...(q.branch ? history('Agent response','1') : {}) }
    assert.equal(q.op,'tasks.control')
    const { kind, id, scope, change } = q.taskControl
    const rows = !scope ? jobs : scope.branch === nested ? jobs.slice(2,3) :
      scope.branch ? jobs.slice(1,scope.direct ? 2 : 3) : jobs.slice(0,scope.direct ? 1 : 3)
    const running = rows.filter(r => r.state === 'running').length
    const list = { drives:[{drive:'C:',system:true,freeBytes:1073741824},{drive:'G:',project:true,freeBytes:2147483648}], revision: 'r', sampledAtMs: Date.now(), cpuPercent: 78, allocated: 28,
      physicalCapacity: 20, physicalAllocated: 20, running, waiting: rows.length-running, rows,
      branches: [{ branch, label: 'Build', running: 1, waiting: 1 }, { branch: nested, label: 'Build › Verify', running: 0, waiting: 1 }] }
    const row = rows.find(r => r.id === id)
    if (kind === 'commit') return { error: 'Lost acknowledgement' }
    return { taskControl: {
      list: { list }, summary: { list },
      detail: { detail: { row, masked: 'npm …', reveal: true, output: 'live' } },
      command: { command: 'npm test -- example' },
      tail: { tail: { generation: 'run', cursor: 'next', chunks: [{ text: '<em>PASS</em>', sequence: 1 }] } },
      preview: { preview: { previewId: 'approved', impact: [change?.action === 'start' ? '8 + 8 + 4' : '12 + 8'], crossSession: true } },
      status: { status: 'applied' },
    }[kind] }
  } }
}

export function registerTaskControl(mobile) {
  const archive = paired()
  const archiveRespond = archive.respond
  let days = 7
  const saved = {...jobs[0], endedAt:Date.now(), cpuMs:12500, peakBytes:1048576, outcome:'Completed', actions:[]}
  archive.respond = q => {
    const req=q.taskControl
    if(req.kind==='retention') days=req.days
    if(req.kind==='history'||req.kind==='retention') return {taskControl:{list:{
      rows:[saved],sampledAtMs:Date.now(),retentionDays:days,canSetRetention:true
    }}}
    if(req.kind==='detail') return {taskControl:{detail:{
      row:saved,command:'echo history',output:'finished',outcome:'Completed',exitCode:0
    }}}
    return archiveRespond(q)
  }
  mobile('task history shows saved logs, resource totals and retention', async f=>{
    const {page}=f
    await button(page,'Tasks').tap()
    await page.getByText('1 GiB free',{exact:true}).waitFor()
    await page.getByText('2 GiB free',{exact:true}).waitFor()
    await button(page,'History').tap()
    const keep=page.getByLabel('Keep history')
    await keep.waitFor()
    assert.equal(await keep.inputValue(),'7')
    await keep.selectOption('14')
    await page.waitForFunction(()=>document.querySelector('.tc-retention select')?.value==='14')
    await page.locator('.tc-card').first().tap()
    await page.getByText('Total CPU 12.500 s').waitFor()
    await page.getByText('Peak RAM 1 MiB').waitFor()
    await page.getByText('echo history').waitFor()
    await page.getByText('<em>PASS</em>').waitFor()
    assert.equal(await button(page,'Task actions').count(),0)
    await page.getByLabel('Task log').tap()
    await button(page,'Back to task').tap()
    await page.getByText('echo history').waitFor()
  },archive)
  const captured = paired()
  const capturedReply = captured.respond
  captured.respond = q => {
    const result = capturedReply(q)
    if (result?.taskControl?.detail) result.taskControl.detail.command = 'npm test -- automatic'
    return result
  }
  mobile('task control opens with captured command and output without a second request', async f => {
    const {page} = f
    await button(page,'Tasks').tap()
    await page.locator('.tc-card').first().tap()
    await page.getByText('npm test -- automatic').waitFor()
    await page.getByText('<em>PASS</em>').waitFor()
    const log=page.getByLabel('Task log')
    const before=await log.boundingBox()
    await log.tap()
    await button(page,'Back to task').waitFor()
    assert.ok((await log.boundingBox()).height>before.height)
    await page.getByLabel('Find in output').fill('PASS')
    await button(page,'Back to task').tap()
    assert.equal(await page.getByLabel('Find in output').inputValue(),'PASS')
    await button(page,'Expand output').tap()
    await page.keyboard.press('Escape')
    await button(page,'Back to task').waitFor({state:'detached'})
    await button(page,'Hide command').tap()
    await page.waitForTimeout(1200)
    assert.equal(await page.getByText('npm test -- automatic').count(),0)
    await button(page,'Show command').tap()
    await page.getByText('npm test -- automatic').waitFor()
    assert.ok(!f.requests.some(q=>q.taskControl?.kind==='command'))
  }, captured)
  const settings = paired()
  settings.snapshot.settingsAvailable=true
  const base=settings.respond
  const data={revision:'one',permissions:{titles:false,logs:false,origins:false,schedule:false,stop:false,commands:false},boot:{installed:false,enabled:false,running:false,ready:null}}
  settings.respond=q=>{
    if(q.op==='settings.get')return {settings:data}
    if(q.op==='settings.request'){
      assert.equal(q.revision,'one')
      if(q.change==='tasks')assert.ok(q.permissions.logs)
      data.pending=q.change
      return {settings:data}
    }
    if(q.op==='settings.cancel'){
      delete data.pending
      return {settings:data}
    }
    return base(q)
  }
  mobile('remote settings from chat and workspace',async({page})=>{
    await page.setViewportSize({width:360,height:740})
    await button(page,'Settings').tap()
    const sheet=page.locator('.rs-dialog')
    await sheet.getByLabel('Follow app for Chat').uncheck()
    await sheet.getByRole('slider',{name:'Chat text'}).fill('18')
    await sheet.getByText('Compact chat spacing').tap()
    await sheet.getByText('Request enable').tap()
    await sheet.getByRole('tab',{name:'Notifications'}).tap()
    await sheet.getByRole('tab',{name:'General'}).tap()
    await sheet.getByText(/Waiting for PC approval · enable/).waitFor()
    await button(page,'Cancel request').tap()
    await button(page,'Close settings').tap()
    await page.getByText('Remote access',{exact:true}).tap()
    await button(page,'Switch panes').tap()
    await page.locator('.drawer-heading .rs-open').tap()
    await sheet.getByLabel('Stream captured output').check()
    await sheet.getByRole('tab',{name:'Notifications'}).tap()
    for (const width of [960,959]) {
      await page.setViewportSize({width,height:700})
      await page.waitForFunction(wide => !!document.querySelector('.rail-edge') === wide, width >= 960)
      await sheet.getByRole('tabpanel',{name:'Notifications'}).waitFor()
    }
    await sheet.getByRole('tab',{name:'General'}).tap()
    assert.ok(await sheet.getByLabel('Stream captured output').isChecked())
    await button(page,'Discard edits').tap()
    await button(page,'Close settings').tap()
    assert.ok(await button(page,'Switch panes').evaluate(el => document.activeElement === el))
    await page.setViewportSize({width:360,height:740})
    await button(page,'Show session controls').tap()
    await page.locator('.session-controls .rs-open').tap()
    assert.equal(await sheet.getByRole('slider',{name:'Chat text'}).inputValue(),'18')
    await shot(page,'settings')
    await sheet.getByText('Stream captured output').tap()
    await sheet.getByRole('tab',{name:'Notifications'}).tap()
    await sheet.getByRole('tab',{name:'General'}).tap()
    assert.ok(await sheet.getByLabel('Stream captured output').isChecked())
    await button(page,'Request permission changes').tap()
    await sheet.getByText(/Waiting for PC approval · Task permissions/).waitFor()
    await page.setViewportSize({width:900,height:700})
    await shot(page,'settings-wide')
    await page.keyboard.press('Escape')
    await sheet.waitFor({state:'detached'})
  },settings)
  const unlinked = paired()
  const respond = unlinked.respond
  const reason = 'Enable chat linking on the PC to see session tasks.'
  unlinked.respond = q => {
    const reply = respond(q)
    if (q.taskControl?.scope && reply.taskControl?.list) Object.assign(reply.taskControl.list,
      { rows: [], running: 0, waiting: 0, branches: [], agentCount: 0, incomplete: reason })
    return reply
  }
  mobile('task control explains missing session access and aligns the menu', async ({page}) => {
    await page.setViewportSize({width: 390, height: 780})
    await page.getByText('Remote access',{exact:true}).tap()
    await button(page,'Show session controls').tap()
    const entry = page.locator('.tc-entry')
    await entry.getByText(reason).waitFor()
    assert.doesNotMatch(await entry.innerText(), /Incomplete|More available|0 from agents/)
    const label = await entry.locator('b').boundingBox()
    const icon = await entry.locator('svg').boundingBox()
    assert.ok(label.x - icon.x - icon.width < 16)
    await shot(page,'menu')
    await entry.tap()
    await page.locator('.tc-info').waitFor()
    await shot(page,'empty')
    await button(page,'View all sessions').tap()
    await page.locator('[data-row]').nth(3).waitFor()
    assert.ok((await page.locator('.tc-metrics').boundingBox()).height < 130)
    await shot(page,'list')
    await page.locator('.tc-card').first().tap()
    await page.getByText('<em>PASS</em>').waitFor()
    await button(page,'Show command').tap()
    await page.getByText('npm test -- example').waitFor()
    await shot(page,'detail')
    await page.setViewportSize({width:900,height:700})
    assert.ok((await page.locator('.tc-metrics').boundingBox()).height < 130)
    await shot(page,'tablet')
    await button(page,'Pause following').tap()
    await button(page,'Resume following').tap()
    await button(page,'Adjust cores').tap()
    await page.getByText('12 + 8').waitFor()
    await shot(page,'actions')
  }, unlinked)
  const restricted=paired()
  const respondRestricted=restricted.respond
  restricted.respond=q=>{
    const reply=respondRestricted(q)
    const detail=reply.taskControl?.detail
    if(detail) Object.assign(detail,{row:{...detail.row,actions:[],title:undefined,origin:undefined,threads:8,runLimitMinutes:60},
      access:{titles:false,origins:false,schedule:false,stop:false,logs:false,commands:false}, reveal:false, output:'Not shared on this device'})
    return reply
  }
  mobile('task control restricted details explain permissions without reading private data', async ({page,requests})=>{
    await page.setViewportSize({width:390,height:780})
    await button(page,'Tasks').tap()
    await page.locator('.tc-card').first().tap()
    await page.getByText('Scheduling is off for this phone.').waitFor()
    const permissions = button(page,'View task permissions')
    const padding = await permissions.evaluate(el => {
      const css = getComputedStyle(el)
      return [css.paddingLeft,css.paddingRight,css.textAlign]
    })
    assert.deepEqual(padding,['14px','14px','center'])
    await shot(page,'restricted')
    await permissions.tap()
    await page.getByText('Task permissions · Read only').waitFor()
    await page.getByText('Stream captured output').waitFor()
    await shot(page,'permissions')
    await page.locator('.td-access summary').tap()
    await button(page,'Task actions').tap()
    await page.getByText(/Abort · Enable stopping tasks/).waitFor()
    await button(page,'Cancel').tap()
    await button(page,'Adjust cores').tap()
    await page.getByText('Stream captured output').waitFor()
    assert.equal(await button(page,'Show command').count(),0)
    assert.ok(!requests.some(q=>['command','tail','preview','commit'].includes(q.taskControl?.kind)))
    assert.equal(await page.locator('.tc-detail').evaluate(el=>el.scrollWidth>el.clientWidth),false)
  },restricted)
  const interrupted = paired()
  const healthy = interrupted.respond
  let detailFailed = false
  let tailFailed = false
  interrupted.respond = q => {
    if (q.taskControl?.kind === 'detail' && !detailFailed) {
      detailFailed = true
      return {error: 'Temporary interruption'}
    }
    if (q.taskControl?.kind === 'tail' && !tailFailed) {
      tailFailed = true
      return {error: 'Temporary interruption'}
    }
    return healthy(q)
  }
  mobile('task control recovers detail and output independently after interruptions', async ({page}) => {
    await button(page,'Tasks').tap()
    await page.locator('.tc-card').first().tap()
    await button(page,'Retry details').tap()
    await button(page,'Retry output').tap()
    await page.getByText('<em>PASS</em>').waitFor()
    await button(page,'Copy selection').tap()
    await page.getByText('Select some output first.').waitFor()
  },interrupted)
  const waitingOnly = paired()
  const original = waitingOnly.respond
  waitingOnly.respond = q => {
    const reply = original(q)
    if (reply.taskControl?.list) Object.assign(reply.taskControl.list, {rows: jobs.slice(2), running: 0})
    return reply
  }
  mobile('task control retains a drop target when no tasks are running', async ({page}) => {
    await button(page,'Tasks').tap()
    await button(page,'Move API tests').dragTo(page.locator('.tc-drop'))
    await page.getByText('8 + 8 + 4').waitFor()
    await button(page,'Cancel').tap()
  }, waitingOnly)
  mobile('task control global preview, cancel, cross-session consent and lost receipt', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    await button(page,'Tasks').tap()
    await button(page,'Actions for Remote browser tests').tap()
    await button(page,'Adjust cores').tap()
    await page.getByLabel('Requested cores').fill('12')
    await page.getByText('12 + 8').waitFor()
    await button(page,'Cancel').tap()
    await button(page,'Actions for Windows build').tap()
    await button(page,'Stop & requeue').tap()
    await page.getByText(/All progress/).waitFor()
    await button(page,'Cancel').tap()
    await button(page,'Actions for API tests').tap()
    await button(page,'Move up').tap()
    await page.getByText('12 + 8').waitFor()
    assert.equal(f.requests.find(q => q.taskControl?.change?.action === 'move').taskControl.change.next, jobs[2].id)
    await button(page,'Cancel').tap()
    await button(page,'Actions for API tests').tap()
    await button(page,'Start now').tap()
    await page.getByText('8 + 8 + 4').waitFor()
    const review = button(page,'Review impact')
    await page.keyboard.press('Tab')
    await review.focus()
    assert.ok(await review.evaluate(el => {
      const css = getComputedStyle(el)
      return css.outlineStyle !== 'none' && css.outlineColor !== css.backgroundColor &&
        css.outlineColor === css.color
    }))
    await review.tap()
    const commits = () => f.requests.filter(q => q.taskControl?.kind === 'commit')
    assert.equal(commits().length,0)
    await button(page,'Confirm across sessions').tap()
    await page.getByText('applied').waitFor()
    assert.equal(commits().length,1)
    assert.equal(commits()[0].taskControl.crossSession,true)
    assert.equal(f.requests.find(q => q.taskControl?.kind === 'status').taskControl.operationId, commits()[0].taskControl.operationId)
  }, paired())

  mobile('task control scoped summary, nested tree, detail, folding, disconnect', async f => {
    const { page } = f
    await page.getByText('Remote access',{exact:true}).tap()
    await button(page,'Show session controls').tap()
    await page.getByRole('button',{name:/Tasks · This session · 2 running · 1 queued/}).tap()
    const cards = page.locator('[data-row]')
    await cards.nth(2).waitFor()
    assert.equal(await cards.count(),3)
    assert.equal(await page.locator('.tc-grip').count(),0)
    await page.getByLabel('Agent tree').selectOption(branch)
    await cards.nth(1).waitFor()
    assert.equal(await cards.count(),2)
    assert.ok(!f.requests.some(q => q.taskControl?.kind === 'tail'))
    await page.getByLabel('Agent tree').selectOption(nested)
    await cards.first().waitFor()
    assert.equal(await cards.count(),1)
    await page.locator('.tc-card').tap()
    await page.getByText('<em>PASS</em>').waitFor()
    assert.equal(await page.locator('pre em').count(),0)
    await button(page,'Show command').tap()
    await page.getByText('npm test -- example').waitFor()
    await page.setViewportSize({ width: 940, height: 680 })
    await cards.first().waitFor()
    await button(page,'Manage in All sessions').tap()
    await cards.nth(3).waitFor()
    assert.equal(await cards.count(),4)
    await button(page.locator('.tc'),'Back').tap()
    await button(page,'Show command').waitFor()
    assert.equal(await page.getByText('npm test -- example').count(),0)
    delete f.snapshot.taskControlAvailable
    f.disconnect()
    await page.locator('.tc').waitFor({state:'detached'})
    assert.equal(await page.getByText('<em>PASS</em>').count(),0)
  }, paired())

  mobile('task control read-only agent entry targets its own subtree', async ({page, requests}) => {
    await page.getByText('Remote access',{exact:true}).tap()
    await button(page,'Agents (1)').tap()
    await button(page,'Build').tap()
    await page.getByText('Agent response').waitFor()
    assert.ok(await page.locator('.reply-to:has(span)').first().evaluate(el => parseFloat(getComputedStyle(el).paddingLeft) >= 6))
    await button(page.locator('.session-bar'),'Tasks').tap()
    await page.locator('[data-row]').nth(1).waitFor()
    assert.equal(requests.find(q => q.taskControl?.kind === 'list').taskControl.scope.branch, branch)
    assert.equal(await page.locator('.tc-grip, .session-toggle').count(),0)
  }, paired())
  mobile('task control drag opens guarded preview and keyboard can cancel it', async ({page, requests}) => {
    await page.setViewportSize({ width: 900, height: 980 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await button(page,'Tasks').tap()
    const grip = button(page,'Move API tests')
    const target = page.locator('[data-row="opaque-2"]')
    await grip.dragTo(target,{targetPosition:{x:90,y:12}})
    await page.getByText('12 + 8').waitFor()
    const preview = requests.find(q => q.taskControl?.kind === 'preview').taskControl
    assert.deepEqual(preview.change,{action:'move', next:jobs[2].id})
    await page.keyboard.press('Escape')
    await page.locator('.tc-sheet').waitFor({state:'detached'})
    await grip.focus()
    await page.keyboard.press('Enter')
    await button(page,'Move up').waitFor()
    assert.ok(!requests.some(q => q.taskControl?.kind === 'commit'))
  }, paired())

  mobile('reloading asks about a task name that is not saved', async ({ page }) => {
    await standalone(page)
    await page.reload()
    await button(page,'Tasks').tap()
    await page.locator('.tc-card').first().tap()
    await button(page,'Rename here').tap()
    await page.getByLabel('Local task name').fill('Review output')
    await page.locator('.td-access summary').tap()
    await page.locator('.td-access .rs-open').tap()
    await button(page,'Reload app').tap()
    await discard(page).waitFor()
  }, paired())

  mobile('task control refreshes at one second and keeps completed output after exit', async f => {
    const { page, respond } = f
    await page.clock.install()
    let finished = false
    f.respond = q => {
      const result = respond(q)
      if (finished && result.taskControl?.detail) Object.assign(result.taskControl.detail,
        { outcome: 'Finished', exitCode: 17, output: 'finished', reveal: false })
      if (finished && result.taskControl?.list) result.taskControl.list.rows = jobs.slice(1)
      return result
    }
    await button(page,'Tasks').tap()
    await page.locator('.tc-card').first().tap()
    await button(page,'Show command').tap()
    await page.getByText('npm test -- example').waitFor()
    await button(page,'Rename here').tap()
    await page.getByLabel('Local task name').fill('Review output')
    await button(page,'Save name').tap()
    await page.getByRole('heading',{ name: /Review output/ }).waitFor()
    assert.ok(!JSON.stringify(f.requests).includes('Review output'))
    finished = true
    await page.clock.fastForward(1100)
    await page.getByText(/Finished · Exit 17/).waitFor()
    await page.getByText('<em>PASS</em>').waitFor()
    assert.equal(await page.getByText('npm test -- example').count(),0)
    await page.locator('[data-row="opaque-0"]').waitFor({ state: 'detached' })
  }, paired())
}
