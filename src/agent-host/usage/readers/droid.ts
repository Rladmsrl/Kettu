// A JSONL transcript and a settings snapshot per session. The snapshot may lead the
// transcript by one or more calls. Keep only its remainder beside the completed turns.
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AgentId } from '@shared/thread'
import { beyond } from '../gaps'
import { eachLine, openLog, resumeOffset, tailHash, unchanged } from '../lines'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ModelTotal,
  type ScanContext,
  type UsageRow,
} from '../model'
import { droidSessions, droidUsage, isDroidPrompt, object, type DroidUsage } from './droid-data'

type Balance = ModelTotal & { at: number }

interface State {
  sessionId: string
  project: string | null
  at: number
  seen: string[]
  covered: ModelTotal[]
  settings: string
  snapshot?: ModelTotal[]
  balances?: Balance[]
  aggregate?: boolean
  pending?: [string, number][]
}

function parts(usage: DroidUsage): ModelTotal[] {
  return usage.models.map(({ model, tokens }) => ({
    model: normalizeModel(model),
    input: tokens.input,
    output: tokens.output,
    cacheRead: tokens.cacheRead ?? 0,
    cacheWrite: tokens.cacheWrite ?? 0,
    cacheWrite1h: 0,
  }))
}

const counters = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h'] as const

/** A later message is no evidence that an earlier counter was spent again. Keep the
 * dates of previously observed increments, giving detailed turns precedence. */
function reconcile(state: State, at: number, turns: UsageRow[] = []): Balance[] {
  const remaining = beyond(state.snapshot ?? [], state.covered)
  // Match late figures against the balance on their own day before clipping other days.
  // Older settings only name the currently selected model. Its total spans every model
  // used in the session, including previously dated balances under a different name.
  const aggregate = state.aggregate ? state.snapshot?.[0]?.model : undefined
  const dateKey = (part: Balance) =>
    new Date(part.at).toDateString() + ':' + (aggregate ?? part.model)
  const prior = beyond(
    (state.balances ?? []).map((b) => ({ ...b, model: aggregate ?? b.model })),
    [],
  )
  const detailed = new Map<string, ModelTotal>()
  for (const row of turns) {
    const key = dateKey(row)
    const sum = detailed.get(key)
    if (!sum) detailed.set(key, { ...row })
    else for (const field of counters) sum[field] += row[field]
  }
  const balances: Balance[] = []
  for (const old of state.balances ?? []) {
    const model = aggregate ?? old.model
    const left = remaining.get(model)
    if (!left) continue
    const previous = prior.get(model)!
    const keep = { ...old }
    const exact = detailed.get(dateKey(old))
    for (const key of counters) {
      const reduction = Math.max(0, previous[key] - left[key])
      const matched = Math.min(keep[key], exact?.[key] ?? 0, reduction)
      previous[key] -= old[key]
      if (exact) exact[key] -= matched
      keep[key] = Math.min(keep[key] - matched, left[key])
      left[key] -= keep[key]
    }
    if (counters.some((key) => keep[key])) balances.push(keep)
  }
  for (const [model, part] of remaining) {
    if (!counters.some((key) => part[key])) continue
    const same = balances.find((b) => b.model === model && b.at === at)
    if (same) {
      for (const key of counters) same[key] += part[key]
    } else balances.push({ model, at, ...part })
  }
  return balances
}

function prior(cursor: FileCursor | null): State | null {
  if (!cursor?.state) return null
  try {
    const state = JSON.parse(cursor.state) as State
    if (
      typeof state.sessionId === 'string' &&
      Array.isArray(state.seen) &&
      Array.isArray(state.covered)
    )
      return state
  } catch {
    // An invalid cursor is safe to rebuild from the original files.
  }
  return null
}

