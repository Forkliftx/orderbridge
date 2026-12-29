import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizePs16Order, normalizePs16Payments } from '../src/ps/normalize.js'

const fixture = (name: string) => JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'),
) as Record<string, any>

const mocks = vi.hoisted(() => ({
  poolQuery: vi.fn(),
  poolEnd: vi.fn(async () => undefined),
  fetchOrders: vi.fn(),
  fetchPayments: vi.fn(),
  fetchDeliveryCountry: vi.fn(),
  fetchCustomer: vi.fn(),
  fetchDeliveryAddress: vi.fn(),
  markInvoiceCreated: vi.fn(async () => undefined),
}))

vi.mock('pg', () => ({
  Pool: class {
    query = mocks.poolQuery
    connect = async () => ({ query: mocks.poolQuery, release: async () => undefined })
    end = mocks.poolEnd
  },
}))

vi.mock('../src/lib/debugLog.js', () => ({
  installConsoleTee: vi.fn(),
}))

vi.mock('../src/ps/Ps16Client.js', () => ({
  Ps16Client: class {
    fetchOrders = mocks.fetchOrders
    fetchPayments = mocks.fetchPayments
    fetchDeliveryCountry = mocks.fetchDeliveryCountry
    fetchCustomer = mocks.fetchCustomer
    fetchDeliveryAddress = mocks.fetchDeliveryAddress
  },
}))

vi.mock('../src/accounted/AccountedClient.js', () => ({
  AccountedClient: class {},
}))

vi.mock('../src/panel/PostgresRepo.js', () => ({
  PostgresRepo: class {
    markInvoiceCreated = mocks.markInvoiceCreated
  },
}))

vi.mock('../src/pipeline/config.js', () => ({
  loadConfig: () => ({
    dbUrl: 'postgresql://unused',
    psUrl: 'https://ps.invalid',
    psKey: 'unused',
    accUrl: 'https://acc.invalid',
    accKey: 'unused',
    accCompanyId: 'unused',
    panelPassword: 'unused',
    sessionSecret: 'unused',
    panelHost: '127.0.0.1',
    panelPort: 3001,
  }),
  getStorePsKey: () => 'test-key',
}))

const { main } = await import('../src/pipeline/worker.js')

const makeOrder = (psOrderId: number, reference: string, addressId: number) => {
  const order = normalizePs16Order(fixture('ps_order_se_25.json').orders[0])
  order.psOrderId = psOrderId
  order.reference = reference
  order.raw = { ...(order.raw as Record<string, unknown>), id_address_delivery: String(addressId) }
  return order
}

const makePayments = (reference: string) => {
  const payments = normalizePs16Payments(fixture('ps_payments.json').order_payments)
  payments[0]!.orderReference = reference
  return payments
}

interface SyncScenarioResult {
  summary: Record<string, number>
  syncRunParams: unknown[] | null
  errorCalls: unknown[][]
  errorOutput: string
  deliveryCountryCalls: unknown[]
  fetchPaymentsCalls: unknown[]
}

