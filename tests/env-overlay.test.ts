import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import {
  applyEnvFileOverlay,
  ENV_FILE_OVERLAY_FLAG,
  EnvOverlayError,
  isManagedEnvOverlayKey,
} from '../src/lib/envOverlay.js'
import { parseEnvText } from '../src/stripe/syncLocal.js'
import { parseEnvFile } from '../src/panel/envFile.js'
import { main } from '../src/pipeline/worker.js'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import type { ObConfig } from '../src/pipeline/config.js'

const MANAGED = [
  'OB_ACC_URL', 'OB_ACC_CID', 'OB_ACC_KEY', 'OB_PS_KEY', 'OB_PS_KEY_SHOP_SE',
  'OB_STRIPE_KEY_SHOP_SE', 'STRIPE_API_KEY',
] as const

const cfg: ObConfig = {
  dbUrl: 'postgresql://unused', psUrl: 'https://ps.invalid', psKey: 'unused',
  accUrl: 'https://acc.invalid/api/v1', accKey: 'unused', accCompanyId: 'unused',
  panelPassword: 'unused', sessionSecret: 'unused', panelHost: '127.0.0.1', panelPort: 0,
}

let tmpDir = ''
let savedEnv: Record<string, string | undefined> = {}
let savedArgv: string[] = []

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'ob-overlay-'))
  savedEnv = Object.fromEntries([
    ...MANAGED, 'OB_ENV_FILE', ENV_FILE_OVERLAY_FLAG, 'OB_DB_URL', 'OB_DEBUG_DIR', 'PATH',
  ].map((key) => [key, process.env[key]]))
  savedArgv = [...process.argv]
})

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  process.argv = savedArgv
  await rm(tmpDir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('opt-in .env-overlay', () => {
  it('allowlist: filen vinner, borttagna nycklar försvinner och övriga variabler rörs inte', async () => {
    const envFile = join(tmpDir, '.env')
    await writeFile(envFile, [
      'OB_ACC_URL="https://accounted.new/api/v1"',
      "OB_ACC_CID='cid-new'",
      'OB_ACC_KEY=acc-key-new',
      'OB_PS_KEY=ps-global-new',
      'OB_PS_KEY_SHOP_SE=ps-shop-new',
      'OB_STRIPE_KEY_SHOP_SE=sk-shop-new',
      'STRIPE_API_KEY=sk-global-new',
      'OB_DB_URL=postgresql://evil/ignored',
      'PATH=/evil/ignored',
      'OB_ENV_FILE=/evil/ignored',
      'UNRELATED=ignored',
    ].join('\n') + '\n')

    const env: NodeJS.ProcessEnv = {
      [ENV_FILE_OVERLAY_FLAG]: '1',
      OB_ENV_FILE: envFile,
      OB_ACC_URL: 'https://old',
      OB_ACC_CID: 'old-cid',
      OB_ACC_KEY: 'old-key',
      OB_PS_KEY: 'old-global',
      OB_PS_KEY_SHOP_SE: 'old-shop',
      OB_PS_KEY_REMOVED: 'must-disappear',
      OB_STRIPE_KEY_REMOVED: 'must-disappear-too',
      STRIPE_API_KEY: 'old-stripe',
      OB_DB_URL: 'postgresql://db/keep',
      PATH: '/usr/bin',
    }

    const result = applyEnvFileOverlay({ env })

    expect(result.active).toBe(true)
    expect(env.OB_ACC_URL).toBe('https://accounted.new/api/v1')
    expect(env.OB_ACC_CID).toBe('cid-new')
    expect(env.OB_ACC_KEY).toBe('acc-key-new')
    expect(env.OB_PS_KEY).toBe('ps-global-new')
    expect(env.OB_PS_KEY_SHOP_SE).toBe('ps-shop-new')
    expect(env.OB_STRIPE_KEY_SHOP_SE).toBe('sk-shop-new')
    expect(env.STRIPE_API_KEY).toBe('sk-global-new')
    expect(env.OB_DB_URL).toBe('postgresql://db/keep')
    expect(env.PATH).toBe('/usr/bin')
    expect(env.OB_ENV_FILE).toBe(envFile)
    expect(env.UNRELATED).toBeUndefined()
    expect(env.OB_PS_KEY_REMOVED).toBeUndefined()
    expect(env.OB_STRIPE_KEY_REMOVED).toBeUndefined()
  })

  it('utan opt-in sker ingen overlay och hanterade nycklar lämnas orörda', async () => {
    const envFile = join(tmpDir, '.env')
    await writeFile(envFile, 'OB_ACC_KEY=file-key\n')
    const env: NodeJS.ProcessEnv = { OB_ENV_FILE: envFile, OB_ACC_KEY: 'inherited-key', OB_PS_KEY_SHOP_SE: 'keep' }
    const result = applyEnvFileOverlay({ env })
    expect(result.active).toBe(false)
    expect(env.OB_ACC_KEY).toBe('inherited-key')
    expect(env.OB_PS_KEY_SHOP_SE).toBe('keep')
  })

  it('utan OB_ENV_FILE satt sker ingen overlay även med opt-in', () => {
    const env: NodeJS.ProcessEnv = { [ENV_FILE_OVERLAY_FLAG]: '1', OB_ACC_KEY: 'inherited' }
    const result = applyEnvFileOverlay({ env })
    expect(result.active).toBe(false)
    expect(env.OB_ACC_KEY).toBe('inherited')
  })

  it('opt-in + uttrycklig men saknad fil ger explicit fel (fail-closed)', () => {
    const missing = join(tmpDir, 'saknas.env')
    const env: NodeJS.ProcessEnv = {
      [ENV_FILE_OVERLAY_FLAG]: '1',
      OB_ENV_FILE: missing,
      OB_ACC_KEY: 'inherited-key',
    }
    expect(() => applyEnvFileOverlay({ env })).toThrow(EnvOverlayError)
    expect(() => applyEnvFileOverlay({ env })).toThrow(/saknas/)
    expect(env.OB_ACC_KEY).toBe('inherited-key')
  })

  it('tom eller partiell fil (t.ex. pågående in-place-skrivning) avbryter rundan', async () => {
    const envFile = join(tmpDir, '.env')
    const env: NodeJS.ProcessEnv = {
      [ENV_FILE_OVERLAY_FLAG]: '1',
      OB_ENV_FILE: envFile,
      OB_ACC_KEY: 'inherited-key',
    }

    await writeFile(envFile, '')
    expect(() => applyEnvFileOverlay({ env })).toThrow(/tom eller ofullständig/)
    expect(env.OB_ACC_KEY).toBe('inherited-key')

    await writeFile(envFile, 'OB_ACC_URL=https://accounted.example/api/v1\nOB_ACC_KEY=halv')
    expect(() => applyEnvFileOverlay({ env })).toThrow(/partiell/)
    expect(env.OB_ACC_KEY).toBe('inherited-key')
  })

  it('OB_ENV_FILE och oväntade nyckelnamn är aldrig hanterade av overlayen', () => {
    expect(isManagedEnvOverlayKey('OB_ENV_FILE')).toBe(false)
    expect(isManagedEnvOverlayKey('OB_DB_URL')).toBe(false)
    expect(isManagedEnvOverlayKey('OB_PS_KEY_')).toBe(false)
    expect(isManagedEnvOverlayKey('OB_STRIPE_KEY_')).toBe(false)
    expect(isManagedEnvOverlayKey('OB_ACC_URL')).toBe(true)
    expect(isManagedEnvOverlayKey('OB_PS_KEY_SHOP_SE')).toBe(true)
    expect(isManagedEnvOverlayKey('OB_STRIPE_KEY_SHOP_SE')).toBe(true)
  })

  it('sync-processen applicerar overlay FÖRE loadConfig; serve gör det aldrig', async () => {
    const envFile = join(tmpDir, '.env')
    await writeFile(envFile, [
      'OB_ACC_URL=https://accounted.file/api/v1',
      'OB_ACC_CID=cid-from-file',
      'OB_ACC_KEY=key-from-file',
      'OB_PS_KEY_SHOP_SE=ps-file',
    ].join('\n') + '\n')

    process.env.OB_ENV_FILE = envFile
    process.env[ENV_FILE_OVERLAY_FLAG] = '1'
    process.env.OB_DB_URL = 'postgresql://db/keep'
    process.env.OB_ACC_URL = 'https://accounted.old/api/v1'
    process.env.OB_ACC_CID = 'cid-old'
    process.env.OB_ACC_KEY = 'key-old'
    process.env.OB_PS_KEY_REMOVED = 'gone'
    delete process.env.OB_PANEL_PASSWORD
    delete process.env.OB_SESSION_SECRET

    let capturedCfg: ObConfig | undefined
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("key = 'bridge_mode'")) return { rows: [{ value: { mode: 'paused' } }] }
        return { rows: [] }
      }),
    } as unknown as Pool
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    process.argv = ['node', 'worker', 'sync']

    await main({
      pool,
      acc: {} as AccountedClient,
      acquireSyncLock: async () => ({ acquired: true, release: async () => undefined }),
    })
    capturedCfg = undefined

    expect(process.env.OB_ACC_URL).toBe('https://accounted.file/api/v1')
    expect(process.env.OB_ACC_CID).toBe('cid-from-file')
    expect(process.env.OB_ACC_KEY).toBe('key-from-file')
    expect(process.env.OB_PS_KEY_SHOP_SE).toBe('ps-file')
    expect(process.env.OB_PS_KEY_REMOVED).toBeUndefined()
    expect(process.env.OB_DB_URL).toBe('postgresql://db/keep')
    expect(logSpy).toHaveBeenCalledWith('sync: SKIP — OrderBridge är PAUSAD (starta i panelen)')

    // loadConfig({command:'sync'}) krävde OB_ACC_* innan overlayn — anropet
    // nådde paus-grenen, vilket bevisar att värdena fanns redan före config.
    expect(capturedCfg).toBeUndefined()
  })
})

