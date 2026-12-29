import fs from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import { Ps16Client, type Ps16Config } from '../src/ps/Ps16Client.js'
import type { FetchOrdersQuery, FetchOrdersResult, OrderNormalizationFailure } from '../src/ps/PrestaShopClient.js'
import { normalizePs16Order, normalizePs16Payments, type NormalizedOrder, type NormalizedPayment } from '../src/ps/normalize.js'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import { main } from '../src/pipeline/worker.js'
import { lastSyncDate } from '../src/pipeline/watermark.js'
import { runMigrations } from '../src/lib/migrationRunner.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'

const fixture = (name: string) => JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'),
) as Record<string, any>

const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200, headers: { 'Content-Type': 'application/json' },
})

const rawHealthy = (id: number, reference: string, date: string) => ({
  ...fixture('ps_order_se_25.json').orders[0],
  id: String(id),
  reference,
  date_add: date,
  date_upd: date,
  associations: {
    order_rows: [{
      ...fixture('ps_order_se_25.json').orders[0].associations.order_rows[0],
      id: `${id}01`,
    }],
  },
})

const rawCorrupt = (id: number, date: string) => ({
  ...fixture('ps_order_se_25.json').orders[0],
  id: String(id),
  reference: `CORRUPT-${id}`,
  date_add: date,
  date_upd: date,
  associations: {},
})

const healthyOrder = (id: number, reference: string, date: string): NormalizedOrder =>
  normalizePs16Order(rawHealthy(id, reference, date))

const paymentFor = (reference: string, id: number): NormalizedPayment[] => {
  const p = fixture('ps_payments.json').order_payments[0]
  const normalized = normalizePs16Payments([{ ...p, id: String(id * 10 + 7), order_reference: reference }])[0]!
  return [normalized]
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('V4: Ps16Client skiljer normaliseringsfel från friska ordrar', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('returnerar frisk order + normalizationError för korrupt order i samma batch', async () => {
    const healthyRaw = rawHealthy(9001, 'FRISK', '2026-12-01 10:00:00')
    const corruptRaw = rawCorrupt(9002, '2026-12-02 10:00:00')
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url)
      if (u.includes('/api/orders')) return jsonResponse({ orders: [healthyRaw, corruptRaw] })
      if (u.includes('/api/currencies')) return jsonResponse({ currencies: [] })
      throw new Error(`oväntat anrop: ${u}`)
    }))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = new Ps16Client({ url: 'http://ps.invalid', apiKey: 'key', currencyIso: 'SEK' })

    const result = await client.fetchOrdersWithFailures({ paidStateIds: [2, 3] })
    expect(result.orders.map((o) => o.psOrderId)).toEqual([9001])
    expect(result.normalizationErrors).toHaveLength(1)
    expect(result.normalizationErrors[0]).toMatchObject({ psOrderId: 9002 })
    expect(result.normalizationErrors[0]!.raw).toEqual(corruptRaw)
    expect(result.normalizationErrors[0]!.error).toContain('associations.order_rows saknas')
    expect(errorSpy).toHaveBeenCalledTimes(1)

    // Befintliga fetchOrders-API:t är oförändrat: bara normaliserade ordrar returneras.
    const orders = await client.fetchOrders({ paidStateIds: [2, 3] })
    expect(orders.map((o) => o.psOrderId)).toEqual([9001])
  })

  it('normal batch utan fel påverkas inte', async () => {
    const healthyRaw = rawHealthy(9001, 'FRISK', '2026-12-01 10:00:00')
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url)
      if (u.includes('/api/orders')) return jsonResponse({ orders: [healthyRaw] })
      if (u.includes('/api/currencies')) return jsonResponse({ currencies: [] })
      throw new Error(`oväntat anrop: ${u}`)
    }))
    const client = new Ps16Client({ url: 'http://ps.invalid', apiKey: 'key', currencyIso: 'SEK' })
    const result = await client.fetchOrdersWithFailures({ paidStateIds: [2, 3] })
    expect(result.orders.map((o) => o.psOrderId)).toEqual([9001])
    expect(result.normalizationErrors).toEqual([])
  })
})

const DB_URL = process.env.OB_TEST_DB_URL
const cfg = {
  dbUrl: 'postgresql://unused', psUrl: 'https://ps.invalid', psKey: 'unused',
  accUrl: 'https://acc.invalid', accKey: 'unused', accCompanyId: 'unused',
  panelPassword: 'unused', sessionSecret: 'unused', panelHost: '127.0.0.1', panelPort: 3001,
}

