// Shared by the background importer and live ACP turns. Only a session's own tokenUsage
// counts. Its inclusive totals also include the separate logs written by subagents.
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { TokenTotals } from '@shared/thread'
import type { ModelTokens } from '../../connection'
import { getEnv, type Env } from '../../find-command'

export function droidSessions(env: Env, home: string, platform: Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  const root =
    getEnv(env, 'FACTORY_SESSIONS_HOME', platform)?.trim() ||
    getEnv(env, 'FACTORY_HOME_OVERRIDE', platform)?.trim() ||
    home
  return p.resolve(home, root, '.factory', 'sessions')
}

export function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function tokensOf(data: Record<string, unknown>): TokenTotals | null {
  const input = count(data.inputTokens)
  const output = count(data.outputTokens)
  if (input === null || output === null) return null
  const cacheRead = count(data.cacheReadTokens)
  const cacheWrite = count(data.cacheCreationTokens)
  // Output already includes thinking. Input excludes both cache reads and cache writes.
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    thought: count(data.thinkingTokens),
    total: input + output + (cacheRead ?? 0) + (cacheWrite ?? 0),
  }
}

export interface DroidUsage {
  tokens: TokenTotals
  models: ModelTokens[]
  calls: number | null
}

export function droidUsage(value: unknown, fallback = ''): DroidUsage | null {
  const usage = object(value)
  if (!usage) return null
  const tokens = tokensOf(usage)
  const models: ModelTokens[] = []
  let calls: number | null = 0
  for (const [model, raw] of Object.entries(object(usage.byModel) ?? {})) {
    const data = object(raw)
    const part = data && tokensOf(data)
    if (!part || !model.trim()) return null
    const n = count(data?.modelCalls)
    calls = n === null || calls === null ? null : calls + n
    models.push({ model, tokens: part })
  }
  if (!models.length)
    return tokens
      ? { tokens, models: [{ model: fallback, tokens }], calls: count(usage.modelCalls) }
      : null
  const sum = (key: keyof TokenTotals) => models.reduce((n, m) => n + (m.tokens[key] ?? 0), 0)
  const known = (key: keyof TokenTotals) =>
    models.every((m) => m.tokens[key] !== null) ? sum(key) : null
  const combined: TokenTotals = {
    input: sum('input'),
    output: sum('output'),
    total: sum('total'),
    cacheRead: known('cacheRead'),
    cacheWrite: known('cacheWrite'),
    thought: known('thought'),
  }
  if (
    tokens &&
    (['input', 'output', 'cacheRead', 'cacheWrite'] as const).some(
      (k) => tokens[k] !== null && tokens[k] !== combined[k],
    )
  ) {
    // A partial model breakdown must never inflate the session total.
    return { tokens, models: [{ model: fallback, tokens }], calls: null }
  }
  return { tokens: tokens ?? combined, models, calls }
}

// Droid also writes tool results, hooks and hidden instructions with the user role.
export function isDroidPrompt(value: unknown): boolean {
  const message = object(value)
  if (message?.role !== 'user' || message.hookEventName) return false
  // A model-only instruction can carry the same interactionMode as the real prompt.
  if (
    message.visibility === 'llm_only' ||
    message.visibility === 'user_only' ||
    message.visibility === 'hidden'
  )
    return false
  const content = message.content
  return !Array.isArray(content) || content.some((part) => object(part)?.type !== 'tool_result')
}
