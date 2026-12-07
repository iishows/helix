import { expect, test } from 'bun:test'
import { MemoryWatchdog, defaultMemoryWatchdogConfig } from './memoryWatchdog.js'

const GiB = 1024 * 1024 * 1024

test('does nothing while RSS is under the high-water mark', () => {
  let gcCalls = 0
  let reclaimHook = 0
  let clock = 1_000_000
  const wd = new MemoryWatchdog(
    { highWaterBytes: 4 * GiB, minReclaimIntervalMs: 60_000 },
    {
      rss: () => 1 * GiB,
      gc: () => { gcCalls += 1 },
      now: () => clock,
      onReclaim: () => { reclaimHook += 1 },
    },
  )
  expect(wd.check()).toBe(false)
  expect(gcCalls).toBe(0)
  expect(reclaimHook).toBe(0)
})

test('reclaims when RSS crosses the high-water mark', () => {
  let rss = 5 * GiB
  let gcCalls = 0
  let reclaimHook = 0
  const clock = 1_000_000
  const wd = new MemoryWatchdog(
    { highWaterBytes: 4 * GiB, minReclaimIntervalMs: 60_000 },
    {
      rss: () => rss,
      gc: () => { gcCalls += 1; rss = 2 * GiB },
      now: () => clock,
      onReclaim: () => { reclaimHook += 1 },
    },
  )
  expect(wd.check()).toBe(true)
  expect(reclaimHook).toBe(1)
  expect(gcCalls).toBe(1)
})

test('backs off so a persistently full heap does not thrash', () => {
  let gcCalls = 0
  let clock = 1_000_000
  const wd = new MemoryWatchdog(
    { highWaterBytes: 4 * GiB, minReclaimIntervalMs: 60_000 },
    { rss: () => 5 * GiB, gc: () => { gcCalls += 1 }, now: () => clock },
  )
  expect(wd.check()).toBe(true)
  // Immediately again: still over the mark but inside the back-off window.
  expect(wd.check()).toBe(false)
  expect(gcCalls).toBe(1)
  // After the interval elapses it reclaims once more.
  clock += 61_000
  expect(wd.check()).toBe(true)
  expect(gcCalls).toBe(2)
})

test('a throwing reclaim hook never blocks the GC', () => {
  let gcCalls = 0
  const wd = new MemoryWatchdog(
    { highWaterBytes: 4 * GiB },
    {
      rss: () => 5 * GiB,
      gc: () => { gcCalls += 1 },
      now: () => 1,
      onReclaim: () => { throw new Error('cache hook boom') },
    },
  )
  expect(() => wd.check()).not.toThrow()
  expect(gcCalls).toBe(1)
})

test('default config is a sane fraction of RAM', () => {
  const cfg = defaultMemoryWatchdogConfig()
  expect(cfg.highWaterBytes).toBeGreaterThanOrEqual(2 * GiB)
  expect(cfg.highWaterBytes).toBeLessThanOrEqual(6 * GiB)
  expect(cfg.intervalMs).toBeGreaterThan(0)
})
