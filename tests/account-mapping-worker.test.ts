/**
 * account-mapping-worker.test.ts — steg 7: färsk mappning per verifikat.
 *
 * Provar att autoMarkPaid läser kontomappningen från DB för varje verifikat,
 * att alla rader i samma verifikat delar snapshoten och att en ogiltig rad i
 * DB stoppar bokningen fail-closed med ett tydligt fel i stället för default.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { AccountedClient, AccountedInvoiceFull } from '../src/accounted/AccountedClient.js'
import { autoMarkPaid, type AutoMarkPaidContext } from '../src/pipeline/worker.js'

interface MappingRow {
  key: string
  account_number: string
}

interface OrderState {
  ps_order_id: number
  accounted_invoice_id: string
  idempotency_key: string
  state: 'accounted_created' | 'synced' | 'failed'
  attempts: number
  blockedReason: string | null
}

function makeOrder(id: number): OrderState {
  return {
    ps_order_id: id,
    accounted_invoice_id: 'inv-mapping',
    idempotency_key: `orderbridge:test:${id}`,
    state: 'accounted_created',
    attempts: 0,
    blockedReason: null,
  }
}

function stubWorkerPool(initialOrders: OrderState[], mappingRows: MappingRow[]) {
  const orders = new Map(initialOrders.map((order) => [order.ps_order_id, order]))
  const state = {
    orders,
    mappingRows: [...mappingRows],
    mappingSelectCalls: 0,
    events: [] as unknown[][],
  }

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("state = 'synced'") && sql.includes('journal_entry_id IS NOT NULL')) {
      return { rows: [] }
    }
    if (sql.includes("t.state = 'accounted_created'")) {
      return {
        rows: [...orders.values()]
          .filter((order) => order.state === 'accounted_created')
          .map((order) => ({
            ps_order_id: order.ps_order_id,
            accounted_invoice_id: order.accounted_invoice_id,
            idempotency_key: order.idempotency_key,
            date_paid: new Date('2026-12-20T09:00:00Z'),
            reference: `REF${order.ps_order_id}`,
          })),
      }
    }
    if (sql.includes('FROM orderbridge.account_mappings')) {
      state.mappingSelectCalls++
      return { rows: state.mappingRows.map((row) => ({ ...row })) }
    }
    if (sql.includes('WITH old AS')) {
      if (params[2] === 'synced') {
        const order = orders.get(Number(params[1]))
        if (!order || order.state !== 'accounted_created') return { rows: [] }
        order.state = 'synced'
        return {
          rows: [{ id: `transfer-${order.ps_order_id}`, state: 'synced', allowed: true, changed: true }],
        }
      }
      // Samma catch-väg som den riktiga SQL:en: försök 1–2 lämnar state orört,
      // tredje misslyckandet sätter failed + ett tydligt blocked_reason.
      const order = orders.get(Number(params[2]))
      if (order && order.state === 'accounted_created') {
        order.attempts++
        if (order.attempts >= 3) {
          order.state = 'failed'
          order.blockedReason = String(params[1])
        }
      }
      return { rows: [] }
    }
    if (sql.includes('INSERT INTO orderbridge.event_log')) {
      state.events.push(params)
      return { rows: [] }
    }
    throw new Error(`oväntad SQL i kontomappningstest: ${sql.trim().slice(0, 160)}`)
  })

  return { pool: { query } as unknown as Pool, query, state }
}

type AccStub = AccountedClient & {
  getInvoice: ReturnType<typeof vi.fn>
  markSent: ReturnType<typeof vi.fn>
  markPaid: ReturnType<typeof vi.fn>
}

function stubAcc(invoice: AccountedInvoiceFull): AccStub {
  return {
    getInvoice: vi.fn(async () => invoice),
    markSent: vi.fn(async () => ({})),
    markPaid: vi.fn(async () => ({ journal_entry_id: null })),
  } as unknown as AccStub
}

const invoice: AccountedInvoiceFull = {
  id: 'inv-mapping',
  status: 'sent',
  invoice_number: 'F-500',
  currency: 'SEK',
  vat_treatment: null,
  delivery_country: 'SE',
  subtotal: 300,
  vat_amount: 43,
  total: 343,
  items: [
    { vat_rate: 25, line_total: 100, vat_amount: 25, line_type: 'product' },
    { vat_rate: 12, line_total: 100, vat_amount: 12, line_type: 'product' },
    { vat_rate: 6, line_total: 100, vat_amount: 6, line_type: 'product' },
  ],
}

const ctx: AutoMarkPaidContext = {
  storeId: 'store-mapping',
  storeKey: 'mapping-store',
  storeName: 'Testbutik',
  tz: 'Europe/Stockholm',
  orderCutoff: null,
  orderWindowEnd: null,
  dryRun: false,
  testMode: false,
  bookingMode: 'auto',
}

const firstMapping: MappingRow[] = [
  { key: 'revenue_se_25', account_number: '4001' },
  { key: 'revenue_se_12', account_number: '4002' },
  { key: 'revenue_se_6', account_number: '4003' },
  { key: 'vat_25', account_number: '4611' },
  { key: 'vat_12', account_number: '4621' },
  { key: 'vat_6', account_number: '4631' },
  { key: 'ar_stripe', account_number: '1969' },
]

const secondMapping: MappingRow[] = [
  { key: 'revenue_se_25', account_number: '5001' },
  { key: 'revenue_se_12', account_number: '5002' },
  { key: 'revenue_se_6', account_number: '5003' },
  { key: 'vat_25', account_number: '5611' },
  { key: 'vat_12', account_number: '5621' },
  { key: 'vat_6', account_number: '5631' },
  { key: 'ar_stripe', account_number: '2969' },
]

function markPaidLines(acc: AccStub, callIndex: number): Array<{ account_number: string }> {
  const payload = acc.markPaid.mock.calls[callIndex]?.[1] as { lines?: Array<{ account_number: string }> } | undefined
  return payload?.lines ?? []
}

describe('kontomappning: workerbokning läser färskt per verifikat', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('byter konton mellan två verifikat utan omstart och delar snapshot inom varje verifikat', async () => {
    const { pool, state } = stubWorkerPool([makeOrder(9001)], firstMapping)
    const acc = stubAcc(invoice)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await autoMarkPaid(pool, acc, ctx)

    expect(state.mappingSelectCalls).toBe(1)
    expect(acc.markPaid).toHaveBeenCalledTimes(1)
    expect(markPaidLines(acc, 0).map((line) => line.account_number)).toEqual([
      '4001', '4611', '4002', '4621', '4003', '4631', '1969',
    ])
    expect(state.orders.get(9001)?.state).toBe('synced')
    expect(JSON.parse(String(state.events[0]?.[2])).journalAccount).toBe('1969')

    state.mappingRows = [...secondMapping]
    state.orders.set(9002, makeOrder(9002))

    await autoMarkPaid(pool, acc, ctx)

    expect(state.mappingSelectCalls).toBe(2)
    expect(acc.markPaid).toHaveBeenCalledTimes(2)
    expect(markPaidLines(acc, 1).map((line) => line.account_number)).toEqual([
      '5001', '5611', '5002', '5621', '5003', '5631', '2969',
    ])
    expect(state.orders.get(9002)?.state).toBe('synced')
    expect(JSON.parse(String(state.events[1]?.[2])).journalAccount).toBe('2969')
    expect(acc.markPaid.mock.calls[0]?.[0]).toBe(invoice.id)
    expect(acc.markPaid.mock.calls[0]?.[2]).toBe('orderbridge:test:9001:markpaid')
    expect(acc.markPaid.mock.calls[1]?.[2]).toBe('orderbridge:test:9002:markpaid')

    const workerLogs = logSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
    expect(workerLogs).toContain('Dr 1969')
    expect(workerLogs).toContain('Dr 2969')
  })

  it('ogiltig icke-tom DB-rad stoppar bokföringen fail-closed med tydligt fel', async () => {
    const { pool, state } = stubWorkerPool(
      [makeOrder(9003)],
      [{ key: 'revenue_se_25', account_number: '30A1' }],
    )
    const acc = stubAcc(invoice)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await autoMarkPaid(pool, acc, ctx)
    expect(state.orders.get(9003)).toMatchObject({ state: 'accounted_created', attempts: 1 })

    await autoMarkPaid(pool, acc, ctx)
    expect(state.orders.get(9003)).toMatchObject({ state: 'accounted_created', attempts: 2 })

    await autoMarkPaid(pool, acc, ctx)

    const order = state.orders.get(9003)!
    expect(order.state).toBe('failed')
    expect(order.attempts).toBe(3)
    expect(order.blockedReason).toContain('ogiltig kontomappning för revenue_se_25')
    expect(order.blockedReason).toContain('30A1')
    expect(order.blockedReason).toContain('förväntade exakt fyra siffror')
    expect(acc.markPaid).not.toHaveBeenCalled()
    expect(acc.markSent).not.toHaveBeenCalled()
    expect(state.events).toHaveLength(0)
    expect(state.mappingSelectCalls).toBe(3)

    const loggedErrors = errorSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
    expect(loggedErrors).toContain('ogiltig kontomappning för revenue_se_25')
    expect(loggedErrors).toContain('30A1')
  })
})
