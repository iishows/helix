/**
 * Archived sessions manager.
 *
 * Archiving a session (right-click in the sidebar) moves its transcript out of
 * the live list and out of every per-scan cost, but keeps it recoverable. This
 * panel lists those archived sessions with the metadata captured at archive time
 * (title, size, message count, when) and lets the user restore one back to the
 * live list or delete it permanently.
 */
import { useCallback, useEffect, useState } from 'react'

import { sessionsApi, type ArchivedSessionMeta } from '@/api/sessions'
import { useSessionStore } from '@/stores/sessionStore'
import { useUIStore } from '@/stores/uiStore'
import { useTranslation } from '@/i18n'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { Modal } from '@/components/ui/Modal'
import { Spinner } from '@/components/ui/Spinner'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export function ArchivedSessionsPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useTranslation()
  const refreshSessions = useSessionStore((s) => s.fetchSessions)
  const [sessions, setSessions] = useState<ArchivedSessionMeta[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<ArchivedSessionMeta | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const result = await sessionsApi.listArchived()
      setSessions(result.sessions)
    } catch {
      setError(t('sidebar.archived.openFailed'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const handleRestore = useCallback(async (meta: ArchivedSessionMeta) => {
    setBusyId(meta.sessionId)
    try {
      await sessionsApi.restoreArchived(meta.sessionId)
      setSessions((current) => current.filter((s) => s.sessionId !== meta.sessionId))
      useUIStore.getState().addToast({ type: 'success', message: t('sidebar.archived.restored') })
      // Re-read the live list so the restored session reappears immediately.
      void refreshSessions()
    } catch {
      setError(t('sidebar.archived.openFailed'))
    } finally {
      setBusyId(null)
    }
  }, [refreshSessions, t])

  const handleDelete = useCallback(async (meta: ArchivedSessionMeta) => {
    setBusyId(meta.sessionId)
    try {
      await sessionsApi.deleteArchived(meta.sessionId)
      setSessions((current) => current.filter((s) => s.sessionId !== meta.sessionId))
      useUIStore.getState().addToast({ type: 'success', message: t('sidebar.archived.deleted') })
    } catch {
      setError(t('sidebar.archived.openFailed'))
    } finally {
      setBusyId(null)
      setPendingDelete(null)
    }
  }, [t])

  return (
    <Modal open={open} onClose={onClose} title={t('sidebar.archived.title')}>
      <div className="flex min-h-[120px] flex-col gap-2">
        {loading && (
          <div className="flex items-center justify-center py-8">
            <Spinner />
          </div>
        )}
        {!loading && error && (
          <p role="alert" className="text-[12px] text-[var(--color-error)]">{error}</p>
        )}
        {!loading && !error && sessions.length === 0 && (
          <p className="py-8 text-center text-[13px] text-[var(--color-text-tertiary)]">
            {t('sidebar.archived.empty')}
          </p>
        )}
        {!loading && sessions.map((meta) => (
          <div
            key={meta.sessionId}
            className="flex items-center gap-3 rounded-[var(--radius-md)] border border-[var(--color-border)] px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13px] font-medium text-[var(--color-text-primary)]">
                {meta.title || meta.sessionId}
              </p>
              <p className="truncate text-[11px] text-[var(--color-text-tertiary)]">
                {t('sidebar.archived.meta', { size: formatBytes(meta.transcriptBytes), count: meta.messageCount })}
              </p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              disabled={busyId === meta.sessionId}
              onClick={() => void handleRestore(meta)}
            >
              {t('sidebar.archived.restore')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busyId === meta.sessionId}
              onClick={() => setPendingDelete(meta)}
            >
              {t('sidebar.archived.delete')}
            </Button>
          </div>
        ))}
      </div>
      <ConfirmDialog
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => { if (pendingDelete) void handleDelete(pendingDelete) }}
        title={t('sidebar.archived.delete')}
        body={pendingDelete ? (pendingDelete.title || pendingDelete.sessionId) : ''}
        confirmLabel={t('sidebar.archived.delete')}
        cancelLabel={t('common.cancel')}
        confirmVariant="danger"
      />
    </Modal>
  )
}
