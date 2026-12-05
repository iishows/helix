import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, readdir, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionService } from './sessionService.js'

let configDir: string
let workDir: string
let originalConfigDir: string | undefined

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), 'archive-sessions-'))
  workDir = await mkdtemp(join(tmpdir(), 'archive-workdir-'))
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
})

afterEach(async () => {
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  await rm(configDir, { recursive: true, force: true })
  await rm(workDir, { recursive: true, force: true })
})

async function seedSession(service: SessionService): Promise<{ sessionId: string; filePath: string }> {
  const { sessionId } = await service.createSession(workDir)
  // Append a couple of messages so the transcript is non-trivial.
  const found = await service.findSessionFile(sessionId)
  await writeFile(found!.filePath, [
    JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hello' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }),
  ].join('\n') + '\n', 'utf-8')
  return { sessionId, filePath: found!.filePath }
}

test('archive moves the transcript + file-history out of projects and records meta', async () => {
  const service = new SessionService()
  const { sessionId, filePath } = await seedSession(service)
  // Give it a file-history directory to move.
  const fhDir = join(configDir, 'file-history', sessionId)
  await mkdir(fhDir, { recursive: true })
  await writeFile(join(fhDir, 'snapshot1'), 'v1', 'utf-8')

  const meta = await service.archiveSession(sessionId)

  // Gone from projects, present in archive, meta written.
  expect(existsSync(filePath)).toBe(false)
  const archivedDir = join(configDir, 'cc-haha', 'archived-sessions', sessionId)
  expect(existsSync(join(archivedDir, 'transcript.jsonl'))).toBe(true)
  expect(existsSync(join(archivedDir, 'file-history', 'snapshot1'))).toBe(true)
  expect(existsSync(join(archivedDir, 'meta.json'))).toBe(true)
  expect(meta.sessionId).toBe(sessionId)
  expect(meta.hasFileHistory).toBe(true)
  expect(meta.transcriptBytes).toBeGreaterThan(0)

  // No longer discoverable as a live session.
  const summary = await service.listSessions({ limit: 50, offset: 0, project: workDir })
  expect(summary.sessions.some((s) => s.id === sessionId)).toBe(false)

  const archived = await service.listArchivedSessions()
  expect(archived.map((a) => a.sessionId)).toEqual([sessionId])
})

test('restore moves the transcript + file-history back and drops the archive', async () => {
  const service = new SessionService()
  const { sessionId } = await seedSession(service)
  const fhDir = join(configDir, 'file-history', sessionId)
  await mkdir(fhDir, { recursive: true })
  await writeFile(join(fhDir, 'snap'), 'v', 'utf-8')

  await service.archiveSession(sessionId)
  await service.restoreArchivedSession(sessionId)

  const restored = await service.findSessionFile(sessionId)
  expect(restored).not.toBeNull()
  expect(existsSync(restored!.filePath)).toBe(true)
  expect(existsSync(join(configDir, 'file-history', sessionId, 'snap'))).toBe(true)
  // Archive entry is gone.
  expect(existsSync(join(configDir, 'cc-haha', 'archived-sessions', sessionId))).toBe(false)
  expect((await service.listArchivedSessions()).length).toBe(0)
})

test('delete permanently removes an archived session but leaves it restorable-checked', async () => {
  const service = new SessionService()
  const { sessionId } = await seedSession(service)
  await service.archiveSession(sessionId)

  await service.deleteArchivedSession(sessionId)
  expect(existsSync(join(configDir, 'cc-haha', 'archived-sessions', sessionId))).toBe(false)
  await expect(service.deleteArchivedSession(sessionId)).rejects.toThrow()
})

test('list and restore reject unknown / malformed ids', async () => {
  const service = new SessionService()
  expect(await service.listArchivedSessions()).toEqual([])
  await expect(service.restoreArchivedSession('not-a-real-session')).rejects.toThrow()
  await expect(service.archiveSession('00000000-0000-0000-0000-000000000000')).rejects.toThrow()
})
