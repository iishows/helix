import { expect, test } from 'bun:test'
import { normalizeResourceGuardSettings } from './resourceGuardSettings.js'

test('falls back to defaults when the block is missing', () => {
  const guard = normalizeResourceGuardSettings({})
  expect(guard.enabled).toBe(true)
  expect(guard.thresholds.maxMemUsedRatio).toBeCloseTo(0.95, 5)
  expect(guard.thresholds.maxCpuBusy).toBeCloseTo(0.9, 5)
  expect(guard.thresholds.maxDiskBusy).toBeCloseTo(0.95, 5)
})

test('reads a valid persisted block', () => {
  const guard = normalizeResourceGuardSettings({
    resourceGuards: { enabled: false, thresholds: { maxMemUsedRatio: 0.8, maxCpuBusy: 0.7, maxDiskBusy: 0.6 } },
  })
  expect(guard.enabled).toBe(false)
  expect(guard.thresholds.maxMemUsedRatio).toBeCloseTo(0.8, 5)
  expect(guard.thresholds.maxCpuBusy).toBeCloseTo(0.7, 5)
  expect(guard.thresholds.maxDiskBusy).toBeCloseTo(0.6, 5)
})

test('clamps out-of-range and ignores non-numeric thresholds', () => {
  const guard = normalizeResourceGuardSettings({
    resourceGuards: { thresholds: { maxMemUsedRatio: 5, maxCpuBusy: -1, maxDiskBusy: 'x' } },
  })
  expect(guard.thresholds.maxMemUsedRatio).toBeLessThanOrEqual(0.99)
  expect(guard.thresholds.maxCpuBusy).toBeGreaterThanOrEqual(0.3)
  // Non-numeric falls back to the default rather than 0.
  expect(guard.thresholds.maxDiskBusy).toBeCloseTo(0.95, 5)
})

test('non-object block falls back to defaults', () => {
  const guard = normalizeResourceGuardSettings({ resourceGuards: 'nope' })
  expect(guard.enabled).toBe(true)
  expect(guard.thresholds.maxCpuBusy).toBeCloseTo(0.9, 5)
})
