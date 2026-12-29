import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import type { ObConfig } from '../src/pipeline/config.js'
import { main } from '../src/pipeline/worker.js'
import type { Ps16Client, Ps16Config } from '../src/ps/Ps16Client.js'
import { runPayoutBooking } from '../src/stripe/payoutRunner.js'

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

interface StoreRow {
  id: string
  key: string
  name: string
  ps_url: string
  currency: string
  paid_state_ids: number[]
  test_mode: boolean
  order_cutoff: string | null
  order_window_end: string | null
  payout_cutoff: string | null
  payout_window_end: string | null
  stripe_key_env: string | null
  ps_key_env: string | null
}

const storeRow = (id: string, key: string): StoreRow => ({
  id,
  key,
  name: key,
  ps_url: `https://${key}.invalid`,
  currency: 'SEK',
  paid_state_ids: [2, 3],
  test_mode: false,
  order_cutoff: null,
  order_window_end: null,
  payout_cutoff: null,
  payout_window_end: null,
  stripe_key_env: null,
  ps_key_env: 'OB_PS_KEY_V10_TEST',
})

const STORE_A = '11111111-1111-4111-8111-111111111111'
const STORE_B = '22222222-2222-4222-8222-222222222222'

const payoutRow = (id: string, storeId: string, payoutDate: string) => ({
  id,
  store_id: storeId,
  stripe_txn_id: `txn_${id}`,
  amount_net: '239.03',
  amount_fees: '5.47',
  amount_gross: '244.50',
  payout_date: payoutDate,
  state: 'new',
  journal_entry_id: null,
  bank_transaction_id: null,
  document_id: null,
  blocked_reason: null,
  raw: {},
})

function makePool(opts: {
  stores: StoreRow[]
  payouts?: ReturnType<typeof payoutRow>[]
  bridgeMode?: 'live' | 'paused'
}) {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const payouts = opts.payouts ?? []
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params })
    if (sql.includes("key = 'bridge_mode'")) {
      return { rows: opts.bridgeMode === 'paused' ? [{ value: { mode: 'paused' } }] : [] }
    }
    if (sql.includes("key = 'timezone'") || sql.includes("key = 'booking_mode'")) return { rows: [] }
    if (sql.includes('FROM orderbridge.stores')) {
      if (sql.includes('WHERE id = $1::uuid')) {
        return { rows: opts.stores.filter((s) => s.id === params[0]) }
      }
      return { rows: opts.stores }
    }
    if (sql.includes('FROM orderbridge.ps_orders')) return { rows: [{ last: null }] }
    if (sql.includes('FROM orderbridge.stripe_payouts')) {
      if (sql.includes("state = 'new'")) {
        return { rows: payouts.filter((p) => p.store_id === params[0] && p.state === 'new') }
      }
      if (sql.includes("state = 'booked'")) return { rows: [] }
    }
    if (sql.includes('FROM orderbridge.transfers')) return { rows: [] }
    return { rows: [] }
  })
  return { pool: { query } as unknown as Pool, calls }
}

function makeFetchOrdersSpy() {
  const calls: string[] = []
  const createPsClient = (c: Ps16Config): Ps16Client => ({
    fetchOrders: vi.fn(async () => {
      calls.push(c.url)
      return []
    }),
  }) as unknown as Ps16Client
  return { calls, createPsClient }
}

const originalArgv = process.argv
const originalKey = process.env.OB_PS_KEY_V10_TEST
const lockStub = async () => ({ acquired: true, release: async () => undefined })

afterEach(() => {
  vi.restoreAllMocks()
  process.argv = originalArgv
  if (originalKey === undefined) delete process.env.OB_PS_KEY_V10_TEST
  else process.env.OB_PS_KEY_V10_TEST = originalKey
})