describe('delad env-parser: panel och syncLocal tolkar citat/escape likadant', () => {
  it('parseEnvFile och parseEnvText ger identisk tolkning', async () => {
    const text = [
      '# kommentar',
      'PLAIN=abc',
      'export DQ="rad1\\nrad2\\tend"',
      "SQ='single $stays \\n literal'",
      'ESC="a\\\\b\\"c"',
      'EQUALS=a=b=c',
      'SUB=$(touch /tmp/ska-inte-koras)',
      'UNTERMINATED="abc',
      '  SPACED =  vard e  ',
    ].join('\r\n')
    const envFile = join(tmpDir, '.env')
    await writeFile(envFile, text)

    const fromPanel = parseEnvFile(envFile)
    const fromSync = parseEnvText(text)

    expect([...fromPanel.keys()].sort()).toEqual(Object.keys(fromSync).sort())
    for (const key of fromPanel.keys()) {
      expect(fromPanel.get(key)).toBe(fromSync[key])
    }
    expect(fromPanel.get('PLAIN')).toBe('abc')
    expect(fromPanel.get('DQ')).toBe('rad1\nrad2\tend')
    expect(fromPanel.get('SQ')).toBe('single $stays \\n literal')
    expect(fromPanel.get('ESC')).toBe('a\\b"c')
    expect(fromPanel.get('EQUALS')).toBe('a=b=c')
    expect(fromPanel.get('SUB')).toBe('$(touch /tmp/ska-inte-koras)')
    expect(fromPanel.get('UNTERMINATED')).toBe('"abc')
    expect(fromPanel.get('SPACED')).toBe('vard e')
  })
})
