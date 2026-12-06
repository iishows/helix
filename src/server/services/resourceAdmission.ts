/**
 * Resource-based admission for starting a new session's CLI.
 *
 * The server is single-threaded and each active CLI session competes for CPU and
 * memory; when the machine is already saturated, starting another session makes
 * every running one slower. Admission is decided by live resource pressure: CPU
 * busy %, memory used %, and disk *activity* % (how busy the drives are right
 * now, not how full the volume is — a disk that is 85% full but idle is fine).
 *
 * All three are sampled as a busy fraction 0..1. CPU comes from the idle-time
 * delta between successive os.cpus() samples; memory from free/total; disk
 * activity from the platform's %DiskTime counter delta. Anything unknown is
 * treated as headroom so a sampling gap never parks a turn.
 *
 * Thresholds are user-configurable (Settings → General) and the whole gate can be
 * switched off. Updates are applied live via setConfig().
 */
import * as os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type ResourceStats = {
  /** Fraction of CPU busy since the previous sample, 0..1. `null` before a baseline exists. */
  cpuBusy: number | null
  freeMemBytes: number
  totalMemBytes: number
  /** Fraction of time the disks were busy over the last interval, 0..1. `null` when unknown. */
  diskBusy: number | null
}

export type AdmissionThresholds = {
  /** Block when memory usage rises above this fraction (0..1). */
  maxMemUsedRatio: number
  /** Block when busy CPU fraction rises above this (0..1). */
  maxCpuBusy: number
  /** Block when disk *activity* rises above this fraction (0..1). */
  maxDiskBusy: number
}

export type AdmissionConfig = {
  /** Master switch: when false the gate always admits. */
  enabled: boolean
  thresholds: AdmissionThresholds
}

export type AdmissionDecision = {
  ok: boolean
  /** Human-facing reason codes for a block, empty when admitted. */
  reasons: Array<'low_memory' | 'high_cpu' | 'low_disk'>
  stats: ResourceStats
}

// All three are pressure watermarks: admit while there is meaningful headroom,
// park once any resource is more than this fraction consumed. The defaults leave
// generous room so ordinary full-but-idle machines never park (disk activity is
// not fullness; a 90% busy disk is genuinely saturated).
export const DEFAULT_ADMISSION_THRESHOLDS: AdmissionThresholds = {
  // On Windows os.freemem() reports the same "available" figure Task Manager's
  // usage % is built from (free + reclaimable standby cache), so it tracks Task
  // Manager within a few points. A loose 95% watermark still leaves margin for a
  // machine that is genuinely swapping.
  maxMemUsedRatio: 0.95,
  maxCpuBusy: 0.9,
  maxDiskBusy: 0.95,
}

export const DEFAULT_ADMISSION_CONFIG: AdmissionConfig = {
  enabled: true,
  thresholds: DEFAULT_ADMISSION_THRESHOLDS,
}

type CpuSample = { idle: number; total: number }

export type ResourceAdmissionDeps = {
  cpus: () => Array<{ times: { user: number; nice: number; sys: number; idle: number; irq: number } }>
  freemem: () => number
  totalmem: () => number
  /** Reads current disk activity as a busy fraction 0..1; null when unsupported. */
  diskBusySample: () => Promise<number | null>
  now: () => number
}

/**
 * Windows: Win32_PerfFormattedData_PerfDisk_PhysicalDisk.PercentDiskTime is the
 * current disk *activity* percentage — the same figure Task Manager's "Disk"
 * column shows (idle disk ≈ 0, saturated ≈ 100). The raw counters need manual
 * delta math that is easy to get wrong (units don't line up); the formatted
 * counter is already the answer. ~0.3-0.7s per read via CIM, so it is sampled in
 * the background, never on the admission hot path. Other platforms use CPU +
 * memory only and report null here.
 */
