import { test, expect, afterEach } from 'bun:test'
import { registerTurbo } from './turbo.ts'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { Database } from 'bun:sqlite'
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
  registerTurbo({ on: (name, cb) => {
    const previous = events[name]
    events[name] = (...args) => { previous?.(...args); return cb(...args) }
  }, registerCommand: (_, cmd) => run = cmd.handler }, join(dir, 'turbo.disabled'))
  const ctx = { agent: { kind: 'main' }, getContextUsage: () => undefined, sessionManager: { getBranch: () => branch, getSessionId: () => 'local' }, ui: { notify: s => output = s } }
  return { events, branch, ctx, emit(name, event = {}) { return events[name](event, ctx) }, async report(section = '') {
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
  expect(apply().messages[2].content[0].text).toContain('Identical read')
  expect(await report('optimize')).toContain('ON · global')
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
  await peer.report('optimize on')
  expect(apply().messages).toEqual(result)
  expect(session().events.context({messages}).messages).toEqual(result)
})

test('changed data, tiny results, different selectors, metadata and errors stay intact', async () => {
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
  for (const messages of [batch(text, text+'!', text), batch('ok','ok'), different, failed, signed, mixed])
    expect(events.context({messages},ctx)).toBeUndefined()
})

test('cross-turn references preserve the prefix and require a retained full copy', async () => {
  const {events, report, branch} = session()
  await report('optimize on')
  const next = batch(text)
  next[0].content[0].id = next[1].toolCallId = 'next'
  const messages = [...batch(text), {role:'user',content:'check again'}, ...next]
  branch.push(...messages.map(message => ({type:'message', message})))
  const first = events.context({messages}).messages
  expect(first[1].content[0].text).toBe(text)
  expect(first.at(-1).content[0].text).toContain('Identical read')
  expect(await report('compare')).toContain('1 across turns')
  const appended = events.context({messages:[...messages,...batch('changed')]}).messages
  expect(appended.slice(0,first.length)).toEqual(first)
  expect(events.context({messages:next})).toBeUndefined()
  for (const name of ['edit','write']) {
    const mutation = {role:'assistant',content:[{type:'toolCall',name,arguments:{path:'orders.ts'}}]}
    expect(events.context({messages:[...batch(text),mutation,...next]})).toBeUndefined()
  }
  expect(events.context({messages:[...batch(text),...batch(text+'!'),...next]})).toBeUndefined()
})

test('invalidate every patch target but retain evidence for unrelated edits and reminders', async () => {
  const {events,report} = session()
  await report('optimize on')
  const edit = input => ({role:'assistant',content:[{type:'toolCall',name:'edit',arguments:{input}}]})
  const apply = middle => events.context({messages:[...batch(text),middle,...batch(text)]})
  expect(apply(edit('@@:open a.ts\n@@:open orders.ts'))).toBeUndefined()
  expect(apply(edit('unknown patch format'))).toBeUndefined()
  expect(apply(edit('@@:open unrelated.ts'))).toBeDefined()
  expect(apply({role:'developer',content:'reminder'})).toBeDefined()
  expect(apply({role:'compactionSummary'})).toBeUndefined()
})

test('distant small reads refresh while near copies compress', async () => {
  const {events, report} = session()
  await report('optimize on')
  const small = text.slice(0,180)
  const gap = Array.from({length:50}, () => ({role:'assistant',content:[]}))
  expect(events.context({messages:[...batch(small),...batch(small)]})).toBeDefined()
  expect(events.context({messages:[...batch(small),...gap,...batch(small)]})).toBeUndefined()
})

test('intersecting selectors and duplicate non-read output are reported, not rewritten', async () => {
  const {events, report, branch} = session()
  await report('optimize on')
  const messages = batch(text,text,text)
  messages[0].content[1].arguments.path = 'orders.ts:20+10'
  messages[0].content[2].arguments.path = 'orders.ts:30-40'
  for (const toolName of ['grep','bash','grep']) messages.push({...messages[1],toolName})
  branch.push(...messages.map(message => ({type:'message',message})))
  expect(events.context({messages})).toBeUndefined()
  expect(await report('waste')).toMatch(/Range overlaps +1 .*\nOther tool copies +1 /)
  expect(await report('diagnose')).toContain('missing lines')
})

test('native breakdown reports reserve and unavailable context separately', async () => {
  const {ctx,report} = session()
  ctx.getContextBreakdown = async () => undefined
  expect(await report('tokens')).toContain('No context breakdown')
  ctx.getContextBreakdown = async () => ({categories:[{label:'Skills',tokens:400}],usedTokens:400,contextWindow:1000,freeTokens:500,autoCompactBufferTokens:100})
  expect(await report('tokens')).toMatch(/Skills +400[\s\S]+Free +500[\s\S]+reserve +100/)
})

