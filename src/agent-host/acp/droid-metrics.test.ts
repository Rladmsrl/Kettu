import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { PromptResult } from '../connection'
import { DroidMetrics } from './droid-metrics'

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function counters(inputTokens: number, outputTokens: number, modelCalls: number) {
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: 2,
    cacheCreationTokens: 1,
    thinkingTokens: 1,
    modelCalls,
  }
}

function fixture() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'droid-acp-'))
  dirs.push(home)
  const root = path.join(home, '.factory', 'sessions', 'encoded')
  mkdirSync(root, { recursive: true })
  const log = (data: unknown) =>
    appendFileSync(path.join(root, 's.jsonl'), JSON.stringify(data) + '\n')
  const snapshot = (input: number, output: number, calls: number) =>
    writeFileSync(
      path.join(root, 's.settings.json'),
      JSON.stringify({ tokenUsage: { byModel: { m: counters(input, output, calls) } } }),
    )
  log({ type: 'session_start', id: 's' })
  snapshot(100, 50, 3)
  const user = () => log({ type: 'message', id: 'new', message: { role: 'user' } })
  const figures = (turnId = 'new', calls = 1) =>
    log({
      type: 'agent_turn_figures',
      turnId,
      figures: {
        tokenUsage: { byModel: { m: counters(4, 8, calls) } },
        childTokenUsage: counters(200, 100, 2),
      },
    })
  const report = vi.fn()
  const metrics = new DroidMetrics({ home }, report)
  const result: PromptResult = { stopReason: 'end_turn', tokens: null, models: [] }
  return { user, figures, report, result, metrics, snapshot }
}

it('uses only this prompt’s figures, preferring native usage when it exists', async () => {
  const f = fixture()
  f.figures('old')
  await f.metrics.prepare('s')
  f.user()
  f.figures('old')
  f.figures()
  f.figures()
  await f.metrics.finish('s', f.result)
  expect(f.result.tokens).toMatchObject({ input: 4, output: 8, total: 15 })
  expect(f.result.models.map((m) => m.model)).toEqual(['m'])
  expect(f.report).not.toHaveBeenCalled()
  await f.metrics.prepare('s')
  f.user()
  f.figures()
  await f.metrics.finish('s', f.result)
  expect(f.result.tokens?.total).toBe(15)
})

it('matches an increase of one call to streamed output and excludes tool wait', async () => {
  const f = fixture()
  let now = 100
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  await f.metrics.prepare('s')
  f.user()
  f.metrics.update('s', { sessionUpdate: 'tool_call', toolCallId: 't' })
  now = 3000
  f.metrics.update('s', { sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed' })
  now = 3050
  f.metrics.update('s', { sessionUpdate: 'agent_message_chunk' })
  now = 3250
  f.metrics.update('s', { sessionUpdate: 'agent_message_chunk' })
  f.snapshot(104, 58, 4)
  f.metrics.update('s', { sessionUpdate: 'usage_update' })
  f.figures()
  now = 9000
  await f.metrics.finish('s', f.result)
  expect(f.report).toHaveBeenCalledExactlyOnceWith(
    's',
    expect.objectContaining({ output: 8 }),
    expect.objectContaining({ sent: 3000, first: 3050, last: 3250 }),
  )
})

it('does not turn multiple calls, a cancelled turn or an earlier reply into a speed sample', async () => {
  const f = fixture()
  await f.metrics.prepare('s')
  f.user()
  f.metrics.update('s', { sessionUpdate: 'agent_message_chunk' })
  f.figures('new', 2)
  await f.metrics.finish('s', f.result)
  expect(f.result.tokens?.output).toBe(8)
  const cancelled: PromptResult = { tokens: null, models: [], stopReason: 'cancelled' }
  await f.metrics.prepare('s')
  f.user()
  f.figures()
  await f.metrics.finish('s', cancelled)
  expect(cancelled.tokens).toBeNull()
  expect(f.report).not.toHaveBeenCalled()
})

it('uses a verified delta only after a new user record and never the whole snapshot', async () => {
  const f = fixture()
  await f.metrics.prepare('s')
  f.user()
  f.snapshot(107, 55, 5)
  await f.metrics.finish('s', f.result)
  expect(f.result.tokens).toMatchObject({ input: 7, output: 5, total: 12 })
  expect(f.report).not.toHaveBeenCalled()
})

it('ignores a delayed counter increase from the preceding turn', async () => {
  const f = fixture()
  await f.metrics.prepare('s')
  f.figures('previous')
  f.user()
  f.snapshot(104, 58, 4)
  await f.metrics.finish('s', f.result)
  expect(f.result.tokens).toBeNull()
  expect(f.report).not.toHaveBeenCalled()
})
