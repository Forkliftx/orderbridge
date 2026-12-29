import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fsMock = vi.hoisted(() => ({
  renameSync: vi.fn(),
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  fsMock.renameSync.mockImplementation((from: string, to: string) => {
    if (to.endsWith('.env')) {
      const err = new Error('resource busy or locked') as NodeJS.ErrnoException
      err.code = 'EBUSY'
      throw err
    }
    return actual.renameSync(from, to)
  })
  return { ...actual, renameSync: fsMock.renameSync }
})

const { upsertEnvKey } = await import('../src/panel/envFile.js')

let tmpDir = ''
let envFile = ''

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'ob-envfile-'))
  envFile = join(tmpDir, '.env')
  fsMock.renameSync.mockClear()
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

describe('envFile: Docker single-file bind-mount', () => {
  it('faller tillbaka till in-place-skrivning vid EBUSY och städar tmp-filen', async () => {
    upsertEnvKey('OB_PS_KEY_SHOP_SE', 'ps-key-12345678', envFile)

    expect(fsMock.renameSync).toHaveBeenCalledTimes(1)
    expect(await readFile(envFile, 'utf8')).toBe('OB_PS_KEY_SHOP_SE=ps-key-12345678\n')
    expect(await readdir(tmpDir)).toEqual(['.env'])
  })
})
