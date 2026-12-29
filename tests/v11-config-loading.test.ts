/**
 * Verifierar kommandospecifik konfiguration. migrate (och ingest) behöver bara
 * DB-anslutning; sync behöver DB + Accounted men inte panelnycklar eller global
 * OB_PS_KEY; serve kräver panelnycklarna. Standardanropet loadConfig() behåller
 * fullkraven. Saknade variabler ska kasta tydligt fel i bibliotekskoden i
 * stället för process.exit.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'

const mocks = vi.hoisted(() => ({
  pools: [] as Array<{ connectionString: string; max?: number }>,
  poolEnd: vi.fn(async () => undefined),
  runMigrations: vi.fn(async () => ({
    applied: ['019_stripe_payouts_grants_rls.sql'],
    baselined: [],
    skipped: [],
  })),
}))

vi.mock('pg', () => ({
  Pool: class {
    constructor(opts: { connectionString: string; max?: number }) { mocks.pools.push(opts) }
    query = vi.fn(async () => ({ rows: [] }))
    end = mocks.poolEnd
  },
}))

vi.mock('../src/lib/debugLog.js', () => ({
  installConsoleTee: vi.fn(),
}))

vi.mock('../src/lib/migrationRunner.js', () => ({
  runMigrations: mocks.runMigrations,
}))

const { loadConfig, loadDbConfig, loadMigrateConfig } = await import('../src/pipeline/config.js')
const { main } = await import('../src/pipeline/worker.js')

const COMPLETE_ENV = {
  OB_DB_URL: 'postgresql://orderbridge_app:secret@127.0.0.1:5432/postgres',
  OB_PS_URL: 'https://shop.example.se',
  OB_PS_KEY: 'ps-key-123',
  OB_ACC_URL: 'http://127.0.0.1:3000/api/v1',
  OB_ACC_KEY: 'acc-key-123',
  OB_ACC_CID: 'company-123',
  OB_PANEL_PASSWORD: 'panel-password-123',
  OB_SESSION_SECRET: 'session-secret-123',
  OB_PANEL_HOST: '0.0.0.0',
  OB_PANEL_PORT: '3001',
} as const

const REQUIRED_KEYS = [
  'OB_DB_URL',
  'OB_PS_URL',
  'OB_PS_KEY',
  'OB_ACC_URL',
  'OB_ACC_KEY',
  'OB_ACC_CID',
  'OB_PANEL_PASSWORD',
  'OB_SESSION_SECRET',
] as const

const SYNC_REQUIRED_KEYS = ['OB_DB_URL', 'OB_ACC_URL', 'OB_ACC_KEY', 'OB_ACC_CID'] as const
const SYNC_OPTIONAL_KEYS = [
  'OB_PS_URL',
  'OB_PS_KEY',
  'OB_PANEL_PASSWORD',
  'OB_SESSION_SECRET',
] as const

const ENV_KEYS = [...Object.keys(COMPLETE_ENV), 'OB_MIGRATE_DB_URL'] as const
let originalEnv: Record<string, string | undefined>
let originalArgv: string[]

beforeEach(() => {
  originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  originalArgv = [...process.argv]
  for (const key of ENV_KEYS) delete process.env[key]
  mocks.pools.length = 0
  mocks.poolEnd.mockClear()
  mocks.runMigrations.mockClear()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
  process.argv = originalArgv
  vi.restoreAllMocks()
})

const forbidExit = () => vi.spyOn(process, 'exit').mockImplementation((() => {
  throw new Error('process.exit ska inte anropas i bibliotekskod')
}) as never)
const lockStub = async () => ({ acquired: true, release: async () => undefined })

describe('V11: kommandospecifik konfiguration', () => {
  it('migrate: kör med endast OB_DB_URL (inga PS-/Accounted-/panelvariabler)', async () => {
    process.env.OB_DB_URL = COMPLETE_ENV.OB_DB_URL
    process.argv = ['node', 'ob', 'migrate']
    const exitSpy = forbidExit()

    await main()

    expect(exitSpy).not.toHaveBeenCalled()
    expect(mocks.pools).toContainEqual({ connectionString: COMPLETE_ENV.OB_DB_URL, max: 1 })
    expect(mocks.runMigrations).toHaveBeenCalledTimes(1)
    expect(mocks.runMigrations).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      adminDsn: false,
      freshBaselineFile: join(process.cwd(), 'migrations', 'baseline', '001_baseline.sql'),
    }))
    expect(mocks.poolEnd).toHaveBeenCalledTimes(1)
  })

  it('migrate: saknad OB_DB_URL kastar tydligt fel (ingen process.exit)', async () => {
    process.argv = ['node', 'ob', 'migrate']
    const exitSpy = forbidExit()

    await expect(main()).rejects.toThrow('saknar env: OB_DB_URL')
    expect(exitSpy).not.toHaveBeenCalled()
    expect(mocks.pools).toHaveLength(0)
  })

  it('loadDbConfig: kräver bara OB_DB_URL', () => {
    process.env.OB_DB_URL = COMPLETE_ENV.OB_DB_URL
    expect(loadDbConfig()).toEqual({ dbUrl: COMPLETE_ENV.OB_DB_URL })
  })

  it('loadMigrateConfig: OB_MIGRATE_DB_URL väljs före OB_DB_URL och markerar admin-DSN', () => {
    process.env.OB_DB_URL = COMPLETE_ENV.OB_DB_URL
    process.env.OB_MIGRATE_DB_URL = 'postgresql://postgres:owner@127.0.0.1:5433/obtest'
    expect(loadMigrateConfig()).toEqual({
      dbUrl: 'postgresql://postgres:owner@127.0.0.1:5433/obtest',
      adminDsn: true,
    })
  })

  it('migrate: använder OB_MIGRATE_DB_URL och skickar adminDsn=true till runMigrations', async () => {
    process.env.OB_DB_URL = COMPLETE_ENV.OB_DB_URL
    process.env.OB_MIGRATE_DB_URL = 'postgresql://postgres:owner@127.0.0.1:5433/obtest'
    process.argv = ['node', 'ob', 'migrate']

    await main()

    expect(mocks.pools).toContainEqual({
      connectionString: 'postgresql://postgres:owner@127.0.0.1:5433/obtest',
      max: 1,
    })
    expect(mocks.runMigrations).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      adminDsn: true,
    }))
  })
})

describe('V11: worker/sync behåller samma krav och resultat', () => {
  it('komplett env ger oförändrad loadConfig', () => {
    Object.assign(process.env, COMPLETE_ENV)
    expect(loadConfig()).toEqual({
      dbUrl: COMPLETE_ENV.OB_DB_URL,
      psUrl: COMPLETE_ENV.OB_PS_URL,
      psKey: COMPLETE_ENV.OB_PS_KEY,
      accUrl: COMPLETE_ENV.OB_ACC_URL,
      accKey: COMPLETE_ENV.OB_ACC_KEY,
      accCompanyId: COMPLETE_ENV.OB_ACC_CID,
      panelPassword: COMPLETE_ENV.OB_PANEL_PASSWORD,
      sessionSecret: COMPLETE_ENV.OB_SESSION_SECRET,
      panelHost: COMPLETE_ENV.OB_PANEL_HOST,
      panelPort: 3001,
    })
  })

  it('standardvärden för panelHost/panelPort är oförändrade', () => {
    for (const key of REQUIRED_KEYS) process.env[key] = COMPLETE_ENV[key]
    const cfg = loadConfig()
    expect(cfg.panelHost).toBe('127.0.0.1')
    expect(cfg.panelPort).toBe(3001)
  })

  it('komplett env går igenom main() för sync som tidigare', async () => {
    Object.assign(process.env, COMPLETE_ENV)
    process.argv = ['node', 'ob', 'sync']
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("key = 'bridge_mode'")) return { rows: [{ value: { mode: 'paused' } }] }
        throw new Error(`oväntad query: ${sql}`)
      }),
      end: vi.fn(async () => undefined),
    }
    const exitSpy = forbidExit()

    await main({ pool: pool as unknown as Pool, acquireSyncLock: lockStub })

    expect(exitSpy).not.toHaveBeenCalled()
    expect(pool.query).toHaveBeenCalledWith("SELECT value FROM orderbridge.settings WHERE key = 'bridge_mode'")
  })

  it.each(REQUIRED_KEYS)('loadConfig() (full/default): saknad %s kastar som tidigare', (missing) => {
    Object.assign(process.env, COMPLETE_ENV)
    delete process.env[missing]
    expect(() => loadConfig()).toThrow(`saknar env: ${missing}`)
  })

  it.each(SYNC_REQUIRED_KEYS)('sync: saknad %s kastar tydligt fel (ingen process.exit)', async (missing) => {
    Object.assign(process.env, COMPLETE_ENV)
    delete process.env[missing]
    process.argv = ['node', 'ob', 'sync']
    const pool = { query: vi.fn(), end: vi.fn(async () => undefined) }
    const exitSpy = forbidExit()

    await expect(main({ pool: pool as unknown as Pool })).rejects.toThrow(`saknar env: ${missing}`)
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it.each(SYNC_OPTIONAL_KEYS)('sync: klarar sig utan %s (per-butiksnyckel/panel krävs inte)', async (optional) => {
    Object.assign(process.env, COMPLETE_ENV)
    delete process.env[optional]
    process.argv = ['node', 'ob', 'sync']
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("key = 'bridge_mode'")) return { rows: [{ value: { mode: 'paused' } }] }
        throw new Error(`oväntad query: ${sql}`)
      }),
      end: vi.fn(async () => undefined),
    }

    await expect(main({ pool: pool as unknown as Pool, acquireSyncLock: lockStub })).resolves.toBeUndefined()
    expect(pool.query).toHaveBeenCalledWith("SELECT value FROM orderbridge.settings WHERE key = 'bridge_mode'")
  })

  it('loadConfig({ command: sync }) returnerar tomma valfria PS-/panelfält men behåller env-värden när de finns', () => {
    delete process.env.OB_PS_KEY
    delete process.env.OB_PS_URL
    delete process.env.OB_PANEL_PASSWORD
    delete process.env.OB_SESSION_SECRET
    Object.assign(process.env, {
      OB_DB_URL: COMPLETE_ENV.OB_DB_URL,
      OB_ACC_URL: COMPLETE_ENV.OB_ACC_URL,
      OB_ACC_KEY: COMPLETE_ENV.OB_ACC_KEY,
      OB_ACC_CID: COMPLETE_ENV.OB_ACC_CID,
    })
    const cfg = loadConfig({ command: 'sync' })
    expect(cfg.dbUrl).toBe(COMPLETE_ENV.OB_DB_URL)
    expect(cfg.psKey).toBe('')
    expect(cfg.psUrl).toBe('')
    expect(cfg.panelPassword).toBe('')
    expect(cfg.sessionSecret).toBe('')
  })

  it('serve: saknade panelvariabler kastar fel', () => {
    Object.assign(process.env, COMPLETE_ENV)
    delete process.env.OB_PANEL_PASSWORD
    expect(() => loadConfig({ command: 'serve' })).toThrow('saknar env: OB_PANEL_PASSWORD')

    Object.assign(process.env, COMPLETE_ENV)
    delete process.env.OB_SESSION_SECRET
    expect(() => loadConfig({ command: 'serve' })).toThrow('saknar env: OB_SESSION_SECRET')
  })

  it('strict-läge förbjuder mallvärden men default är oförändrat och blockerar inte prod', () => {
    Object.assign(process.env, COMPLETE_ENV, {
      OB_PANEL_PASSWORD: 'byttmig',
      OB_SESSION_SECRET: 'slumpad-lång-sträng',
    })
    expect(() => loadConfig()).not.toThrow()
    expect(() => loadConfig({ strict: true })).toThrow('mallvärdet')

    Object.assign(process.env, COMPLETE_ENV, { OB_SESSION_SECRET: '' })
    expect(() => loadConfig({ strict: true })).toThrow('OB_SESSION_SECRET saknas eller är tom')
  })
})

describe('V11: dokumentation av env-variabler', () => {
  const root = process.cwd()
  const envExample = readFileSync(join(root, '.env.example'), 'utf8')
  // Paritetskontrollen mot dokumentationsfilen hoppas över när filen saknas i
  // distributionen.
  const docsPath = join(root, 'docs', 'SECRETS.md')
  const docs = existsSync(docsPath) ? readFileSync(docsPath, 'utf8') : ''
  const envNames = new Set([...envExample.matchAll(/^([A-Z_][A-Z0-9_]*)=/gm)].map((m) => m[1] ?? ''))

  it('.env.example innehåller alla variabler koden kräver', () => {
    for (const key of REQUIRED_KEYS) {
      expect(envNames.has(key), `saknar ${key} i .env.example`).toBe(true)
    }
  })

  it('.env.example använder OB_SESSION_SECRET och inte OB_PANEL_SESSION_SECRET', () => {
    expect(envExample).toContain('OB_SESSION_SECRET=')
    expect(envExample).not.toContain('OB_PANEL_SESSION_SECRET')
  })

  it.skipIf(docs === '')('docs/SECRETS.md använder OB_SESSION_SECRET och inte OB_PANEL_SESSION_SECRET', () => {
    expect(docs).toContain('OB_SESSION_SECRET')
    expect(docs).not.toContain('OB_PANEL_SESSION_SECRET')
  })
})
