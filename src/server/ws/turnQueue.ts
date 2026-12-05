/**
 * FIFO queue for user turns that could not start because the machine was low on
 * resources (see resourceAdmission). A parked turn keeps the websocket message
 * that triggered it and is re-dispatched once headroom returns; `position`/`ahead`
 * are surfaced to the client so the bubble can show "queued, N ahead".
 *
 * Only cold starts are parked: a session whose CLI is already running keeps
 * flowing through the normal path, so this queue never delays an in-progress
 * conversation. A newer message for the same session replaces the parked one
 * (the user's latest intent wins) and the replacement is re-positioned to the
 * back of the line.
 */

export type QueuedTurn<TMessage> = {
  sessionId: string
  connection: unknown
  message: TMessage
  enqueuedAt: number
}

type Entry<TMessage> = QueuedTurn<TMessage>

export class TurnQueue<TMessage> {
  private readonly entries: Entry<TMessage>[] = []
  private readonly bySession = new Map<string, Entry<TMessage>>()
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  /**
   * Park a turn. If the same session already has a parked turn it is replaced in
   * place (same slot) so the user's latest message keeps its queue position
   * rather than being pushed to the very back by a typo-then-resend.
   */
  enqueue(sessionId: string, connection: unknown, message: TMessage): { position: number; ahead: number } {
    const existing = this.bySession.get(sessionId)
    if (existing) {
      existing.connection = connection
      existing.message = message
      existing.enqueuedAt = this.now()
      return this.describe(existing)
    }
    const entry: Entry<TMessage> = { sessionId, connection, message, enqueuedAt: this.now() }
    this.entries.push(entry)
    this.bySession.set(sessionId, entry)
    return this.describe(entry)
  }

  private describe(entry: Entry<TMessage>): { position: number; ahead: number } {
    const index = this.entries.indexOf(entry)
    const position = index < 0 ? this.entries.length + 1 : index + 1
    return { position, ahead: position - 1 }
  }

  /** Remove a turn by session (e.g. on disconnect or explicit cancel). */
  remove(sessionId: string): boolean {
    const entry = this.bySession.get(sessionId)
    if (!entry) return false
    const index = this.entries.indexOf(entry)
    if (index >= 0) this.entries.splice(index, 1)
    this.bySession.delete(sessionId)
    return true
  }

  /** Pop the head, or null when empty. */
  dequeue(): QueuedTurn<TMessage> | null {
    const entry = this.entries.shift()
    if (!entry) return null
    this.bySession.delete(entry.sessionId)
    return entry
  }

  peek(): QueuedTurn<TMessage> | null {
    return this.entries[0] ?? null
  }

  /** Recompute every parked turn's position after the head leaves. Returns per-session positions. */
  snapshotPositions(): Array<{ sessionId: string; position: number; ahead: number }> {
    return this.entries.map((entry, index) => ({
      sessionId: entry.sessionId,
      position: index + 1,
      ahead: index,
    }))
  }

  get size(): number {
    return this.entries.length
  }

  has(sessionId: string): boolean {
    return this.bySession.has(sessionId)
  }

  /** The connection a parked turn belongs to, or null when none is queued. */
  connectionFor(sessionId: string): unknown {
    return this.bySession.get(sessionId)?.connection ?? null
  }

  clear(): void {
    this.entries.length = 0
    this.bySession.clear()
  }

  /** Ordered session ids, head first. */
  sessionIds(): string[] {
    return this.entries.map((entry) => entry.sessionId)
  }
}
