// Droid's ACP context snapshots are not token counts. Match only newly written turns to
// this prompt. The settings snapshot can also time an individual, unambiguous model call.
import { lstat, readFile, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { TokenTotals } from '@shared/thread'
import type { ModelTokens, PromptResult } from '../connection'
import { addTokenTotals } from '../session-updates'
import { eachLine, openLog } from '../usage/lines'
import {
  droidSessions,
  droidUsage,
  isDroidPrompt,
  object,
  type DroidUsage,
} from '../usage/readers/droid-data'
import { addModels } from './agy-steering'
import type { AcpHooks } from './connection'

interface Snapshot {
  file: string
  offset: number
  ino: number
  counters: DroidUsage | null
}

async function snapshot(
  root: string,
  id: string,
  paths: Map<string, string>,
): Promise<Snapshot | null> {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null
  const inspect = async (file: string) => {
    const info = await lstat(file).catch(() => null)
    if (!info?.isFile()) return null
    return { file, offset: info.size, ino: info.ino, counters: await readUsage(file) }
  }
  // Only reuse the location. Each prompt needs a fresh file identity, offset and baseline.
  const known = paths.get(id)
  if (known) {
    const dir = await lstat(path.dirname(known)).catch(() => null)
    const found = dir?.isDirectory() && (await inspect(known))
    if (found) return found
    paths.delete(id)
  }
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue
    const found = await inspect(path.join(root, dir.name, id + '.jsonl'))
    if (found) {
      paths.set(id, found.file)
      return found
    }
  }
  return null
}

async function readUsage(file: string): Promise<DroidUsage | null> {
  try {
    const settings = file.slice(0, -6) + '.settings.json'
    const info = await lstat(settings)
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return null
    const data = object(JSON.parse(await readFile(settings, 'utf8')))
    return droidUsage(data?.tokenUsage, typeof data?.model === 'string' ? data.model : '')
  } catch {
    return null
  }
}

function difference(a: TokenTotals, b: TokenTotals): TokenTotals | null {
  const input = b.input - a.input
  const output = b.output - a.output
  const diff = (k: 'cacheRead' | 'cacheWrite' | 'thought') =>
    a[k] === null || b[k] === null ? null : b[k] - a[k]
  const cacheRead = diff('cacheRead'),
    cacheWrite = diff('cacheWrite'),
    thought = diff('thought')
  if ([input, output, cacheRead, cacheWrite, thought].some((n) => n !== null && n < 0)) return null
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    thought,
    total: input + output + (cacheRead ?? 0) + (cacheWrite ?? 0),
  }
}

function delta(before: DroidUsage | null, after: DroidUsage | null): DroidUsage | null {
  if (!before || !after) return null
  const tokens = difference(before.tokens, after.tokens)
  if (!tokens?.total) return null
  const models: ModelTokens[] = []
  for (const m of after.models) {
    const previous = before.models.find((old) => old.model === m.model)
    const part = previous ? difference(previous.tokens, m.tokens) : m.tokens
    if (!part) return null
    if (part.total) models.push({ model: m.model, tokens: part })
  }
  if (models.reduce((sum, m) => sum + m.tokens.total, 0) !== tokens.total) return null
  return {
    tokens,
    models,
    calls: before.calls === null || after.calls === null ? null : after.calls - before.calls,
  }
}

interface Span {
  sent: number
  first: number | null
  last: number | null
  thought: boolean
}

type Report = (id: string, tokens: TokenTotals, span: Span) => void

interface Call {
  timing: Span
  counters?: Promise<DroidUsage | null>
}

interface Turn {
  before: Snapshot | null
  started: number
  prompts: number
  calls: Call[]
  tools: Set<string>
}

function span(now: number): Span {
  return { sent: now, first: null, last: null, thought: false }
}

async function figures(snapshot: Snapshot, turn: Turn) {
  const file = await lstat(snapshot.file)
  if (!file.isFile() || file.ino !== snapshot.ino || file.size < snapshot.offset) return null
  const log = await openLog(snapshot.file)
  const users = new Set<string>()
  const recorded = new Map<string, DroidUsage>()
  let foreign = false
  await eachLine(
    log.source,
    snapshot.offset,
    (line) => {
      let data
      try {
        data = object(JSON.parse(line))
      } catch {
        foreign = true
        return
      }
      if (!data) return
      if (
        data.type === 'message' &&
        isDroidPrompt(data.message) &&
        typeof data.id === 'string' &&
        data.id
      ) {
        // A buffered earlier message may arrive after our offset. Without an offset
        // only an explicit timestamp identifies a new message.
        const current =
          typeof data.timestamp === 'string'
            ? Date.parse(data.timestamp) >= turn.started
            : turn.before !== null
        if (current) users.add(data.id)
        else foreign = true
      }
      if (data.type === 'agent_turn_figures') {
        if (typeof data.turnId !== 'string' || !users.has(data.turnId)) {
          foreign = true
          return
        }
        const usage = droidUsage(object(data.figures)?.tokenUsage)
        if (usage) recorded.set(data.turnId, usage)
        else foreign = true
      }
    },
    { contains: ['"message"', '"agent_turn_figures"'] },
  )
  return { items: [...recorded.values()], users: users.size, foreign, source: log.source }
}

/** A settings delta has no turn ID. Only an isolated first prompt can rule out an earlier
 * turn flushing after prepare, even after reconnecting or abandoning a previous prompt. */
