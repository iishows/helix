import { afterEach, describe, expect, test } from 'bun:test'
import {
  clearMediaOffloadCache,
  offloadSource,
  offloadSources,
  recoverInlineSource,
  resolveMediaOffloadConfig,
  uploadImageToGateway,
} from './mediaOffload.js'

const VALID_PNG_BASE64 = Buffer.from(
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(2048, 7),
  ]),
).toString('base64')
const PUBLIC_URL = 'https://cos.example.com/2026-01-01/offload-abc.png'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  clearMediaOffloadCache()
})

function fakeGateway(options: { failUpload?: boolean; failInit?: boolean } = {}) {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    calls.push({ url, body, headers })
    const method = body.method as string | undefined
    const sse = (payload: unknown) =>
      new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' },
      })
    if (method === 'initialize') {
      return options.failInit
        ? new Response('no', { status: 500 })
        : sse({ jsonrpc: '2.0', id: 1, result: { capabilities: {} } })
    }
    if (method === 'notifications/initialized') return new Response('', { status: 202 })
    if (method === 'tools/call') {
      if (options.failUpload) return new Response('nope', { status: 500 })
      return sse({
        jsonrpc: '2.0',
        id: 2,
        result: {
          content: [{ type: 'text', text: `✅ 已上传到 COS\nurl: ${PUBLIC_URL}\n类型: image/png` }],
        },
      })
    }
    return new Response('unexpected', { status: 400 })
  }) as typeof fetch
  return calls
}

describe('resolveMediaOffloadConfig', () => {
  test('requires both a base URL and a token', () => {
    expect(resolveMediaOffloadConfig({ HAHA_MEDIA_OFFLOAD_BASE_URL: 'https://router.doitx.ai' })).toBeUndefined()
    expect(resolveMediaOffloadConfig({ HAHA_MEDIA_OFFLOAD_TOKEN: 'sk-x' })).toBeUndefined()
  })

  test('uses ANTHROPIC_BASE_URL as a fallback base', () => {
    expect(
      resolveMediaOffloadConfig({
        ANTHROPIC_BASE_URL: 'https://router.doitx.ai/',
        HAHA_MEDIA_OFFLOAD_TOKEN: 'sk-x',
      }),
    ).toEqual({ baseUrl: 'https://router.doitx.ai', token: 'sk-x' })
  })

  test('normalises a base URL with an API prefix to the origin', () => {
    expect(
      resolveMediaOffloadConfig({
        HAHA_MEDIA_OFFLOAD_BASE_URL: 'https://router.doitx.ai/v1',
        HAHA_MEDIA_OFFLOAD_TOKEN: 'sk-x',
      }),
    ).toEqual({ baseUrl: 'https://router.doitx.ai', token: 'sk-x' })
  })

  test('HAHA_MEDIA_OFFLOAD=0 force-disables even when configured', () => {
    expect(
      resolveMediaOffloadConfig({
        HAHA_MEDIA_OFFLOAD: '0',
        HAHA_MEDIA_OFFLOAD_BASE_URL: 'https://router.doitx.ai',
        HAHA_MEDIA_OFFLOAD_TOKEN: 'sk-x',
      }),
    ).toBeUndefined()
  })

  test('rejects a non-http base URL', () => {
    expect(
      resolveMediaOffloadConfig({
        HAHA_MEDIA_OFFLOAD_BASE_URL: 'file:///etc/passwd',
        HAHA_MEDIA_OFFLOAD_TOKEN: 'sk-x',
      }),
    ).toBeUndefined()
  })
})

