import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdir, mkdtemp, rm, stat } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { reclaimIndexDiskSpace } from './reclaim.js'

let originalConfigDir: string | undefined
let tmpDir: string

beforeEach(async () => {
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  tmpDir = await mkdtemp(join(tmpdir(), 'reclaim-'))
  process.env.CLAUDE_CONFIG_DIR = tmpDir
})

afterEach(async () => {
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  await rm(tmpDir, { recursive: true, force: true })
})

function dbPath(name: string): string {
  return join(tmpDir, 'cc-haha', 'db', name)
}

async function seedBlobDb(path: string): Promise<void> {
  await mkdir(join(tmpDir, 'cc-haha', 'db'), { recursive: true })
  const db = new Database(path)
  // Default (NONE) auto_vacuum to mimic a pre-existing DB.
  db.exec('PRAGMA auto_vacuum = NONE')
  db.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, body TEXT)')
  const insert = db.query('INSERT INTO blobs (body) VALUES (?)')
  for (let i = 0; i < 400; i++) insert.run('x'.repeat(4096))
  db.exec('DELETE FROM blobs')
  db.close(true)
}

describe('reclaimIndexDiskSpace', () => {
  test('skips missing databases without error', () => {
    const results = reclaimIndexDiskSpace()
    expect(results).toHaveLength(3)
    for (const result of results) {
      expect(result.error).toBeUndefined()
      expect(result.converted).toBe(false)
    }
  })

  test('converts a pre-existing NONE-auto-vacuum DB and reclaims freed pages', async () => {
    const localIndex = dbPath('index-v1.sqlite')
    await seedBlobDb(localIndex)
    const freedBytes = (await stat(localIndex)).size
    expect(freedBytes).toBeGreaterThan(0)

    const results = reclaimIndexDiskSpace()
    const target = results.find(r => r.database === localIndex)
    expect(target).toBeDefined()
    expect(target?.error).toBeUndefined()
    expect(target?.converted).toBe(true)

    // The one-time VACUUM after deleting every row shrinks the file sharply.
    const shrunk = (await stat(localIndex)).size
    expect(shrunk).toBeLessThan(freedBytes)

    const check = new Database(localIndex)
    const mode = check.query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum').get()?.auto_vacuum
    check.close(true)
    expect(mode).toBe(2) // INCREMENTAL
  })
})