describe.skipIf(!DB_URL)('V4: normaliseringsfel syns i panelen, vattenmärke och återupptagning', () => {
  const pool = new Pool({ connectionString: DB_URL ?? '', max: 4 })
  const key = `v4_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`
  const psEnvName = `OB_PS_KEY_${key.toUpperCase()}`
  let storeId = ''
  let consoleLogs: unknown[][] = []
  let firstSummary: Record<string, number> = {}

  interface SyncState {
    main: FetchOrdersResult
    fixed9002: NormalizedOrder | null
    mainSince: string | null
  }

  const state: SyncState = {
    main: { orders: [], normalizationErrors: [] },
    fixed9002: null,
    mainSince: null,
  }

  const fakeAcc = {
    searchCustomers: vi.fn(async () => []),
    createCustomer: vi.fn(async () => ({ id: '', name: '', email: null, customer_type: 'individual' })),
  } as unknown as AccountedClient

  const makeFakePs = () => {
    const fetchOrdersWithFailures = vi.fn(async (q: FetchOrdersQuery): Promise<FetchOrdersResult> => {
      if (q.orderId !== undefined) {
        if (q.orderId === 9002 && state.fixed9002) return { orders: [state.fixed9002], normalizationErrors: [] }
        return { orders: [], normalizationErrors: [] }
      }
      state.mainSince = q.since ? q.since.toISOString() : null
      return state.main
    })
    return {
      fetchOrdersWithFailures,
      fetchOrders: vi.fn(async (q: FetchOrdersQuery) => (await fetchOrdersWithFailures(q)).orders),
      fetchPayments: vi.fn(async (reference: string) => paymentFor(reference, reference === 'RECOVERED' ? 9002 : 9001)),
      fetchDeliveryCountry: vi.fn(async () => 'SE'),
      fetchCustomer: vi.fn(async () => ({ name: 'Test Kund', email: 'test@example.invalid' })),
      fetchDeliveryAddress: vi.fn(async () => null),
    } as unknown as Ps16Client & { fetchOrdersWithFailures: typeof fetchOrdersWithFailures }
  }

  const runSync = async (targetStoreId = storeId): Promise<Record<string, number>> => {
    consoleLogs = []
    const originalArgv = process.argv
    process.argv = ['node', 'worker', 'sync', `--store=${targetStoreId}`]
    try {
      await main({
        pool,
        acc: fakeAcc,
        cfg,
        createPsClient: (_cfg: Ps16Config) => makeFakePs(),
        runPayoutBooking: async () => ({ booked: 0, waiting_bank: 0, errors: [] }),
        acquireSyncLock: async () => ({ acquired: true, release: async () => undefined }),
      })
    } finally {
      process.argv = originalArgv
    }
    const summaryCall = consoleLogs.find((call) => call[0] === 'sync klar:')
    return JSON.parse(String(summaryCall?.[1])) as Record<string, number>
  }

  beforeAll(async () => {
    await runMigrations(pool)
    process.env[psEnvName] = 'test-key'
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { consoleLogs.push(args) })
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { consoleLogs.push(args) })
    const r = await pool.query(
      `INSERT INTO orderbridge.stores
         (key, name, ps_url, ps_api_key_enc, paid_state_ids, currency, test_mode)
       VALUES ($1, $1, 'https://ps.invalid', $2::bytea, '{2,3}', 'SEK', true)
       RETURNING id`,
      [key, Buffer.from([0])])
    storeId = String(r.rows[0].id)

    const healthy = healthyOrder(9001, 'FRISK', '2026-12-01 10:00:00')
    const corruptRaw = rawCorrupt(9002, '2026-12-02 10:00:00')
    const failure: OrderNormalizationFailure = {
      psOrderId: 9002,
      raw: corruptRaw,
      error: 'order 9002: associations.order_rows saknas',
    }
    state.main = { orders: [healthy], normalizationErrors: [failure] }
    firstSummary = await runSync()
  })

  afterAll(async () => {
    delete process.env[psEnvName]
    if (storeId) {
      await pool.query(
        'DELETE FROM orderbridge.event_log WHERE transfer_id IN (SELECT id FROM orderbridge.transfers WHERE store_id = $1::uuid)',
        [storeId]).catch(() => {})
      await pool.query('DELETE FROM orderbridge.customers WHERE store_id = $1::uuid', [storeId]).catch(() => {})
      await pool.query('DELETE FROM orderbridge.customer_mappings WHERE store_id = $1::uuid', [storeId]).catch(() => {})
      await pool.query('DELETE FROM orderbridge.stores WHERE id = $1::uuid', [storeId])
    }
    vi.restoreAllMocks()
    await pool.end()
  })

  it('(1) korrupt order skapar en synlig normalization_error-transfer och röd avvikelse', async () => {
    const r = await pool.query(
      `SELECT t.id, t.state, t.blocked_reason
       FROM orderbridge.transfers t
       WHERE t.store_id = $1::uuid AND t.ps_order_id = 9002`, [storeId])
    expect(r.rowCount).toBe(1)
    expect(r.rows[0].state).toBe('failed')
    expect(String(r.rows[0].blocked_reason)).toContain('normalization_error')

    const repo = new PostgresRepo(pool)
    const view = await repo.getTransfer(String(r.rows[0].id))
    expect(view?.state).toBe('failed')
    expect(view?.discrepancies.find((d) => d.type === 'normalization_error')?.severity).toBe('red')

    const raw = await pool.query(
      'SELECT raw, total_paid_ore FROM orderbridge.ps_orders WHERE store_id = $1::uuid AND id = 9002', [storeId])
    expect((raw.rows[0].raw as Record<string, unknown>).id).toBe('9002')
    expect(Number(raw.rows[0].total_paid_ore)).toBe(0)
    expect(firstSummary.failed).toBe(1)
  })

  it('(2) friska ordrar i samma batch importeras som vanligt', async () => {
    const r = await pool.query(
      `SELECT t.id, t.state, o.total_paid_ore
       FROM orderbridge.transfers t
       JOIN orderbridge.ps_orders o ON o.store_id = t.store_id AND o.id = t.ps_order_id
       WHERE t.store_id = $1::uuid AND t.ps_order_id = 9001`, [storeId])
    expect(r.rowCount).toBe(1)
    expect(r.rows[0].state).toBe('classified')
    expect(Number(r.rows[0].total_paid_ore)).toBe(24450)
    const normErrors = await pool.query(
      `SELECT 1 FROM orderbridge.order_discrepancies d
       WHERE d.transfer_id = $1::uuid AND d.type = 'normalization_error'`, [r.rows[0].id])
    expect(normErrors.rowCount).toBe(0)
    expect(firstSummary.imported).toBe(1)
  })

  it('(3) vattenmärket begraver inte den skipade ordern och återupptagning fungerar', async () => {
    const wmBefore = await lastSyncDate(pool, storeId)
    expect(wmBefore?.toISOString()).toBe('2026-12-01T10:00:00.000Z')

    state.mainSince = null
    state.fixed9002 = healthyOrder(9002, 'RECOVERED', '2026-12-02 10:00:00')
    // Ordinarie fönsterfetch returnerar inget: återupptagningen måste ske via
    // karantänens order-id (failed + normalization_error), oberoende av vattenmärket.
    state.main = { orders: [], normalizationErrors: [] }
    const summary = await runSync()

    expect(state.mainSince).toBe('2026-12-01T10:00:00.000Z')
    expect(summary.failed).toBe(0)
    const t = await pool.query(
      `SELECT t.id, t.state, o.total_paid_ore, o.reference
       FROM orderbridge.transfers t
       JOIN orderbridge.ps_orders o ON o.store_id = t.store_id AND o.id = t.ps_order_id
       WHERE t.store_id = $1::uuid AND t.ps_order_id = 9002`, [storeId])
    expect(t.rowCount).toBe(1)
    expect(t.rows[0].state).toBe('classified')
    expect(Number(t.rows[0].total_paid_ore)).toBe(24450)
    expect(t.rows[0].reference).toBe('RECOVERED')
    const normErrors = await pool.query(
      `SELECT 1 FROM orderbridge.order_discrepancies
       WHERE transfer_id = $1::uuid AND type = 'normalization_error'`, [t.rows[0].id])
    expect(normErrors.rowCount).toBe(0)
    expect((await lastSyncDate(pool, storeId))?.toISOString()).toBe('2026-12-02T10:00:00.000Z')
  })

  it('(4) normalflödet utan normaliseringsfel är opåverkat', async () => {
    const normalKey = `${key}_normal`
    process.env[`OB_PS_KEY_${normalKey.toUpperCase()}`] = 'test-key'
    const s = await pool.query(
      `INSERT INTO orderbridge.stores
         (key, name, ps_url, ps_api_key_enc, paid_state_ids, currency, test_mode)
       VALUES ($1, $1, 'https://ps.invalid', $2::bytea, '{2,3}', 'SEK', true)
       RETURNING id`, [normalKey, Buffer.from([0])])
    const normalStoreId = String(s.rows[0].id)
    try {
      state.fixed9002 = null
      state.main = { orders: [healthyOrder(9101, 'NORMAL', '2026-12-03 10:00:00')], normalizationErrors: [] }
      const summary = await runSync(normalStoreId)
      expect(summary.failed).toBe(0)
      expect(summary.imported).toBe(1)
      const row = await pool.query(
        `SELECT t.state, o.total_paid_ore FROM orderbridge.transfers t
         JOIN orderbridge.ps_orders o ON o.store_id = t.store_id AND o.id = t.ps_order_id
         WHERE t.store_id = $1::uuid AND t.ps_order_id = 9101`, [normalStoreId])
      expect(row.rowCount).toBe(1)
      expect(row.rows[0].state).toBe('classified')
      expect(Number(row.rows[0].total_paid_ore)).toBe(24450)
      expect((await lastSyncDate(pool, normalStoreId))?.toISOString()).toBe('2026-12-03T10:00:00.000Z')
    } finally {
      delete process.env[`OB_PS_KEY_${normalKey.toUpperCase()}`]
      await pool.query(
        'DELETE FROM orderbridge.event_log WHERE transfer_id IN (SELECT id FROM orderbridge.transfers WHERE store_id = $1::uuid)',
        [normalStoreId]).catch(() => {})
      await pool.query('DELETE FROM orderbridge.customers WHERE store_id = $1::uuid', [normalStoreId]).catch(() => {})
      await pool.query('DELETE FROM orderbridge.customer_mappings WHERE store_id = $1::uuid', [normalStoreId]).catch(() => {})
      await pool.query('DELETE FROM orderbridge.stores WHERE id = $1::uuid', [normalStoreId])
    }
  })
})