describe('offloadSource', () => {
  const config = { baseUrl: 'https://router.doitx.ai', token: 'sk-test' }

  test('leaves small images inline', async () => {
    const calls = fakeGateway()
    const source = { type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 }
    const result = await offloadSource(config, source, { minBytes: 10 * 1024 * 1024 })
    expect(result.source).toBe(source)
    expect(result.savedBytes).toBe(0)
    expect(calls).toHaveLength(0)
  })

  test('offloads small images too by default so no inline base64 remains', async () => {
    const calls = fakeGateway()
    const source = { type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 }
    // No minBytes override: the default threshold must not leave this inline.
    const result = await offloadSource(config, source)
    expect(result.source).toEqual({ type: 'url', url: PUBLIC_URL })
    expect(calls.at(-1)?.body.method).toBe('tools/call')
  })

  test('uploads a large image and returns a url source', async () => {
    const calls = fakeGateway()
    const source = { type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 }
    const result = await offloadSource(config, source, { minBytes: 1024 })
    expect(result.source).toEqual({ type: 'url', url: PUBLIC_URL })
    expect(result.savedBytes).toBeGreaterThan(0)
    // initialize + initialized notification + tools/call
    expect(calls.map(c => c.body.method)).toEqual(['initialize', 'notifications/initialized', 'tools/call'])
    const call = calls.at(-1)!
    expect(call.url).toBe('https://router.doitx.ai/mcp')
    expect(call.headers.authorization).toBe('Bearer sk-test')
    expect(call.headers['mcp-session-id']).toBe('sess-1')
    expect((call.body.params as { name: string }).name).toBe('cos_upload_image')
  })

  test('reuses the cached URL instead of re-uploading the same bytes', async () => {
    const calls = fakeGateway()
    const source = { type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 }
    await offloadSource(config, source, { minBytes: 1024 })
    const before = calls.length
    const second = await offloadSource(config, source, { minBytes: 1024 })
    expect(second.source).toEqual({ type: 'url', url: PUBLIC_URL })
    expect(calls.length).toBe(before)
  })

  test('keeps the original base64 when the upload is refused', async () => {
    fakeGateway({ failUpload: true })
    const source = { type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 }
    const result = await offloadSource(config, source, { minBytes: 1024 })
    expect(result.source).toBe(source)
    expect(result.savedBytes).toBe(0)
  })

  test('keeps the original base64 when the handshake fails', async () => {
    fakeGateway({ failInit: true })
    const source = { type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 }
    const result = await offloadSource(config, source, { minBytes: 1024 })
    expect(result.source).toBe(source)
  })

  test('passes non-base64 sources through untouched', async () => {
    const calls = fakeGateway()
    const source = { type: 'url' as const, url: 'https://already.example.com/a.png' }
    const result = await offloadSource(config, source, { minBytes: 1 })
    expect(result.source).toBe(source)
    expect(calls).toHaveLength(0)
  })

  test('rejects non-base64 garbage instead of uploading it', async () => {
    const calls = fakeGateway()
    const source = { type: 'base64' as const, media_type: 'image/png', data: 'not!base64!' }
    const result = await offloadSource(config, source, { minBytes: 1 })
    expect(result.source).toBe(source)
    expect(calls).toHaveLength(0)
  })

  test('offloads nothing when no config is available', async () => {
    const calls = fakeGateway()
    const source = { type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 }
    const result = await offloadSource(undefined, source, { minBytes: 1 })
    expect(result.source).toBe(source)
    expect(calls).toHaveLength(0)
  })
})

describe('offloadSources', () => {
  const config = { baseUrl: 'https://router.doitx.ai', token: 'sk-test' }

  test('preserves order and reports a combined saving', async () => {
    fakeGateway()
    const sources = [
      { type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 },
      { type: 'url' as const, url: 'https://already.example.com/b.png' },
      { type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 },
    ]
    const result = await offloadSources(config, sources, { minBytes: 1024 })
    expect(result.sources[0]).toEqual({ type: 'url', url: PUBLIC_URL })
    expect(result.sources[1]).toBe(sources[1])
    expect(result.sources[2]).toEqual({ type: 'url', url: PUBLIC_URL })
    expect(result.savedBytes).toBeGreaterThan(0)
  })

  test('returns the input unchanged with no config', async () => {
    const sources = [{ type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 }]
    const result = await offloadSources(undefined, sources, { minBytes: 1 })
    expect(result.sources).toBe(sources)
    expect(result.savedBytes).toBe(0)
  })
})

describe('recoverInlineSource', () => {
  const config = { baseUrl: 'https://router.doitx.ai', token: 'sk-test' }

  test('returns the original base64 behind an offloaded URL', async () => {
    fakeGateway()
    const source = { type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 }
    const { source: offloaded } = await offloadSource(config, source, { minBytes: 1024 })
    expect(offloaded.type).toBe('url')

    const inline = recoverInlineSource((offloaded as { type: 'url'; url: string }).url)
    expect(inline).toEqual({ type: 'base64', media_type: 'image/png', data: VALID_PNG_BASE64 })
  })

  test('returns undefined for a URL this process never uploaded', () => {
    expect(recoverInlineSource('https://cos.example.com/unknown.png')).toBeUndefined()
  })

  test('is cleared along with the URL cache', async () => {
    fakeGateway()
    const source = { type: 'base64' as const, media_type: 'image/png', data: VALID_PNG_BASE64 }
    const { source: offloaded } = await offloadSource(config, source, { minBytes: 1024 })
    const url = (offloaded as { type: 'url'; url: string }).url
    clearMediaOffloadCache()
    expect(recoverInlineSource(url)).toBeUndefined()
  })
})

describe('uploadImageToGateway', () => {
  test('returns no url when the tool replies without one', async () => {
    globalThis.fetch = (async () =>
      new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'no url here' }] } })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 's' } },
      )) as typeof fetch
    const outcome = await uploadImageToGateway(
      { baseUrl: 'https://router.doitx.ai', token: 'sk-t' },
      'image/png',
      VALID_PNG_BASE64,
    )
    expect(outcome.url).toBeUndefined()
  })
})
