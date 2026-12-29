import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { Client, Pool } from 'pg'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import type { ObConfig } from '../src/pipeline/config.js'
import { guardAccountedClientForSync, main } from '../src/pipeline/worker.js'
import {
  cleanupStaleManualSyncRuns,
  STALE_MANUAL_SYNC_ERROR,
} from '../src/pipeline/manualSync.js'
import {
  acquireSyncLock, SYNC_ADVISORY_LOCK_KEY, SyncLockLostError,
  type SyncLockConnection, type SyncLockHandle,
} from '../src/lib/syncLock.js'

const cfg: ObConfig = {
  dbUrl: 'postgresql://unused', psUrl: 'https://ps.invalid', psKey: 'unused',
  accUrl: 'https://acc.invalid/api/v1', accKey: 'unused', accCompanyId: 'unused',
  panelPassword: 'unused', sessionSecret: 'unused', panelHost: '127.0.0.1', panelPort: 0,
}

const originalArgv = process.argv

afterEach(() => {
  process.argv = originalArgv
  delete process.env.OB_SYNC_TRIGGER
  delete process.env.OB_SYNC_RUN_ID
  delete process.env.OB_PS_KEY_SHOP_SE
  vi.restoreAllMocks()
})

class FakeLockServer {
  holder: object | null = null
  lastConnection: SyncLockConnection | undefined
  acquireCalls: Array<{ sql: string; params?: unknown[] }> = []
  get held(): boolean { return this.holder !== null }

  createConnection = (): SyncLockConnection => {
    const session = {}
    const connection: SyncLockConnection = {
      connect: async () => undefined,
      query: async (sql: string, params?: unknown[]) => {
        this.acquireCalls.push({ sql, params })
        if (sql.includes('pg_try_advisory_lock')) {
          if (this.holder !== null) return { rows: [{ acquired: false }] }
          this.holder = session
          return { rows: [{ acquired: true }] }
        }
        if (sql.includes('pg_advisory_unlock')) {
          if (this.holder === session) this.holder = null
          return { rows: [{ pg_advisory_unlock: true }] }
        }
        throw new Error(`oväntad SQL: ${sql}`)
      },
      end: async () => {
        if (this.holder === session) this.holder = null
      },
      on: () => undefined,
    }
    this.lastConnection = connection
    return connection
  }
}

