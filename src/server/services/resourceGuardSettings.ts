/**
 * User-configurable resource-admission guard (Settings → General).
 *
 * Persisted under `settings.json` at `resourceGuards`. A missing or malformed
 * block falls back to the defaults (gate on, 90% watermarks). `applyToAdmission`
 * pushes a live update into the running gate so a change takes effect without a
 * restart.
 */
import { SettingsService } from './settingsService.js'
import {
  DEFAULT_ADMISSION_THRESHOLDS,
  resourceAdmission,
  type AdmissionConfig,
} from './resourceAdmission.js'

export type ResourceGuardSettings = AdmissionConfig

export const DEFAULT_RESOURCE_GUARD_SETTINGS: ResourceGuardSettings = {
  enabled: true,
  thresholds: { ...DEFAULT_ADMISSION_THRESHOLDS },
}

const MIN_RATIO = 0.3
const MAX_RATIO = 0.99

function clampRatio(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(value, MIN_RATIO), MAX_RATIO)
}

export function normalizeResourceGuardSettings(settings: unknown): ResourceGuardSettings {
  const record = settings && typeof settings === 'object' ? settings as Record<string, unknown> : {}
  const raw = record.resourceGuards && typeof record.resourceGuards === 'object'
    ? record.resourceGuards as Record<string, unknown>
    : {}
  const rawThresholds = raw.thresholds && typeof raw.thresholds === 'object'
    ? raw.thresholds as Record<string, unknown>
    : {}
  const d = DEFAULT_ADMISSION_THRESHOLDS
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_RESOURCE_GUARD_SETTINGS.enabled,
    thresholds: {
      maxMemUsedRatio: clampRatio(rawThresholds.maxMemUsedRatio, d.maxMemUsedRatio),
      maxCpuBusy: clampRatio(rawThresholds.maxCpuBusy, d.maxCpuBusy),
      maxDiskBusy: clampRatio(rawThresholds.maxDiskBusy, d.maxDiskBusy),
    },
  }
}

export async function loadResourceGuardSettings(): Promise<ResourceGuardSettings> {
  const settings = await new SettingsService().getUserSettings()
  return normalizeResourceGuardSettings(settings)
}

/** Read the persisted guard and apply it to the live admission gate. */
export async function applyResourceGuardSettings(): Promise<ResourceGuardSettings> {
  const guard = await loadResourceGuardSettings()
  resourceAdmission.setConfig(guard)
  return guard
}
