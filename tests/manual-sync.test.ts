import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import type { ObConfig } from '../src/pipeline/config.js'
import { main, rescanStoreChild, runSyncForOrderChild } from '../src/pipeline/worker.js'
import { buildManualSyncChildEnv, startManualSync } from '../src/pipeline/manualSync.js'
import { buildPanelServer } from '../src/panel/server.js'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'

const cfg: ObConfig = {
  dbUrl: 'postgresql://unused', psUrl: 'https://ps.invalid', psKey: 'unused',
  accUrl: 'https://acc.invalid/api/v1', accKey: 'unused', accCompanyId: 'unused',
  panelPassword: 'panel-secret', sessionSecret: 'session-secret',
  panelHost: '127.0.0.1', panelPort: 0,
}

const RUN_ID = '11111111-1111-4111-8111-111111111111'
const originalArgv = process.argv

afterEach(() => {
  process.argv = originalArgv
  delete process.env.OB_SYNC_TRIGGER
  delete process.env.OB_SYNC_RUN_ID
  vi.restoreAllMocks()
})

class FakeChild extends EventEmitter {
  stdout = { on: vi.fn(), resume: vi.fn(), pipe: vi.fn() }
  stderr = { on: vi.fn(), resume: vi.fn(), pipe: vi.fn() }

  constructor(autoSpawn = true) {
    super()
    if (autoSpawn) queueMicrotask(() => this.emit('spawn'))
  }
}

describe('minimal barnprocessmiljö', () => {
  it('ärver OB_DB_URL/OB_DEBUG_DIR men aldrig panelhemligheter eller owner-DSN', () => {
    const env = buildManualSyncChildEnv({
      runId: RUN_ID,
      envFile: '/app/data/.env',
      dbUrl: 'postgresql://app:pw@db/orderbridge',
      env: {
        PATH: '/usr/bin',
        HOME: '/home/node',
        TZ: 'Europe/Stockholm',
        NODE_ENV: 'production',
        OB_DB_URL: 'postgresql://inherited',
        OB_DEBUG_DIR: '/app/logs',
        OB_PANEL_PASSWORD: 'panel-password',
        OB_SESSION_SECRET: 'session-secret',
        POSTGRES_PASSWORD: 'owner-password',
        OB_MIGRATE_DB_URL: 'postgresql://postgres@db/orderbridge',
        OB_ACC_KEY: 'acc-secret',
        OB_PS_KEY: 'ps-secret',
        STRIPE_API_KEY: 'sk_secret',
      },
    })
    expect(env.OB_DB_URL).toBe('postgresql://app:pw@db/orderbridge')
    expect(env.OB_DEBUG_DIR).toBe('/app/logs')
    expect(env.PATH).toBe('/usr/bin')
    expect(env.OB_ENV_FILE).toBe('/app/data/.env')
    expect(env.OB_ENV_FILE_OVERLAY).toBe('1')
    expect(env.OB_SYNC_TRIGGER).toBe('manual')
    expect(env.OB_SYNC_RUN_ID).toBe(RUN_ID)
    for (const forbidden of [
      'OB_PANEL_PASSWORD', 'OB_SESSION_SECRET', 'POSTGRES_PASSWORD',
      'OB_MIGRATE_DB_URL', 'OB_ACC_KEY', 'OB_PS_KEY', 'STRIPE_API_KEY',
    ]) {
      expect(env[forbidden]).toBeUndefined()
    }
  })
})

