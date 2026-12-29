import { Database } from 'bun:sqlite'
import { existsSync } from 'fs'
import { getLocalIndexDatabasePath } from './config.js'
import { getSearchContentDatabasePath } from './searchContentDatabase.js'
import { getTraceIndexDatabasePath } from './traceDatabase.js'

/**
 * Disk reclamation for the three local-index SQLite families.
 *
 * These DBs are opened with `auto_vacuum = INCREMENTAL`, so row deletes move
 * pages to the freelist. Without an explicit reclaim pass the freelist is never
 * released and the file size grows monotonically. This pass:
 *   1. `wal_checkpoint(TRUNCATE)` to fold the WAL back into the main file and
 *      empty the -wal sidecar;
 *   2. on the first run against a pre-existing DB (`auto_vacuum != 2`) a one-time
 *      `VACUUM` converts the file to incremental-auto-vacuum mode;
 *   3. `incremental_vacuum` to return freelist pages to the OS.
 *
 * It opens its own short-lived connections and is best-effort: any failure is
 * reported per-database and never throws, so a busy or locked DB can't break the
 * background sweep.
 */
export type IndexReclaimResult = {
  database: string
  checkpointed: boolean
  converted: boolean
  reclaimed: boolean
  error?: string
}

const RECLAIM_BUSY_TIMEOUT_MS = 5_000

function reclaimDatabase(path: string): IndexReclaimResult {
  const result: IndexReclaimResult = {
    database: path,
    checkpointed: false,
    converted: false,
    reclaimed: false,
  }
  if (!existsSync(path)) return result

  let database: Database | undefined
  try {
    database = new Database(path)
    database.exec(`PRAGMA busy_timeout = ${RECLAIM_BUSY_TIMEOUT_MS}`)
    database.exec('PRAGMA foreign_keys = ON')

    try {
      database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      result.checkpointed = true
    } catch {
      // A busy WAL keeps committed data readable; skip the checkpoint.
    }

    const mode = database
      .query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum')
      .get()?.auto_vacuum
    // auto_vacuum: 0=NONE, 1=FULL, 2=INCREMENTAL. Only NONE needs conversion.
    if (mode === 0) {
      try {
        // The PRAGMA alone is a pending mode change; VACUUM applies it.
        database.exec('PRAGMA auto_vacuum = INCREMENTAL')
        database.exec('VACUUM')
        result.converted = true
      } catch {
        // Skip conversion on a locked DB; retried on the next pass.
      }
    }

    try {
      database.exec('PRAGMA incremental_vacuum')
      result.reclaimed = true
    } catch {
      // Non-fatal.
    }

    try {
      database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // Non-fatal.
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error)
  } finally {
    database?.close(true)
  }

  return result
}

export function reclaimIndexDiskSpace(): IndexReclaimResult[] {
  const paths = [
    getLocalIndexDatabasePath(),
    getSearchContentDatabasePath(),
    getTraceIndexDatabasePath(),
  ]
  return paths.map(reclaimDatabase)
}
