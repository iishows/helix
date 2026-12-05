import { cleanup, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArchivedSessionMeta } from '@/api/sessions'

const listArchived = vi.fn()
const restoreArchived = vi.fn()
const deleteArchived = vi.fn()
const addToast = vi.fn()

vi.mock('@/api/sessions', () => ({
  sessionsApi: {
    listArchived: (...args: unknown[]) => listArchived(...args),
    restoreArchived: (...args: unknown[]) => restoreArchived(...args),
    deleteArchived: (...args: unknown[]) => deleteArchived(...args),
  },
}))

vi.mock('@/stores/sessionStore', () => ({
  useSessionStore: (selector: (s: { fetchSessions: () => void }) => unknown) => selector({ fetchSessions: () => undefined }),
}))

vi.mock('@/stores/uiStore', () => ({
  useUIStore: { getState: () => ({ addToast }) },
}))

import { ArchivedSessionsPanel } from './ArchivedSessionsPanel'

const meta: ArchivedSessionMeta = {
  sessionId: '11111111-1111-1111-1111-111111111111',
  title: 'Old big session',
  projectDir: 'D--proj',
  workDir: '/tmp/proj',
  messageCount: 42,
  modifiedAt: '2026-01-01T00:00:00.000Z',
  transcriptBytes: 5 * 1024 * 1024,
  hasFileHistory: true,
  archivedAt: '2026-01-02T00:00:00.000Z',
}

describe('ArchivedSessionsPanel', () => {
  beforeEach(() => {
    listArchived.mockReset().mockResolvedValue({ sessions: [meta] })
    restoreArchived.mockReset().mockResolvedValue({ ok: true })
    deleteArchived.mockReset().mockResolvedValue({ ok: true })
    addToast.mockReset()
  })
  afterEach(cleanup)

  it('lists archived sessions with size and message count, and restores on click', async () => {
    render(<ArchivedSessionsPanel open onClose={() => undefined} />)

    expect(await screen.findByText('Old big session')).toBeInTheDocument()
    expect(screen.getByText(/5\.0 MB/)).toBeInTheDocument()
    expect(screen.getByText(/42 messages/)).toBeInTheDocument()

    screen.getByRole('button', { name: 'Restore' }).click()
    await waitFor(() => expect(restoreArchived).toHaveBeenCalledWith(meta.sessionId))
    // Restore surfaces a confirmation toast.
    expect(addToast).toHaveBeenCalledWith({ type: 'success', message: expect.any(String) })
    // After restore the row is removed from the list.
    await waitFor(() => expect(screen.queryByText('Old big session')).not.toBeInTheDocument())
  })

  it('shows the empty state when nothing is archived', async () => {
    listArchived.mockResolvedValue({ sessions: [] })
    render(<ArchivedSessionsPanel open onClose={() => undefined} />)
    await waitFor(() => expect(listArchived).toHaveBeenCalled())
    expect(screen.queryByText('Old big session')).not.toBeInTheDocument()
  })
})
