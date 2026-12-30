import { agent, methods } from '@agentclientprotocol/sdk/unstable'
import { expect, it, vi } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import { AcpConnection, inProcessTransport } from './connection'
import { DroidModels } from './droid-models'

function options(): ConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'a',
      choices: [
        { value: 'a', name: 'A', description: 'Fast' },
        { value: 'b', name: 'B', description: '1x Factory token rate' },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning',
      category: 'thought_level',
      type: 'select',
      value: 'max',
      choices: ['low', 'high', 'max'].map((value) => ({ value, name: value })),
    },
  ]
}

it('annotates only offered models and keeps the selected effort valid', async () => {
  const models = new DroidModels()
  await models.initialize({ factory: { modelsList: true } }, async () => ({
    models: [
      {
        id: 'a',
        tokenMultiplier: 0.5,
        noImageSupport: true,
        supportedReasoningEfforts: ['low', 'high'],
        defaultReasoningEffort: 'high',
      },
      { id: 'b', tokenMultiplier: 1 },
      { id: 'catalog-only', tokenMultiplier: 2 },
    ],
  }))
  const [model, effort] = models.decorate(options())
  expect(model?.choices).toEqual([
    { value: 'a', name: 'A', description: 'Fast · 0.5x Factory token rate', noImageSupport: true },
    { value: 'b', name: 'B', description: '1x Factory token rate' },
  ])
  expect(effort?.choices?.map((c) => c.value)).toEqual(['low', 'high'])
  expect(effort?.value).toBe('high')
})

it('keeps native options on absent or rejected catalog support', async () => {
  const models = new DroidModels()
  const list = vi.fn(async () => {
    throw new Error('signed out')
  })
  await models.initialize({}, list)
  expect(list).not.toHaveBeenCalled()
  expect(models.promptWhileRunning).toBe(false)
  await models.initialize({ factory: { modelsList: true } }, list)
  expect(list).toHaveBeenCalledOnce()
  expect(models.decorate(options())).toEqual(options())
})

it('sends follow-ups to the same running ACP prompt only when Droid opts in', async () => {
  const first = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let calls = 0
  const app = agent({ name: 'droid' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { _meta: { factory: { promptWhileRunning: true } } },
    }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: 's' }))
    .onRequest(methods.agent.session.prompt, async () => {
      if (++calls === 1) {
        first.resolve()
        await release.promise
      }
      return { stopReason: 'end_turn' }
    })
  const connection = AcpConnection.connect(inProcessTransport(app), {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
    agentId: 'droid',
    home: '/nonexistent-kettu-home',
  })
  const more = [{ type: 'text', text: 'also do this' }] as const
  try {
    const init = await connection.initialize('1.0.0')
    expect(init.capabilities.steering).toBe(true)
    const { sessionId } = await connection.newSession('/repo', { mcpServers: [] })
    expect(await connection.steer(sessionId, more)).toBe('promptRequired')
    const answer = connection.prompt(sessionId, [{ type: 'text', text: 'start' }])
    await first.promise
    expect(await connection.steer(sessionId, more)).toBe('injected')
    release.resolve()
    expect((await answer).stopReason).toBe('end_turn')
    expect(calls).toBe(2)
    expect(await connection.steer(sessionId, more)).toBe('promptRequired')
  } finally {
    release.resolve()
    connection.close()
  }
})

it('does not offer incompatible reasoning levels when ACP and the catalog have no common effort', async () => {
  const models = new DroidModels()
  await models.initialize({ factory: { modelsList: true } }, async () => ({
    models: [{ id: 'a', supportedReasoningEfforts: ['medium'] }],
  }))
  const effort = models.decorate(options()).find((o) => o.category === 'thought_level')
  expect(effort?.choices?.map((c) => c.value) ?? []).toEqual([])
})

it('distinguishes missing reasoning metadata from a model with no reasoning levels', async () => {
  const models = new DroidModels()
  await models.initialize({ factory: { modelsList: true } }, async () => ({
    models: [{ id: 'a' }, { id: 'b', supportedReasoningEfforts: [] }],
  }))
  expect(models.decorate(options())).toEqual(options())
  const switched = options()
  switched[0]!.value = 'b'
  models.decorate(switched)
  expect(switched.some((o) => o.category === 'thought_level')).toBe(false)
})
