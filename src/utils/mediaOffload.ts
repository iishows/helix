/**
 * Offload large inline media (images, PDFs) to object storage so the session
 * transcript keeps a short public URL instead of a multi-megabyte base64 body.
 *
 * Why: a `Read` of a screenshot stores the full base64 twice (once inside
 * `message.content`, once inside `toolUseResult`). A handful of those makes a
 * session file tens of megabytes; every UI render then parses the whole file
 * and the renderer stalls for tens of seconds. URLs of a few dozen bytes keep
 * the same model visibility with none of that weight.
 *
 * The upload reuses the gateway's own `cos_upload_image` MCP tool, so the
 * client never holds a COS secret and usage is billed/audited like any other
 * MCP call. The tool is reached over the same base URL and credential the
 * provider already uses.
 *
 * Offloading is best effort and always optional: when disabled, misconfigured,
 * offline, or refused, the caller keeps the original base64 and nothing breaks.
 */

import { createHash } from 'node:crypto'
import { logForDebugging } from './debug.js'

/**
 * Offload every image, including small ones, so the transcript never carries
 * inline base64. Set to 0: the gateway round-trip is cheap and keeps sessions
 * small even when many small screenshots are read.
 */
const DEFAULT_MIN_BYTES = 0
/** A single upload the gateway will accept (its cap is 30 MiB of decoded bytes). */
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024
/** Concurrent uploads inside one batch, so a page of PDF images stays responsive. */
const MAX_CONCURRENT_UPLOADS = 4

/** The subset of an Anthropic media source this module rewrites. */
export type OffloadableSource =
  | { type: 'base64'; media_type: string; data: string }
  | { type: 'url'; url: string }
  | { type: 'file'; file_id: string }

export type MediaOffloadConfig = {
  /** Gateway base URL, e.g. `https://router.doitx.ai`. */
  baseUrl: string
  /** Bearer credential for /mcp (an sk- key or an access token). */
  token: string
}

const CACHE_MAX_ENTRIES = 512
// Restoring an offloaded URL needs its original bytes back, so unlike the URL
// cache this one holds full base64 bodies. Bound it by total bytes: a few large
// screenshots must not pin hundreds of megabytes for the life of the process.
const SOURCE_CACHE_MAX_BYTES = 64 * 1024 * 1024
// sha256(base64) -> public URL. Bounded, and never persisted: media only lives
// inside the process that produced it.
const urlCache = new Map<string, string>()
// public URL -> original base64 + media type. Lets a caller holding only the
// offloaded URL restore the inline body when the upstream cannot download it.
const sourceCache = new Map<string, { mediaType: string; data: string; bytes: number }>()
let sourceCacheBytes = 0

function cacheKey(mediaType: string, data: string): string {
  return `${mediaType}:${createHash('sha256').update(data).digest('hex')}`
}

function evictSources(): void {
  while (sourceCacheBytes > SOURCE_CACHE_MAX_BYTES && sourceCache.size > 1) {
    const oldest = sourceCache.keys().next().value
    if (oldest === undefined) break
    const entry = sourceCache.get(oldest)
    if (entry) sourceCacheBytes -= entry.bytes
    sourceCache.delete(oldest)
  }
  while (sourceCache.size > CACHE_MAX_ENTRIES) {
    const oldest = sourceCache.keys().next().value
    if (oldest === undefined) break
    const entry = sourceCache.get(oldest)
    if (entry) sourceCacheBytes -= entry.bytes
    sourceCache.delete(oldest)
  }
}

function rememberUrl(key: string, url: string, mediaType: string, data: string): void {
  urlCache.delete(key)
  urlCache.set(key, url)
  while (urlCache.size > CACHE_MAX_ENTRIES) {
    const oldest = urlCache.keys().next().value
    if (oldest === undefined) break
    urlCache.delete(oldest)
  }
  // The same bytes always map to the same URL; replace its prior entry without
  // double-counting bytes.
  const previous = sourceCache.get(url)
  if (previous) sourceCacheBytes -= previous.bytes
  sourceCache.delete(url)
  sourceCache.set(url, { mediaType, data, bytes: data.length })
  sourceCacheBytes += data.length
  evictSources()
}

/** Test seam; also lets a config reload start from a clean slate. */
export function clearMediaOffloadCache(): void {
  urlCache.clear()
  sourceCache.clear()
  sourceCacheBytes = 0
}

/**
 * The original inline image behind an offloaded URL this process uploaded, so a
 * caller can fall back to inline base64 delivery when the upstream reports it
 * could not download the URL. Undefined when this process never uploaded it
 * (e.g. a URL read back from a persisted transcript).
 */
