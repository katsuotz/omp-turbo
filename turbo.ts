import type { ContextEvent, ExtensionAPI, ToolResultEvent } from '@oh-my-pi/pi-coding-agent'
import { dirname, join } from 'node:path'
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

type TurboAPI = Pick<ExtensionAPI, 'on' | 'registerCommand'>
const outcomeLimit = 256
// Keep model buckets public and finite. Never persist arbitrary configured aliases or upstream strings.
const models = ['gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra'] as const
const localModels: Record<string, string> = {
  'Muse-Glimmer-1.5-30B-Coder393-EfficientThink-Spellbreak-Q3_LynnStyle': 'Coder393',
  'Muse-Glimmer-1.5-30B-Uncensored-RCO-10650M': 'Muse AtomicChat',
  'Qwen4-35B-A3B-IQ3_S': 'Qwen4',
}
const verdicts = ['accepted', 'needs revision', 'blocked', 'held'] as const
type Verdict = typeof verdicts[number]
type Outcome = {
  ms: number; model: string; requests: number; input: number; output: number; cacheRead: number; cacheWrite: number
  errors: number; toolErrors: number; aborted: number; interrupted: boolean; terminalError: boolean
  shell: number; nested: number; passed: number; failed: number; incomplete: number
  decision: boolean; lead: boolean; tags: Record<string, number>
  review?: Verdict; reviewer?: 'reported' | 'input'; corrections: number
}
type OutcomeRecord = { data: Outcome; id?: number }

function category<const T extends string>(value: unknown, choices: readonly T[]): T | 'unknown' {
  return choices.find(choice => choice === value) ?? 'unknown'
}

function jevTag(e: ToolResultEvent) {
  const { toolName, input, isError } = e
  const first = e.content[0]
  const text = first?.type === 'text' ? first.text : ''
  if (toolName === 'jev_decide') {
    const kind = category(input.kind, ['implementation', 'verification', 'diagnosis', 'ordering'])
    const scope = category(input.scope, ['routine', 'missing_facts', 'owner_required', 'outside_mandate'])
    const pick = /^Choose ([AB]) \((local policy|Jev \d{2,3}\.\d%)\):/.exec(text)
    const result = isError ? 'error' : pick
      ? `${pick[2] === 'local policy' ? 'local' : text.endsWith(' (cached this turn)') ? 'Jev cached' : 'Jev'} ${pick[1]}`
      : text.startsWith('HOLD this step.') ? 'hold' : text.startsWith('INSPECT first.') ? 'inspect'
        : text.startsWith('Equivalent on the supplied facts.') ? 'equivalent A' : 'unknown'
    return `Decision · ${kind} · ${scope} · ${result}`
  }
  const stage = category(input.stage, ['fresh', 'running', 'owner_pinned'])
  const finding = category(input.finding, ['unexplained', 'protected', 'second_revision', 'settled'])
  const scope = category(input.scope, ['single', 'cross_module', 'local_tool'])
  const flags = /^--model openai-codex\/(gpt-6\.[23]-(?:sol|astra)) --effort (high|medium)\nlocal policy:/.exec(text)
  const model = category(flags?.[1], models)
  const result = isError ? 'error' : flags && model !== 'unknown' ? `${model} ${flags[2]}`
    : text.startsWith('Keep the running Lead.') ? 'running' : text.startsWith('Use the owner’s explicit selection.') ? 'owner pinned' : 'unknown'
  return `Lead · ${stage} · ${finding} · ${scope} · ${result}`
}

