import { expect, test } from 'bun:test'
import { ResourceAdmission, type ResourceAdmissionDeps } from './resourceAdmission.js'

const GiB = 1024 * 1024 * 1024

function makeDeps(overrides: Partial<{
  cpuTimes: Array<{ user: number; nice: number; sys: number; idle: number; irq: number }>
  freemem: number
  disk: { bavail: number; bsize: number; blocks: number } | null
}> = {}) {
  const cpuTimes = overrides.cpuTimes ?? [{ user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }]
  let idx = 0
  const deps: Partial<ResourceAdmissionDeps> = {
    cpus: () => {
      // Advance through the provided sequence on each sample.
      const t = overrides.cpuTimes
      if (t) {
        const pick = t[Math.min(idx, t.length - 1)]!
        idx += 1
        return [{ times: pick }]
      }
      return [{ times: cpuTimes[0]! }]
    },
    freemem: () => overrides.freemem ?? 8 * GiB,
    totalmem: () => 16 * GiB,
    statfs: async () => overrides.disk === undefined
      ? { bavail: 100 * 1024, bsize: 1024 * 1024, blocks: 500 * 1024 }
      : overrides.disk,
    diskPath: () => '/tmp',
    now: () => 1000,
  }
  return deps
}

test('admits when memory, CPU, and disk all have headroom', () => {
  // Two samples: first establishes baseline, second shows mostly idle CPU.
  const admission = new ResourceAdmission({}, makeDeps({
    cpuTimes: [
      { user: 10, nice: 0, sys: 10, idle: 980, irq: 0 },
      { user: 12, nice: 0, sys: 12, idle: 1976, irq: 0 }, // ~24 busy out of 2000 → low
    ],
  }))
  admission.evaluate() // prime baseline
  const decision = admission.evaluate()
  expect(decision.ok).toBe(true)
  expect(decision.reasons).toEqual([])
})

test('blocks on low free memory', () => {
  const admission = new ResourceAdmission({}, makeDeps({ freemem: 200 * 1024 * 1024 }))
  const decision = admission.evaluate()
  expect(decision.ok).toBe(false)
  expect(decision.reasons).toContain('low_memory')
})

test('blocks on high CPU once a baseline exists', () => {
  const admission = new ResourceAdmission({}, makeDeps({
    cpuTimes: [
      { user: 100, nice: 0, sys: 100, idle: 800, irq: 0 },
      { user: 290, nice: 0, sys: 290, idle: 820, irq: 0 }, // almost all busy
    ],
  }))
  admission.evaluate()
  const decision = admission.evaluate()
  expect(decision.ok).toBe(false)
  expect(decision.reasons).toContain('high_cpu')
})

test('treats the first CPU sample as unknown and does not block on it', () => {
  const admission = new ResourceAdmission({}, makeDeps())
  const decision = admission.evaluate()
  expect(decision.stats.cpuBusy).toBeNull()
  expect(decision.reasons).not.toContain('high_cpu')
})

test('blocks on low disk once the background sample is known', async () => {
  const low = new ResourceAdmission({}, makeDeps({ disk: { bavail: 10, bsize: 1024 * 1024, blocks: 100 * 1024 } }))
  low.evaluate() // starts the non-blocking disk refresh
  await new Promise((r) => setTimeout(r, 0))
  expect(low.evaluate().reasons).toContain('low_disk')

  const unknown = new ResourceAdmission({}, makeDeps({ disk: null }))
  unknown.evaluate()
  await new Promise((r) => setTimeout(r, 0))
  expect(unknown.evaluate().reasons).not.toContain('low_disk')
})
