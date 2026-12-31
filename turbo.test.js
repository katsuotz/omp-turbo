import { test, expect, afterEach } from 'bun:test'
import { registerTurbo } from './turbo.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { countTokens, Encoding } from '@oh-my-pi/pi-natives'

let dir
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

function session() {
  const events = {}, branch = []
  let run, output
  dir ??= mkdtempSync(join(tmpdir(), 'turbo-'))
  registerTurbo({ on: (name, cb) => events[name] = cb, registerCommand: (_, cmd) => run = cmd.handler }, join(dir, 'turbo.enabled'))
  const ctx = { getContextUsage: () => undefined, sessionManager: { getBranch: () => branch, getSessionId: () => 'local' }, ui: { notify: s => output = s } }
  return { events, branch, ctx, async report(section = '') {
    await run(section, ctx)
    return output
  } }
}

test('only repeated successful text for the same selector counts, without exposing text', async () => {
  const { branch, report } = session()
  expect(await report()).toContain('no samples')
  for (const [path, text, isError] of [['a','private'],['b','private'],['a','changed'],['a','changed',true],['a','changed']]) {
    const id = String(branch.length)
    branch.push({type:'message', message:{role:'assistant', ttft:500, usage:{input:10,cacheRead:30,cacheWrite:0}, content:[{type:'toolCall',name:'read',arguments:{path},id}]}},
      {type:'message', message:{role:'toolResult',toolName:'read',toolCallId:id,isError,content:[{type:'text',text}]}})
  }
  const text = await report('context')
  expect(text).toContain('1 / 4 · 7 chars')
  expect(text).toContain('75.0%')
  expect(text).toContain('0.50 s mean')
  expect(text).not.toContain('private')
})

test('concurrent calls finish out of order and reset per session', async () => {
  const {events, report} = session()
  for (const id of ['a','b']) events.tool_execution_start({toolCallId:id})
  for (const id of ['b','a']) events.tool_execution_end({toolCallId:id,toolName:'bash',isError:id==='b'})
  expect(await report('tools')).toContain('calls 2 · errors 1')
  events.session_start()
  expect(await report('tools')).toContain('No completed calls')
})

const text = 'const total = rows.reduce((sum, row) => sum + row.price, 0)\n'.repeat(20)
function batch(...texts) {
  const calls = texts.map((_, i) => ({ type: 'toolCall', name: 'read', arguments: {path:'orders.ts:1-20'}, id: String(i) }))
  return [{role:'assistant',content:calls}, ...texts.map((value, i) => ({
    role:'toolResult', toolName:'read', toolCallId:String(i), content:[{type:'text',text:value}]
  }))]
}

test('preview matches global optimization across existing instances, restarts and session switches', async () => {
  const peer = session()
  const { branch, events, ctx, report } = session()
  const messages = batch(text, text)
  branch.push(...messages.map(message => ({type:'message', message})))
  const apply = () => events.context({messages}, ctx)
  expect(apply()).toBeUndefined()
  expect(await report('diagnose')).toContain('/turbo compare')
  expect(await report('waste')).toContain('50.0%')
  await report('optimize on')
  const result = apply().messages
  expect(result[1]).toBe(messages[1])
  expect(messages[2].content[0].text).toBe(text)
  expect(result[2].toolCallId).toBe('1')
  const size = t => countTokens(t, Encoding.O200kBase)
  const saving = size(text) - size(result[2].content[0].text)
  expect(saving).toBeGreaterThan(0)
  expect(await report('compare')).toContain(`${saving} tokens ·`)
  expect(peer.events.context({messages}).messages).toEqual(result)
  const restarted = session()
  expect(await restarted.report('optimize')).toContain('ON · global')
  events.session_switch()
  expect(apply().messages).toEqual(result)
  await restarted.report('optimize off')
  expect(apply()).toBeUndefined()
  expect(await peer.report('optimize')).toContain('OFF · global')
  expect(session().events.context({messages})).toBeUndefined()
})

test('changed data, tiny results, different selectors, metadata, errors and earlier batches stay intact', async () => {
  const {events, ctx, report} = session()
  await report('optimize on')
  const different = batch(text, text)
  different[0].content[1].arguments.path = 'orders.ts:21-40'
  const failed = batch(text, text)
  failed[1].isError = true
  const signed = batch(text, text)
  signed[2].content[0].textSignature = 'signed'
  const mixed = batch(text, text)
  mixed[2].content.push({type:'image'})
  for (const messages of [batch(text, text+'!', text), batch('ok','ok'), different, failed, signed, mixed, [...batch(text), ...batch(text)]])
    expect(events.context({messages},ctx)).toBeUndefined()
})

test('native breakdown reports reserve and unavailable context separately', async () => {
  const {ctx,report} = session()
  ctx.getContextBreakdown = async () => undefined
  expect(await report('tokens')).toContain('No context breakdown')
  ctx.getContextBreakdown = async () => ({categories:[{label:'Skills',tokens:400}],usedTokens:400,contextWindow:1000,freeTokens:500,autoCompactBufferTokens:100})
  expect(await report('tokens')).toMatch(/Skills +400[\s\S]+Free +500[\s\S]+reserve +100/)
})
