import { afterEach, describe, expect, test } from 'bun:test'
import { clearMediaOffloadCache, offloadSource } from '../../utils/mediaOffload.js'
import type { AssistantMessage, UserMessage } from '../../types/message.js'
import { createUserMessage } from '../../utils/messages.js'
import { restoreOffloadedImageSources } from './claude.js'

const OFFLOADED_URL = 'https://cos.example.com/2026-01-01/offload-abc.png'
const originalFetch = globalThis.fetch

afterEach(() => {
  clearMediaOffloadCache()
  globalThis.fetch = originalFetch
})

/** Populate the CLI-side recovery cache by "offloading" a tiny PNG. */
async function seedOffload(): Promise<string> {
  const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
  globalThis.fetch = (async () =>
    new Response(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        result: { content: [{ type: 'text', text: `url: ${OFFLOADED_URL}` }] },
      })}\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 's' } },
    )) as typeof fetch
  await offloadSource(
    { baseUrl: 'https://router.doitx.ai', token: 'sk-t' },
    { type: 'base64', media_type: 'image/png', data },
    { minBytes: 1 },
  )
  return data
}

function userWithUrlImage(target: 'top' | 'tool_result') {
  if (target === 'top') {
    return createUserMessage({
      content: [
        { type: 'text', text: 'see' },
        { type: 'image', source: { type: 'url', url: OFFLOADED_URL } },
      ],
    }) as UserMessage
  }
  return createUserMessage({
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'r1',
        content: [{ type: 'image', source: { type: 'url', url: OFFLOADED_URL } }],
      },
    ],
  }) as UserMessage
}

function imageSourceOf(
  messages: (UserMessage | AssistantMessage)[],
  target: 'top' | 'tool_result',
): { type: string; data?: string } {
  const content = messages[0]!.message.content
  if (!Array.isArray(content)) throw new Error('not array')
  if (target === 'top') {
    const block = content.find(b => b.type === 'image') as { source: { type: string; data?: string } }
    return block.source
  }
  const toolResult = content.find(b => b.type === 'tool_result') as { content: Array<{ type: string; source: { type: string; data?: string } }> }
  return toolResult.content.find(c => c.type === 'image')!.source
}

describe('restoreOffloadedImageSources', () => {
  test('replaces a top-level offloaded URL with inline base64', async () => {
    const data = await seedOffload()
    const restored = restoreOffloadedImageSources([userWithUrlImage('top')])
    const source = imageSourceOf(restored, 'top')
    expect(source.type).toBe('base64')
    expect(source.data).toBe(data)
  })

  test('replaces an offloaded URL nested in a tool_result', async () => {
    const data = await seedOffload()
    const restored = restoreOffloadedImageSources([userWithUrlImage('tool_result')])
    const source = imageSourceOf(restored, 'tool_result')
    expect(source.type).toBe('base64')
    expect(source.data).toBe(data)
  })

  test('leaves a URL this process never uploaded untouched', () => {
    const input = [userWithUrlImage('top')]
    const restored = restoreOffloadedImageSources(input)
    expect(restored).toBe(input)
    expect(imageSourceOf(restored, 'top').type).toBe('url')
  })

  test('passes through messages without media unchanged', () => {
    const input = [createUserMessage({ content: 'hello' }) as UserMessage]
    expect(restoreOffloadedImageSources(input)).toBe(input)
  })
})
