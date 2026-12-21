import test from 'node:test'
import assert from 'node:assert/strict'
import { createUpdates, nextCheck } from '../src/updates.ts'

const day=86_400_000
test('daily checks wait through startup, rollbacks and rapid relaunches',()=>{
  assert.equal(nextCheck(undefined,day),10_000)
  assert.equal(nextCheck(2*day,day),10_000)
  assert.equal(nextCheck(day,day+1000),day-1000)
  assert.equal(nextCheck(day,3*day),10_000)
})

function mock(installed:boolean) {
  let saved=''
  let version='0.2.0'
  const calls:string[]=[]
  const storage={getItem:()=>saved,setItem:(_key:string,value:string)=>{saved=value}}
  const request=async <T>(name:string, args?:Record<string,unknown>):Promise<T>=>{
    calls.push(name)
    if (name==='update_status') return {version,installed} as T
    if (name==='check_update') return '0.3.0' as T
    assert.deepEqual(args,{version:'0.3.0'})
    throw 'Close other windows.'
  }
  return {open:()=>createUpdates(request,storage),calls,upgrade:()=>{version='0.3.0'}}
}

test('check never installs, coalesces double clicks and preserves notice across restarts',async t=>{
  const m=mock(true)
  const app=m.open()
  t.after(app.stop)
  await app.start()
  await Promise.all([app.check(),app.check()])
  assert.deepEqual(m.calls,['update_status','check_update'])
  assert.equal(app.latest(),'0.3.0')
  app.toggle()
  const next=m.open()
  t.after(next.stop)
  await next.start()
  assert.equal(next.automatic(),false)
  assert.equal(next.latest(),'0.3.0')
  m.upgrade()
  const updated=m.open()
  t.after(updated.stop)
  await updated.start()
  assert.equal(updated.latest(),undefined)
})

test('only an installed build saves and invokes the approved version',async t=>{
  for (const installed of [true,false]) {
    const m=mock(installed)
    const app=m.open()
    t.after(app.stop)
    await app.start()
    await app.check()
    await app.install(()=>m.calls.push('snapshot'))
    assert.deepEqual(m.calls.slice(2),installed?['snapshot','install_update']:[])
    assert.equal(app.busy(),undefined)
    assert.equal(app.message(),installed?'Close other windows.':'')
  }
})

test('network failures are quiet in the background and visible on a manual check',async t=>{
  const app=createUpdates(async <T>(name:string):Promise<T>=>{
    if (name==='update_status') return {version:'0.2.0',installed:true} as T
    throw 'unavailable'
  }, {getItem:()=>null,setItem:()=>{}})
  t.after(app.stop)
  await app.start()
  await app.check(false)
  assert.equal(app.message(),'')
  await app.check()
  assert.match(app.message(),/Try again/)
  assert.equal(app.busy(),undefined)
})
