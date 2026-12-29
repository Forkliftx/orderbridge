import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import type { PostgresRepo } from '../src/panel/PostgresRepo.js'
import { processOrder, type OrderCtx } from '../src/pipeline/worker.js'
import type { Ps16Client } from '../src/ps/Ps16Client.js'
import { normalizePs16Order, normalizePs16Payments } from '../src/ps/normalize.js'

const fixture = (name: string) => JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'),
) as Record<string, any>

const makeOrder = () => {
  const order = normalizePs16Order(fixture('ps_order_se_25.json').orders[0])
  order.raw = { ...(order.raw as Record<string, unknown>), id_address_delivery: '1' }
  return order
}

const makePayments = () => normalizePs16Payments(fixture('ps_payments.json').order_payments)

function makeFakePool() {
  const insertedTransfers: Array<{ state: unknown; blockedReason: unknown }> = []
  const insertedOrders: Array<{ customerName: unknown; customerEmail: unknown }> = []
  const insertedDiscrepancies: Array<{
    transferId: unknown
    type: unknown
    severity: unknown
    details: unknown
  }> = []

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 }
    if (sql.includes('WITH old AS')) {
      const stateParam = sql.includes('WHERE store_id = $1::uuid AND ps_order_id = $2') ? params[2] : params[1]
      return {
        rows: [{ id: 'transfer-1', state: String(stateParam), allowed: true, changed: true }],
        rowCount: 1,
      }
    }
    if (sql.includes('INSERT INTO orderbridge.ps_orders')) {
      insertedOrders.push({ customerName: params[6], customerEmail: params[7] })
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO orderbridge.ps_order_items')) return { rows: [], rowCount: 1 }
    if (sql.includes('INSERT INTO orderbridge.ps_order_payments')) return { rows: [], rowCount: 1 }
    if (sql.includes('INSERT INTO orderbridge.customers')) return { rows: [], rowCount: 1 }
    if (sql.includes('INSERT INTO orderbridge.transfers (')) {
      insertedTransfers.push({ state: params[2], blockedReason: params[3] })
      return {
        rows: [{ id: 'transfer-1', state: String(params[2]), inserted: true, manual: false }],
        rowCount: 1,
      }
    }
    if (sql.includes('INSERT INTO orderbridge.order_discrepancies')) {
      insertedDiscrepancies.push({
        transferId: params[0],
        type: params[1],
        severity: params[2],
        details: typeof params[3] === 'string' ? JSON.parse(params[3]) : params[3],
      })
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO orderbridge.event_log')) return { rows: [], rowCount: 1 }
    if (sql.startsWith('SELECT idempotency_key, idempotency_version, accounted_invoice_id')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('SELECT delivery_address FROM')) {
      return { rows: [{ delivery_address: null }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT accounted_customer_id FROM')) {
      return { rows: [{ accounted_customer_id: 'cus-1' }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT COALESCE(MAX(attempt_no)')) {
      return { rows: [{ n: 1 }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT id FROM orderbridge.transfers')) {
      return { rows: [{ id: 'transfer-1' }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO orderbridge.transfer_attempts')) {
      return { rows: [], rowCount: 1 }
    }
    throw new Error(`oväntad SQL i S10-test: ${sql.slice(0, 120)}`)
  })

  const client = { query, release: vi.fn() }
  return {
    pool: { query, connect: async () => client } as unknown as Pool,
    insertedTransfers,
    insertedOrders,
    insertedDiscrepancies,
  }
}

function makeContext(fetchCustomer: ReturnType<typeof vi.fn>) {
  const order = makeOrder()
  const createDraftInvoice = vi.fn(async () => ({ id: 'inv-1', status: 'draft', invoiceNumber: null }))
  const ps = {
    fetchDeliveryCountry: vi.fn(async () => 'SE'),
    fetchCustomer,
    fetchDeliveryAddress: vi.fn(async () => null),
  } as unknown as Ps16Client
  const acc = {
    getInvoice: vi.fn(async () => null),
    createDraftInvoice,
  } as unknown as AccountedClient
  const summary = { fetched: 1, imported: 1, skipped: 0, blocked: 0, classified: 0, exported: 0, failed: 0 }
  const repo = { markInvoiceCreated: vi.fn(async () => undefined) } as unknown as PostgresRepo
  const ctx: OrderCtx = {
    tz: 'Europe/Stockholm',
    storeId: 'store-1',
    storeKey: 'test-store',
    storeName: 'Test Store',
    storeCurrency: 'SEK',
    order,
    payments: makePayments(),
    ps,
    acc,
    dryRun: false,
    cfg: {} as OrderCtx['cfg'],
    summary,
  }
  return { ctx, createDraftInvoice, summary, repo }
}

describe('S10: kundhämtningsfel är fail-closed och synligt', () => {
  it('a) PS-anropet kastar ⇒ blocked med röd customer_fetch_failed (inte tom kund)', async () => {
    const fetchCustomer = vi.fn(async (): Promise<{ name: string; email: string | null }> => {
      throw new Error('PS kund-API nere')
    })
    const { ctx, createDraftInvoice, summary, repo } = makeContext(fetchCustomer)
    const fake = makeFakePool()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await processOrder(fake.pool, repo, ctx)
    } finally {
      errorSpy.mockRestore()
    }

    expect(fetchCustomer).toHaveBeenCalledTimes(1)
    expect(fake.insertedTransfers).toEqual([{ state: 'blocked', blockedReason: 'customer_fetch_failed' }])
    expect(fake.insertedDiscrepancies).toHaveLength(1)
    expect(fake.insertedDiscrepancies[0]).toMatchObject({
      type: 'customer_fetch_failed',
      severity: 'red',
      details: { customerId: ctx.order.customerId, error: 'PS kund-API nere' },
    })
    expect(fake.insertedOrders).toEqual([{ customerName: null, customerEmail: null }])
    expect(fake.insertedOrders[0]!.customerName).not.toBe('')
    expect(createDraftInvoice).not.toHaveBeenCalled()
    expect(summary.blocked).toBe(1)
    expect(summary.exported).toBe(0)
  })

  it('b) loggar kundhämtningsfel <store> <order>: <fel> i konsolen', async () => {
    const fetchCustomer = vi.fn(async (): Promise<{ name: string; email: string | null }> => {
      throw new Error('timeout')
    })
    const { ctx, repo } = makeContext(fetchCustomer)
    const fake = makeFakePool()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let errorCalls: unknown[][] = []
    try {
      await processOrder(fake.pool, repo, ctx)
    } finally {
      errorCalls = errorSpy.mock.calls.map((call) => [...call])
      errorSpy.mockRestore()
    }

    expect(errorCalls).toContainEqual(['kundhämtningsfel test-store 9001: timeout'])
  })

  it('c) giltigt svar med tomt namn i källan passerar som idag (regression)', async () => {
    const fetchCustomer = vi.fn(async () => ({ name: '', email: null }))
    const { ctx, createDraftInvoice, summary, repo } = makeContext(fetchCustomer)
    const fake = makeFakePool()

    await processOrder(fake.pool, repo, ctx)

    expect(fake.insertedTransfers).toEqual([{ state: 'validated', blockedReason: null }])
    expect(fake.insertedOrders).toEqual([{ customerName: '', customerEmail: null }])
    expect(fake.insertedDiscrepancies).toHaveLength(0)
    expect(createDraftInvoice).toHaveBeenCalledTimes(1)
    expect(summary.blocked).toBe(0)
    expect(summary.exported).toBe(1)
  })

  it('d) normalflödet är fortsatt grönt', async () => {
    const fetchCustomer = vi.fn(async () => ({ name: 'Test Kund', email: 'test@example.invalid' }))
    const { ctx, createDraftInvoice, summary, repo } = makeContext(fetchCustomer)
    const fake = makeFakePool()

    await processOrder(fake.pool, repo, ctx)

    expect(fake.insertedTransfers).toEqual([{ state: 'validated', blockedReason: null }])
    expect(fake.insertedOrders).toEqual([{ customerName: 'Test Kund', customerEmail: 'test@example.invalid' }])
    expect(fake.insertedDiscrepancies).toHaveLength(0)
    expect(createDraftInvoice).toHaveBeenCalledTimes(1)
    expect(summary.validated).toBe(1)
    expect(summary.classified).toBe(1)
    expect(summary.exported).toBe(1)
    expect(summary.blocked).toBe(0)
  })
})
