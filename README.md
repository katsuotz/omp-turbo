# OMP Turbo

A local [Oh My Pi](https://github.com/can1357/oh-my-pi) extension that shortens repeated file reads and shows where context and tool time go. **Optimization is on by default.** No extra model calls, telemetry, or server.

## Install

Tested with OMP 19.9.1 on Windows. Download [`turbo.ts`](https://github.com/katsuotz/omp-turbo/releases/latest/download/turbo.ts) into `~/.omp/agent/extensions/` and restart OMP. PowerShell:

```powershell
$dir = Join-Path $HOME '.omp/agent/extensions'
New-Item -ItemType Directory -Force $dir | Out-Null
Invoke-WebRequest https://github.com/katsuotz/omp-turbo/releases/latest/download/turbo.ts -OutFile (Join-Path $dir 'turbo.ts')
```

The command replaces any existing `turbo.ts` there. OMP provides the native tokenizer. No separate dependency install is required to use the extension.

Run `/turbo optimize` to check status. `/turbo optimize off` opts out across projects and restarts by creating `~/.omp/agent/turbo.disabled`. `/turbo optimize on` removes that marker. Switching modes can invalidate a cached prompt prefix. Diagnostics remain available either way.

## Benchmark

In a replay of **100 local OMP sessions**, cross-turn optimization shortened **120 of 158** repeated reads. The result was **125,937 fewer tokens out of 3,951,299** in eligible-format read output, or **3.19%**. This is not a 3.19% reduction in total API cost or response time.

| Same 3,720 read results | Batch-only baseline | Cross-turn |
|---|---:|---:|
| Repeated results shortened | 1 | 120 |
| Read tokens saved, net of references | 533 | 125,937 |
| Share of read tokens saved | 0.0135% | 3.19% |
| Median hook time per replay | 0.072 ms | 0.080 ms |
| p95 hook time per replay | 0.684 ms | 1.599 ms |

**Method.** The sample was the 100 most recent sessions with a `read` call in a seven-day local stats window. Each session's final branch was replayed once through the context hook. Counts cover successful single-text reads, measured with OMP's `o200k_base` tokenizer. The [batch-only baseline](https://github.com/katsuotz/omp-turbo/commit/61247c8) and [cross-turn version](https://github.com/katsuotz/omp-turbo/commit/5785885) used the same sample. Timings cover the hook, not session loading or inference. The private transcripts are not distributed.

**Request check.** With OMP pointed at a local test endpoint, an unchanged 255-token read became a 16-token reference on the next turn. The first copy stayed intact. A modified file returned its new text in full. These checks verify the outgoing payload, not model answer quality, provider cache hits or end-to-end speed.

### Repeated-request performance

`bun run bench` replays a synthetic prefix with 60 reads (50 unique, 10 duplicates), warms up for 10 calls, then times 100 calls. On Windows x64 with Bun 1.5.0, caching duplicate token counts reduced median hook time from **0.086 ms to 0.028 ms** and p95 from **0.103 ms to 0.060 ms**. Each call still shortened exactly ten reads. This measures the extension hook alone, not OMP's message cloning or model latency.

The session cache holds at most 32 duplicate excerpts of up to 8,192 UTF-16 code units each in memory. It reuses token counts, never a decision to shorten a result. Session changes clear it.

## What changes in a request?

Turbo walks the request in order. It keeps a full copy and replaces a later read only when its selector and text match, and the reference saves enough tokens. Distant copies need larger savings. Edits invalidate known targets; unrecognized edit formats clear the candidates. If compaction removes the original, a later read must establish a new full copy. Saved session history is never rewritten.

Overlapping line ranges and repeated output from other tools are **reported only**. A reference may make distant details harder for a model to use. Disable optimization if your workflow needs every copy verbatim.

## Commands

| Command | Scope |
|---|---|
| `/turbo` · `/turbo diagnose` | Active branch, tool timing and suggested checks |
| `/turbo tokens` · `/turbo context` | Current token breakdown and branch read statistics |
| `/turbo waste` · `/turbo compare` | Duplicate output, overlapping selectors and estimated before/after read tokens |
| `/turbo tools` | Cumulative, mean and maximum tool time, calls and errors since session start |
| `/turbo history` · `/turbo agents` | Seven-day aggregates across projects from `~/.omp/stats.db`; use `/stats` to sync |

To check your own workload, run `/turbo compare` after a coding session. The preview includes pre-compaction branch history, not a reconstruction of every provider request.

## Development

Run `bun install --frozen-lockfile`, `bun run check`, `bun run test`, and `bun run bench`. The tests use temporary settings and synthetic messages; they do not require a provider or your session history.
