import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { Database } from 'bun:sqlite'

const number = (n: number) => n.toLocaleString('en-US')
const time = (ms: number | null) => ms == null ? 'no samples' : `${(ms / 1000).toFixed(2)} s`
const ratio = (n: number, total: number) => total ? `${(100 * n / total).toFixed(1)}%` : 'no samples'
const row = (key: string, value: string) => `${key.padEnd(15)}${value}`

function history() {
  const db = new Database(join(homedir(), '.omp', 'stats.db'), { readonly: true })
  try {
    const since = Date.now() - 7 * 86400000
    const [count, last, ttft, duration, cached, prompt] = db.query(`SELECT count(*), max(timestamp), avg(ttft), avg(duration),
      sum(cache_read_tokens), sum(input_tokens + cache_write_tokens + cache_read_tokens)
      FROM messages WHERE timestamp >= ?`).values(since)[0] as number[]
    if (!count) return 'No records in the last 7 days. Sync with /stats.'
    const tools = db.query(`SELECT tool_name, count(*), sum(result_chars) FROM tool_calls
      WHERE timestamp >= ? GROUP BY tool_name ORDER BY 3 DESC LIMIT 5`).values(since) as [string, number, number][]
    return [`Turbo · 7 days · all projects · ${number(count)} requests`,
      row('Last record', new Date(last).toISOString().slice(0, 16) + ' UTC'),
      row('First token', time(ttft) + ' mean'), row('Request', time(duration) + ' mean'),
      row('Cached input', ratio(cached, prompt)), '', 'Largest tool outputs',
      ...tools.map(([name, calls, chars]) => row(name, `${number(chars ?? 0)} chars · ${number(calls)} calls`)),
      'Sync local records with /stats.'].join('\n')
  } finally { db.close() }
}

export default function turbo(pi: ExtensionAPI) {
  const starts = new Map<string, number>()
  const timings = new Map<string, { ms: number; calls: number; errors: number }>()
  pi.on('session_start', () => { starts.clear(); timings.clear() })
  pi.on('tool_execution_start', e => { starts.set(e.toolCallId, performance.now()) })
  pi.on('tool_execution_end', e => {
    const start = starts.get(e.toolCallId)
    if (start === undefined) return
    starts.delete(e.toolCallId)
    const stat = timings.get(e.toolName) ?? { ms: 0, calls: 0, errors: 0 }
    stat.ms += performance.now() - start
    stat.calls++
    if (e.isError) stat.errors++
    timings.set(e.toolName, stat)
  })

  pi.registerCommand('turbo', {
    description: 'Inspect latency, repeated reads and cache · context | tools | history',
    async handler(args, ctx) {
      const section = args.trim()
      if (section === 'history') {
        try { ctx.ui.notify(history()) }
        catch { ctx.ui.notify('Cannot read ~/.omp/stats.db. Run /stats to sync or check the database path.', 'warning') }
        return
      }
      const ranked = [...timings].sort((a, b) => b[1].ms - a[1].ms)
      if (section === 'tools') {
        ctx.ui.notify(['Turbo · tool time since session start',
          ...ranked.map(([name, s]) => row(name, `${time(s.ms)} · calls ${s.calls} · errors ${s.errors}`)),
          ranked.length ? 'Parallel calls overlap. Times are cumulative.' : 'No completed calls observed yet.'].join('\n'))
        return
      }
      if (section && section !== 'context') {
        ctx.ui.notify('Use /turbo, /turbo context, /turbo tools or /turbo history.', 'warning')
        return
      }
      const usage = ctx.getContextUsage()
      const paths = new Map<string, string>()
      const seen = new Map<string, Set<string>>()
      let reads = 0, repeats = 0, chars = 0, cached = 0, prompt = 0, wait = 0, samples = 0
      for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type !== 'message') continue
        const msg = entry.message
        if (msg.role === 'assistant') {
          cached += msg.usage.cacheRead
          prompt += msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite
          if (msg.ttft != null) { wait += msg.ttft; samples++ }
          for (const block of msg.content) {
            if (block.type === 'toolCall' && block.name === 'read' && typeof block.arguments.path === 'string')
              paths.set(block.id, block.arguments.path)
          }
        } else if (msg.role === 'toolResult' && msg.toolName === 'read' && !msg.isError) {
          const path = paths.get(msg.toolCallId)
          if (!path || msg.content.length !== 1 || msg.content[0].type !== 'text') continue
          const text = msg.content[0].text
          if (!text) continue
          reads++
          const outputs = seen.get(path) ?? new Set<string>()
          if (outputs.has(text)) { repeats++; chars += text.length }
          outputs.add(text)
          seen.set(path, outputs)
        }
      }
      const lines = ['Turbo · active branch', row('Context now', usage ? `${number(usage.tokens)} / ${number(usage.contextWindow)} tokens · ${ratio(usage.tokens, usage.contextWindow)}` : 'not measured'),
        row('Cached input', ratio(cached, prompt)), row('First token', samples ? `${time(wait / samples)} mean · ${samples} samples` : 'no samples'),
        row('Repeat reads', `${repeats} / ${reads} · ${number(chars)} chars`)]
      if (section === 'context') {
        lines.push('Same path and identical text only, across this branch.', 'Past reads may already be compacted. Inspect /context.')
      } else {
        if (ranked.length) lines.push(row('Top tool', `${ranked[0][0]} · ${time(ranked[0][1].ms)} cumulative since start`))
        lines.push('', repeats ? 'Reuse unchanged excerpts when safe. Verify after edits.' : 'Compare with /turbo history before tuning.', '/turbo context    /turbo tools    /turbo history')
      }
      ctx.ui.notify(lines.join('\n'))
    },
  })
}
