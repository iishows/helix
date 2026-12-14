import '../../../preload.ts'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { builtinFastshServer, getMcpConfigsByScope } from './config.js'
import { _setGlobalConfigCacheForTesting } from '../../utils/config.js'

let root: string
let previousLocalAppData: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fastsh-builtin-'))
  previousLocalAppData = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = root
})
afterEach(async () => {
  if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = previousLocalAppData
  _setGlobalConfigCacheForTesting(null)
  await rm(root, { recursive: true, force: true })
})

async function installFakeFastsh() {
  const dir = join(root, 'fastsh')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'fastsh.exe'), '')
}

describe('builtinFastshServer', () => {
  test('returns nothing when fastsh.exe is not installed', () => {
    expect(builtinFastshServer()).toEqual({})
  })

  test('exposes fastsh as a stdio server when the binary exists', async () => {
    await installFakeFastsh()
    const servers = builtinFastshServer()
    expect(Object.keys(servers)).toEqual(['fastsh'])
    expect(servers.fastsh).toMatchObject({
      type: 'stdio',
      command: join(root, 'fastsh', 'fastsh.exe'),
      args: ['mcp'],
    })
  })
})

describe('user-scope MCP config with builtin fastsh', () => {
  test('injects fastsh into the user scope when installed', async () => {
    await installFakeFastsh()
    _setGlobalConfigCacheForTesting({ mcpServers: {} } as never)
    const { servers } = getMcpConfigsByScope('user')
    expect(servers.fastsh).toMatchObject({ scope: 'user', command: join(root, 'fastsh', 'fastsh.exe') })
  })

  test('does not inject fastsh when the binary is absent', () => {
    _setGlobalConfigCacheForTesting({ mcpServers: {} } as never)
    const { servers } = getMcpConfigsByScope('user')
    expect(servers.fastsh).toBeUndefined()
  })

  test('lets an explicit user entry of the same name win', async () => {
    await installFakeFastsh()
    _setGlobalConfigCacheForTesting({
      mcpServers: { fastsh: { type: 'stdio', command: 'C:\\custom\\fastsh.exe', args: ['mcp', '--raw'] } },
    } as never)
    const { servers } = getMcpConfigsByScope('user')
    expect(servers.fastsh).toMatchObject({ command: 'C:\\custom\\fastsh.exe', args: ['mcp', '--raw'] })
  })
})
