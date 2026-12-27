import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const lines = createInterface({input:process.stdin})[Symbol.asyncIterator]()
async function request(q) {
  console.log(JSON.stringify(q))
  return JSON.parse((await lines.next()).value)
}
globalThis.invoke = (name, {request:q}) => {
  assert.equal(name, 'remote_task_control')
  return request(q)
}
const bundle = await build({
  stdin:{contents:`export {taskControl} from '../../src/remote/task-control'
    export {resetTaskAccess} from '../../src/remote/task-access'`,resolveDir:process.cwd()},
  bundle:true, write:false, format:'esm', platform:'node',
  plugins:[{name:'desktop', setup(b){
    b.onResolve({filter:/^(@tauri-apps\/api\/core|\.\/task-binding)$/}, ({path})=>({path,namespace:'desktop'}))
    b.onLoad({filter:/.*/,namespace:'desktop'},()=>({contents:
      'export const invoke = globalThis.invoke, taskOwnerAt = () => undefined'}))
  }}]
})
const {taskControl,resetTaskAccess} = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
resetTaskAccess({titles:true,logs:true,schedule:true,commands:true})
const send = (kind,args={})=>taskControl({kind,...args},()=>true,()=>[])
async function until(read, ok) {
  const end=Date.now()+15000
  let result
  do {
    result=await read()
    if(ok(result))return result
    await delay(200)
  } while(Date.now()<end)
  assert.fail(JSON.stringify(result))
}
const {list}=await until(()=>send('list'),r=>r.list?.rows[0]?.state==='running' && r.list.rows[0].title && !r.list.rows[0].reason)
const [{id,title,cores,minimum}]=list.rows
assert.equal(title,'Remote checks')
const live = (await send('detail',{id})).detail
assert.equal(live.row.title,title)
assert.match(live.command,/echo live-marker.*build\.log 2>&1$/)
const output=t=>t.chunks.map(c=>c.text).join('')
const {tail}=await until(()=>send('tail',{id}),r=>r.tail && output(r.tail).includes('live-marker'))
assert.equal(tail.ended,false)
const {preview}=await send('preview',{id,revision:list.revision,change:{action:'cores',cores:Math.max(minimum,cores-1)}})
assert.ok(preview.previewId,JSON.stringify(preview))
assert.equal((await send('list')).list.rows[0].mode,'auto')
const operationId=crypto.randomUUID()
assert.equal((await send('commit',{operationId,crossSession:false,previewId:preview.previewId})).status,'accepted')
await until(()=>send('status',{operationId}),r=>r.status==='applied')
await request({op:'finish'})
const finished=await until(()=>send('tail',{id,cursor:tail.cursor}),r=>r.tail?.ended)
assert.match(output(finished.tail),/final-marker/)
const {detail}=await send('detail',{id})
assert.equal(detail.outcome,'Finished')
assert.equal(detail.exitCode,0)
assert.equal(detail.command,live.command)
const archived=await until(()=>send('history',{offset:0}),r=>r.list?.rows.length)
const saved=archived.list.rows[0]
assert.equal(archived.list.retentionDays,7)
assert.equal(saved.title,title)
assert.equal(saved.outcome,'Completed')
assert.ok(saved.peakBytes>0 && saved.cpuMs>=0 && saved.elapsedMs>0)
assert.deepEqual(saved.actions,[])
assert.equal((await send('detail',{id:saved.id})).detail.command,live.command)
const log=(await send('tail',{id:saved.id})).tail
assert.ok(log.ended)
assert.match(output(log),/live-marker[\s\S]*final-marker/)
process.exit(0)
