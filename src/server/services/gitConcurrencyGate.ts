/**
 * A process-wide cap on concurrently running git subprocesses.
 *
 * `git status` / `git diff` on a large worktree are CPU- and process-heavy, and
 * several sessions finish turns at once during normal use. Without a cap, each
 * request spawns its own git; dozens overlap on a UI thread that is already busy,
 * and a request that costs ~260ms uncongested queues for tens of seconds. This
 * gate serializes bursts into small waves so latency stays bounded.
 *
 * It guards the *spawn* only — the work inside still runs concurrently up to the
 * limit. Queued callers are released FIFO via a promise-chain of slots.
 */

// Git commands are I/O then CPU bound; a small window keeps cores busy without
// oversubscribing process creation. Sized modestly so foreground reads are not
// starved behind a long `diff`.
const MAX_CONCURRENT_GIT = 6

let active = 0
const waiters: Array<() => void> = []

export async function withGitSlot<T>(run: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT_GIT) {
    await new Promise<void>((resolve) => waiters.push(resolve))
  } else {
    active += 1
  }
  try {
    return await run()
  } finally {
    const next = waiters.shift()
    if (next) next()  // Hand this slot to the next waiter; count stays the same.
    else active -= 1
  }
}

/** Test hook: current gate occupancy. */
export function getGitGateStats(): { active: number; waiting: number; max: number } {
  return { active, waiting: waiters.length, max: MAX_CONCURRENT_GIT }
}

/** Test hook: reset gate state. */
export function resetGitGateForTests(): void {
  active = 0
  waiters.length = 0
}
