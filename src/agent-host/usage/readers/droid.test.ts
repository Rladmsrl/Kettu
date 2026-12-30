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
