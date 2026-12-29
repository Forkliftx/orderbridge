import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import { classifyOrder, classificationWarningDiscrepancies } from '../src/domain/classify.js'
import type { PostgresRepo } from '../src/panel/PostgresRepo.js'
import { continueTransfer, processOrder, type OrderCtx } from '../src/pipeline/worker.js'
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

interface FakeTransfer {
  id: string
  idempotency_key: string
  idempotency_version: number
  accounted_invoice_id: string | null
  selected_payment_ids: string[] | null
  manual: boolean
  vat_snapshot: unknown
}

interface FakeDiscrepancy {
  type: string
  severity: string
  details: unknown
  resolved: boolean
}

function makeFakePool(opts: { transfer?: FakeTransfer | null; snapshot?: unknown; discrepancies?: FakeDiscrepancy[] } = {}) {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const insertedDiscrepancies: Array<{ transferId: unknown; type: unknown; severity: unknown; details: unknown }> = []
  const state = {
    transfer: opts.transfer ?? null,
    snapshot: opts.snapshot ?? null,
    discrepancies: opts.discrepancies ?? [],
  }

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params })
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 }
    if (sql.includes('WITH old AS')) {
      const stateParam = sql.includes('WHERE store_id = $1::uuid AND ps_order_id = $2') ? params[2] : params[1]
      return { rows: [{ id: 'transfer-1', state: String(stateParam), changed: true }], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO orderbridge.ps_orders')) return { rows: [], rowCount: 1 }
    if (sql.includes('INSERT INTO orderbridge.ps_order_items')) return { rows: [], rowCount: 1 }
    if (sql.includes('INSERT INTO orderbridge.ps_order_payments')) return { rows: [], rowCount: 1 }
    if (sql.includes('INSERT INTO orderbridge.customers')) return { rows: [], rowCount: 1 }
    if (sql.includes('INSERT INTO orderbridge.transfers (')) {
      return { rows: [{ id: 'transfer-1', state: params[2], inserted: true, manual: false }], rowCount: 1 }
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
    if (sql.startsWith('SELECT id, idempotency_key')) {
      return { rows: state.transfer ? [state.transfer] : [], rowCount: state.transfer ? 1 : 0 }
    }
    if (sql.startsWith('SELECT type, severity, details')) {
      return { rows: state.discrepancies, rowCount: state.discrepancies.length }
    }
    if (sql.startsWith('SELECT vat_snapshot FROM orderbridge.transfers')) {
      return { rows: [{ vat_snapshot: state.snapshot }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT idempotency_key, idempotency_version, accounted_invoice_id')) {
      return { rows: [state.transfer], rowCount: state.transfer ? 1 : 0 }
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
    throw new Error(`oväntad SQL i fake pool: ${sql.slice(0, 120)}`)
  })

  const client = { query, release: vi.fn() }
  return {
    pool: { query, connect: async () => client } as unknown as Pool,
    query,
    queries,
    insertedDiscrepancies,
    state,
  }
}

const makeContext = (over: {
  order?: ReturnType<typeof makeOrder>
  country?: string | null
  acc?: Partial<AccountedClient>
} = {}): OrderCtx & { createDraftInvoice: ReturnType<typeof vi.fn>; repo: PostgresRepo } => {
  const order = over.order ?? makeOrder()
  const createDraftInvoice = vi.fn(async () => ({ id: 'inv-1', status: 'draft', invoiceNumber: null }))
  const ps = {
    fetchDeliveryCountry: vi.fn(async () => over.country === undefined ? 'SE' : over.country),
    fetchCustomer: vi.fn(async () => ({ name: 'Test Kund', email: 'test@example.invalid' })),
    fetchDeliveryAddress: vi.fn(async () => null),
  } as unknown as Ps16Client
  const acc = {
    getInvoice: vi.fn(async () => null),
    createDraftInvoice,
    ...over.acc,
  } as unknown as AccountedClient
  const summary = { fetched: 1, imported: 1, skipped: 0, blocked: 0, classified: 0, exported: 0, failed: 0 }
  const repo = { markInvoiceCreated: vi.fn(async () => undefined) } as unknown as PostgresRepo
  return {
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
    createDraftInvoice,
    repo,
  }
}

const transfer = (snapshot: unknown = null, selectedPaymentIds: string[] | null = null): FakeTransfer => ({
  id: 'transfer-1',
  idempotency_key: 'orderbridge:test-store:9001',
  idempotency_version: 1,
  accounted_invoice_id: null,
  selected_payment_ids: selectedPaymentIds,
  manual: false,
  vat_snapshot: snapshot,
})

describe('K9: klassificeringsvarningar persisteras och blockerar exporten', () => {
  it('processOrder sparar varningen som gul avvikelse och snapshot men exporterar inte', async () => {
    const ctx = makeContext({ country: null })
    const fake = makeFakePool()
    await processOrder(fake.pool, ctx.repo, ctx)

    expect(fake.insertedDiscrepancies).toHaveLength(1)
    expect(fake.insertedDiscrepancies[0]).toMatchObject({
      type: 'classification_warning',
      severity: 'yellow',
      details: { warning: expect.stringContaining('delivery country missing') },
    })
    const snapshotQuery = fake.queries.find((q) => q.sql.includes('WITH old AS') && q.sql.includes('vat_snapshot = $3::jsonb'))
    expect(snapshotQuery).toBeTruthy()
    const savedSnapshot = JSON.parse(String(snapshotQuery!.params[2])) as { warnings: string[] }
    expect(savedSnapshot.warnings.some((warning) => warning.includes('delivery country missing'))).toBe(true)
    expect(ctx.summary.blocked).toBe(1)
    expect(ctx.createDraftInvoice).not.toHaveBeenCalled()
  })

  it('continueTransfer exporterar INTE en order med olöst klassificeringsvarning', async () => {
    const order = makeOrder()
    const snapshot = classifyOrder(order, null).snapshot
    const warningDisc = classificationWarningDiscrepancies(snapshot.warnings)[0]!
    const ctx = makeContext({ order, country: null })
    const fake = makeFakePool({
      transfer: transfer(snapshot),
      snapshot,
      discrepancies: [{ ...warningDisc, resolved: false }],
    })

    await continueTransfer(fake.pool, ctx.repo, ctx)

    expect(fake.insertedDiscrepancies).toHaveLength(0)
    expect(ctx.createDraftInvoice).not.toHaveBeenCalled()
    expect(ctx.summary.exported).toBe(0)
  })

  it('continueTransfer exporterar när klassificeringsvarningen är kvitterad i panelen', async () => {
    const order = makeOrder()
    const snapshot = classifyOrder(order, null).snapshot
    const warningDisc = classificationWarningDiscrepancies(snapshot.warnings)[0]!
    const ctx = makeContext({ order, country: null })
    const fake = makeFakePool({
      transfer: transfer(snapshot),
      snapshot,
      discrepancies: [{ ...warningDisc, resolved: true }],
    })

    await continueTransfer(fake.pool, ctx.repo, ctx)

    expect(fake.insertedDiscrepancies).toHaveLength(0)
    expect(ctx.createDraftInvoice).toHaveBeenCalledTimes(1)
    expect(ctx.summary.exported).toBe(1)
  })

  it('continueTransfer exporterar när varningen inte längre genereras (återdödad)', async () => {
    const ctx = makeContext({ country: 'SE' })
    const fake = makeFakePool({ transfer: transfer(null), snapshot: null })

    await continueTransfer(fake.pool, ctx.repo, ctx)

    expect(fake.insertedDiscrepancies).toHaveLength(0)
    expect(ctx.createDraftInvoice).toHaveBeenCalledTimes(1)
    expect(ctx.summary.exported).toBe(1)
  })

  it('continueTransfer sparar en ny klassificeringsvarning som avvikelse och blockerar exporten', async () => {
    const ctx = makeContext({ country: null })
    const fake = makeFakePool({ transfer: transfer(null), snapshot: null })

    await continueTransfer(fake.pool, ctx.repo, ctx)

    expect(fake.insertedDiscrepancies).toHaveLength(1)
    expect(fake.insertedDiscrepancies[0]).toMatchObject({
      type: 'classification_warning',
      severity: 'yellow',
      details: { warning: expect.stringContaining('delivery country missing') },
    })
    expect(ctx.createDraftInvoice).not.toHaveBeenCalled()
  })
})
