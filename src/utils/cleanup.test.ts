import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { cleanupOldFileHistoryBackups } from './cleanup.js'
import {
  cleanupOldTraceFiles,
  clearTraceCaptureStateForTests,
} from '../server/services/traceCaptureService.js'

const DAY_MS = 24 * 60 * 60 * 1000

let originalConfigDir: string | undefined
let tmpDir: string

beforeEach(async () => {
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  tmpDir = await mkdtemp(join(tmpdir(), 'cleanup-disk-'))
  process.env.CLAUDE_CONFIG_DIR = tmpDir
})

afterEach(async () => {
  // Close the trace-index sqlite the cleanup sweep opens, or rm hits EBUSY.
  clearTraceCaptureStateForTests()
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  await rm(tmpDir, { recursive: true, force: true })
})

async function setAge(path: string, days: number): Promise<void> {
  const when = new Date(Date.now() - days * DAY_MS)
  await utimes(path, when, when)
}

describe('cleanupOldFileHistoryBackups', () => {
  test('prunes stale per-file backups inside a recently-touched session dir', async () => {
    const sessionDir = join(tmpDir, 'file-history', 'session-a')
    await mkdir(sessionDir, { recursive: true })
    const stale = join(sessionDir, 'abcdef0123456789@v2')
    const fresh = join(sessionDir, 'abcdef0123456789@v3')
    await writeFile(stale, 'old-boundary')
    await writeFile(fresh, 'new-boundary')
    await setAge(stale, 40)
    await setAge(sessionDir, 0) // resume keeps the dir recent; only the file is stale

    const result = await cleanupOldFileHistoryBackups()

    expect(result.messages).toBe(1)
    await expect(stat(stale)).rejects.toThrow()
    // The fresh backup in the still-active session is preserved.
    expect((await stat(fresh)).size).toBeGreaterThan(0)
    expect((await stat(sessionDir)).isDirectory()).toBe(true)
  })

  test('drops an emptied session dir after pruning its only stale backup', async () => {
    const sessionDir = join(tmpDir, 'file-history', 'session-empty')
    await mkdir(sessionDir, { recursive: true })
    const stale = join(sessionDir, 'deadbeefdeadbeef@v1-completed-xyz')
    await writeFile(stale, 'x')
    await setAge(stale, 40)
    await setAge(sessionDir, 0)

    const result = await cleanupOldFileHistoryBackups()

    expect(result.messages).toBe(1)
    await expect(stat(sessionDir)).rejects.toThrow()
  })

  test('removes a wholly stale session dir in one pass', async () => {
    const sessionDir = join(tmpDir, 'file-history', 'session-old')
    await mkdir(sessionDir, { recursive: true })
    const file = join(sessionDir, 'abcdef0123456789@v1')
    await writeFile(file, 'x')
    await setAge(file, 40)
    await setAge(sessionDir, 40)

    const result = await cleanupOldFileHistoryBackups()

    expect(result.messages).toBe(1)
    await expect(stat(sessionDir)).rejects.toThrow()
  })
})

describe('cleanupOldTraceFiles', () => {
  async function writeTrace(sessionId: string, bytes: number, ageDays: number): Promise<string> {
    const dir = join(tmpDir, 'cc-haha', 'traces')
    await mkdir(dir, { recursive: true })
    const path = join(dir, `${sessionId}.jsonl`)
    await writeFile(path, 'x'.repeat(bytes))
    if (ageDays > 0) await setAge(path, ageDays)
    return path
  }

  test('deletes trace files older than the cutoff, keeps fresh ones', async () => {
    const stale = await writeTrace('session-old', 10, 40)
    const fresh = await writeTrace('session-new', 10, 0)

    const result = await cleanupOldTraceFiles(new Date(Date.now() - 30 * DAY_MS))

    expect(result.deleted).toBe(1)
    expect(result.errors).toBe(0)
    await expect(stat(stale)).rejects.toThrow()
    expect((await stat(fresh)).size).toBe(10)
  })

  test('caps the corpus by deleting oldest files first', async () => {
    const oldest = await writeTrace('a-oldest', 40, 5)
    const middle = await writeTrace('b-middle', 40, 3)
    const newest = await writeTrace('c-newest', 40, 1)

    // Nothing is age-expired. 120 bytes total, 100-byte cap: evicting the
    // single oldest file (40) brings the corpus to 80, within budget.
    const result = await cleanupOldTraceFiles(new Date(Date.now() - 30 * DAY_MS), 100)

    expect(result.deleted).toBe(1)
    expect(result.errors).toBe(0)
    await expect(stat(oldest)).rejects.toThrow()
    expect((await stat(middle)).size).toBe(40)
    expect((await stat(newest)).size).toBe(40)
  })

  test('is a no-op when the traces directory does not exist', async () => {
    const result = await cleanupOldTraceFiles(new Date())
    expect(result).toEqual({ deleted: 0, errors: 0 })
  })
})
