import { afterEach, expect, test } from 'bun:test'
import { getGitGateStats, resetGitGateForTests, withGitSlot } from './gitConcurrencyGate.js'

afterEach(() => resetGitGateForTests())

test('caps concurrent git runs at the configured window', async () => {
  let running = 0
  let peak = 0
  const task = () => withGitSlot(async () => {
    running += 1
    peak = Math.max(peak, running)
    await new Promise((resolve) => setTimeout(resolve, 10))
    running -= 1
  })

  await Promise.all(Array.from({ length: 30 }, () => task()))

  expect(peak).toBeLessThanOrEqual(getGitGateStats().max)
  // Every queued task eventually ran and the gate drained.
  expect(getGitGateStats()).toEqual({ active: 0, waiting: 0, max: getGitGateStats().max })
})

test('releases the slot to a queued waiter when a run throws', async () => {
  const results: string[] = []
  const fail = () => withGitSlot(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    results.push('fail')
    throw new Error('boom')
  })
  const ok = () => withGitSlot(async () => {
    results.push('ok')
    return 'ok'
  })

  // Saturate the window, then queue a failing run plus a following success.
  const batch = [
    ...Array.from({ length: getGitGateStats().max }, () => fail().catch(() => undefined)),
    ok(),
  ]
  await Promise.all(batch)

  // The success ran even though a failing run held and released slots.
  expect(results).toContain('ok')
  expect(getGitGateStats()).toEqual({ active: 0, waiting: 0, max: getGitGateStats().max })
})

test('runs single tasks immediately without queueing', async () => {
  const value = await withGitSlot(async () => 42)
  expect(value).toBe(42)
  expect(getGitGateStats()).toEqual({ active: 0, waiting: 0, max: getGitGateStats().max })
})