const checkCommand = /^(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:test|check|typecheck|lint|build)|node --test|(?:go|cargo|dotnet) test|pytest|(?:python3?|uv run python) -m pytest|(?:npx |bunx )?(?:vitest|jest|tsc))(?:\s|$)/
function isCheck(s: string) {
  const command = s.trim()
  return checkCommand.test(command) && !/[;&|<>`$\r\n]/.test(command) &&
    !/(?:^|\s)(?:-h|-V|--help|--version|--dry-run|--if-present|--collect-only|--listTests)(?:=|\s|$)/.test(command)
}
function observeShell(e: Extract<ToolResultEvent, { toolName: 'bash' }>, data: Outcome) {
  const { details, input, isError } = e
  data.shell++
  if (e.parentToolCallId) data.nested++
  if (input.name || input.pty) return
  const trace = details?.trace
  const command = trace?.script ?? input.command
  if (typeof command !== 'string' || command.length > 4096) return
  if (isCheck(command)) {
    if (!details || details.timedOut || details.outputIncomplete || details.backgroundJobs?.length ||
        details.async || (details.exitCode === undefined && trace?.status === undefined &&
          typeof details.wallTimeNoticeEmitted !== 'boolean')) data.incomplete++
    else if (isError || (details.exitCode ?? trace?.status ?? 0) !== 0) data.failed++
    else data.passed++
    return
  }
  // Compound shell status may hide a failed check. Use statuses of commands that actually ran.
  if (!trace) return
  const bytes = Buffer.from(command)
  for (const unit of trace.units) {
    if (unit.at == null || unit.runner || unit.callout) continue
    for (const node of unit.nodes) {
      if (node.k !== 'simple' || !node.runs || !isCheck(bytes.toString('utf8', unit.at + node.lo, unit.at + node.hi))) continue
      if (node.bg || node.live || node.st == null || details?.outputIncomplete || details?.timedOut) data.incomplete++
      else if (node.fails || node.st !== 0) data.failed++
      else data.passed++
    }
  }
}

function reportedReview(content: Extract<Messages[number], { role: 'assistant' }>['content']) {
  if (!content.some(part => part.type === 'text' && /independent verification/i.test(part.text))) return
  let verdict: Verdict | undefined, evidence = false, fenced = false, inEvidence = false
  let beginning = true
  for (const part of content) {
    if (part.type !== 'text') continue
    for (const raw of part.text.slice(0, 12_000).split('\n')) {
      if (beginning && raw.trim()) {
        if (!/^(?:#+\s*)?(?:Verdict:\s*)?(Accepted|Needs Revision|Blocked|Held)(?:\s*[—–:-]|\s*\.?$)/i.test(raw.trim().replaceAll('**', '').replaceAll('__', ''))) return
        beginning = false
      }
      if (/^\s*(?:`{3,}|~{3,})/.test(raw)) { fenced = !fenced; continue }
      if (fenced || /^\s*>/.test(raw)) continue
      const line = raw.trim().replace(/^[# ]+/, '').replaceAll('**', '').replaceAll('__', '')
      if (/^Architect\s*[—–-]\s*Independent Verification\s*:?/i.test(line)) {
        inEvidence = true
        evidence ||= /^Architect\s*[—–-]\s*Independent Verification\s*:\s*\S/i.test(line)
        continue
      }
      const match = /^(?:Verdict:\s*)?(Accepted|Needs Revision|Blocked|Held)(?:\s*[—–:-]|\s*\.?$)/i.exec(line)
      if (match) {
        const next = category(match[1].toLowerCase(), verdicts)
        if (next === 'unknown' || (verdict && verdict !== next)) return
        verdict = next
        inEvidence = false
      } else if (inEvidence && line) {
        if (/^\s*#/.test(raw) || /^\s*\*\*.+\*\*:?\s*$/.test(raw)) inEvidence = false
        else evidence = true
      }
    }
  }
  return evidence ? verdict : undefined
}