describe('gemensam minimal sync-env för alla tre spawn-vägar', () => {
  const inherited: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    HOME: '/home/node',
    TZ: 'Europe/Stockholm',
    NODE_ENV: 'production',
    NODE_EXTRA_CA_CERTS: '/certs/ca.pem',
    SSL_CERT_FILE: '/certs/ca-file.pem',
    SSL_CERT_DIR: '/certs/dir',
    OB_DEBUG_DIR: '/app/logs',
    OB_ENV_FILE: '/app/data/.env',
    OB_PANEL_PASSWORD: 'panel-password',
    OB_SESSION_SECRET: 'session-secret',
    POSTGRES_PASSWORD: 'owner-password',
    POSTGRES_USER: 'postgres',
    POSTGRES_DB: 'orderbridge',
    OB_MIGRATE_DB_URL: 'postgresql://postgres@db/orderbridge',
    OB_ACC_KEY: 'acc-secret',
    OB_PS_KEY_SHOP_SE: 'ps-secret',
    STRIPE_API_KEY: 'sk_secret',
  }
  const forbidden = [
    'OB_PANEL_PASSWORD', 'OB_SESSION_SECRET', 'POSTGRES_PASSWORD', 'POSTGRES_USER',
    'POSTGRES_DB', 'OB_MIGRATE_DB_URL', 'OB_ACC_KEY', 'OB_PS_KEY_SHOP_SE', 'STRIPE_API_KEY',
  ]

  function assertMinimal(env: NodeJS.ProcessEnv) {
    expect(env.OB_DB_URL).toBe('postgresql://app:pw@db/orderbridge')
    expect(env.OB_ENV_FILE).toBe('/app/data/.env')
    expect(env.OB_ENV_FILE_OVERLAY).toBe('1')
    expect(env.OB_DEBUG_DIR).toBe('/app/logs')
    expect(env.NODE_EXTRA_CA_CERTS).toBe('/certs/ca.pem')
    expect(env.SSL_CERT_FILE).toBe('/certs/ca-file.pem')
    expect(env.SSL_CERT_DIR).toBe('/certs/dir')
    for (const key of forbidden) expect(env[key]).toBeUndefined()
  }

  it('runSyncForOrderChild använder allowlistad env och --order', async () => {
    const child = new FakeChild()
    const spawnProcess = vi.fn(() => child as never)
    const promise = runSyncForOrderChild(12345, {
      env: inherited,
      dbUrl: 'postgresql://app:pw@db/orderbridge',
      envFile: inherited.OB_ENV_FILE,
      spawnProcess: spawnProcess as never,
    })
    child.emit('close', 0)
    await expect(promise).resolves.toEqual({ ok: true, output: '' })
    const options = spawnProcess.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }
    const args = spawnProcess.mock.calls[0]?.[1] as string[]
    assertMinimal(options.env)
    expect(args).toContain('--order=12345')
    expect(options.env.OB_SYNC_TRIGGER).toBeUndefined()
  })

  it('rescanStoreChild använder allowlistad env och scope/limit', async () => {
    const child = new FakeChild()
    const spawnProcess = vi.fn(() => child as never)
    const promise = rescanStoreChild('store-1', '2026-12-01', {
      env: inherited,
      dbUrl: 'postgresql://app:pw@db/orderbridge',
      envFile: inherited.OB_ENV_FILE,
      spawnProcess: spawnProcess as never,
    })
    child.emit('close', 0)
    await expect(promise).resolves.toEqual({ ok: true, output: '' })
    const options = spawnProcess.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }
    const args = spawnProcess.mock.calls[0]?.[1] as string[]
    assertMinimal(options.env)
    expect(args).toContain('--store=store-1')
    expect(args).toContain('--since=2026-12-01')
    expect(args).toContain('--limit=1000')
  })

  it('startManualSync använder samma allowlistade env plus run-id', async () => {
    const child = new FakeChild()
    const spawnProcess = vi.fn(() => child as never)
    await startManualSync({
      pool: { query: vi.fn(async () => ({ rows: [], rowCount: 1 })) } as unknown as Pool,
      dbUrl: 'postgresql://app:pw@db/orderbridge',
      env: inherited,
      envFile: inherited.OB_ENV_FILE,
      createRunId: () => RUN_ID,
      acquireLock: async () => ({ acquired: true, release: async () => undefined }),
      spawnProcess: spawnProcess as never,
    })
    const options = spawnProcess.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }
    assertMinimal(options.env)
    expect(options.env.OB_SYNC_TRIGGER).toBe('manual')
    expect(options.env.OB_SYNC_RUN_ID).toBe(RUN_ID)
  })
})