describe('globalt sync-advisory-lås', () => {
  it('fast nyckel är dokumenterad och används i pg_try_advisory_lock', async () => {
    expect(SYNC_ADVISORY_LOCK_KEY).toBe(1329746777)
    expect(SYNC_ADVISORY_LOCK_KEY).toBe(0x4f425359)
    const server = new FakeLockServer()
    const lock = await acquireSyncLock(cfg.dbUrl, server.createConnection)
    expect(lock.acquired).toBe(true)
    expect(server.acquireCalls[0]?.sql).toContain('pg_try_advisory_lock')
    expect(server.acquireCalls[0]?.params).toEqual([SYNC_ADVISORY_LOCK_KEY])
    await lock.release()
  })

  it('två försök: andra hoppar; release gör låset ledigt igen', async () => {
    const server = new FakeLockServer()
    const first = await acquireSyncLock(cfg.dbUrl, server.createConnection)
    const second = await acquireSyncLock(cfg.dbUrl, server.createConnection)
    expect(first.acquired).toBe(true)
    expect(second.acquired).toBe(false)

    await second.release()
    expect(server.held).toBe(true)

    await first.release()
    expect(server.held).toBe(false)
    const third = await acquireSyncLock(cfg.dbUrl, server.createConnection)
    expect(third.acquired).toBe(true)
    await third.release()
  })

  it('anslutningsdöd släpper session-låset automatiskt och nästa försök lyckas', async () => {
    const server = new FakeLockServer()
    const first = await acquireSyncLock(cfg.dbUrl, server.createConnection)
    expect(first.acquired).toBe(true)
    await server.lastConnection?.end() // anslutningen dör utan explicit unlock
    expect(server.held).toBe(false)
    const second = await acquireSyncLock(cfg.dbUrl, server.createConnection)
    expect(second.acquired).toBe(true)
    await second.release()
  })

  it('schemalagd sync som finner låset upptaget loggar "skipped: sync pågår" och avslutar 0', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql: sql.trim(), params })
        return { rows: [] }
      }),
    } as unknown as Pool
    const createPsClient = vi.fn()
    const release = vi.fn(async () => undefined)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    process.argv = ['node', 'worker', 'sync']

    await expect(main({
      pool,
      acc: {} as AccountedClient,
      cfg,
      createPsClient: createPsClient as never,
      acquireSyncLock: async () => ({ acquired: false, release }),
    })).resolves.toBeUndefined()

    expect(createPsClient).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
    const insert = queries.find((q) => q.sql.startsWith('INSERT INTO orderbridge.sync_runs'))
    expect(insert).toBeTruthy()
    expect(insert?.params[0]).toBe('cron')
    expect(String(insert?.params[1])).toContain('skipped: sync pågår')
    expect(insert?.params[0]).not.toBe('manual')
    expect(logSpy).toHaveBeenCalledWith('sync: skipped: sync pågår')
  })

  it('knappens manual-trigger loggas som trigger=manual även när låset är upptaget', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql: sql.trim(), params })
        return { rows: [] }
      }),
    } as unknown as Pool
    vi.spyOn(console, 'log').mockImplementation(() => {})
    process.env.OB_SYNC_TRIGGER = 'manual'
    process.argv = ['node', 'worker', 'sync']

    await main({
      pool,
      acc: {} as AccountedClient,
      cfg,
      acquireSyncLock: async () => ({ acquired: false, release: async () => undefined }),
    })

    const insert = queries.find((q) => q.sql.startsWith('INSERT INTO orderbridge.sync_runs'))
    expect(insert?.params[0]).toBe('manual')
  })

  it('låset hålls under hela syncen och release anropas även vid pausat läge', async () => {
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("key = 'bridge_mode'")) return { rows: [{ value: { mode: 'paused' } }] }
        return { rows: [] }
      }),
    } as unknown as Pool
    const release = vi.fn(async () => undefined)
    const acquire = vi.fn(async () => ({ acquired: true, release }))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    process.argv = ['node', 'worker', 'sync']

    await main({ pool, acc: {} as AccountedClient, cfg, acquireSyncLock: acquire })

    expect(acquire).toHaveBeenCalledWith(cfg.dbUrl)
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('anslutningsfel stänger alltid klienten', async () => {
    const end = vi.fn(async () => undefined)
    const connection: SyncLockConnection = {
      connect: async () => { throw new Error('connect misslyckades') },
      query: async () => ({ rows: [] }),
      end,
      on: () => undefined,
    }
    await expect(acquireSyncLock(cfg.dbUrl, () => connection)).rejects.toThrow('connect misslyckades')
    expect(end).toHaveBeenCalledTimes(1)
  })

  it('acquire-timeout avbryter en hängande connect och stänger klienten', async () => {
    const end = vi.fn(async () => undefined)
    const connection: SyncLockConnection = {
      connect: () => new Promise<void>(() => undefined),
      query: async () => ({ rows: [] }),
      end,
      on: () => undefined,
    }
    const started = Date.now()
    await expect(acquireSyncLock(cfg.dbUrl, () => connection, {
      acquireTimeoutMillis: 60,
      endTimeoutMillis: 50,
    })).rejects.toThrow('inom tidsgränsen')
    expect(Date.now() - started).toBeLessThan(500)
    expect(end).toHaveBeenCalledTimes(1)
  })

  it('tappat lås blockerar Accounted-mutationer innan nästa API-anrop', async () => {
    const markPaid = vi.fn(async () => ({ journal_entry_id: 'je-1' }))
    const client = { markPaid } as unknown as AccountedClient
    const guarded = guardAccountedClientForSync(client, () => {
      throw new SyncLockLostError()
    })
    await expect(guarded.markPaid('inv-1', { lines: [] }, 'idem', false)).rejects.toBeInstanceOf(SyncLockLostError)
    expect(markPaid).not.toHaveBeenCalled()
  })

  it('pågående sync avbryts av tappat lås och finaliserar manuell rad utan fler mutationer', async () => {
    const runId = '22222222-2222-4222-8222-222222222222'
    const storeId = '33333333-3333-4333-8333-333333333333'
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql: sql.trim(), params })
      if (sql.includes('FROM orderbridge.stores')) {
        return {
          rows: [{
            id: storeId, key: 'shop_se', name: 'Shop', ps_url: 'https://ps.invalid', currency: 'SEK',
            paid_state_ids: [2], test_mode: false, customer_type_mode: 'b2c_only',
            order_cutoff: null, order_window_end: null, stripe_key_env: null, ps_key_env: null,
          }],
        }
      }
      return { rows: [], rowCount: 1 }
    })
    const pool = { query } as unknown as Pool
    let lost = false
    let notifyLost: (() => void) | undefined
    const release = vi.fn(async () => undefined)
    const acquireSyncLock = vi.fn(async () => ({
      acquired: true,
      get lost() { return lost },
      onLost(listener: () => void) {
        notifyLost = listener
        return () => { notifyLost = undefined }
      },
      release,
    }))
    const fetchOrders = vi.fn(async () => {
      lost = true
      notifyLost?.()
      return []
    })
    const markPaid = vi.fn()
    const acc = { markPaid, getInvoice: vi.fn() } as unknown as AccountedClient
    process.env.OB_SYNC_TRIGGER = 'manual'
    process.env.OB_SYNC_RUN_ID = runId
    process.env.OB_PS_KEY_SHOP_SE = 'test-key'
    process.argv = ['node', 'worker', 'sync']
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(main({
      pool,
      acc,
      cfg,
      acquireSyncLock,
      createPsClient: (() => ({ fetchOrders })) as never,
    })).resolves.toBeUndefined()

    expect(lost).toBe(true)
    expect(markPaid).not.toHaveBeenCalled()
    expect(acc.getInvoice).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
    const finalization = queries.find((q) => q.sql.startsWith('UPDATE orderbridge.sync_runs'))
    expect(finalization?.params[0]).toBe(runId)
    expect(String(finalization?.params[1])).toContain('sync-låset tappades')
    expect(fetchOrders).toHaveBeenCalledTimes(1)
  })
})