export function recoverInlineSource(
  url: string,
): { type: 'base64'; media_type: string; data: string } | undefined {
  const entry = sourceCache.get(url)
  if (!entry) return undefined
  return { type: 'base64', media_type: entry.mediaType, data: entry.data }
}

/**
 * Resolve the gateway endpoints from the environment.
 *
 * Offloading stays off unless both values are present: an accidental half
 * configuration must not turn every image read into a failed upload attempt.
 * `HAHA_MEDIA_OFFLOAD` is an explicit switch: `0`/`false` disables it even when
 * the endpoints are set; any other truthy value requires both to be present.
 */
export function resolveMediaOffloadConfig(
  env: Record<string, string | undefined> = process.env,
): MediaOffloadConfig | undefined {
  const enabled = (env.HAHA_MEDIA_OFFLOAD ?? '').trim().toLowerCase()
  if (enabled === '0' || enabled === 'false' || enabled === 'off') return undefined
  const baseUrl = (env.HAHA_MEDIA_OFFLOAD_BASE_URL ?? env.ANTHROPIC_BASE_URL ?? '').trim()
  const token = (env.HAHA_MEDIA_OFFLOAD_TOKEN ?? '').trim()
  if (!baseUrl || !token) return undefined
  // Only the deployment's own gateway, never an arbitrary URL from config drift.
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
  // `/mcp` lives at the origin root; a base URL carrying an API prefix
  // (`.../v1`) must not become `.../v1/mcp`. Normalise to the origin.
  return { baseUrl: url.origin, token }
}

function decodeBase64(data: string): Buffer | undefined {
  if (!data || data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data)) return undefined
  const buffer = Buffer.from(data, 'base64')
  // Reject inputs that are not actually base64 (Node decodes garbage silently).
  return buffer.length > 0 && buffer.toString('base64') === data ? buffer : undefined
}

function extensionFor(mediaType: string): string {
  const subtype = mediaType.split('/')[1] ?? 'bin'
  return subtype === 'jpeg' ? 'jpg' : subtype.replace(/[^a-z0-9]/gi, '')
}

type SseMessage = { jsonrpc?: string; id?: unknown; result?: unknown; error?: unknown }

/** Extract the first JSON-RPC payload from a text/event-stream body. */
function parseSse(text: string): SseMessage | undefined {
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload) continue
    try {
      return JSON.parse(payload) as SseMessage
    } catch {
      // Keep scanning: the stream may carry non-JSON lines first.
    }
  }
  try {
    return JSON.parse(text) as SseMessage
  } catch {
    return undefined
  }
}

/**
 * One authenticated MCP request. The gateway answers with an event stream, so
 * both content types are accepted and the JSON-RPC message is pulled out.
 */
