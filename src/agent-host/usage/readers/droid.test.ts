import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { UsageDb } from '../db'
import type { ScanContext } from '../model'
import { droidReader } from './droid'

function usage(input: number, output: number) {
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: 7,
    cacheCreationTokens: 5,
    thinkingTokens: 1,
  }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean()
})

function fixture() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'kettu-droid-'))
  const db = UsageDb.open(':memory:', () => {})
  cleanups.push(() => {
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const root = path.join(home, '.factory', 'sessions', 'encoded')
  mkdirSync(root, { recursive: true })
  const warnings: string[] = []
  let commits = 0
  const ctx: ScanContext = {
    home,
    platform: process.platform,
    env: {},
    signal: new AbortController().signal,
    cursor: (id) => db.cursor(id),
    commit(rows, cursor) {
      db.write(rows, cursor)
      commits++
    },
    plan() {},
    done() {},
    log(_, message) {
      warnings.push(message)
    },
  }
  function write(id: string, data: unknown) {
    const file = path.join(root, id)
    writeFileSync(
      file + '.jsonl',
      JSON.stringify({ type: 'session_start', id, cwd: '/workspace' }) + '\n',
    )
    writeFileSync(file + '.settings.json', JSON.stringify(data))
    return file
  }
  return {
    ctx,
    db,
    write,
    warnings,
    commits: () => commits,
    totals: () => db.totals(0, Date.UTC(2100, 0), { droid: 'log' })[0],
  }
}

describe('Droid usage', () => {
  it('counts only each session’s own tokens and keeps the cache separate across rescans', async () => {
    const f = fixture()
    const file = f.write('parent', {
      model: 'test',
      tokenUsage: usage(9, 3),
      inclusiveTokenUsage: usage(90, 30),
    })
    f.write('child', { model: 'other', tokenUsage: usage(4, 2) })
    await droidReader.scan(f.ctx)
    expect(f.totals()).toMatchObject({ input: 13, output: 5, cacheRead: 14, cacheWrite: 10 })
    await droidReader.scan(f.ctx)
    expect(f.commits()).toBe(2)
    writeFileSync(
      file + '.settings.json',
      JSON.stringify({ model: 'test', tokenUsage: usage(123, 9) }),
    )
    await droidReader.scan(f.ctx)
    expect(f.totals()).toMatchObject({ input: 127, output: 11 })
  })
  it('replaces the outstanding balance when late per-model figures arrive, even on a full rescan', async () => {
    const f = fixture()
    const byModel = { a: usage(2, 1), b: usage(8, 7) }
    const tokenUsage = { ...usage(10, 8), cacheReadTokens: 14, cacheCreationTokens: 10, byModel }
    const file = f.write('late', { model: 'test', tokenUsage })
    await droidReader.scan(f.ctx)
    const line = JSON.stringify({
      type: 'agent_turn_figures',
      turnId: 'turn',
      figures: { tokenUsage, childTokenUsage: usage(123, 456) },
    })
    appendFileSync(
      file + '.jsonl',
      JSON.stringify({ type: 'message', timestamp: '2026-12-02T03:04:05.000Z' }) + '\n' + line,
    )
    await droidReader.scan(f.ctx)
    expect(f.totals()).toMatchObject({ input: 10, output: 8 })
    appendFileSync(file + '.jsonl', '\n' + line + '\n')
    await droidReader.scan(f.ctx)
    await droidReader.scan({ ...f.ctx, cursor: () => null })
    expect(f.totals()).toMatchObject({ input: 10, output: 8, cacheRead: 14, cacheWrite: 10 })
    expect(
      f.db.totals(Date.UTC(2026, 11, 2), Date.UTC(2026, 11, 3), { droid: 'log' })[0]?.input,
    ).toBe(10)
  })
  it('skips malformed records without logging private contents and recovers after repair', async () => {
    const f = fixture()
    const file = f.write('broken', {})
    writeFileSync(file + '.settings.json', '{"secret":"sensitive"')
    await droidReader.scan(f.ctx)
    expect(f.totals()).toBeUndefined()
    expect(f.warnings.length).toBeGreaterThan(0)
    expect(f.warnings.join('')).not.toContain('sensitive')
    writeFileSync(file + '.settings.json', JSON.stringify({ model: 'X', tokenUsage: usage(3, 9) }))
    await droidReader.scan(f.ctx)
    expect(f.totals()?.input).toBe(3)
  })
  it('imports a valid turn even when the separate settings snapshot is malformed', async () => {
    const f = fixture()
    const file = f.write('partial', {})
    writeFileSync(file + '.settings.json', '{"private":"do not log"')
    appendFileSync(
      file + '.jsonl',
      [
        { type: 'message', timestamp: '2026-12-02T03:04:05Z' },
        { type: 'agent_turn_figures', turnId: 'one', figures: { tokenUsage: usage(9, 8) } },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    )
    await droidReader.scan(f.ctx)
    expect(f.totals()).toMatchObject({ input: 9, output: 8 })
    expect(f.warnings.length).toBeGreaterThan(0)
    expect(f.warnings.join('')).not.toContain('do not log')
    writeFileSync(file + '.settings.json', JSON.stringify({ tokenUsage: usage(12, 10) }))
    await droidReader.scan(f.ctx)
    expect(f.totals()).toMatchObject({ input: 12, output: 10 })
  })
  it('does not report a failed database write as a malformed log', async () => {
    const f = fixture()
    f.write('valid', { tokenUsage: usage(4, 2) })
    await expect(
      droidReader.scan({
        ...f.ctx,
        commit() {
          throw new Error('store failed')
        },
      }),
    ).rejects.toThrow('store failed')
  })
  it('resolves the sessions home independently from the configuration home', () => {
    expect(
      droidReader.locations(
        { FACTORY_SESSIONS_HOME: 'D:\\state', FACTORY_HOME_OVERRIDE: 'C:\\a' },
        'C:\\b',
        'win32',
      ),
    ).toEqual(['D:\\state\\.factory\\sessions'])
  })
})

it('keeps daily snapshot increments when late figures replace the newer balance', async () => {
  const f = fixture()
  const file = f.write('daily', { model: 'm', tokenUsage: usage(500, 100) })
  const append = (row: unknown) => appendFileSync(file + '.jsonl', JSON.stringify(row) + '\n')
  const check = async () => {
    await droidReader.scan(f.ctx)
    expect(
      [2, 3].map(
        (day) =>
          f.db.totals(Date.UTC(2026, 11, day), Date.UTC(2026, 11, day + 1), { droid: 'log' })[0]
            ?.input,
      ),
    ).toEqual([500, 10])
  }
  append({ type: 'message', timestamp: '2026-12-02T04:00:00Z' })
  await droidReader.scan(f.ctx)
  append({ type: 'message', timestamp: '2026-12-03T04:00:00Z' })
  writeFileSync(
    file + '.settings.json',
    JSON.stringify({
      model: 'm',
      tokenUsage: { ...usage(510, 105), cacheReadTokens: 14, cacheCreationTokens: 10 },
    }),
  )
  await check()
  append({
    type: 'agent_turn_figures',
    turnId: 'last',
    figures: { tokenUsage: { byModel: { m: usage(10, 5) } } },
  })
  await check()
  await check()
})

it.each([false, true])(
  'keeps the first day’s usage when a later message arrives (new detailed turn: %s)',
  async (detailed) => {
    const f = fixture()
    const file = f.write('again', { model: 'm', tokenUsage: usage(500, 100) })
    const append = (day: string) =>
      appendFileSync(
        file + '.jsonl',
        JSON.stringify({
          type: 'message',
          timestamp: day + 'T04:00:00Z',
          message: { role: 'user' },
        }) + '\n',
      )
    const inputs = (day: number) =>
      f.db.totals(Date.UTC(2026, 11, day), Date.UTC(2026, 11, day + 1), { droid: 'log' })[0]
        ?.input ?? 0
    append('2026-12-02')
    await droidReader.scan(f.ctx)
    expect(inputs(2)).toBe(500)
    append('2026-12-03')
    if (detailed) {
      appendFileSync(
        file + '.jsonl',
        JSON.stringify({
          type: 'agent_turn_figures',
          turnId: 'later',
          figures: { tokenUsage: { byModel: { m: usage(10, 5) } } },
        }) + '\n',
      )
      writeFileSync(
        file + '.settings.json',
        JSON.stringify({
          model: 'm',
          tokenUsage: { ...usage(510, 105), cacheReadTokens: 14, cacheCreationTokens: 10 },
        }),
      )
    }
    await droidReader.scan(f.ctx)
    expect(f.totals()?.input).toBe(detailed ? 510 : 500)
    expect([inputs(2), inputs(3)]).toEqual([500, detailed ? 10 : 0])
  },
)

it('reconciles a delayed turn against the day of its own user message', async () => {
  const f = fixture()
  const file = f.write('delayed', { model: 'm', tokenUsage: usage(500, 100) })
  const append = (row: unknown) => appendFileSync(file + '.jsonl', JSON.stringify(row) + '\n')
  append({
    type: 'message',
    id: 'first',
    timestamp: '2026-12-02T04:00:00Z',
    message: { role: 'user' },
  })
  await droidReader.scan(f.ctx)
  append({
    type: 'message',
    id: 'second',
    timestamp: '2026-12-03T04:00:00Z',
    message: { role: 'user' },
  })
  writeFileSync(
    file + '.settings.json',
    JSON.stringify({
      model: 'm',
      tokenUsage: { ...usage(510, 105), cacheReadTokens: 14, cacheCreationTokens: 10 },
    }),
  )
  await droidReader.scan(f.ctx)
  append({
    type: 'agent_turn_figures',
    turnId: 'first',
    figures: { tokenUsage: { byModel: { m: usage(500, 100) } } },
  })
  await droidReader.scan(f.ctx)
  expect(
    [2, 3].map(
      (day) =>
        f.db.totals(Date.UTC(2026, 11, day), Date.UTC(2026, 11, day + 1), { droid: 'log' })[0]
          ?.input,
    ),
  ).toEqual([500, 10])
})

it('does not transfer the previous day’s usage when the selected model changes', async () => {
  const f = fixture()
  const file = f.write('model', { model: 'before', tokenUsage: usage(500, 100) })
  const message = (day: number) =>
    appendFileSync(
      file + '.jsonl',
      JSON.stringify({ type: 'message', timestamp: '2026-12-0' + day + 'T04:00:00Z' }) + '\n',
    )
  message(2)
  await droidReader.scan(f.ctx)
  message(3)
  writeFileSync(
    file + '.settings.json',
    JSON.stringify({ model: 'after', tokenUsage: usage(510, 105) }),
  )
  await droidReader.scan(f.ctx)
  expect(
    [2, 3].map(
      (day) =>
        f.db.totals(Date.UTC(2026, 11, day), Date.UTC(2026, 11, day + 1), { droid: 'log' })[0]
          ?.input,
    ),
  ).toEqual([500, 10])
})
