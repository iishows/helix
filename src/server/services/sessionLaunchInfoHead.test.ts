import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionService } from './sessionService.js'

let dir: string
let configBefore: string | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'launch-head-'))
  configBefore = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = dir
})
afterEach(async () => {
  if (configBefore === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = configBefore
  await rm(dir, { recursive: true, force: true })
})

// A session-meta line carrying the launch fields, as the real writer emits.
const meta = (workDir: string) => JSON.stringify({
  type: 'session-meta', uuid: 'meta-1', timestamp: '2026-01-01T00:00:00.000Z',
  workDir, permissionMode: 'default', runtimeModelId: 'm-1', agentProfile: 'standard',
  repository: { repoRoot: workDir, requestedWorkDir: workDir, branch: 'main', worktree: false, worktreePath: null, worktreeSlug: null, worktreeBranch: null },
})
const assistant = (i: number, pad: number) => JSON.stringify({
  type: 'assistant', uuid: `a-${i}`, timestamp: '2026-01-01T00:00:01.000Z',
  message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(pad) }] },
})

it('reads launch info from the head of a >16MB transcript without scanning the whole file', async () => {
  const workDir = '/tmp/some/project'
  const filePath = join(dir, 'big.jsonl')
  // ~20MB of assistant noise after the head meta, so a full scan would be slow.
  const chunk: string[] = [meta(workDir)]
  for (let i = 0; i < 80; i++) chunk.push(assistant(i, 256 * 1024))
  await writeFile(filePath, chunk.join('\n') + '\n')
  const st = await stat(filePath)
  expect(st.size).toBeGreaterThan(16 * 1024 * 1024)

  const svc = new SessionService()
  const info = await (svc as unknown as {
    getSessionLaunchInfoFromHead: (f: string, p: string, s: { size: number }) => Promise<{ workDir: string; repository?: unknown; permissionMode?: string; runtimeModelId?: string; transcriptMessageCount: number }>
  }).getSessionLaunchInfoFromHead(filePath, workDir, st)

  expect(info.workDir).toBe(workDir)
  expect(info.permissionMode).toBe('default')
  expect(info.runtimeModelId).toBe('m-1')
  // Head sees messages, so the "has history" signal is positive.
  expect(info.transcriptMessageCount).toBeGreaterThan(0)
})

it('derives a list summary from the head of a >16MB transcript, with mtime for ordering', async () => {
  const workDir = '/tmp/some/project'
  const filePath = join(dir, 'big-list.jsonl')
  const chunk: string[] = [
    JSON.stringify({ type: 'user', uuid: 'u-0', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hello world task' } }),
    meta(workDir),
  ]
  for (let i = 0; i < 80; i++) chunk.push(assistant(i, 256 * 1024))
  await writeFile(filePath, chunk.join('\n') + '\n')
  const st = await stat(filePath)
  expect(st.size).toBeGreaterThan(16 * 1024 * 1024)

  const svc = new SessionService()
  const projection = await (svc as unknown as {
    getMetadataProjection: (f: string, p: string) => Promise<{ summary: { title: string; messageCount: number; modifiedAt: string; workDir: string } }>
  }).getMetadataProjection(filePath, workDir)

  // Title comes from the head; count is a positive "has history" signal; ordering
  // falls back to the exact file mtime.
  expect(projection.summary.title).toContain('hello world task')
  expect(projection.summary.messageCount).toBeGreaterThan(0)
  expect(projection.summary.modifiedAt).toBe(st.mtime.toISOString())
  expect(projection.summary.workDir).toBe(workDir)
})