async function mcpPost(
  config: MediaOffloadConfig,
  body: Record<string, unknown>,
  sessionId: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ sessionId?: string; message?: SseMessage }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (sessionId) headers['Mcp-Session-Id'] = sessionId
  const response = await fetch(`${config.baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
    redirect: 'error',
  })
  const nextSession = response.headers.get('mcp-session-id') ?? sessionId
  const text = await response.text()
  if (!response.ok) {
    // A rejected upload degrades silently to inline base64 by design, which
    // makes a configuration problem (e.g. the server's body-size limit) look
    // like "offload just doesn't work". Leave a trail naming the status.
    logForDebugging(
      `media offload: ${body.method ?? 'request'} rejected with HTTP ${response.status}` +
        (response.status === 413 ? ' (request body too large)' : '') +
        `: ${text.slice(0, 200)}`,
    )
    return { sessionId: nextSession }
  }
  return { sessionId: nextSession, message: parseSse(text) }
}

/** Pull the public URL out of the tool's human-readable result text. */
function extractUrl(message: SseMessage | undefined): string | undefined {
  const content = (message?.result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content
  const text = content?.find(part => part.type === 'text')?.text
  if (!text) return undefined
  const match = text.match(/url:\s*(\S+)/i)
  if (!match) return undefined
  try {
    const url = new URL(match[1]!)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined
  } catch {
    return undefined
  }
}

/**
 * Upload one already-encoded image and return its public URL, or undefined on
 * any failure (the caller then keeps the original base64).
 *
 * `sessionId` is threaded through so a batch shares one MCP session instead of
 * paying the initialize handshake per image.
 */
export async function uploadImageToGateway(
  config: MediaOffloadConfig,
  mediaType: string,
  data: string,
  options: { signal?: AbortSignal; sessionId?: string } = {},
): Promise<{ url?: string; sessionId?: string }> {
  const buffer = decodeBase64(data)
  if (!buffer || buffer.length > MAX_UPLOAD_BYTES) return { sessionId: options.sessionId }

  const filename = `offload-${Date.now()}-${createHash('sha256').update(buffer).digest('hex').slice(0, 12)}.${extensionFor(mediaType)}`

  let sessionId = options.sessionId
  try {
    if (!sessionId) {
      const init = await mcpPost(
        config,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'haha-media-offload', version: '1' },
          },
        },
        undefined,
        options.signal,
      )
      sessionId = init.sessionId
      if (!sessionId) return {}
      // The server expects this notification before it will answer tool calls.
      await mcpPost(
        config,
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        sessionId,
        options.signal,
      )
    }

    const call = await mcpPost(
      config,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'cos_upload_image',
          arguments: {
            image_base64: data,
            filename,
            content_type: mediaType,
          },
        },
      },
      sessionId,
      options.signal,
    )
    // The session may be closed by the server after a call; report it back so
    // the next batch item re-handshakes rather than retrying into a dead one.
    const url = extractUrl(call.message)
    if (url) logForDebugging(`media offload: uploaded ${mediaType} (${buffer.length} bytes) -> ${url}`)
    return { url, sessionId: url ? sessionId : undefined }
  } catch (error) {
    options.signal?.throwIfAborted()
    logForDebugging(`media offload: upload failed: ${error instanceof Error ? error.message : String(error)}`)
    return {}
  }
}

/**
 * Rewrite one media source in place when it is a large inline base64 body.
 *
 * Returns the replacement source (or the original), plus the byte saving so a
 * caller can log how much was avoided. Non-base64 sources and small bodies are
 * returned untouched with a zero saving.
 */
export async function offloadSource(
  config: MediaOffloadConfig | undefined,
  source: OffloadableSource,
  options: { signal?: AbortSignal; sessionId?: string; minBytes?: number } = {},
): Promise<{ source: OffloadableSource; savedBytes: number; sessionId?: string }> {
  if (!config || source.type !== 'base64') return { source, savedBytes: 0, sessionId: options.sessionId }
  const data = source.data
  // base64 grows ~4/3 over raw size; compare against the raw threshold directly.
  if (data.length <= Math.ceil((options.minBytes ?? DEFAULT_MIN_BYTES) * 4) / 3) {
    return { source, savedBytes: 0, sessionId: options.sessionId }
  }

  const key = cacheKey(source.media_type, data)
  const cached = urlCache.get(key)
  if (cached) {
    return {
      source: { type: 'url', url: cached },
      savedBytes: Math.max(0, data.length - cached.length),
      sessionId: options.sessionId,
    }
  }

  const { url, sessionId } = await uploadImageToGateway(config, source.media_type, data, options)
  if (!url) return { source, savedBytes: 0, sessionId }
  rememberUrl(key, url, source.media_type, data)
  return {
    source: { type: 'url', url },
    savedBytes: Math.max(0, data.length - url.length),
    sessionId,
  }
}

/**
 * Offload a batch of image sources, preserving order and sharing one MCP
 * session. Failures leave the corresponding item untouched.
 */
export async function offloadSources(
  config: MediaOffloadConfig | undefined,
  sources: OffloadableSource[],
  options: { signal?: AbortSignal; minBytes?: number } = {},
): Promise<{ sources: OffloadableSource[]; savedBytes: number }> {
  if (!config || sources.length === 0) return { sources, savedBytes: 0 }

  const result: OffloadableSource[] = [...sources]
  let savedBytes = 0
  let sessionId: string | undefined
  let cursor = 0

  const worker = async () => {
    while (cursor < sources.length) {
      const index = cursor++
      const source = sources[index]!
      const outcome = await offloadSource(config, source, {
        signal: options.signal,
        sessionId,
        ...(options.minBytes !== undefined ? { minBytes: options.minBytes } : {}),
      })
      // A shared session is only useful while it is alive; a failed upload
      // reports `undefined`, so the next worker item re-handshakes.
      if (outcome.sessionId) sessionId = outcome.sessionId
      if (outcome.source !== source) {
        result[index] = outcome.source
        savedBytes += outcome.savedBytes
      }
    }
  }

  const workers = Math.min(MAX_CONCURRENT_UPLOADS, sources.length)
  await Promise.all(Array.from({ length: workers }, worker))
  return { sources: result, savedBytes }
}