function summarizeOutcomes(records: Outcome[], localOnly: number, unavailable: boolean) {
  const lines = [`Turbo · outcomes · newest ${outcomeLimit} local turns across projects · ${records.length} observed`]
  if (unavailable) lines.push('Saved outcomes could not be read.')
  if (localOnly) lines.push(`Unsaved in this process: ${localOnly}.`)
  if (!records.length) return [...lines, 'No completed turns observed yet.'].join('\n')
  function stats(turns: Outcome[]) {
    let ms = 0, requests = 0, input = 0, cacheRead = 0, cacheWrite = 0, output = 0
    let errors = 0, endedError = 0, aborted = 0, interrupted = 0, toolErrors = 0, corrections = 0
    let passed = 0, failed = 0, incomplete = 0, shell = 0, nested = 0, inputReviews = 0, unknown = 0
    const reviews = { accepted: 0, 'needs revision': 0, blocked: 0, held: 0 }
    const reports = { ...reviews }
    for (const t of turns) {
      ms += t.ms; requests += t.requests; input += t.input; cacheRead += t.cacheRead; cacheWrite += t.cacheWrite; output += t.output
      errors += t.errors; endedError += Number(t.terminalError); aborted += t.aborted; interrupted += Number(t.interrupted)
      toolErrors += t.toolErrors; corrections += t.corrections
      passed += t.passed; failed += t.failed; incomplete += t.incomplete; shell += t.shell; nested += t.nested
      if (t.review && t.reviewer === 'input') {
        reviews[t.review]++
        inputReviews++
      } else {
        unknown++
        if (t.review && t.reviewer === 'reported') reports[t.review]++
      }
    }
    return [
      `${turns.length} turns · mean ${time(ms / turns.length)} · ${number(requests)} model rounds · ${number(input)} input / ${number(cacheRead)} cache read / ${number(cacheWrite)} cache write / ${number(output)} output tokens`,
      `Direct verdicts: ${reviews.accepted} accepted / ${reviews['needs revision']} needs revision / ${reviews.blocked} blocked / ${reviews.held} held / ${unknown} unknown (${inputReviews} from direct input) · ${corrections} explicit corrections`,
      `Assistant reports (unconfirmed): ${reports.accepted} accepted / ${reports['needs revision']} needs revision / ${reports.blocked} blocked / ${reports.held} held`,
      `Checks: ${passed} pass / ${failed} fail / ${incomplete} incomplete · ${shell} shell results (${nested} nested) · ${toolErrors} tool errors · ${errors} errored / ${aborted} aborted model rounds · ${endedError} error / ${interrupted} interrupted turn endings`,
    ]
  }
  lines.push(...stats(records), '', 'By observed OMP model and Jev exposure')
  const cohorts = new Map<string, Outcome[]>()
  const tags = new Map<string, { calls: number; turns: Outcome[] }>()
  for (const t of records) {
    const exposure = t.decision ? t.lead ? 'decision + Lead' : 'decision' : t.lead ? 'Lead' : 'no Jev'
    const key = `${t.model} · ${exposure}`
    const turns = cohorts.get(key)
    if (turns) turns.push(t)
    else cohorts.set(key, [t])
    for (const [tag, calls] of Object.entries(t.tags)) {
      const item = tags.get(tag) ?? { calls: 0, turns: [] }
      item.calls += calls
      item.turns.push(t)
      tags.set(tag, item)
    }
  }
  for (const [key, turns] of [...cohorts].sort(([a], [b]) => a.localeCompare(b))) lines.push(key, ...stats(turns))
  if (tags.size) {
    lines.push('', 'Most observed Jev categories (turns may overlap)')
    for (const [key, { calls, turns }] of [...tags].sort((a, b) => b[1].calls - a[1].calls).slice(0, 8)) {
      lines.push(`${key} · ${calls} calls`, ...stats(turns))
    }
  }
  lines.push('', 'Lead flags are recommendations, not worker model or launch evidence.',
    'Reviews are explicit reported or direct-input verdicts; latency, tool success and model completion do not establish correctness.',
    'Cohorts are observational; other and mixed models are pooled, not ranked.')
  return lines.join('\n')
}