describe('startManualSync: barnprocess + lås', () => {
  it('lås upptaget → 409-resultat, ingen sync_runs-rad och ingen spawn', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [] })) }
    const spawnProcess = vi.fn()
    const result = await startManualSync({
      pool,
      dbUrl: cfg.dbUrl,
      acquireLock: async () => ({ acquired: false, release: async () => undefined }),
      spawnProcess: spawnProcess as never,
    })
    expect(result).toEqual({ ok: false, busy: true, error: 'sync pågår redan' })
    expect(pool.query).not.toHaveBeenCalled()
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  it('startar worker.js sync med absolut sökväg, shell:false, minimal env och dränerar stdout/stderr', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql: sql.trim(), params })
        return { rows: [], rowCount: 1 }
      }),
    }
    const child = new FakeChild()
    const spawnProcess = vi.fn(() => child as never)
    const release = vi.fn(async () => undefined)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    const result = await startManualSync({
      pool,
      dbUrl: cfg.dbUrl,
      cwd: '/tmp/ob-app',
      envFile: '/app/data/.env',
      env: {
        PATH: '/usr/bin',
        OB_PANEL_PASSWORD: 'panel-password',
        OB_SESSION_SECRET: 'session-secret',
        POSTGRES_PASSWORD: 'owner-password',
        OB_MIGRATE_DB_URL: 'postgresql://postgres@db/orderbridge',
        OB_DEBUG_DIR: '/app/logs',
      } as NodeJS.ProcessEnv,
      acquireLock: async () => ({ acquired: true, release }),
      createRunId: () => RUN_ID,
      spawnProcess: spawnProcess as never,
    })

    expect(result).toEqual({ ok: true, run_id: RUN_ID })
    expect(release).toHaveBeenCalledTimes(1)
    expect(queries[0]?.sql).toContain('INSERT INTO orderbridge.sync_runs')
    expect(queries[0]?.sql).toContain("'manual'")
    expect(queries[0]?.params).toEqual([RUN_ID])

    expect(spawnProcess).toHaveBeenCalledTimes(1)
    const [command, args, options] = spawnProcess.mock.calls[0] as unknown as [
      string, string[], { cwd: string; shell: boolean; env: NodeJS.ProcessEnv; stdio: string[] },
    ]
    expect(command).toBe(process.execPath)
    expect(args).toHaveLength(2)
    expect(args[1]).toBe('sync')
    expect(isAbsolute(args[0])).toBe(true)
    expect(args[0].endsWith('worker.js')).toBe(true)
    expect(options.cwd).toBe('/tmp/ob-app')
    expect(options.shell).toBe(false)
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    expect(options.env.OB_ENV_FILE).toBe('/app/data/.env')
    expect(options.env.OB_ENV_FILE_OVERLAY).toBe('1')
    expect(options.env.OB_SYNC_TRIGGER).toBe('manual')
    expect(options.env.OB_DB_URL).toBe(cfg.dbUrl)
    expect(options.env.OB_DEBUG_DIR).toBe('/app/logs')
    for (const secret of ['OB_PANEL_PASSWORD', 'OB_SESSION_SECRET', 'POSTGRES_PASSWORD', 'OB_MIGRATE_DB_URL']) {
      expect(options.env[secret]).toBeUndefined()
    }

    expect(child.stdout.on).toHaveBeenCalledWith('data', expect.any(Function))
    expect(child.stdout.resume).toHaveBeenCalled()
    expect(child.stderr.on).toHaveBeenCalledWith('data', expect.any(Function))
    expect(child.stderr.resume).toHaveBeenCalled()
    expect(child.stdout.pipe).not.toHaveBeenCalled()
    expect(child.stderr.pipe).not.toHaveBeenCalled()
    expect(logSpy).not.toHaveBeenCalled()
    expect(writeSpy).not.toHaveBeenCalled()
  })

  it('barnets close utan slutrad stänger den förregistrerade sync_runs-raden utan råoutput', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql: sql.trim(), params })
        return { rows: [], rowCount: 1 }
      }),
    }
    const child = new FakeChild()
    await startManualSync({
      pool,
      dbUrl: cfg.dbUrl,
      createRunId: () => RUN_ID,
      acquireLock: async () => ({ acquired: true, release: async () => undefined }),
      spawnProcess: (() => child) as never,
    })
    child.emit('close', 1)
    await new Promise((resolve) => setTimeout(resolve, 0))

    const update = queries.find((q) => q.sql.startsWith('UPDATE orderbridge.sync_runs'))
    expect(update).toBeTruthy()
    expect(update?.sql).toContain('finished_at IS NULL')
    expect(update?.params[0]).toBe(RUN_ID)
    expect(String(update?.params[1])).toContain('exit 1')
  })

  it('asynkront spawn-error före retur ger felresultat och finaliserar raden', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql: sql.trim(), params })
        return { rows: [], rowCount: 1 }
      }),
    }
    const child = new FakeChild(false)
    const spawnProcess = vi.fn(() => {
      queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })))
      return child as never
    })
    const result = await startManualSync({
      pool,
      dbUrl: cfg.dbUrl,
      createRunId: () => RUN_ID,
      acquireLock: async () => ({ acquired: true, release: async () => undefined }),
      spawnProcess: spawnProcess as never,
      spawnSettleTimeoutMs: 500,
    })
    expect(result).toEqual({ ok: false, error: 'kunde inte starta sync' })
    const update = queries.find((q) => q.sql.startsWith('UPDATE orderbridge.sync_runs'))
    expect(update?.params[0]).toBe(RUN_ID)
    expect(String(update?.params[1])).toContain('kunde inte startas')
  })
})

