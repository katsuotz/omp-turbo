import { strict as assert } from 'node:assert'
import { registerTurbo } from './turbo.ts'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Exercise the same retained prefix on successive requests. Exclude payload cloning.
const events = new Map()
registerTurbo({ on(name, handler) { events.set(name, handler) }, registerCommand() {} },
  join(tmpdir(), `turbo-bench-${process.pid}.disabled`))
const messages = Array.from({ length: 60 }, (_, id) => {
  const file = id % 50
  const path = `file-${file}.ts`
  const text = Array.from({ length: 60 }, (_, i) => `export const item${i} = ${file + i}`).join('\n')
  return [
    { role: 'assistant', content: [{ type: 'toolCall', id: String(id), name: 'read', arguments: { path } }] },
    { role: 'toolResult', toolCallId: String(id), toolName: 'read', content: [{ type: 'text', text }] },
  ]
}).flat()
const context = events.get('context')
const timings: number[] = []
for (let i = 0; i < 110; i++) {
  const start = performance.now()
  const result = context({ messages })
  const elapsed = performance.now() - start
  assert.equal(result?.messages.filter((m: unknown, j: number) => m !== messages[j]).length, 10, 'Expected ten shortened reads; check that optimization is on')
  if (i >= 10) timings.push(elapsed)
}
timings.sort((a,b) => a-b)
console.log(`100 warm calls: median ${timings[49].toFixed(3)} ms, p95 ${timings[94].toFixed(3)} ms`)
