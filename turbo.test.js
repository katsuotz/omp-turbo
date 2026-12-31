import { test, expect } from 'bun:test'
import turbo from './turbo.ts'

function session() {
  const events = {}, branch = []
  let run, output
  turbo({ on: (name, cb) => events[name] = cb, registerCommand: (_, cmd) => run = cmd.handler })
  return { events, branch, async report(section = '') {
    await run(section, { getContextUsage: () => undefined, sessionManager: { getBranch: () => branch }, ui: { notify: s => output = s } })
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