function registerOutcomes(pi: TurboAPI, path: string) {
  let active: { start: number; data: Outcome; stop?: string; review?: Verdict } | undefined
  let last: OutcomeRecord | undefined
  const pending = new Set<OutcomeRecord>()
  let scheduled = false
  function flush() {
    scheduled = false
    if (!pending.size) return
    let db: Database | undefined
    try {
      db = new Database(path)
      db.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS turns (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)')
      const insert = db.query('INSERT INTO turns (data) VALUES (?)')
      const update = db.query('UPDATE turns SET data = ? WHERE id = ?')
      const batch = [...pending]
      const ids = db.transaction(() => {
        const saved = batch.map(record => {
          const data = JSON.stringify(record.data)
          if (record.id === undefined) return Number(insert.run(data).lastInsertRowid)
          update.run(data, record.id)
          return record.id
        })
        db!.exec(`DELETE FROM turns WHERE id <= (SELECT max(id) - ${outcomeLimit} FROM turns)`)
        return saved
      })()
      for (const [i, record] of batch.entries()) {
        record.id = ids[i]
        pending.delete(record)
      }
    } catch { /* Locked or unavailable: keep bounded in-memory samples; never await storage. */ }
    finally { db?.close() }
  }
  function queue(record: OutcomeRecord) {
    pending.add(record)
    if (pending.size > outcomeLimit) pending.delete(pending.values().next().value!)
    if (!scheduled) {
      scheduled = true
      setImmediate(flush).unref()
    }
  }
  function finish(interrupted = false) {
    if (!active) return
    const { data, start, stop, review } = active
    active = undefined
    data.ms = Math.round(performance.now() - start)
    data.interrupted = interrupted || stop === 'aborted' || (stop === 'toolUse') || (stop === undefined)
    data.terminalError = stop === 'error' || stop === 'length'
    if (!data.interrupted && !data.terminalError && review) {
      data.review = review
      data.reviewer = 'reported'
    }
    last = { data }
    queue(last)
  }
  function reset() { finish(true); last = undefined }
  pi.on('session_start', reset)
  pi.on('session_switch', reset)
  pi.on('session_tree', reset)
  pi.on('session_shutdown', () => { reset(); flush() })
  pi.on('agent_start', (_, ctx) => {
    if (ctx.agent.kind !== 'main' || active) return
    active = { start: performance.now(), data: {
      ms: 0, model: 'unknown model', requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      errors: 0, toolErrors: 0, aborted: 0, interrupted: false, terminalError: false,
      shell: 0, nested: 0, passed: 0, failed: 0, incomplete: 0, decision: false, lead: false, tags: {}, corrections: 0,
    } }
  })
  pi.on('turn_end', ({ message }, ctx) => {
    if (!active || ctx.agent.kind !== 'main' || message.role !== 'assistant') return
    const { data } = active
    const observed = message.upstreamModel ?? message.model
    const model = category(observed, models)
    const label = model !== 'unknown' ? model
      : Object.hasOwn(localModels, observed) ? localModels[observed] : observed ? 'other model' : 'unknown model'
    data.model = !data.requests || data.model === label ? label : 'mixed models'
    data.requests++
    if (message.usage) {
      data.input += message.usage.input
      data.output += message.usage.output
      data.cacheRead += message.usage.cacheRead
      data.cacheWrite += message.usage.cacheWrite
    }
    active.stop = message.stopReason
    if (message.stopReason === 'error') data.errors++
    if (message.stopReason === 'aborted') data.aborted++
    active.review = message.stopReason === 'stop' ? reportedReview(message.content) : undefined
  })
  pi.on('tool_result', (e, ctx) => {
    if (!active || ctx.agent.kind !== 'main') return
    const { data } = active
    if (e.toolName === 'bash') {
      // Custom tool events are a catch-all in OMP's types; these details belong to its built-in bash.
      const bash = e as Extract<ToolResultEvent, { toolName: 'bash' }>
      if (bash.isError || bash.details?.exitCode) data.toolErrors++
      observeShell(bash, data)
    } else if (e.isError) data.toolErrors++
    if (e.toolName !== 'jev_decide' && e.toolName !== 'jev_lead') return
    if (e.toolName === 'jev_decide') data.decision = true
    else data.lead = true
    let tag = jevTag(e)
    if (data.tags[tag] === undefined && Object.keys(data.tags).length >= 16) tag = 'Additional Jev categories'
    data.tags[tag] = (data.tags[tag] ?? 0) + 1
  })
  pi.on('agent_end', ({ willContinue }, ctx) => {
    if (!willContinue && ctx.agent.kind === 'main') finish()
  })
  pi.on('input', ({ source, text }, ctx) => {
    if (source === 'extension' || ctx.agent.kind !== 'main') return
    const target = active?.data ?? last?.data
    if (!target) return
    if (/^\s*(?:correction|koreksi|ralat):[ \t]+\S/i.test(text)) target.corrections++
    else if (!active) {
      const explicit = /^\s*Verdict:\s*(Accepted|Needs Revision|Blocked|Held)\s*\.?\s*$/i.exec(text)
      if (!explicit) return
      const verdict = category(explicit[1].toLowerCase(), verdicts)
      if (verdict === 'unknown') return
      target.review = verdict
      target.reviewer = 'input'
    } else return
    if (!active && last) queue(last)
  })
  return () => {
    let saved: { id: number; data: string }[] = []
    let unavailable = false
    let db: Database | undefined
    try {
      if (existsSync(path)) {
        db = new Database(path, { readonly: true })
        db.exec('PRAGMA busy_timeout=0')
        saved = db.query<{ id: number; data: string }, []>(`SELECT id, data FROM turns ORDER BY id DESC LIMIT ${outcomeLimit}`).all()
      }
    } catch { unavailable = true }
    finally { db?.close() }
    const replacements = new Set<number>()
    const records: Outcome[] = []
    for (const record of pending) {
      if (record.id !== undefined) replacements.add(record.id)
      records.push(record.data)
    }
    const localOnly = records.length
    records.reverse()
    for (const record of saved) {
      if (records.length >= outcomeLimit) break
      if (replacements.has(record.id)) continue
      try { records.push(JSON.parse(record.data) as Outcome) } catch { /* Ignore damaged rows. */ }
    }
    return summarizeOutcomes(records, localOnly, unavailable)
  }
}

export default function turbo(pi: ExtensionAPI) {
  registerTurbo(pi, join(homedir(), '.omp', 'agent', 'turbo.disabled'))
}

export function registerTurbo(pi: TurboAPI, disabledMarker: string) {
  const outcomes = registerOutcomes(pi, join(dirname(disabledMarker), 'turbo-outcomes.db'))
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
    description: 'Local diagnostics · diagnose | waste | tokens | tools | agents | history | outcomes | compare | optimize [on|off]',
    async handler(args, ctx) {
      const section = args.trim()
      if (section === 'outcomes') return ctx.ui.notify(outcomes())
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
        ctx.ui.notify('Use /turbo diagnose | context | waste | tokens | tools | agents | history | outcomes | compare | optimize [on|off]', 'warning')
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
        lines.push('', '/turbo diagnose    tokens    waste    tools    agents', '/turbo compare     optimize    context    history    outcomes')
      }
      ctx.ui.notify(lines.join('\n'))
    },
  })
}
