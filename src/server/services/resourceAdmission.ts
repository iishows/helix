/**
 * Resource-based admission for starting a new session's CLI.
 *
 * The server is single-threaded and each active CLI session competes for CPU and
 * memory; when the machine is already saturated, starting another session makes
 * every running one slower. Rather than a fixed session cap, admission is decided
 * by the live resource headroom: if there is enough free memory, CPU idle, and
 * disk space, the new session runs immediately; otherwise it queues and surfaces
 * its position so the user knows why nothing happened yet.
 *
 * CPU has no portable instantaneous reading on Windows (`os.loadavg()` is 0), so
 * usage is derived from the idle-time delta between successive `os.cpus()`
 * samples. The first call has no baseline and reports CPU as "unknown" (treated
 * as headroom) rather than blocking on a fabricated number.
 */
import * as os from 'node:os'
import { statfs } from 'node:fs/promises'

export type ResourceStats = {
  /** Fraction of CPU busy since the previous sample, 0..1. `null` before a baseline exists. */
  cpuBusy: number | null
  freeMemBytes: number
  totalMemBytes: number
  /** Free bytes on the disk backing the config dir, or `null` when unknown. */
  freeDiskBytes: number | null
  totalDiskBytes: number | null
}

export type AdmissionThresholds = {
  /** Block when memory usage rises above this fraction (0..1). */
  maxMemUsedRatio: number
  /** Block when busy CPU fraction rises above this (0..1). */
  maxCpuBusy: number
  /** Block when disk usage rises above this fraction (0..1). */
  maxDiskUsedRatio: number
}

export type AdmissionDecision = {
  ok: boolean
  /** Human-facing reason codes for a block, empty when admitted. */
  reasons: Array<'low_memory' | 'high_cpu' | 'low_disk'>
  stats: ResourceStats
}

// All three signals use the same 80% usage watermark: admit while the machine
// has meaningful headroom, park once any resource is more than 80% consumed.
export const DEFAULT_ADMISSION_THRESHOLDS: AdmissionThresholds = {
  maxMemUsedRatio: 0.8,
  maxCpuBusy: 0.8,
  maxDiskUsedRatio: 0.8,
}

type CpuSample = { idle: number; total: number }

export type ResourceAdmissionDeps = {
  cpus: () => Array<{ times: { user: number; nice: number; sys: number; idle: number; irq: number } }>
  freemem: () => number
  totalmem: () => number
  statfs: (path: string) => Promise<{ bavail: number; bsize: number; blocks: number } | null>
  diskPath: () => string
  now: () => number
}

function minimalDefaultDeps(): ResourceAdmissionDeps {
  return {
    cpus: () => os.cpus(),
    freemem: () => os.freemem(),
    totalmem: () => os.totalmem(),
    statfs: async (p: string) => {
      try {
        const s = await statfs(p)
        return { bavail: Number(s.bavail), bsize: Number(s.bsize), blocks: Number(s.blocks) }
      } catch {
        return null
      }
    },
    diskPath: () => process.cwd(),
    now: () => Date.now(),
  }
}

function sampleCpu(cpus: ResourceAdmissionDeps['cpus']): CpuSample {
  let idle = 0
  let total = 0
  for (const cpu of cpus()) {
    const t = cpu.times
    idle += t.idle
    total += t.user + t.nice + t.sys + t.idle + t.irq
  }
  return { idle, total }
}

export class ResourceAdmission {
  private lastCpu: CpuSample | null = null
  private diskSnapshot: { freeDiskBytes: number | null; totalDiskBytes: number | null } = {
    freeDiskBytes: null, totalDiskBytes: null,
  }
  private diskRefreshInFlight = false
  private readonly deps: ResourceAdmissionDeps
  private readonly thresholds: AdmissionThresholds

  constructor(
    thresholds: Partial<AdmissionThresholds> = {},
    deps: Partial<ResourceAdmissionDeps> = {},
  ) {
    this.thresholds = { ...DEFAULT_ADMISSION_THRESHOLDS, ...thresholds }
    this.deps = { ...minimalDefaultDeps(), ...deps }
  }

  getThresholds(): AdmissionThresholds {
    return this.thresholds
  }

  /** CPU + memory are read synchronously; disk uses the last background sample
   *  (null until the first refresh) so admission never blocks on disk I/O. */
  readStats(): ResourceStats {
    const current = sampleCpu(this.deps.cpus)
    let cpuBusy: number | null = null
    if (this.lastCpu) {
      const totalDelta = current.total - this.lastCpu.total
      const idleDelta = current.idle - this.lastCpu.idle
      if (totalDelta > 0) cpuBusy = Math.min(1, Math.max(0, 1 - idleDelta / totalDelta))
    }
    this.lastCpu = current
    // Kick a non-blocking disk refresh; this call reports whatever we last knew.
    void this.refreshDisk()
    return {
      cpuBusy,
      freeMemBytes: this.deps.freemem(),
      totalMemBytes: this.deps.totalmem(),
      freeDiskBytes: this.diskSnapshot.freeDiskBytes,
      totalDiskBytes: this.diskSnapshot.totalDiskBytes,
    }
  }

  private async refreshDisk(): Promise<void> {
    if (this.diskRefreshInFlight) return
    this.diskRefreshInFlight = true
    try {
      const disk = await this.deps.statfs(this.deps.diskPath())
      this.diskSnapshot = {
        freeDiskBytes: disk ? disk.bavail * disk.bsize : null,
        totalDiskBytes: disk ? disk.blocks * disk.bsize : null,
      }
    } catch {
      // Keep the last known snapshot.
    } finally {
      this.diskRefreshInFlight = false
    }
  }

  /** Synchronous decision so a cold-start message is never delayed by sampling. */
  evaluate(): AdmissionDecision {
    const stats = this.readStats()
    const reasons: AdmissionDecision['reasons'] = []
    const memUsedRatio = stats.totalMemBytes > 0
      ? 1 - stats.freeMemBytes / stats.totalMemBytes
      : null
    if (memUsedRatio !== null && memUsedRatio > this.thresholds.maxMemUsedRatio) reasons.push('low_memory')
    if (stats.cpuBusy !== null && stats.cpuBusy > this.thresholds.maxCpuBusy) reasons.push('high_cpu')
    const diskUsedRatio = stats.totalDiskBytes !== null && stats.totalDiskBytes > 0 && stats.freeDiskBytes !== null
      ? 1 - stats.freeDiskBytes / stats.totalDiskBytes
      : null
    if (diskUsedRatio !== null && diskUsedRatio > this.thresholds.maxDiskUsedRatio) {
      reasons.push('low_disk')
    }
    return { ok: reasons.length === 0, reasons, stats }
  }
}

export const resourceAdmission = new ResourceAdmission()