async function readPair(
  ctx: ScanContext,
  agentId: AgentId,
  file: string,
): Promise<{ rows: UsageRow[]; cursor: FileCursor } | undefined> {
  const settings = file.slice(0, -6) + '.settings.json'
  const info = await lstat(settings, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  const stamp = info ? info.size + ':' + info.mtimeNs : ''
  const id = agentId + ':' + file
  const cursor = ctx.cursor(id)
  const old = prior(cursor)
  const log = await openLog(file)
  if (old && unchanged(cursor, log.size, log.mtimeNs) && old.settings === stamp) return
  const start = old ? await resumeOffset(log.source, cursor) : 0
  const sessionId = path.basename(file, '.jsonl')
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return
  const state: State =
    start && old ? old : { sessionId, project: null, at: 0, seen: [], covered: [], settings: '' }
  // Upgrade an existing cursor before the next message changes its timestamp.
  if (!state.balances && state.snapshot && state.at) state.balances = reconcile(state, state.at)
  const seen = new Set(state.seen)
  const pending = new Map(state.pending)
  const covered = new Map(state.covered.map((part) => [part.model, part]))
  const prefix = 'droid:' + sessionId + ':'
  const rows: UsageRow[] = []
  let valid = start > 0
  const offset = await eachLine(
    log.source,
    start,
    (line) => {
      let entry
      try {
        entry = object(JSON.parse(line))
      } catch {
        ctx.log('warn', 'Skipping malformed Droid log record')
        return
      }
      if (!entry) return
      if (entry.type === 'session_start') {
        valid = entry.id === sessionId
        state.project = typeof entry.cwd === 'string' ? entry.cwd : null
      } else if (entry.type === 'message' && typeof entry.timestamp === 'string') {
        const time = Date.parse(entry.timestamp)
        if (Number.isFinite(time)) {
          state.at = time
          if (typeof entry.id === 'string' && !seen.has(entry.id) && isDroidPrompt(entry.message))
            pending.set(entry.id, time)
        }
      } else if (valid && entry.type === 'agent_turn_figures') {
        const turn = entry.turnId
        const usage = droidUsage(object(entry.figures)?.tokenUsage)
        if (typeof turn !== 'string' || !turn || !usage || !state.at) {
          ctx.log('warn', 'Skipping Droid turn with missing identity, timestamp or counters')
          return
        }
        if (seen.has(turn)) return
        seen.add(turn)
        const at = pending.get(turn) ?? state.at
        pending.delete(turn)
        const group = parts(usage)
        for (const [model, part] of beyond(group, [])) {
          const prev = covered.get(model)
          covered.set(model, {
            model,
            cacheWrite1h: 0,
            input: part.input + (prev?.input ?? 0),
            output: part.output + (prev?.output ?? 0),
            cacheRead: part.cacheRead + (prev?.cacheRead ?? 0),
            cacheWrite: part.cacheWrite + (prev?.cacheWrite ?? 0),
          })
          rows.push({
            ...part,
            key: prefix + 'turn:' + encodeURIComponent(turn) + ':' + model,
            model,
            source: 'log',
            sessionId,
            project: state.project,
            agentId,
            at,
            reasoning: null,
            turn: 0,
          })
        }
      }
    },
    { signal: ctx.signal, contains: ['"session_start"', '"timestamp"', '"agent_turn_figures"'] },
  )
  if (!valid) {
    ctx.log('warn', 'Skipping Droid transcript without a matching session header')
    return
  }
  state.seen = [...seen]
  state.pending = [...pending]
  state.covered = [...covered.values()]
  state.settings = stamp
  if (info) {
    try {
      if (!info.isFile() || info.size > 4n * 1024n * 1024n) throw new Error('Invalid file')
      const data = object(JSON.parse(await readFile(settings, 'utf8')))
      const usage = droidUsage(data?.tokenUsage, typeof data?.model === 'string' ? data.model : '')
      if (!data || (!usage && data.tokenUsage != null)) throw new Error('Invalid counters')
      state.snapshot = usage ? parts(usage) : []
      state.aggregate = !Object.keys(object(object(data.tokenUsage)?.byModel) ?? {}).length
    } catch {
      // A concurrent rewrite must not hide valid turns or discard an earlier balance.
      state.settings = 'retry'
      ctx.log('warn', 'Could not read the Droid usage snapshot. Retrying on the next scan.')
    }
    state.balances = reconcile(state, state.at || Number(info.mtimeNs / 1000000n), rows)
    for (const part of state.balances) {
      rows.push({
        ...part,
        key: prefix + 'balance:' + part.at + ':' + part.model,
        source: 'log',
        agentId,
        sessionId,
        project: state.project,
        reasoning: null,
        turn: 0,
      })
    }
  }
  const tail = await tailHash(log.source, offset)
  ctx.signal.throwIfAborted()
  return {
    rows,
    cursor: {
      id,
      agentId,
      offset,
      tail,
      size: log.size,
      mtimeNs: log.mtimeNs,
      state: JSON.stringify(state),
      replaceLogPrefix: start ? prefix + 'balance:' : prefix,
    },
  }
}

async function files(
  ctx: ScanContext,
  folder: string,
  depth: number,
  found: Set<string>,
): Promise<boolean> {
  let entries
  try {
    entries = await readdir(folder, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      ctx.log('warn', 'Unable to list Droid session folder')
    return false
  }
  for (const entry of entries) {
    ctx.signal.throwIfAborted()
    const child = path.join(folder, entry.name)
    if (entry.isDirectory() && depth > 0) await files(ctx, child, depth - 1, found)
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) found.add(child)
  }
  return true
}

function createReader(agentId: AgentId): LogReader {
  return {
    agentId,
    forAgent: createReader,
    locations(env, home, platform = process.platform, extra = [], excluded = []) {
      const p = platform === 'win32' ? path.win32 : path.posix
      const key = (root: string) =>
        platform === 'win32' || platform === 'darwin' ? root.toLowerCase() : root
      const skip = new Set(excluded.map((root) => key(p.resolve(home, root))))
      const roots = [
        droidSessions(env, home, platform),
        ...extra.filter((s) => s.trim()).map((root) => p.resolve(home, root.trim())),
      ]
      return [...new Set(roots)].filter((root) => !skip.has(key(root)))
    },
    async scan(ctx) {
      const found = new Set<string>()
      let present = false
      for (const root of this.locations(
        ctx.env,
        ctx.home,
        ctx.platform,
        ctx.extraPaths,
        ctx.excludePaths,
      )) {
        if (await files(ctx, root, 1, found)) present = true
      }
      ctx.plan(found.size, 0)
      for (const file of found) {
        ctx.signal.throwIfAborted()
        let pair
        try {
          pair = await readPair(ctx, agentId, file)
        } catch {
          ctx.signal.throwIfAborted()
          ctx.log('warn', 'Skipped unreadable Droid session data; will retry on the next scan')
        }
        if (pair) ctx.commit(pair.rows, pair.cursor)
        ctx.done(0)
      }
      return present
    },
  }
}

export const droidReader = createReader('droid')