describe('worker sync: SIGTERM', () => {
  it('avbryter pågående manuell sync och finaliserar raden kontrollerat', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    let startedBridge!: () => void
    const bridgeStarted = new Promise<void>((resolve) => { startedBridge = resolve })
    let releaseBridge!: (value: { rows: unknown[] }) => void
    const bridgeGate = new Promise<{ rows: unknown[] }>((resolve) => { releaseBridge = resolve })
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql: sql.trim(), params })
        if (sql.includes("key = 'bridge_mode'")) {
          startedBridge()
          return await bridgeGate
        }
        return { rows: [], rowCount: 1 }
      }),
    } as unknown as Pool
    const release = vi.fn(async () => undefined)
    process.env.OB_SYNC_TRIGGER = 'manual'
    process.env.OB_SYNC_RUN_ID = RUN_ID
    process.argv = ['node', 'worker', 'sync']
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const pending = main({
      pool,
      acc: {} as AccountedClient,
      cfg,
      acquireSyncLock: async () => ({ acquired: true, release }),
    })
    await bridgeStarted
    process.emit('SIGTERM')
    releaseBridge({ rows: [] })
    await expect(pending).resolves.toBeUndefined()

    expect(release).toHaveBeenCalledTimes(1)
    const finalization = queries.find((q) => q.sql.startsWith('UPDATE orderbridge.sync_runs'))
    expect(finalization?.params[0]).toBe(RUN_ID)
    expect(String(finalization?.params[1])).toContain('SIGTERM')
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('SIGTERM'))
  })
})

