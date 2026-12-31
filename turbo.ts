import type { ContextEvent, ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { Database } from 'bun:sqlite'
import { countTokens, Encoding } from '@oh-my-pi/pi-natives'

const number = (n: number) => n.toLocaleString('en-US')
const time = (ms: number | null) => ms == null ? 'no samples' : `${(ms / 1000).toFixed(2)} s`
const ratio = (n: number, total: number) => total ? `${(100 * n / total).toFixed(1)}%` : 'no samples'
const row = (key: string, value: string) => `${key.padEnd(19)}${value}`
const tokens = (text: string) => countTokens(text, Encoding.O200kBase)
const reference = '[Identical read: unchanged from the previous full result for this exact selector.]'
const referenceTokens = tokens(reference)
type Messages = ContextEvent['messages']

// Only compare explicit, finite selectors. Range intersection alone never proves equal text.
function recordRange(ranges: Map<string, [number, number][]>, path: string) {
  const match = /^(.+):(\d+)([-+])(\d+)(?::raw)?$/.exec(path)
  if (!match) return false
  const start = Number(match[2])
  const end = match[3] === '+' ? start + Number(match[4]) - 1 : Number(match[4])
  if (!start || end < start || !Number.isSafeInteger(end)) return false
  const previous = ranges.get(match[1]) ?? []
  let overlap = false
  for (const [a, b] of previous) {
    if (a === start && b === end) return false
    if (a <= end && b >= start) overlap = true
  }
  previous.push([start, end])
  ranges.set(match[1], previous)
  return overlap
}

function mutationTargets(args: Record<string, unknown>) {
  if (typeof args.input === 'string') {
    const paths = Array.from(args.input.matchAll(/^@@:open (.+)$/gm), match => match[1].trim())
    return paths.length ? paths : undefined
  }
  return typeof args.path === 'string' ? [args.path] : undefined
}

// Walk forward only. Appending a turn cannot change any previously rendered message.
// Rebuild anchors from this request, so compaction cannot leave dangling references.
function scan(messages: Messages, mode: 'summary' | 'measure' | 'rewrite', sizes?: Map<string, number>) {
  const seen = new Map<string, Map<string, number>>()
  const anchors = new Map<string, { text: string; turn: number; size?: number }>()
  const ranges = new Map<string, [number, number][]>()
  const otherOutputs = new Map<string, Set<string>>()
  let overlaps = 0, otherRepeats = 0, otherTokens = 0, turn = 0, crossTurn = 0
  const rewrite = mode === 'rewrite'
  const calls = new Map<string, string>()
  let output: Messages | undefined
  let reads = 0, repeats = 0, chars = 0, repeatedTokens = 0, total = 0, saved = 0, eligible = 0
  let cached = 0, prompt = 0, wait = 0, samples = 0
  for (const [index, msg] of messages.entries()) {
    if (msg.role !== 'toolResult') {
      calls.clear()
      if (msg.role !== 'assistant') {
        if (msg.role === 'compactionSummary' || msg.role === 'branchSummary') anchors.clear()
        continue
      }
      turn++
      if (!rewrite && msg.usage) {
        cached += msg.usage.cacheRead
        prompt += msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite
        if (msg.ttft != null) { wait += msg.ttft; samples++ }
      }
      for (const block of msg.content) {
        if (block.type !== 'toolCall') continue
        if (block.name === 'read' && typeof block.arguments.path === 'string') {
          calls.set(block.id, block.arguments.path)
        } else if (block.name === 'edit' || block.name === 'write') {
          // Invalidate explicit targets early; exact result equality still guards external edits.
          const paths = mutationTargets(block.arguments)
          if (!paths) anchors.clear()
          else for (const selector of anchors.keys()) {
            if (paths.some(path => selector === path || selector.startsWith(`${path}:`))) anchors.delete(selector)
          }
        }
      }
      continue
    }
    if (msg.toolName !== 'read' && mode !== 'measure') continue
    const plain = !msg.isError && msg.content.length === 1 && msg.content[0].type === 'text'
    if (msg.toolName !== 'read') {
      if (!plain || msg.content[0].type !== 'text') continue
      const value = msg.content[0].text
      if (!value) continue
      const outputs = otherOutputs.get(msg.toolName) ?? new Set<string>()
      if (outputs.has(value)) { otherRepeats++; otherTokens += tokens(value) }
      outputs.add(value)
      otherOutputs.set(msg.toolName, outputs)
      continue
    }
    const path = calls.get(msg.toolCallId)
    if (!path) continue
    calls.delete(msg.toolCallId)
    const block = msg.content[0]
    if (!plain || block.type !== 'text' || !block.text || Object.keys(block).some(key => key !== 'text' && key !== 'type')) {
      anchors.delete(path)
      continue
    }
    const text = block.text
    if (mode === 'measure' && recordRange(ranges, path)) overlaps++
    let size: number | undefined
    if (!rewrite) {
      const outputs = seen.get(path) ?? new Map<string, number>()
      size = outputs.get(text)
      if (size !== undefined) { repeats++; chars += text.length; repeatedTokens += size }
      else { size = mode === 'measure' ? tokens(text) : 0; outputs.set(text, size); seen.set(path, outputs) }
      total += size
      reads++
      if (mode === 'summary') continue
    }
    const anchor = anchors.get(path)
    if (!anchor || anchor.text !== text) {
      anchors.set(path, { text, turn, size })
      continue
    }
    // Require larger savings for distant evidence; refresh small excerpts instead.
    const distance = turn - anchor.turn
    if (anchor.size === undefined) {
      anchor.size = sizes?.get(text) ?? tokens(text)
      // Bound retained text to 32 duplicate excerpts, never cache a rewrite decision.
      if (sizes && text.length <= 8192 && sizes.size < 32) sizes.set(text, anchor.size)
    }
    const gain = anchor.size - referenceTokens
    if (gain < Math.min(256, 1 + distance * 4)) {
      anchor.turn = turn
      continue
    }
    if (distance > 0) crossTurn++
    eligible++
    saved += gain
    if (rewrite) {
      output ??= messages.slice()
      output[index] = { ...msg, content: [{ type: 'text', text: reference }] }
    }
  }
  return { output, reads, repeats, chars, repeatedTokens, total, saved, eligible, cached, prompt, wait, samples,
    overlaps, otherRepeats, otherTokens, crossTurn }
}

function history(agents: boolean) {
  const db = new Database(join(homedir(), '.omp', 'stats.db'), { readonly: true })
  try {
    const since = Date.now() - 7 * 86400000
    if (agents) {
      const [sessions, requests, errors, wait, duration, generated] = db.query(`SELECT count(distinct session_file),
        count(*), sum(case when stop_reason='error' then 1 else 0 end), avg(ttft), avg(duration), sum(output_tokens)
        FROM messages WHERE agent_type='subagent' AND timestamp >= ?`).values(since)[0] as number[]
      if (!requests) return 'No subagent records in the last 7 days. Sync with /stats.'
      return ['Turbo · subagents · 7 days · all projects',
        row('Sessions', number(sessions)), row('Requests', `${number(requests)} · errors ${errors}`),
        row('First token', `${time(wait)} mean`), row('Request time', `${time(duration)} mean`),
        row('Output tokens', number(generated)), 'Request time excludes gaps between calls.'].join('\n')
    }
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
  registerTurbo(pi, join(homedir(), '.omp', 'agent', 'turbo.disabled'))
}

export function registerTurbo(pi: Pick<ExtensionAPI, 'on' | 'registerCommand'>, disabledMarker: string) {
  const sizes = new Map<string, number>()
  const starts = new Map<string, number>()
  const timings = new Map<string, { ms: number; calls: number; errors: number; max: number }>()
  function reset() {
    starts.clear()
    sizes.clear()
    timings.clear()
  }
  pi.on('session_start', reset)
  pi.on('session_switch', reset)
  pi.on('context', event => {
    if (existsSync(disabledMarker)) {
      sizes.clear()
      return
    }
    const { output } = scan(event.messages, 'rewrite', sizes)
    if (output) return { messages: output }
  })
  pi.on('tool_execution_start', e => { starts.set(e.toolCallId, performance.now()) })
  pi.on('tool_execution_end', e => {
    const start = starts.get(e.toolCallId)
    if (start === undefined) return
    starts.delete(e.toolCallId)
    const stat = timings.get(e.toolName) ?? { ms: 0, calls: 0, errors: 0, max: 0 }
    const elapsed = performance.now() - start
    stat.ms += elapsed
    stat.max = Math.max(stat.max, elapsed)
    stat.calls++
    if (e.isError) stat.errors++
    timings.set(e.toolName, stat)
  })

  pi.registerCommand('turbo', {
    description: 'Local diagnostics · diagnose | waste | tokens | tools | agents | history | compare | optimize [on|off]',
    async handler(args, ctx) {
      const section = args.trim()
      if (section === 'history' || section === 'agents') {
        try { ctx.ui.notify(history(section === 'agents')) }
        catch { ctx.ui.notify('Cannot read ~/.omp/stats.db. Run /stats to sync or check the database path.', 'warning') }
        return
      }
      if (section === 'tokens') {
        const breakdown = await ctx.getContextBreakdown()
        if (!breakdown) return ctx.ui.notify('No context breakdown yet. Retry after a model response.')
        ctx.ui.notify(['Turbo · current context · estimated tokens',
          ...breakdown.categories.map(c => row(c.label, number(c.tokens))),
          row('Used', `${number(breakdown.usedTokens)} / ${number(breakdown.contextWindow)}`),
          row('Free', number(breakdown.freeTokens)), row('Compact reserve', number(breakdown.autoCompactBufferTokens))].join('\n'))
        return
      }
      if (['optimize', 'optimize on', 'optimize off'].includes(section)) {
        try {
          if (section === 'optimize off') writeFileSync(disabledMarker, '', { flag: 'a' })
          if (section === 'optimize on') rmSync(disabledMarker, { force: true })
        } catch {
          ctx.ui.notify('Cannot change global optimization. Check permissions in ~/.omp/agent.', 'error')
          return
        }
        ctx.ui.notify([`Turbo · optimization ${existsSync(disabledMarker) ? 'OFF' : 'ON'} · global`,
          'Identical reads can reuse earlier results across turns.',
          'History stays intact. Switching may invalidate prompt cache.',
          '/turbo compare    /turbo optimize on    /turbo optimize off'].join('\n'))
        return
      }
      const ranked = [...timings].sort((a, b) => b[1].ms - a[1].ms)
      if (section === 'tools') {
        ctx.ui.notify(['Turbo · tool time since session start',
          ...ranked.map(([name, s]) => row(name, `${time(s.ms)} · mean ${time(s.ms / s.calls)} · max ${time(s.max)} · calls ${s.calls} · errors ${s.errors}`)),
          ranked.length ? 'Parallel calls overlap. Times are cumulative.' : 'No completed calls observed yet.'].join('\n'))
        return
      }
      if (!['', 'context', 'diagnose', 'waste', 'compare'].includes(section)) {
        ctx.ui.notify('Use /turbo diagnose | context | waste | tokens | tools | agents | history | compare | optimize [on|off]', 'warning')
        return
      }
      const usage = ctx.getContextUsage()
      const messages: Messages = []
      for (const entry of ctx.sessionManager.getBranch()) if (entry.type === 'message') messages.push(entry.message)
      const mode = !section || section === 'context' ? 'summary' : 'measure'
      const { reads, repeats, chars, repeatedTokens, total, saved, eligible, cached, prompt, wait, samples,
        overlaps, otherRepeats, otherTokens, crossTurn } = scan(messages, mode)
      if (section === 'waste') {
        ctx.ui.notify(['Turbo · duplicate read analysis · branch (o200k)',
          row('Read text', `${number(total)} tokens · ${reads} results`),
          row('Repeated text', `${number(repeatedTokens)} tokens · ${ratio(repeatedTokens, total)}`),
          row('Protected repeats', `${repeats - eligible} of ${repeats}`),
          row('Eligible', `${eligible} · ${number(saved)} tokens net`),
          row('Range overlaps', `${overlaps} distinct intersecting selectors`),
          row('Other tool copies', `${otherRepeats} · ${number(otherTokens)} tokens`),
          'Overlaps and non-read outputs are reported, never trimmed.'].join('\n'))
        return
      }
      if (section === 'compare') {
        ctx.ui.notify(['Turbo · branch replay · read text only (o200k)',
          row('Exact repeats', `${repeats} / ${reads} · ${number(repeatedTokens)} tokens`),
          row('Eligible', `${eligible} · ${crossTurn} across turns`),
          row('Before', number(total)), row('After', number(total - saved)),
          row('Potential saving', `${number(saved)} tokens · ${ratio(saved, total)}`),
          'Includes pre-compaction history. Not billed savings.'].join('\n'))
        return
      }
      if (section === 'diagnose') {
        const tips = []
        if (usage && usage.percent >= 80) tips.push(`Context ${usage.percent.toFixed(0)}% full. Review /turbo tokens before /compact.`)
        if (saved) tips.push(`${number(saved)} tokens eligible. See /turbo compare. Optimization ${existsSync(disabledMarker) ? 'OFF' : 'ON'} globally.`)
        if (repeats > eligible) tips.push(`${repeats - eligible} other repeat reads. Check whether revalidation was necessary.`)
        if (overlaps) tips.push(`${overlaps} overlapping ranges. Narrow the next read to missing lines.`)
        if (otherTokens) tips.push(`${number(otherTokens)} repeated non-read tokens. Review /turbo waste before repeating commands.`)
        const failures = ranked.find(([, s]) => s.errors)
        if (failures) tips.push(`${failures[0]} had ${failures[1].errors} failed calls. Inspect retries.`)
        if (ranked.length) tips.push(`${ranked[0][0]} leads cumulative tool time (${time(ranked[0][1].ms)}). Inspect /turbo tools.`)
        if (samples) tips.push(`First token ${time(wait / samples)} mean. Compare with /turbo history.`)
        ctx.ui.notify(['Turbo · findings', ...(tips.length ? tips : ['No actionable signal yet. Check /turbo history for prior runs.'])].join('\n'))
        return
      }
      const lines = ['Turbo · active branch', row('Context now', usage ? `${number(usage.tokens)} / ${number(usage.contextWindow)} tokens · ${ratio(usage.tokens, usage.contextWindow)}` : 'not measured'),
        row('Cached input', ratio(cached, prompt)), row('First token', samples ? `${time(wait / samples)} mean · ${samples} samples` : 'no samples'),
        row('Repeat reads', `${repeats} / ${reads} · ${number(chars)} chars`)]
      if (section === 'context') {
        lines.push('Same path and identical text only, across this branch.', 'Past reads may already be compacted. Inspect /context.')
      } else {
        if (ranked.length) lines.push(row('Top tool', `${ranked[0][0]} · ${time(ranked[0][1].ms)} cumulative since start`))
        lines.push('', '/turbo diagnose    tokens    waste    tools    agents', '/turbo compare     optimize    context    history')
      }
      ctx.ui.notify(lines.join('\n'))
    },
  })
}