function response(emit, { model = 'gpt-6.2-sol', upstreamModel, stopReason = 'stop', text = '' } = {}) {
  emit('turn_end', { message: {
    role: 'assistant', model, upstreamModel, stopReason, content: [{ type: 'text', text }],
    usage: { input: 10, output: 5, cacheRead: 20, cacheWrite: 2 },
  }, toolResults: [] })
}

function result(emit, toolName, input, extras = {}) {
  emit('tool_result', {
    toolName, toolCallId: 'private-call-id', input, isError: false,
    content: [{ type: 'text', text: 'private-output' }], ...extras,
  })
}

test('outcomes attribute Jev advice, actual usage and an explicit review across OMP continuations', async () => {
  const { emit, report } = session()
  expect(await report('outcomes')).toContain('No completed turns')
  emit('agent_start')
  result(emit, 'jev_decide', { kind: 'implementation', scope: 'routine', other: 'private-choice' }, {
    content: [{ type: 'text', text: 'Choose B (Jev 97.0%): fit=existing. Proceed within the existing mandate and verify. Not approval. (cached this turn)' }],
  })
  result(emit, 'jev_lead', { stage: 'fresh', finding: 'settled', scope: 'cross_module' }, {
    content: [{ type: 'text', text: '--model openai-codex/gpt-6.3-astra --effort medium\nlocal policy: settled, cross_module. Fresh Lead only.' }],
  })
  result(emit, 'bash', { command: 'bun test private-target' }, {
    parentToolCallId: 'private-parent-id', details: { wallTimeNoticeEmitted: false, wallTimeMs: 210 },
  })
  response(emit, { model: 'gateway-private-alias', upstreamModel: 'gpt-6.2-sol', stopReason: 'toolUse' })
  emit('agent_end', { willContinue: true, awaitingAsyncWork: true })
  expect(await report('outcomes')).toContain('No completed turns')
  emit('agent_start')
  response(emit, { text: '**Accepted** — behavior verified.\n\n**Architect — Independent Verification**\n- private-evidence' })
  emit('agent_end')
  emit('session_shutdown')
  const text = await session().report('outcomes')
  expect(text).toContain('1 observed')
  expect(text).toContain('gpt-6.2-sol · decision + Lead')
  expect(text).toContain('2 model rounds · 20 input / 40 cache read / 4 cache write / 10 output')
  expect(text).toContain('Assistant reports (unconfirmed): 1 accepted')
  expect(text).toContain('0 accepted / 0 needs revision / 0 blocked / 0 held / 1 unknown (0 from direct input)')
  expect(text).toContain('1 pass / 0 fail / 0 incomplete · 1 shell results (1 nested)')
  expect(text).toContain('Decision · implementation · routine · Jev cached B')
  expect(text).toContain('Lead · fresh · settled · cross_module · gpt-6.3-astra medium')
  expect(text).not.toContain('gpt-6.3-astra · Lead')
  const disk = readFileSync(join(dir, 'turbo-outcomes.db')).toString()
  expect(disk).not.toContain('private-')
  expect(text).not.toContain('private-')
})

test('examples and optional test scripts are not evidence of acceptance or verification', async () => {
  const { emit, report } = session()
  emit('agent_start')
  result(emit, 'bash', { command: 'npm test --if-present' }, { details: { exitCode: 0 } })
  response(emit, { text: 'For example:\nAccepted\nArchitect — Independent Verification: sample' })
  emit('agent_end')
  const text = await report('outcomes')
  expect(text).toContain('Assistant reports (unconfirmed): 0 accepted')
  expect(text).toContain('0 pass / 0 fail / 0 incomplete · 1 shell')
  expect(text).toContain('1 unknown (0 from direct input)')
})

test('unreviewed work stays unknown; only direct explicit feedback updates the prior turn', async () => {
  const { emit, report } = session()
  emit('agent_start')
  result(emit, 'bash', { command: 'bun run check' }, { details: { wallTimeNoticeEmitted: false } })
  response(emit, { text: 'Accepted. The check passed.\n```\nArchitect — Independent Verification: sample text\n```' })
  emit('agent_end', { messages: [{ role: 'assistant', content: 'do not count history again' }] })
  emit('input', { source: 'extension', text: 'Verdict: Accepted' })
  expect(await report('outcomes')).toContain('1 unknown (0 from direct input)')
  expect(await report('outcomes')).toContain('gpt-6.2-sol · no Jev')
  await new Promise(resolve => setImmediate(resolve))
  emit('input', { source: 'rpc', text: 'Correction: private-missing-behavior' })
  emit('input', { source: 'interactive', text: 'Verdict: Needs Revision' })
  emit('agent_start')
  response(emit, { model: 'wrapped-private-model', text: 'Done.' })
  emit('agent_end')
  emit('session_shutdown')
  const text = await report('outcomes')
  expect(text).toContain('2 observed')
  expect(text).toContain('0 accepted / 1 needs revision / 0 blocked / 0 held / 1 unknown (1 from direct input) · 1 explicit corrections')
  expect(text).toContain('other model · no Jev')
  expect(text).not.toContain('private-')
})