describe('V10: --store scopes hela sync-rundan', () => {
  it('sync med --store=<A> anropar fetchOrders för A men aldrig för B', async () => {
    process.env.OB_PS_KEY_V10_TEST = 'test-key'
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const stores = [storeRow(STORE_A, 'v10_store_a'), storeRow(STORE_B, 'v10_store_b')]
    const { pool } = makePool({ stores })
    const ps = makeFetchOrdersSpy()
    const acc = {} as AccountedClient

    process.argv = ['node', 'worker', 'sync', `--store=${STORE_A}`, '--since=2026-12-01', '--limit=1000']
    await main({ pool, acc, cfg, createPsClient: ps.createPsClient, acquireSyncLock: lockStub })

    expect(ps.calls).toEqual(['https://v10_store_a.invalid'])
  })

  it('payout-bokningen i en scopad körning bearbetar bara A:s payouts', async () => {
    process.env.OB_PS_KEY_V10_TEST = 'test-key'
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const stores = [storeRow(STORE_A, 'v10_store_a'), storeRow(STORE_B, 'v10_store_b')]
    const payouts = [
      payoutRow('pay-a', STORE_A, '2026-12-10'),
      payoutRow('pay-b', STORE_B, '2026-12-12'),
    ]
    const { pool, calls } = makePool({ stores, payouts })
    const ps = makeFetchOrdersSpy()
    const listTransactions = vi.fn(async () => [])
    const acc = { listTransactions } as unknown as AccountedClient
    const payoutStores: string[] = []
    const payoutRunner = async (...args: Parameters<typeof runPayoutBooking>) => {
      payoutStores.push(args[2])
      return runPayoutBooking(...args)
    }

    process.argv = ['node', 'worker', 'sync', `--store=${STORE_A}`, '--since=2026-12-01', '--limit=1000']
    await main({ pool, acc, cfg, createPsClient: ps.createPsClient, runPayoutBooking: payoutRunner, acquireSyncLock: lockStub })

    expect(payoutStores).toEqual([STORE_A])
    expect(listTransactions).toHaveBeenCalledTimes(1)
    expect(listTransactions).toHaveBeenCalledWith({
      status: 'unbooked', date_from: '2026-12-07', date_to: '2026-12-17', search: 'stripe', limit: 100,
    })
    const payoutQueries = calls.filter((c) => c.sql.includes('FROM orderbridge.stripe_payouts'))
    expect(payoutQueries.length).toBeGreaterThan(0)
    expect(payoutQueries.every((c) => c.params[0] === STORE_A)).toBe(true)
  })

  it('sync utan flagga bearbetar alla butiker som idag', async () => {
    process.env.OB_PS_KEY_V10_TEST = 'test-key'
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const stores = [storeRow(STORE_A, 'v10_store_a'), storeRow(STORE_B, 'v10_store_b')]
    const payouts = [
      payoutRow('pay-a', STORE_A, '2026-12-10'),
      payoutRow('pay-b', STORE_B, '2026-12-12'),
    ]
    const { pool } = makePool({ stores, payouts })
    const ps = makeFetchOrdersSpy()
    const listTransactions = vi.fn(async () => [])
    const acc = { listTransactions } as unknown as AccountedClient
    const payoutStores: string[] = []
    const payoutRunner = async (...args: Parameters<typeof runPayoutBooking>) => {
      payoutStores.push(args[2])
      return runPayoutBooking(...args)
    }

    process.argv = ['node', 'worker', 'sync']
    await main({ pool, acc, cfg, createPsClient: ps.createPsClient, runPayoutBooking: payoutRunner, acquireSyncLock: lockStub })

    expect(ps.calls).toEqual(['https://v10_store_a.invalid', 'https://v10_store_b.invalid'])
    expect(payoutStores).toEqual([STORE_A, STORE_B])
    expect(listTransactions).toHaveBeenCalledTimes(2)
  })

  it('bridge_mode=paused stoppar även en scopad körning före externa anrop', async () => {
    process.env.OB_PS_KEY_V10_TEST = 'test-key'
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const { pool } = makePool({ stores: [storeRow(STORE_A, 'v10_store_a')], bridgeMode: 'paused' })
    const ps = makeFetchOrdersSpy()
    const payoutRunner = vi.fn()
    const acc = {} as AccountedClient

    process.argv = ['node', 'worker', 'sync', `--store=${STORE_A}`, '--since=2026-12-01']
    await main({ pool, acc, cfg, createPsClient: ps.createPsClient, runPayoutBooking: payoutRunner as never, acquireSyncLock: lockStub })

    expect(ps.calls).toEqual([])
    expect(payoutRunner).not.toHaveBeenCalled()
  })
})
