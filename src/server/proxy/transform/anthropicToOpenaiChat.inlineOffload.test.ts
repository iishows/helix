import { afterEach, describe, expect, test } from 'bun:test'
import { clearMediaOffloadCache } from '../../../utils/mediaOffload.js'
import { anthropicToOpenaiChat } from './anthropicToOpenaiChat.js'

const OFFLOADED_URL = 'https://cos.example.com/2026-01-01/offload-abc.png'
const originalFetch = globalThis.fetch

afterEach(() => {
  clearMediaOffloadCache()
  globalThis.fetch = originalFetch
})

function bodyWithUrlImage() {
  return {
    model: 'doitx-3.0-pro',
    max_tokens: 256,
    messages: [
      {
        role: 'user' as const,
        content: [
          { type: 'text' as const, text: 'see image' },
          {
            type: 'image' as const,
            source: { type: 'url' as const, url: OFFLOADED_URL },
          },
        ],
      },
    ],
  }
}

function firstImageUrl(request: ReturnType<typeof anthropicToOpenaiChat>): string {
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type === 'image_url') return part.image_url.url
    }
  }
  throw new Error('no image_url part')
}

describe('anthropicToOpenaiChat offloaded image inline fallback', () => {
  test('sends the offloaded URL as-is by default', () => {
    const result = anthropicToOpenaiChat(bodyWithUrlImage())
    expect(firstImageUrl(result)).toBe(OFFLOADED_URL)
  })

  test('substitutes inline base64 when inlineOffloadedImages is set and the bytes are recoverable', async () => {
    // Populate the recovery cache by offloading an image in this process.
    const { offloadSource } = await import('../../../utils/mediaOffload.js')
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

    const result = anthropicToOpenaiChat(bodyWithUrlImage(), { inlineOffloadedImages: true })
    expect(firstImageUrl(result)).toBe(`data:image/png;base64,${data}`)
  })

  test('keeps the URL when the bytes cannot be recovered in this process', () => {
    const result = anthropicToOpenaiChat(bodyWithUrlImage(), { inlineOffloadedImages: true })
    expect(firstImageUrl(result)).toBe(OFFLOADED_URL)
  })
})
