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
import { droidSessions, droidUsage, object, type DroidUsage } from '../usage/readers/droid-data'
import { addModels } from './agy-steering'
import type { AcpHooks } from './connection'

interface Snapshot {
  file: string
  offset: number
  ino: number
  counters: DroidUsage | null
}

async function snapshot(root: string, id: string): Promise<Snapshot | null> {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null
  const folders = await readdir(root, { withFileTypes: true })
  for (const dir of folders) {
    if (!dir.isDirectory()) continue
    const file = path.join(root, dir.name, id + '.jsonl')
    const info = await lstat(file).catch(() => null)
    if (info?.isFile())
      return { file, offset: info.size, ino: info.ino, counters: await readUsage(file) }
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

interface Turn {
  before: Snapshot | null
  started: number
  baseline: DroidUsage | null
  span: Span
  tools: Set<string>
  pending: Promise<void>
  sampled: boolean
  hadTools: boolean
  lastSpan?: Span
}

function span(now: number): Span {
  return { sent: now, first: null, last: null, thought: false }
}

async function figures(snapshot: Snapshot, turn: Turn) {
  const file = await lstat(snapshot.file)
  if (!file.isFile() || file.ino !== snapshot.ino || file.size < snapshot.offset) return null
  const log = await openLog(snapshot.file)
  const users = new Set<string>()
  let previousTurn = false
  const recorded = new Map<string, DroidUsage>()
  await eachLine(
    log.source,
    snapshot.offset,
    (line) => {
      let data
      try {
        data = object(JSON.parse(line))
      } catch {
        return
      }
      if (!data) return
      if (
        data.type === 'message' &&
        object(data.message)?.role === 'user' &&
        typeof data.id === 'string'
      ) {
        // The transcript may only be created by this prompt. Reject earlier turns in it.
        if (
          turn.before ||
          (typeof data.timestamp === 'string' && Date.parse(data.timestamp) >= turn.started)
        )
          users.add(data.id)
      }
      if (data.type === 'agent_turn_figures') {
        if (typeof data.turnId !== 'string' || !users.has(data.turnId)) {
          previousTurn = true
          return
        }
        const usage = droidUsage(object(data.figures)?.tokenUsage)
        if (usage) recorded.set(data.turnId, usage)
      }
    },
    { contains: ['"message"', '"agent_turn_figures"'] },
  )
  const items = [...recorded.values()]
  return { items, hasUser: users.size > 0, previousTurn }
}

export class DroidMetrics {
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
    const before = await snapshot(this.root, id).catch(() => null)
    if (cancelled?.()) return
    const started = Date.now()
    this.turns.set(id, {
      before,
      started,
      baseline: before?.counters ?? null,
      span: span(started),
      tools: new Set(),
      pending: Promise.resolve(),
      sampled: false,
      hadTools: false,
    })
  }

  update(
    id: string,
    update: { sessionUpdate: string; toolCallId?: string; status?: string | null },
  ) {
    const turn = this.turns.get(id)
    if (!turn) return
    const now = Date.now()
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        if (turn.tools.size) return
        turn.span.first ??= now
        turn.span.last = now
        turn.span.thought ||= update.sessionUpdate === 'agent_thought_chunk'
        break
      case 'tool_call':
      case 'tool_call_update':
        turn.hadTools = true
        if (!update.toolCallId) return
        if (
          update.status === 'completed' ||
          update.status === 'failed' ||
          update.status === 'cancelled'
        ) {
          turn.tools.delete(update.toolCallId)
          if (!turn.tools.size) turn.span = span(now)
        } else turn.tools.add(update.toolCallId)
        break
      case 'usage_update': {
        const before = turn.before
        if (!before || !turn.baseline || turn.span.first === null) return
        const captured = turn.span
        turn.lastSpan = captured
        turn.span = span(now)
        const read = readUsage(before.file)
        turn.pending = turn.pending
          .then(async () => {
            const next = await read
            if (this.turns.get(id) !== turn || !next) return
            const call = delta(turn.baseline, next)
            turn.baseline = next
            if (call?.calls !== 1) return
            const appended = await figures(before, turn)
            if (appended?.hasUser && !appended.previousTurn && this.turns.get(id) === turn)
              this.sample(id, turn, call, captured)
          })
          .catch(() => {})
      }
    }
  }

  private sample(id: string, turn: Turn, usage: DroidUsage, timing: Span) {
    if (
      timing.first === null ||
      timing.last === null ||
      timing.last <= timing.first ||
      !usage.tokens.output
    )
      return
    this.report(id, usage.tokens, timing)
    turn.sampled = true
  }

  async finish(id: string, result: PromptResult) {
    const turn = this.turns.get(id)
    if (!turn) return
    try {
      if (result.stopReason !== 'end_turn') return
      await turn.pending
      for (const wait of [0, 50, 120]) {
        if (wait) await delay(wait)
        if (this.turns.get(id) !== turn) return
        const current = turn.before ?? (await snapshot(this.root, id))
        if (!current) continue
        const details = await figures(turn.before ?? { ...current, offset: 0 }, turn)
        if (!details?.hasUser) continue
        let items = details.items
        if (!items.length && !details.previousTurn && wait === 120) {
          const change = delta(turn.before?.counters ?? null, await readUsage(current.file))
          if (change) items = [change]
        }
        if (!items.length) continue
        if (this.turns.get(id) !== turn) return
        if (!result.tokens && !result.models.length) {
          for (const usage of items) {
            result.tokens = addTokenTotals(result.tokens, usage.tokens)
            result.models = addModels(result.models, usage.models)
          }
        }
        const only = items.length === 1 ? items[0] : null
        if (!turn.sampled && only?.calls === 1 && !turn.hadTools)
          this.sample(
            id,
            turn,
            only,
            turn.span.first === null ? (turn.lastSpan ?? turn.span) : turn.span,
          )
        return
      }
    } catch {
      // The optional local transcript may not exist, or may still be being written.
    } finally {
      if (this.turns.get(id) === turn) this.turns.delete(id)
    }
  }

  forget(id: string) {
    this.turns.delete(id)
  }
  stop() {
    this.turns.clear()
  }
}