describe('POST /api/sync/run', () => {
  const panelCfg = {
    password: 'panel-secret',
    sessionSecret: cfg.sessionSecret,
  }

  async function login(app: ReturnType<typeof buildPanelServer>) {
    const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: panelCfg.password } })
    const cookie = r.cookies.find((c) => c.name === 'ob_session')?.value ?? ''
    return { cookie: `ob_session=${cookie}`, csrf: r.json().csrfToken as string }
  }

  it('kräver session + CSRF och svarar 202 {ok, run_id} direkt', async () => {
    const repo = new MemoryRepo()
    const runSyncNow = vi.fn(async () => ({ ok: true as const, run_id: 'run-123' }))
    const app = buildPanelServer(repo, { ...panelCfg, runSyncNow })

    expect((await app.inject({ method: 'POST', url: '/api/sync/run' })).statusCode).toBe(403)
    expect(runSyncNow).not.toHaveBeenCalled()
    const h = await login(app)
    const noCsrf = await app.inject({ method: 'POST', url: '/api/sync/run', headers: { cookie: h.cookie } })
    expect(noCsrf.statusCode).toBe(403)
    expect(runSyncNow).not.toHaveBeenCalled()

    const r = await app.inject({
      method: 'POST', url: '/api/sync/run',
      headers: { cookie: h.cookie, 'x-csrf-token': h.csrf },
    })
    expect(r.statusCode).toBe(202)
    expect(r.json()).toEqual({ ok: true, run_id: 'run-123' })
    expect(runSyncNow).toHaveBeenCalledTimes(1)
  })

  it('lås upptaget ger 409 {ok:false, error:"sync pågår redan"}', async () => {
    const repo = new MemoryRepo()
    const app = buildPanelServer(repo, {
      ...panelCfg,
      runSyncNow: async () => ({ ok: false, busy: true, error: 'sync pågår redan' }),
    })
    const h = await login(app)
    const r = await app.inject({
      method: 'POST', url: '/api/sync/run',
      headers: { cookie: h.cookie, 'x-csrf-token': h.csrf },
    })
    expect(r.statusCode).toBe(409)
    expect(r.json()).toEqual({ ok: false, error: 'sync pågår redan', message_code: 'api.sync.busy' })
  })
})

describe('worker sync: trigger=manual och run_id', () => {
  function makeSyncPool(onQuery: (sql: string, params: unknown[]) => void) {
    return {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        onQuery(sql, params)
        if (sql.includes("key = 'bridge_mode'") || sql.includes("key = 'timezone'") || sql.includes("key = 'booking_mode'")) {
          return { rows: [] }
        }
        if (sql.startsWith('SELECT id, key, name, ps_url, currency')) return { rows: [] }
        return { rows: [], rowCount: 1 }
      }),
    } as unknown as Pool
  }

  it('OB_SYNC_TRIGGER=manual ger sync_runs.trigger = manual', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = makeSyncPool((sql, params) => queries.push({ sql: sql.trim(), params }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    process.env.OB_SYNC_TRIGGER = 'manual'
    process.argv = ['node', 'worker', 'sync']

    await main({
      pool, acc: {} as AccountedClient, cfg,
      createPsClient: (() => ({ fetchOrders: async () => [] })) as never,
      runPayoutBooking: async () => ({ booked: 0, waiting_bank: 0, errors: [] }),
      acquireSyncLock: async () => ({ acquired: true, release: async () => undefined }),
    })

    const insert = queries.find((q) => q.sql.startsWith('INSERT INTO orderbridge.sync_runs'))
    expect(insert?.params[0]).toBe('manual')
  })

  it('OB_SYNC_RUN_ID uppdaterar knappens förregistrerade rad i stället för ny global rad', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = makeSyncPool((sql, params) => queries.push({ sql: sql.trim(), params }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    process.env.OB_SYNC_TRIGGER = 'manual'
    process.env.OB_SYNC_RUN_ID = RUN_ID
    process.argv = ['node', 'worker', 'sync']

    await main({
      pool, acc: {} as AccountedClient, cfg,
      createPsClient: (() => ({ fetchOrders: async () => [] })) as never,
      runPayoutBooking: async () => ({ booked: 0, waiting_bank: 0, errors: [] }),
      acquireSyncLock: async () => ({ acquired: true, release: async () => undefined }),
    })

    expect(queries.some((q) => q.sql.startsWith('INSERT INTO orderbridge.sync_runs'))).toBe(false)
    const update = queries.find((q) => q.sql.startsWith('UPDATE orderbridge.sync_runs'))
    expect(update).toBeTruthy()
    expect(update?.params).toEqual([RUN_ID, 0, 0, 0, 0, 0])
  })
})