test('failed nested checks, timeouts, model aborts and shutdown are distinct from reviews', async () => {
  const { emit, report } = session()
  emit('agent_start')
  result(emit, 'jev_lead', { stage: 'fresh', finding: 'protected', scope: 'single' }, { isError: true })
  const script = 'bun test demo || true'
  result(emit, 'bash', { command: script }, { parentToolCallId: 'eval', details: { trace: {
    script, status: 0, units: [{ at: 0, nodes: [
      { k: 'simple', lo: 0, hi: 13, runs: 1, fails: 1, st: 1 },
      { k: 'simple', lo: 17, hi: 21, runs: 1, st: 0 },
    ] }],
  } } })
  result(emit, 'bash', { command: 'bun test' }, { isError: true, details: { timedOut: true } })
  result(emit, 'bash', { command: 'pytest' }, { isError: true, details: { exitCode: 1 } })
  result(emit, 'bash', { command: 'bun check' }, { details: { backgroundJobs: [{}] } })
  result(emit, 'bash', { command: 'echo bun test' }, { details: { wallTimeNoticeEmitted: false } })
  result(emit, 'bash', { command: 'bun test --help' }, { details: { wallTimeNoticeEmitted: false } })
  response(emit, { model: 'gpt-6.3-astra', stopReason: 'aborted',
    text: 'Accepted\nArchitect — Independent Verification: partial response' })
  emit('agent_end')
  emit('agent_start')
  response(emit, { stopReason: 'error' })
  emit('agent_end')
  emit('agent_start')
  emit('session_shutdown')
  const text = await report('outcomes')
  expect(text).toContain('3 observed')
  expect(text).toContain('0 pass / 2 fail / 2 incomplete · 6 shell results (1 nested) · 3 tool errors')
  expect(text).toContain('1 errored / 1 aborted model rounds · 1 error / 2 interrupted turn endings')
  expect(text).toContain('0 held / 3 unknown')
  expect(text).toContain('Lead · fresh · protected · single · error')
})

test('one turn with two observed models is not credited to either model alone', async () => {
  const { emit, report } = session()
  const coder = 'Muse-Glimmer-1.5-30B-Coder393-EfficientThink-Spellbreak-Q3_LynnStyle'
  emit('agent_start')
  response(emit, { model: coder, stopReason: 'error' })
  emit('agent_end', { willContinue: true })
  emit('agent_start')
  response(emit)
  emit('agent_end')
  emit('agent_start')
  response(emit, { model: coder })
  emit('agent_end')
  emit('session_shutdown')
  const text = await report('outcomes')
  expect(text).toMatch(/mixed models · no Jev\n1 turns .*2 model rounds/)
  expect(text).toMatch(/Coder393 · no Jev\n1 turns .*1 model rounds/)
  expect(text).not.toContain('gpt-6.2-sol · no Jev')
})

test('a locked outcomes database preserves a bounded local sample without stopping Turbo', async () => {
  const { emit, report } = session()
  for (let i = 0; i < 257; i++) {
    emit('agent_start')
    response(emit, { text: 'No verdict' })
    emit('agent_end')
  }
  emit('session_shutdown')
  const db = new Database(join(dir, 'turbo-outcomes.db'))
  try {
    expect(db.query('SELECT count(*) FROM turns').values()).toEqual([[256]])
    db.exec('BEGIN EXCLUSIVE')
    emit('agent_start')
    response(emit, { model: 'gpt-6.3-astra' })
    emit('agent_end')
    emit('session_shutdown')
    const text = await report('outcomes')
    expect(text).toContain('Saved outcomes could not be read.')
    expect(text).toContain('Unsaved in this process: 1.')
    expect(text).toContain('gpt-6.3-astra · no Jev')
    expect(await report('optimize')).toContain('ON · global')
    db.exec('ROLLBACK')
    emit('session_shutdown')
    expect(await session().report('outcomes')).toContain('gpt-6.3-astra · no Jev')
    expect(db.query('SELECT count(*) FROM turns').values()).toEqual([[256]])
  } finally { db.close() }
})
