import { describe, expect, test } from 'bun:test'
import type { SavedProvider } from '../types/provider.js'
import {
  buildProviderManagedEnv,
  isMediaOffloadGateway,
  MEDIA_OFFLOAD_BASE_URL_ENV_KEY,
  MEDIA_OFFLOAD_ENABLED_ENV_KEY,
  MEDIA_OFFLOAD_TOKEN_ENV_KEY,
} from './providerRuntimeEnv.js'

const SK_KEY = 'sk-' + 'a'.repeat(45)

function provider(overrides: Record<string, unknown> = {}): SavedProvider {
  return {
    id: 'p1',
    presetId: 'custom',
    name: 'gateway',
    apiKey: SK_KEY,
    authStrategy: 'api_token',
    baseUrl: 'https://router.doitx.ai',
    apiFormat: 'openai_chat',
    runtimeKind: 'anthropic_compatible',
    models: { main: 'doitx-3.0-pro', haiku: 'f', sonnet: 's', opus: 'o', fable: 'f' },
    ...overrides,
  } as unknown as SavedProvider
}

describe('isMediaOffloadGateway', () => {
  test('accepts only the official origin', () => {
    expect(isMediaOffloadGateway('https://router.doitx.ai')).toBe(true)
    expect(isMediaOffloadGateway('https://router.doitx.ai/v1')).toBe(true)
    expect(isMediaOffloadGateway('https://router.doitx.ai.evil.example')).toBe(false)
    expect(isMediaOffloadGateway('http://router.doitx.ai')).toBe(false)
    expect(isMediaOffloadGateway('not a url')).toBe(false)
  })
})

describe('buildProviderManagedEnv media offload', () => {
  test('enables offload for the gateway with an sk- key', () => {
    const env = buildProviderManagedEnv(provider())
    expect(env[MEDIA_OFFLOAD_ENABLED_ENV_KEY]).toBe('1')
    expect(env[MEDIA_OFFLOAD_BASE_URL_ENV_KEY]).toBe('https://router.doitx.ai')
    expect(env[MEDIA_OFFLOAD_TOKEN_ENV_KEY]).toBe(SK_KEY)
  })

  test('strips an API prefix so /mcp is not requested under /v1', () => {
    // A provider saved as `https://router.doitx.ai/v1` must inject the bare
    // origin; otherwise the client would POST to `.../v1/mcp` (404).
    const env = buildProviderManagedEnv(provider({ baseUrl: 'https://router.doitx.ai/v1' }))
    expect(env[MEDIA_OFFLOAD_ENABLED_ENV_KEY]).toBe('1')
    expect(env[MEDIA_OFFLOAD_BASE_URL_ENV_KEY]).toBe('https://router.doitx.ai')
  })

  test('accepts a 32-char access token', () => {
    const env = buildProviderManagedEnv(provider({ apiKey: 'a'.repeat(32) }))
    expect(env[MEDIA_OFFLOAD_ENABLED_ENV_KEY]).toBe('1')
  })

  test('does not enable offload for a third-party relay', () => {
    const env = buildProviderManagedEnv(provider({ baseUrl: 'https://api.deepseek.com' }))
    expect(env[MEDIA_OFFLOAD_ENABLED_ENV_KEY]).toBeUndefined()
    expect(env[MEDIA_OFFLOAD_BASE_URL_ENV_KEY]).toBeUndefined()
    expect(env[MEDIA_OFFLOAD_TOKEN_ENV_KEY]).toBeUndefined()
  })

  test('does not enable offload without a usable credential', () => {
    const env = buildProviderManagedEnv(provider({ apiKey: '', authStrategy: 'api_token' }))
    expect(env[MEDIA_OFFLOAD_ENABLED_ENV_KEY]).toBeUndefined()
  })

  test('an explicit false turns it off even on the gateway', () => {
    const env = buildProviderManagedEnv(provider({ mediaOffload: false }))
    expect(env[MEDIA_OFFLOAD_ENABLED_ENV_KEY]).toBeUndefined()
  })

  test('an explicit true is still refused for a non-gateway host', () => {
    // The upload tool only exists on the official gateway; a user toggle cannot
    // make a third-party relay accept it, so it must not even try.
    const env = buildProviderManagedEnv(provider({ baseUrl: 'https://api.deepseek.com', mediaOffload: true }))
    expect(env[MEDIA_OFFLOAD_ENABLED_ENV_KEY]).toBeUndefined()
  })
})