async function readWindowsDiskBusy(): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'powershell',
      [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        "(Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter \"Name='_Total'\").PercentDiskTime",
      ],
      { windowsHide: true, timeout: 5_000, maxBuffer: 64 * 1024 },
    )
    const pct = Number(stdout.trim().split(/\r?\n/).pop()?.trim())
    if (!Number.isFinite(pct)) return null
    // PercentDiskTime can exceed 100 on multi-queue disks; clamp to a fraction.
    return Math.min(1, Math.max(0, pct / 100))
  } catch {
    return null
  }
}

function minimalDefaultDeps(): ResourceAdmissionDeps {
  return {
    cpus: () => os.cpus(),
    freemem: () => os.freemem(),
    totalmem: () => os.totalmem(),
    diskBusySample: () => (process.platform === 'win32' ? readWindowsDiskBusy() : Promise.resolve(null)),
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
  private diskBusy: number | null = null
  private diskRefreshInFlight = false
  private config: AdmissionConfig
  private readonly deps: ResourceAdmissionDeps

  constructor(
    config: Partial<AdmissionConfig> = {},
    deps: Partial<ResourceAdmissionDeps> = {},
  ) {
    this.config = {
      enabled: config.enabled ?? DEFAULT_ADMISSION_CONFIG.enabled,
      thresholds: { ...DEFAULT_ADMISSION_THRESHOLDS, ...(config.thresholds ?? {}) },
    }
    this.deps = { ...minimalDefaultDeps(), ...deps }
  }

  getConfig(): AdmissionConfig {
    return this.config
  }

  /** Live-update the gate without restarting the server. */
  setConfig(config: Partial<AdmissionConfig>): void {
    this.config = {
      enabled: config.enabled ?? this.config.enabled,
      thresholds: { ...this.config.thresholds, ...(config.thresholds ?? {}) },
    }
  }

  /** CPU + memory are read synchronously; disk activity uses the last background
   *  delta sample (null until a baseline exists) so admission never blocks on I/O. */
  readStats(): ResourceStats {
    const current = sampleCpu(this.deps.cpus)
    let cpuBusy: number | null = null
    if (this.lastCpu) {
      const totalDelta = current.total - this.lastCpu.total
      const idleDelta = current.idle - this.lastCpu.idle
      if (totalDelta > 0) cpuBusy = Math.min(1, Math.max(0, 1 - idleDelta / totalDelta))
    }
    this.lastCpu = current
    void this.refreshDisk()
    return {
      cpuBusy,
      freeMemBytes: this.deps.freemem(),
      totalMemBytes: this.deps.totalmem(),
      diskBusy: this.diskBusy,
    }
  }

  private async refreshDisk(): Promise<void> {
    if (this.diskRefreshInFlight) return
    this.diskRefreshInFlight = true
    try {
      const busy = await this.deps.diskBusySample()
      if (busy !== null) this.diskBusy = busy
    } catch {
      // Keep the last known value.
    } finally {
      this.diskRefreshInFlight = false
    }
  }

  /** Synchronous decision so a cold-start message is never delayed by sampling. */
  evaluate(): AdmissionDecision {
    const stats = this.readStats()
    if (!this.config.enabled) return { ok: true, reasons: [], stats }
    const t = this.config.thresholds
    const reasons: AdmissionDecision['reasons'] = []
    const memUsedRatio = stats.totalMemBytes > 0
      ? 1 - stats.freeMemBytes / stats.totalMemBytes
      : null
    if (memUsedRatio !== null && memUsedRatio > t.maxMemUsedRatio) reasons.push('low_memory')
    if (stats.cpuBusy !== null && stats.cpuBusy > t.maxCpuBusy) reasons.push('high_cpu')
    if (stats.diskBusy !== null && stats.diskBusy > t.maxDiskBusy) reasons.push('low_disk')
    return { ok: reasons.length === 0, reasons, stats }
  }
}

export const resourceAdmission = new ResourceAdmission()
