import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { Attachments } from '../attachments'
import type { PromptBlock } from '../connection'
import { SessionManager } from '../sessions'

it.each([
  { kind: 'image', data: 'AQI=', mimeType: 'image/png' },
  { kind: 'image', blob: 'blob', mimeType: 'image/png' },
  {
    kind: 'attachment',
    attachment: {
      type: 'image',
      sent: 'image',
      name: 'photo.png',
      mimeType: 'image/png',
      blob: 'blob',
    },
  },
])('respects the current Droid model on replay of a stored $kind', async (ref) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'droid-image-'))
  onTestFinished(() => rm(userDataPath, { recursive: true, force: true }))
  const attachments = new Attachments({ userDataPath, log: () => {} })
  await attachments.load()
  const manager = Object.assign(Object.create(SessionManager.prototype), {
    deps: {
      attachments,
      agents: { status: () => ({ capabilities: { prompt: { image: true } } }) },
    },
    storedBlob: async () => ({ mime: 'image/png', data: Buffer.from([1, 2]) }),
  })
  const model = {
    category: 'model',
    value: 'vision',
    choices: [{ value: 'vision' }, { value: 'text', noImageSupport: true }],
  }
  const live = { id: 's', record: { agentId: 'droid' }, thread: { session: { config: [model] } } }
  const replay = async (): Promise<PromptBlock[]> =>
    (await manager.resolveAttachments(live, [{ type: 'ref', ref }])).wire
  expect(await replay()).toMatchObject([{ type: 'image', data: 'AQI=' }])
  model.value = 'text'
  const blocks = await replay()
  expect(blocks).toMatchObject([{ type: 'resource_link', mimeType: 'image/png' }])
  const [link] = blocks
  if (link?.type !== 'resource_link') throw new Error('Missing replay link')
  expect(await readFile(new URL(link.uri))).toEqual(Buffer.from([1, 2]))
})