describe('dashboard/sync-status läser failed + butiksfel ur sync_runs', () => {
  it('PostgresRepo returnerar failed-räknare, trigger, storeErrors och finishedAt', async () => {
    const calls: string[] = []
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        calls.push(sql)
        if (sql.startsWith('SELECT state, count(*)')) return { rows: [{ state: 'classified', n: '2' }] }
        if (sql.includes('FROM orderbridge.order_discrepancies')) return { rows: [{ n: '0' }] }
        if (sql.includes('WHERE store_id IS NULL')) {
          return { rows: [{
            id: 'run-1', trigger: 'manual',
            started_at: '2026-12-25T10:00:00.000Z', finished_at: '2026-12-25T10:01:00.000Z',
            imported_n: 2, exported_n: 0, failed_n: 1, error: null,
          }] }
        }
        if (sql.includes("r.error->>'run_id'")) {
          expect(params).toEqual(['run-1'])
          return { rows: [{
            store_id: 'store-1', store_key: 'shop_se',
            error: { error: 'PS nere', run_id: 'run-1' }, finished_at: '2026-12-25T10:00:50.000Z',
          }] }
        }
        if (sql.includes("key = 'dry_run_mode'")) return { rows: [] }
        return { rows: [] }
      }),
    }
    const dash = await new PostgresRepo(pool as unknown as Pool).dashboard()
    expect(dash.lastSync).toMatchObject({
      id: 'run-1', trigger: 'manual', imported: 2, exported: 0, failed: 1,
      finishedAt: '2026-12-25T10:01:00.000Z',
      storeErrors: [{ storeId: 'store-1', storeKey: 'shop_se', error: { error: 'PS nere', run_id: 'run-1' } }],
    })
    expect(dash.running).toBe(false)
  })

  it('PostgresRepo markerar skipped och running från sync_runs', async () => {
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.startsWith('SELECT state, count(*)')) return { rows: [] }
        if (sql.includes('FROM orderbridge.order_discrepancies')) return { rows: [] }
        if (sql.includes('WHERE store_id IS NULL')) {
          return { rows: [{
            id: 'run-2', trigger: 'cron',
            started_at: '2026-12-25T11:00:00.000Z', finished_at: null,
            imported_n: 0, exported_n: 0, failed_n: 0, error: { skipped: 'skipped: sync pågår' },
          }] }
        }
        return { rows: [] }
      }),
    }
    const dash = await new PostgresRepo(pool as unknown as Pool).dashboard()
    expect(dash.running).toBe(true)
    expect(dash.lastSync).toMatchObject({
      trigger: 'cron', skipped: true, failed: 0, storeErrors: [],
    })
  })

  it('busy-status hålls kvar av en öppen rad även när senaste raden är skipped', async () => {
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.startsWith('SELECT state, count(*)')) return { rows: [] }
        if (sql.includes('FROM orderbridge.order_discrepancies')) return { rows: [] }
        if (sql.includes('EXISTS') && sql.includes('finished_at IS NULL')) return { rows: [{ running: true }] }
        if (sql.includes('WHERE store_id IS NULL')) {
          return { rows: [{
            id: 'run-skipped', trigger: 'manual',
            started_at: '2026-12-25T11:00:00.000Z', finished_at: '2026-12-25T11:00:01.000Z',
            imported_n: 0, exported_n: 0, failed_n: 0, error: { skipped: 'skipped: sync pågår' },
          }] }
        }
        return { rows: [] }
      }),
    }
    const dash = await new PostgresRepo(pool as unknown as Pool).dashboard()
    expect(dash.running).toBe(true)
    expect(dash.lastSync).toMatchObject({ id: 'run-skipped', skipped: true })
  })

  it('SPA:n har Kör sync nu, pollar sync-status och summerar failed/storeErrors', async () => {
    const html = await readFile(new URL('../src/panel/public/index.html', import.meta.url), 'utf8')
    expect(html).toContain('Kör sync nu')
    expect(html).toContain('/api/sync/run')
    expect(html).toContain('/api/sync-status')
    expect(html).toContain('storeErrors')
    expect(html).toContain('last.failed')
    expect(html).toContain('pollSyncStatus')
    expect(html).toContain('hoppades över')
  })
})