describe('syncLock: blackhole (regression)', () => {
  it('acquire misslyckas inom tidsgränsen mot TCP-server som accepterar men aldrig svarar', async () => {
    const sockets = new Set<Socket>()
    const server = createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      // Accepterar TCP men skickar aldrig PostgreSQL-handskakningen.
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const { port } = server.address() as AddressInfo
    try {
      const started = Date.now()
      await expect(acquireSyncLock(`postgresql://user:pass@127.0.0.1:${port}/db`, undefined, {
        connectionTimeoutMillis: 100,
        queryTimeoutMillis: 100,
        acquireTimeoutMillis: 1_000,
        endTimeoutMillis: 100,
        applicationName: 'ob-blackhole-test',
      })).rejects.toThrow()
      expect(Date.now() - started).toBeLessThan(1_500)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

// Integrationstest mot en riktig test-DB. Med pg.Client måste anslutningen
// öppnas innan query; utan det köar anropet utan att slutföras. describe.skipIf
// gör att frånvaro av test-DB syns som skipped, aldrig som falskt grönt.
const integrationDbUrl = process.env.OB_TEST_DB_URL
describe.skipIf(!integrationDbUrl)('syncLock: riktig anslutning (integration)', () => {
  const dbUrl = integrationDbUrl!
  it('acquire → andra acquire nekas → release → förvärvas igen', async () => {
    let first: SyncLockHandle | undefined
    let third: SyncLockHandle | undefined
    try {
      first = await acquireSyncLock(dbUrl)
      expect(first.acquired).toBe(true) // bevisar connect(): utan den hänger detta test
      const second = await acquireSyncLock(dbUrl)
      expect(second.acquired).toBe(false)
      await first.release()
      first = undefined
      third = await acquireSyncLock(dbUrl)
      expect(third.acquired).toBe(true)
    } finally {
      await first?.release().catch(() => undefined)
      await third?.release().catch(() => undefined)
    }
  })
})

describe.skipIf(!process.env.OB_TEST_DB_URL)('syncLock: tappad backend-session (integration)', () => {
  const dbUrl = process.env.OB_TEST_DB_URL!

  it('dödad session ger inget uncaughtException, markerar låset förlorat och release hänger inte', async () => {
    const applicationName = `ob-lock-lost-${randomUUID().slice(0, 8)}`
    const uncaught = vi.fn()
    process.on('uncaughtException', uncaught)
    const lock = await acquireSyncLock(dbUrl, undefined, {
      applicationName,
      heartbeatIntervalMillis: 50,
      endTimeoutMillis: 200,
    })
    const killer = new Client({ connectionString: dbUrl })
    try {
      expect(lock.acquired).toBe(true)
      let lostResolve!: () => void
      const lost = new Promise<void>((resolve) => { lostResolve = resolve })
      lock.onLost?.(lostResolve)
      await killer.connect()
      const pidRows = (await killer.query(
        'SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()',
        [applicationName],
      )).rows
      expect(pidRows).toHaveLength(1)
      await killer.query('SELECT pg_terminate_backend($1::int)', [pidRows[0].pid])

      await Promise.race([
        lost,
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('låsförlust upptäcktes inte')), 3_000)),
      ])
      expect(lock.lost).toBe(true)
      expect(uncaught).not.toHaveBeenCalled()

      const started = Date.now()
      await lock.release()
      expect(Date.now() - started).toBeLessThan(1_000)
      expect(uncaught).not.toHaveBeenCalled()
    } finally {
      process.off('uncaughtException', uncaught)
      await killer.end().catch(() => undefined)
      await lock.release().catch(() => undefined)
    }
  })
})

describe.skipIf(!process.env.OB_TEST_DB_URL)('panelstart: städning av kvarvarande manuell rad (integration)', () => {
  const dbUrl = process.env.OB_TEST_DB_URL!

  it('finaliserar öppen rad först när advisory-låset är ledigt och sätter sanerat fel', async () => {
    const pool = new Pool({ connectionString: dbUrl, max: 2 })
    const runId = randomUUID()
    try {
      await pool.query(
        `INSERT INTO orderbridge.sync_runs (id, store_id, trigger)
         VALUES ($1::uuid, NULL, 'manual')`,
        [runId],
      )

      const held = await acquireSyncLock(dbUrl)
      try {
        expect(await cleanupStaleManualSyncRuns(pool, dbUrl)).toBe(0)
        const stillOpen = await pool.query(
          'SELECT finished_at FROM orderbridge.sync_runs WHERE id = $1::uuid',
          [runId],
        )
        expect(stillOpen.rows[0].finished_at).toBeNull()
      } finally {
        await held.release()
      }

      const cleaned = await cleanupStaleManualSyncRuns(pool, dbUrl)
      expect(cleaned).toBeGreaterThanOrEqual(1)
      const row = (await pool.query(
        'SELECT finished_at, error FROM orderbridge.sync_runs WHERE id = $1::uuid',
        [runId],
      )).rows[0]
      expect(row.finished_at).not.toBeNull()
      expect(row.error).toEqual({ error: STALE_MANUAL_SYNC_ERROR })
      const open = await pool.query(
        `SELECT EXISTS (
           SELECT 1 FROM orderbridge.sync_runs
            WHERE store_id IS NULL AND finished_at IS NULL
         ) AS running`,
      )
      expect(open.rows[0].running).toBe(false)
    } finally {
      await pool.query('DELETE FROM orderbridge.sync_runs WHERE id = $1::uuid', [runId]).catch(() => undefined)
      await pool.end()
    }
  })
})
