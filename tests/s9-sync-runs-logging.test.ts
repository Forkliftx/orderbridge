import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import type { ObConfig } from '../src/pipeline/config.js'
import { main } from '../src/pipeline/worker.js'
import type { FetchOrdersQuery } from '../src/ps/PrestaShopClient.js'
import { normalizePs16Order, normalizePs16Payments, type NormalizedOrder } from '../src/ps/normalize.js'
import type { Ps16Client } from '../src/ps/Ps16Client.js'

const fixture = (name: string) => JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'),
) as Record<string, any>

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

const storeRow = {
  id: STORE_ID,
  key: 's9_test',
  name: 'S9 Test',
  ps_url: 'https://s9.invalid',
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

const makeOrder = (psOrderId: number, reference: string): NormalizedOrder => {
  const order = normalizePs16Order(fixture('ps_order_se_25.json').orders[0])
  order.psOrderId = psOrderId
  order.reference = reference
  order.raw = { ...(order.raw as Record<string, unknown>), id_address_delivery: '101' }
  return order
}

const makePayments = (reference: string) => {
  const payments = normalizePs16Payments(fixture('ps_payments.json').order_payments)
  payments[0]!.orderReference = reference
  return payments
}

interface MockTransfer {
  id: string
  psOrderId: number
  state: string
  manual: boolean
  idempotency_key: string
  idempotency_version: number
  accounted_invoice_id: string | null
  selected_payment_ids: string[] | null
  snapshot: unknown
}

interface RunOptions {
  args?: string[]
  orders?: NormalizedOrder[]
  existing?: Array<{ psOrderId: number; state: string }>
  watermark?: Date | null
  failStore?: boolean
}

async function runSync(opts: RunOptions = {}) {
  const orders = opts.orders ?? []
  const fetchQueries: FetchOrdersQuery[] = []
  const transitions: Array<{ id: string; to: string }> = []
  const globalSyncRuns: unknown[][] = []
  const storeErrorSyncRuns: unknown[][] = []
  const byPsOrderId = new Map<number, MockTransfer>()
  const byId = new Map<string, MockTransfer>()

  for (const existing of opts.existing ?? []) {
    const transfer: MockTransfer = {
      id: `transfer-${existing.psOrderId}`,
      psOrderId: existing.psOrderId,
      state: existing.state,
      manual: false,
      idempotency_key: `orderbridge:s9_test:${existing.psOrderId}:v1`,
      idempotency_version: 1,
      accounted_invoice_id: null,
      selected_payment_ids: null,
      snapshot: null,
    }
    byPsOrderId.set(transfer.psOrderId, transfer)
    byId.set(transfer.id, transfer)
  }

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const trimmed = sql.trim()
    if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') return { rows: [] }
    if (trimmed.includes("key = 'bridge_mode'")) return { rows: [] }
    if (trimmed.includes("key = 'timezone'")) return { rows: [{ value: { tz: 'UTC' } }] }
    if (trimmed.includes("key = 'booking_mode'")) return { rows: [{ value: { mode: 'approve' } }] }
    if (trimmed.startsWith('SELECT id, key, name, ps_url, currency')) return { rows: [storeRow] }
    if (trimmed.includes('MAX(COALESCE(')) return { rows: [{ last: opts.watermark ?? null }] }

    if (trimmed.startsWith('SELECT state, manual FROM orderbridge.transfers WHERE store_id = $1::uuid AND ps_order_id = $2')) {
      const transfer = byPsOrderId.get(Number(params[1]))
      return { rows: transfer ? [{ state: transfer.state, manual: transfer.manual }] : [] }
    }
    if (trimmed.includes('JOIN orderbridge.order_discrepancies d')
      && trimmed.includes("d.type = 'normalization_error'") && trimmed.includes('LIMIT 1')) {
      return { rows: [], rowCount: 0 }
    }
    if (trimmed.startsWith('SELECT id, idempotency_key, idempotency_version, accounted_invoice_id, selected_payment_ids, manual, state FROM orderbridge.transfers')) {
      const transfer = byPsOrderId.get(Number(params[1]))
      return {
        rows: transfer ? [{
          id: transfer.id,
          idempotency_key: transfer.idempotency_key,
          idempotency_version: transfer.idempotency_version,
          accounted_invoice_id: transfer.accounted_invoice_id,
          selected_payment_ids: transfer.selected_payment_ids,
          manual: transfer.manual,
          state: transfer.state,
        }] : [],
      }
    }
    if (trimmed.startsWith('SELECT type, severity, details, resolved_at IS NOT NULL AS resolved FROM orderbridge.order_discrepancies')) {
      return { rows: [] }
    }
    if (trimmed.startsWith('SELECT vat_snapshot FROM orderbridge.transfers')) {
      const transfer = byId.get(String(params[0]))
      return { rows: [{ vat_snapshot: transfer?.snapshot ?? null }] }
    }
    if (trimmed.startsWith('INSERT INTO orderbridge.transfers (')) {
      const transfer: MockTransfer = {
        id: `transfer-${String(params[1])}`,
        psOrderId: Number(params[1]),
        state: String(params[2]),
        manual: false,
        idempotency_key: String(params[4]),
        idempotency_version: 1,
        accounted_invoice_id: null,
        selected_payment_ids: null,
        snapshot: null,
      }
      byPsOrderId.set(transfer.psOrderId, transfer)
      byId.set(transfer.id, transfer)
      transitions.push({ id: transfer.id, to: transfer.state })
      return { rows: [{ id: transfer.id, state: transfer.state, inserted: true, manual: false }], rowCount: 1 }
    }
    if (trimmed.startsWith('WITH old AS')) {
      const keyedById = /WHERE id = \$1::uuid/.test(trimmed)
      const transfer = keyedById ? byId.get(String(params[0])) : byPsOrderId.get(Number(params[1]))
      const to = String(keyedById ? params[1] : params[2])
      const changed = transfer !== undefined && transfer.state !== to
      if (transfer) transfer.state = to
      if (changed && transfer) transitions.push({ id: transfer.id, to })
      return {
        rows: [{
          id: transfer?.id ?? String(params[0]),
          state: to,
          allowed: true,
          changed,
        }],
      }
    }
    if (trimmed.startsWith('INSERT INTO orderbridge.event_log')) return { rows: [] }
    if (trimmed.startsWith('INSERT INTO orderbridge.sync_runs')) {
      if (trimmed.includes('imported_n')) globalSyncRuns.push(params)
      else storeErrorSyncRuns.push(params)
      return { rows: [] }
    }
    if (trimmed.startsWith('SELECT ps_order_id, accounted_invoice_id, idempotency_version FROM orderbridge.transfers')) {
      return { rows: [] }
    }
    if (trimmed.startsWith('SELECT ps_order_id FROM orderbridge.transfers')) return { rows: [] }
    if (trimmed.startsWith('INSERT INTO orderbridge.') || trimmed.startsWith('UPDATE orderbridge.')) return { rows: [] }
    throw new Error(`oväntad SQL i S9-test: ${trimmed.slice(0, 180)}`)
  })

  const pool = {
    query,
    connect: async () => ({ query, release: async () => undefined }),
  } as unknown as Pool

  const createPsClient = (): Ps16Client => {
    if (opts.failStore) throw new Error('butiken är nere')
    return {
      fetchOrdersWithFailures: async (fetchQuery: FetchOrdersQuery) => {
        fetchQueries.push(fetchQuery)
        const selected = fetchQuery.orderId === undefined
          ? orders
          : orders.filter((order) => order.psOrderId === fetchQuery.orderId)
        return { orders: selected, normalizationErrors: [] }
      },
      fetchPayments: async (reference: string) => makePayments(reference),
      fetchDeliveryCountry: async () => 'SE',
      fetchCustomer: async () => ({ name: 'Test Kund', email: 'test@example.invalid' }),
      fetchDeliveryAddress: async () => null,
    } as unknown as Ps16Client
  }

  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const originalArgv = process.argv
  const originalPsKey = process.env.OB_PS_KEY_S9_TEST
  process.env.OB_PS_KEY_S9_TEST = 'test-key'
  process.argv = ['node', 'worker', 'sync', ...(opts.args ?? [])]
  let summaryRaw: unknown
  let errors = ''
  try {
    await main({
      pool, acc: {} as AccountedClient, cfg, createPsClient,
      acquireSyncLock: async () => ({ acquired: true, release: async () => undefined }),
    })
  } finally {
    const summaryCall = logSpy.mock.calls.find((call) => call[0] === 'sync klar:')
    summaryRaw = summaryCall?.[1]
    errors = errorSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
    process.argv = originalArgv
    if (originalPsKey === undefined) delete process.env.OB_PS_KEY_S9_TEST
    else process.env.OB_PS_KEY_S9_TEST = originalPsKey
    logSpy.mockRestore()
    errorSpy.mockRestore()
  }

  const summary = JSON.parse(String(summaryRaw)) as Record<string, number>

  return {
    summary,
    globalSyncRun: globalSyncRuns[0] ?? null,
    storeErrorSyncRuns,
    transitions,
    fetchQueries,
    errors,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('S9: sync_runs-loggning', () => {
  it('(a) normalfall: vattenmärket används som since och trigger loggas som cron', async () => {
    const watermark = new Date('2026-12-10T08:00:00.000Z')
    const result = await runSync({ watermark })

    expect(result.fetchQueries[0]?.since?.toISOString()).toBe(watermark.toISOString())
    expect(result.globalSyncRun).toEqual(['cron', 0, 0, 0, 0, 0])
  })

  it('(a) panelens rescan (--since) loggas som manual, inte cron', async () => {
    const result = await runSync({
      args: [`--store=${STORE_ID}`, '--since=2026-12-01', '--limit=1000'],
    })

    expect(result.fetchQueries[0]?.since?.toISOString()).toBe('2026-12-01T00:00:00.000Z')
    expect(result.globalSyncRun?.[0]).toBe('manual')
  })

  it('(b) butiksnivåfel räknas upp i summary.failed och globala sync_runs.failed_n', async () => {
    const result = await runSync({ failStore: true })

    expect(result.summary.failed).toBe(1)
    expect(result.globalSyncRun).toEqual(['cron', 0, 0, 0, 0, 1])
    expect(result.storeErrorSyncRuns).toHaveLength(1)
    expect(result.storeErrorSyncRuns[0]?.[0]).toBe(STORE_ID)
    expect(result.storeErrorSyncRuns[0]?.[1]).toBe('cron')
  })

  it('(c) validated_n följer faktiska validated-övergångar i process + continue', async () => {
    const result = await runSync({
      orders: [makeOrder(9101, 'REF-A'), makeOrder(9102, 'REF-B')],
      existing: [{ psOrderId: 9102, state: 'classified' }],
    })

    const actualValidated = result.transitions.filter((transition) => transition.to === 'validated')
    expect(actualValidated).toHaveLength(1)
    expect(result.summary.imported).toBe(2)
    expect(result.summary.blocked).toBe(0)
    expect(result.summary.validated).toBe(actualValidated.length)
    expect(result.globalSyncRun?.[1]).toBe(2)
    expect(result.globalSyncRun?.[2]).toBe(actualValidated.length)
  })

  it('(d) grönt normalflöde: befintliga summary-summor är oförändrade', async () => {
    const result = await runSync({ orders: [makeOrder(9201, 'REF-GREEN')] })

    expect(result.errors).toBe('')
    expect(result.summary).toMatchObject({
      fetched: 1,
      imported: 1,
      skipped: 0,
      blocked: 0,
      classified: 1,
      exported: 0,
      failed: 0,
    })
    expect(result.summary.validated).toBe(1)
    expect(result.globalSyncRun).toEqual(['cron', 1, 1, 1, 0, 0])
  })
})
