/**
 * Backend memory watchdog.
 *
 * The Bun server holds a large amount of off-heap memory as sessions accumulate:
 * parsed transcripts, tool results, and image buffers (rss climbs well past the
 * JS heapUsed — often 5-6x). Nothing reclaims it on its own until the process
 * exits, so long-running desktop sessions drift toward "no free resources".
 *
 * This watchdog samples memory on a slow timer. When RSS crosses a high-water
 * mark it first asks caches to shed (so the GC has less to keep alive) and then
 * forces a collection. It backs off after a reclaim so a genuinely large working
 * set does not trigger a GC storm.
 */
import * as os from 'node:os'

export type MemoryWatchdogConfig = {
  /** RSS at or above this forces a reclaim. */
  highWaterBytes: number
  /** Minimum gap between reclaims, so a persistently full heap does not thrash. */
  minReclaimIntervalMs: number
  /** Sample cadence. */
  intervalMs: number
}

export type MemoryWatchdogDeps = {
  rss: () => number
  totalmem: () => number
  gc: () => void
  now: () => number
  /** Optional cache-clear hook run just before gc so freed objects can go. */
  onReclaim?: () => void
  log?: (message: string) => void
}

const GiB = 1024 * 1024 * 1024

export function defaultMemoryWatchdogConfig(): MemoryWatchdogConfig {
  return {
    // Scale with the machine but cap: 70% of RAM, no lower than 2 GiB and no
    // higher than 6 GiB. Below ~2 GiB a healthy session count already sits near
    // the line; above 6 GiB reclaims get slow and the OS pagefile is coping.
    highWaterBytes: Math.min(6 * GiB, Math.max(2 * GiB, Math.floor(os.totalmem() * 0.7))),
    minReclaimIntervalMs: 60_000,
    intervalMs: 60_000,
  }
}

export class MemoryWatchdog {
  private timer: ReturnType<typeof setInterval> | null = null
  private lastReclaimAt = Number.NEGATIVE_INFINITY
  private readonly config: MemoryWatchdogConfig
  private readonly deps: MemoryWatchdogDeps

  constructor(config?: Partial<MemoryWatchdogConfig>, deps?: Partial<MemoryWatchdogDeps>) {
    this.config = { ...defaultMemoryWatchdogConfig(), ...(config ?? {}) }
    this.deps = {
      rss: () => process.memoryUsage().rss,
      totalmem: () => os.totalmem(),
      gc: () => { if (typeof Bun !== 'undefined' && typeof Bun.gc === 'function') Bun.gc(true) },
      now: () => Date.now(),
      log: () => {},
      ...(deps ?? {}),
    }
  }

  getConfig(): MemoryWatchdogConfig {
    return this.config
  }

  /** Register the cache-shed hook after construction (avoids import cycles). */
  setReclaimHook(hook: () => void): void {
    this.deps.onReclaim = hook
  }

  /** One check; returns true when it reclaimed. Exposed for tests. */
  check(): boolean {
    const rss = this.deps.rss()
    if (rss < this.config.highWaterBytes) return false
    const now = this.deps.now()
    if (now - this.lastReclaimAt < this.config.minReclaimIntervalMs) return false
    this.lastReclaimAt = now
    try {
      this.deps.onReclaim?.()
    } catch {
      // A cache hook must never block the reclaim below.
    }
    const before = rss
    this.deps.gc()
    const after = this.deps.rss()
    this.deps.log?.(
      `[memory-watchdog] reclaimed: rss ${Math.round(before / 1048576)}MB -> ${Math.round(after / 1048576)}MB ` +
      `(high-water ${Math.round(this.config.highWaterBytes / 1048576)}MB)`,
    )
    return true
  }

  start(): void {
    if (this.timer !== null) return
    this.timer = setInterval(() => { this.check() }, this.config.intervalMs)
    // Do not keep the event loop alive solely for the watchdog.
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}

export const memoryWatchdog = new MemoryWatchdog()