async function runSyncScenario(): Promise<SyncScenarioResult> {
  vi.clearAllMocks()
  const orderA = makeOrder(9101, 'REF-A', 101)
  const orderB = makeOrder(9102, 'REF-B', 102)
  const paymentsA = makePayments('REF-A')
  const paymentsB = makePayments('REF-B')
  let syncRunParams: unknown[] | null = null

  mocks.fetchOrders.mockResolvedValue([orderA, orderB])
  mocks.fetchPayments.mockImplementation(async (reference: string) =>
    reference === 'REF-A' ? paymentsA : paymentsB)
  mocks.fetchDeliveryCountry.mockImplementation(async (addressId: number) => {
    if (addressId === 101) throw new Error('processOrder-A sprängde')
    return 'SE'
  })
  mocks.fetchCustomer.mockResolvedValue({ name: 'Test Kund', email: 'test@example.invalid' })
  mocks.fetchDeliveryAddress.mockResolvedValue(null)
  mocks.poolQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    const trimmed = sql.trim()
    if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') return { rows: [] }
    if (trimmed === "SELECT value FROM orderbridge.settings WHERE key = 'bridge_mode'") return { rows: [] }
    if (trimmed === "SELECT value FROM orderbridge.settings WHERE key = 'timezone'") return { rows: [] }
    if (trimmed === "SELECT value FROM orderbridge.settings WHERE key = 'booking_mode'") {
      return { rows: [{ value: { mode: 'approve' } }] }
    }
    if (trimmed.startsWith('SELECT id, key, name, ps_url, currency')) {
      return { rows: [{
        id: 'store-1', key: 'test-store', name: 'Test Store', ps_url: 'https://ps.invalid',
        currency: 'SEK', paid_state_ids: [2, 3], test_mode: false,
        order_cutoff: null, order_window_end: null, payout_cutoff: null, payout_window_end: null,
        stripe_key_env: null, ps_key_env: null,
      }] }
    }
    if (trimmed.startsWith('SELECT state, manual FROM orderbridge.transfers')) return { rows: [] }
    if (trimmed.startsWith('INSERT INTO orderbridge.transfers (')) {
      return { rows: [{ id: `transfer-${String(params[1])}`, state: params[2], inserted: true, manual: false }] }
    }
    if (trimmed.startsWith('WITH old AS')) {
      return { rows: [{ id: String(params[0]), state: String(params[1]), changed: true }] }
    }
    if (trimmed.startsWith('SELECT ps_order_id, accounted_invoice_id, idempotency_version')) return { rows: [] }
    if (trimmed.startsWith('SELECT ps_order_id FROM orderbridge.transfers')) return { rows: [] }
    if (trimmed.startsWith('INSERT INTO orderbridge.sync_runs')) {
      syncRunParams = params
      return { rows: [] }
    }
    if (/^(INSERT INTO orderbridge\.(ps_orders|ps_order_items|ps_order_payments|customers|event_log))/u.test(trimmed)) {
      return { rows: [] }
    }
    throw new Error(`oväntad SQL i V1-test: ${trimmed.slice(0, 120)}`)
  })

  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  const originalArgv = process.argv
  process.argv = ['node', 'worker', 'sync', '--since=2026-01-01', '--limit=2']
  try {
    await main({ acquireSyncLock: async () => ({ acquired: true, release: async () => undefined }) })
  } finally {
    process.argv = originalArgv
  }

  const summaryCall = logSpy.mock.calls.find((call) => call[0] === 'sync klar:')
  const summary = JSON.parse(String(summaryCall?.[1])) as Record<string, number>
  const errorCalls = errorSpy.mock.calls.map((call) => [...call])
  errorSpy.mockRestore()
  logSpy.mockRestore()

  return {
    summary,
    syncRunParams,
    errorCalls,
    errorOutput: errorCalls.map((call) => call.map(String).join(' ')).join('\n'),
    deliveryCountryCalls: mocks.fetchDeliveryCountry.mock.calls.map((call) => call[0]),
    fetchPaymentsCalls: mocks.fetchPayments.mock.calls.map((call) => call[0]),
  }
}

describe('V1: orderfel isoleras per order i sync-loopen', () => {
  let result: SyncScenarioResult

  beforeEach(async () => {
    result = await runSyncScenario()
  })

  it('order A som kastar i processOrder stoppar inte order B i samma runda', () => {
    expect(result.fetchPaymentsCalls).toEqual(['REF-A', 'REF-B'])
    expect(result.deliveryCountryCalls).toEqual([101, 102])
    expect(result.summary.classified).toBe(1)
  })

  it('summary.failed räknas upp samtidigt som övriga ordrar fortsätter', () => {
    expect(result.summary.failed).toBe(1)
    expect(result.summary.imported).toBe(2)
    expect(result.syncRunParams?.[5]).toBe(1)
  })

  it('felet loggas med rätt ps_order_id för den misslyckade ordern', () => {
    expect(result.errorOutput).toContain('order 9101 misslyckades:')
    expect(result.errorOutput).toContain('processOrder-A sprängde')
    expect(result.errorOutput).not.toContain('9102')
  })
})