async function isolatedDelta(
  id: string,
  before: Snapshot,
  details: NonNullable<Awaited<ReturnType<typeof figures>>>,
) {
  if (details.foreign || !before.counters || !before.offset || before.offset > 65536) return null
  const prefix = await details.source.read(0, before.offset)
  const line = prefix.toString('utf8').trim()
  if (line.includes('\n')) return null
  const header = object(JSON.parse(line))
  if (header?.type !== 'session_start' || header.id !== id) return null
  return delta(before.counters, await readUsage(before.file))
}

/** Context updates can arrive in the middle of one model call. Only a tool boundary can
 * separate streams here. Use per-call snapshots only if they reconcile with the keyed turn. */
async function measuredCalls(turn: Turn, usage: DroidUsage): Promise<[DroidUsage, Span][]> {
  if (turn.tools.size || !usage.calls) return []
  const calls = turn.calls.filter((c) => c.timing.first !== null)
  if (calls.length !== usage.calls) return []
  if (calls.length === 1) return [[usage, calls[0]!.timing]]
  const start = turn.before?.counters
  if (!start) return []
  let previous = start
  const samples: [DroidUsage, Span][] = []
  for (const call of calls) {
    const next = await call.counters
    if (!next) return []
    const step = delta(previous, next)
    if (step?.calls !== 1) return []
    samples.push([step, call.timing])
    previous = next
  }
  const total = delta(start, previous)
  if (
    !total ||
    total.tokens.input !== usage.tokens.input ||
    total.tokens.output !== usage.tokens.output ||
    total.tokens.total !== usage.tokens.total
  )
    return []
  return samples
}

export class DroidMetrics {
  private readonly paths = new Map<string, string>()
  private readonly turns = new Map<string, Turn>()
  private readonly root: string
  constructor(
    hooks: Pick<AcpHooks, 'home' | 'env' | 'platform'>,
    private readonly report: Report,
  ) {
    this.root = droidSessions(
      hooks.env ?? {},
      hooks.home ?? hooks.env?.HOME ?? os.homedir(),
      hooks.platform ?? process.platform,
    )
  }

  async prepare(id: string, cancelled?: () => boolean) {
    const before = await snapshot(this.root, id, this.paths).catch(() => null)
    if (cancelled?.()) return
    const started = Date.now()
    this.turns.set(id, {
      before,
      started,
      prompts: 1,
      calls: [{ timing: span(started) }],
      tools: new Set(),
    })
  }

  /** Count a follow-up before sending it. Its log message may itself arrive late. */
  steer(id: string) {
    const turn = this.turns.get(id)
    if (turn) turn.prompts++
    return () => {
      if (turn) turn.prompts--
    }
  }

  update(
    id: string,
    update: { sessionUpdate: string; toolCallId?: string; status?: string | null },
  ) {
    const turn = this.turns.get(id)
    if (!turn) return
    const now = Date.now()
    const call = turn.calls.at(-1)!
    const timing = call.timing
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        if (turn.tools.size) return
        timing.first ??= now
        timing.last = now
        timing.thought ||= update.sessionUpdate === 'agent_thought_chunk'
        // A previous update described only a prefix of this stream.
        call.counters = undefined
        break
      case 'tool_call':
      case 'tool_call_update':
        if (!update.toolCallId) return
        if (
          update.status === 'completed' ||
          update.status === 'failed' ||
          update.status === 'cancelled'
        ) {
          if (turn.tools.delete(update.toolCallId) && !turn.tools.size)
            turn.calls.push({ timing: span(now) })
        } else turn.tools.add(update.toolCallId)
        break
      case 'usage_update':
        if (turn.before?.counters && timing.first !== null)
          call.counters = readUsage(turn.before.file)
    }
  }

  async finish(id: string, result: PromptResult) {
    const turn = this.turns.get(id)
    if (!turn) return
    try {
      if (result.stopReason !== 'end_turn') return
      for (const wait of [0, 50, 120]) {
        if (wait) await delay(wait)
        if (this.turns.get(id) !== turn) return
        const current = turn.before ?? (await snapshot(this.root, id, this.paths))
        if (!current) continue
        const details = await figures(turn.before ?? { ...current, offset: 0 }, turn)
        if (!details || details.users < turn.prompts) continue
        const { items } = details
        if (items.length !== details.users) {
          if (wait !== 120 || items.length || details.users !== 1 || !turn.before) continue
          const change = await isolatedDelta(id, turn.before, details)
          if (change && this.turns.get(id) === turn && !result.tokens && !result.models.length) {
            result.tokens = change.tokens
            result.models = change.models
          }
          return
        }
        const samples =
          items.length === 1 && !details.foreign ? await measuredCalls(turn, items[0]!) : []
        if (this.turns.get(id) !== turn) return
        if (!result.tokens && !result.models.length) {
          for (const usage of items) {
            result.tokens = addTokenTotals(result.tokens, usage.tokens)
            result.models = addModels(result.models, usage.models)
          }
        }
        for (const [usage, timing] of samples) {
          if (
            timing.first !== null &&
            timing.last !== null &&
            timing.last > timing.first &&
            usage.tokens.output
          )
            this.report(id, usage.tokens, timing)
        }
        return
      }
    } catch {
      // The optional local transcript may not exist, or may still be being written.
    } finally {
      if (this.turns.get(id) === turn) this.turns.delete(id)
    }
  }

  forget(id: string) {
    this.paths.delete(id)
    this.turns.delete(id)
  }
  stop() {
    this.paths.clear()
    this.turns.clear()
  }
}
