import { expect, test } from 'bun:test'
import { ResourceAdmission, type ResourceAdmissionDeps } from './resourceAdmission.js'

const GiB = 1024 * 1024 * 1024

type CpuTimes = { user: number; nice: number; sys: number; idle: number; irq: number }

function makeDeps(overrides: Partial<{
  cpuTimes: CpuTimes[]
  freemem: number
  /** Current disk busy fractions returned by each successive read. */
  diskBusy: Array<number | null>
}> = {}) {
  let cpuIdx = 0
  let diskIdx = 0
  const deps: Partial<ResourceAdmissionDeps> = {
    cpus: () => {
      const seq = overrides.cpuTimes
      const pick = seq ? seq[Math.min(cpuIdx, seq.length - 1)]! : { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }
      cpuIdx += 1
      return [{ times: pick }]
    },
    freemem: () => overrides.freemem ?? 8 * GiB,
    totalmem: () => 16 * GiB,
    diskBusySample: async () => {
      const seq = overrides.diskBusy
      if (!seq) return null
      const pick = seq[Math.min(diskIdx, seq.length - 1)] ?? null
      diskIdx += 1
      return pick
    },
    now: () => 1000,
  }
  return deps
}

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
}

test('admits when CPU, memory, and disk all have headroom', async () => {
  const admission = new ResourceAdmission({}, makeDeps({
    cpuTimes: [
      { user: 10, nice: 0, sys: 10, idle: 980, irq: 0 },
      { user: 12, nice: 0, sys: 12, idle: 1976, irq: 0 },
    ],
    diskBusy: [0.01],
  }))
  admission.evaluate()
  await settle()
  const decision = admission.evaluate()
  expect(decision.ok).toBe(true)
  expect(decision.reasons).toEqual([])
})

test('blocks on high memory usage', () => {
  const admission = new ResourceAdmission({}, makeDeps({ freemem: 200 * 1024 * 1024 }))
  const decision = admission.evaluate()
  expect(decision.ok).toBe(false)
  expect(decision.reasons).toContain('low_memory')
})

test('blocks on high CPU once a baseline exists', () => {
  const admission = new ResourceAdmission({}, makeDeps({
    cpuTimes: [
      { user: 100, nice: 0, sys: 100, idle: 800, irq: 0 },
      { user: 290, nice: 0, sys: 290, idle: 820, irq: 0 },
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

test('blocks on high disk activity', async () => {
  const admission = new ResourceAdmission(
    { thresholds: { maxMemUsedRatio: 0.95, maxCpuBusy: 0.9, maxDiskBusy: 0.5 } },
    makeDeps({ diskBusy: [0.9] }),
  )
  admission.evaluate()
  await settle()
  const decision = admission.evaluate()
  expect(decision.stats.diskBusy).toBeCloseTo(0.9, 5)
  expect(decision.reasons).toContain('low_disk')
})

test('an idle disk does not block even on a full-to-the-brim volume', async () => {
  const admission = new ResourceAdmission({}, makeDeps({ diskBusy: [0.01] }))
  admission.evaluate()
  await settle()
  expect(admission.evaluate().reasons).not.toContain('low_disk')
})

test('disabled gate always admits even when saturated', () => {
  const admission = new ResourceAdmission(
    { enabled: false },
    makeDeps({ freemem: 100 * 1024 * 1024 }),
  )
  expect(admission.evaluate().ok).toBe(true)
})

test('setConfig applies a changed watermark live', () => {
  const admission = new ResourceAdmission(
    { thresholds: { maxMemUsedRatio: 0.8, maxCpuBusy: 0.9, maxDiskBusy: 0.95 } },
    makeDeps({ freemem: 1 * GiB }),
  )
  expect(admission.evaluate().reasons).toContain('low_memory')
  admission.setConfig({ thresholds: { maxMemUsedRatio: 0.95, maxCpuBusy: 0.9, maxDiskBusy: 0.95 } })
  expect(admission.evaluate().reasons).not.toContain('low_memory')
})
