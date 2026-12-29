import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import { isValidCalendarDate, isValidIsoDate } from '../src/lib/seTime.js'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import { buildPanelServer } from '../src/panel/server.js'
import type { ObConfig } from '../src/pipeline/config.js'
import { main } from '../src/pipeline/worker.js'
import type { Ps16Client, Ps16Config } from '../src/ps/Ps16Client.js'

const cfg: ObConfig = {
  dbUrl: 'postgresql://unused',
  psUrl: 'https://unused.invalid',
  psKey: 'unused',
  accUrl: 'https://unused.invalid/api/v1',
  accKey: 'unused',
  accCompanyId: 'unused',
  panelPassword: 'unused',
  sessionSecret: 'unused',
  panelHost: '127.0.0.1',
  panelPort: 0,
}

const STORE_ID = '11111111-1111-4111-8111-111111111111'
const PS_ENV_KEY = 'OB_PS_KEY_S4_CLI_TEST'
const originalArgv = process.argv
const originalPsKey = process.env[PS_ENV_KEY]

class CliExitError extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${String(code)})`)
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  process.argv = originalArgv
  if (originalPsKey === undefined) delete process.env[PS_ENV_KEY]
  else process.env[PS_ENV_KEY] = originalPsKey
})

describe('S4: riktig kalenderdatumvalidering', () => {
  it.each([
    ['2026-02-28', true],
    ['2026-02-29', false],
    ['2024-02-29', true],
    ['2026-13-01', false],
    ['2026-02-31', false],
    ['2026-04-31', false],
  ])('isValidCalendarDate(%s) = %s', (value, expected) => {
    expect(isValidCalendarDate(value)).toBe(expected)
  })

  it('avvisar årtal utanför 2000-2100 och tillåter rätt skottårsgränser', () => {
    expect(isValidCalendarDate('1999-12-31')).toBe(false)
    expect(isValidCalendarDate('2101-01-01')).toBe(false)
    expect(isValidCalendarDate('2000-02-29')).toBe(true)
    expect(isValidCalendarDate('2100-02-29')).toBe(false)
    expect(isValidIsoDate('2026-12-01')).toBe(true)
    expect(isValidIsoDate('2026-12-01T10:20:30.000Z')).toBe(true)
    expect(isValidIsoDate('2026-02-31T10:20:30.000Z')).toBe(false)
    expect(isValidIsoDate('1999-12-01T10:20:30.000Z')).toBe(false)
  })
})

describe('S4: panelens butiksinställningar avvisar ogiltiga kalenderdatum', () => {
  const seed = (repo: MemoryRepo) => repo.seedStoreSettings({
    id: 's1', key: 'shop_se', name: 'Shop', test_mode: true, customer_type_mode: 'b2c_only',
    order_cutoff: null, order_window_end: null, payout_cutoff: null, payout_window_end: null,
    stripe_key_env: null, ps_key_env: null,
    stripe_key_pattern: 'OB_STRIPE_KEY_SHOP_SE', ps_key_pattern: 'OB_PS_KEY_SHOP_SE',
    stripe_key_status: 'missing', ps_key_status: 'missing', ps_url: 'https://shop.se',
  })

  it('PostgresRepo avvisar 2026-02-31 för alla fyra datumfält innan SQL', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = []
    const pool = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params })
        return { rows: [], rowCount: 1 }
      }),
    } as unknown as Pool
    const repo = new PostgresRepo(pool)
    const patches = [
      { order_cutoff: '2026-02-31' },
      { order_window_end: '2026-02-31' },
      { payout_cutoff: '2026-02-31' },
      { payout_window_end: '2026-02-31' },
    ] as const

    for (const patch of patches) {
      const result = await repo.updateStoreSettings('s1', patch, 'test')
      expect(result.ok).toBe(false)
      expect(result.reason).toContain(Object.keys(patch)[0])
      expect(result.reason).toContain('invalid date')
    }
    expect(calls).toHaveLength(0)
  })

  it('MemoryRepo har samma datumkontrakt som PostgresRepo', async () => {
    const repo = new MemoryRepo()
    seed(repo)
    const rejected = await repo.updateStoreSettings('s1', { order_cutoff: '2026-02-31' }, 'test')
    expect(rejected.ok).toBe(false)
    expect(rejected.reason).toContain('order_cutoff')
    expect(rejected.reason).toContain('invalid date')
    expect((await repo.updateStoreSettings('s1', { order_cutoff: '2024-02-29' }, 'test')).ok).toBe(true)
  })

  it('panelrutt POST /api/settings/stores/:id svarar 400 för 2026-02-31', async () => {
    const repo = new MemoryRepo()
    seed(repo)
    const app = buildPanelServer(repo, { password: 'hemligt', sessionSecret: 's' })
    try {
      const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
      const cookie = login.cookies.find((c) => c.name === 'ob_session')?.value ?? ''
      const csrf = login.json().csrfToken as string
      const response = await app.inject({
        method: 'POST',
        url: '/api/settings/stores/s1',
        headers: { cookie: `ob_session=${cookie}`, 'x-csrf-token': csrf },
        payload: { order_cutoff: '2026-02-31' },
      })
      expect(response.statusCode).toBe(400)
      expect(response.json().reason).toContain('invalid date')
    } finally {
      await app.close()
    }
  })
})

async function expectCliRejected(args: string[], expectedMessage: RegExp): Promise<void> {
  const query = vi.fn(async () => ({ rows: [] }))
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number): never => {
    throw new CliExitError(code)
  }) as never)
  process.argv = ['node', 'worker', 'sync', ...args]

  await expect(main({
    pool: { query } as unknown as Pool,
    acc: {} as AccountedClient,
    cfg,
  })).rejects.toMatchObject({ code: 2 })

  expect(exitSpy).toHaveBeenCalledWith(2)
  const stderr = errorSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
  expect(stderr).toMatch(expectedMessage)
  expect(query).not.toHaveBeenCalled()
}

const lockStub = async () => ({ acquired: true, release: async () => undefined })

describe('S4: worker-CLI validerar flaggor före DB/PS-kontakt', () => {
  it.each(['0', '10001', '1.5', 'abc'])('ogiltigt --limit=%s ger exit 2 + felmeddelande', async (limit) => {
    await expectCliRejected([`--limit=${limit}`], /--limit.*1-10000/)
  })

  it.each(['2026-02-31', '2026-13-01', '1999-12-31', 'inte-ett-datum'])('ogiltigt --since=%s ger exit 2 + felmeddelande', async (since) => {
    await expectCliRejected([`--since=${since}`], /--since.*datum\/ISO/)
  })

  it('okänd flagga avvisas med tydligt felmeddelande och exit 2', async () => {
    await expectCliRejected(['--okand=1'], /okänd flagga: --okand/)
  })

  it('--store måste vara UUID och --order måste vara ett numeriskt PS-order-ID', async () => {
    await expectCliRejected(['--store=store-a'], /--store.*UUID/)
    vi.restoreAllMocks()
    await expectCliRejected(['--order=inte-ett-order-id'], /--order/)
  })

  it('giltiga värden passerar som innan: --store, --since och --limit', async () => {
    process.env[PS_ENV_KEY] = 'test-key'
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const fetchOrders = vi.fn(async () => [])
    const pool = makeSyncPool()
    process.argv = [
      'node', 'worker', 'sync',
      `--store=${STORE_ID}`,
      '--since=2026-12-01',
      '--limit=1000',
    ]

    await main({
      pool: pool.pool,
      acc: {} as AccountedClient,
      cfg,
      createPsClient: (_cfg: Ps16Config): Ps16Client => ({ fetchOrders }) as unknown as Ps16Client,
      runPayoutBooking: async () => ({ booked: 0, waiting_bank: 0, errors: [] }),
      acquireSyncLock: lockStub,
    })

    expect(pool.storeQueries).toEqual([STORE_ID])
    expect(fetchOrders).toHaveBeenCalledTimes(1)
    const query = fetchOrders.mock.calls[0]?.[0] as { since?: Date; limit?: number } | undefined
    expect(query?.limit).toBe(1000)
    expect(query?.since?.toISOString()).toBe('2026-12-01T00:00:00.000Z')
  })

  it('giltigt numeriskt --order passerar som innan', async () => {
    process.env[PS_ENV_KEY] = 'test-key'
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const fetchOrders = vi.fn(async () => [])
    const pool = makeSyncPool()
    process.argv = [
      'node', 'worker', 'sync',
      `--store=${STORE_ID}`,
      '--order=9001',
      '--limit=500',
    ]

    await main({
      pool: pool.pool,
      acc: {} as AccountedClient,
      cfg,
      createPsClient: (_cfg: Ps16Config): Ps16Client => ({ fetchOrders }) as unknown as Ps16Client,
      runPayoutBooking: async () => ({ booked: 0, waiting_bank: 0, errors: [] }),
      acquireSyncLock: lockStub,
    })

    expect(fetchOrders).toHaveBeenCalledTimes(1)
    const query = fetchOrders.mock.calls[0]?.[0] as { orderId?: number; limit?: number; since?: Date } | undefined
    expect(query?.orderId).toBe(9001)
    expect(query?.limit).toBe(500)
    expect(query?.since).toBeUndefined()
  })
})

function makeSyncPool() {
  const storeQueries: unknown[] = []
  const store = {
    id: STORE_ID,
    key: 's4_cli_test',
    name: 'S4 CLI Test',
    ps_url: 'https://s4.invalid',
    currency: 'SEK',
    paid_state_ids: [2, 3],
    test_mode: false,
    customer_type_mode: 'b2c_only',
    order_cutoff: null,
    order_window_end: null,
    payout_cutoff: null,
    payout_window_end: null,
    stripe_key_env: null,
    ps_key_env: null,
  }
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("key = 'bridge_mode'") || sql.includes("key = 'booking_mode'")) return { rows: [] }
    if (sql.includes("key = 'timezone'")) return { rows: [{ value: { tz: 'UTC' } }] }
    if (sql.includes('FROM orderbridge.stores')) {
      storeQueries.push(params[0])
      return { rows: [store] }
    }
    if (sql.includes('FROM orderbridge.ps_orders')) return { rows: [{ last: null }] }
    return { rows: [] }
  })
  return { pool: { query } as unknown as Pool, storeQueries }
}
