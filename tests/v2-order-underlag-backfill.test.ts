/**
 * Verifierar att BFL-underlaget backfillas när det saknas. Mark-paid bokför
 * ordern och sätter state=synced; underlaget laddas upp och länkas därefter.
 * Ett underlagsfel ska inte göra att ordern permanent saknar underlag: nästa
 * sync kör endast backfill (ingen ny mark-paid), och ett lyckat flöde laddar
 * eller länkar inte dokumentet dubbelt.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { AccountedClient, AccountedInvoiceFull } from '../src/accounted/AccountedClient.js'
import { autoMarkPaid, type AutoMarkPaidContext } from '../src/pipeline/worker.js'

interface TransferState {
  state: 'accounted_created' | 'synced'
  accountedInvoiceId: string
  journalEntryId: string | null
  documentId: string | null
}

function stubPool(state: TransferState) {
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM orderbridge.account_mappings')) return { rows: [] }
    if (sql.includes("t.state = 'accounted_created'")) {
      if (state.state !== 'accounted_created') return { rows: [] }
      return {
        rows: [{
          ps_order_id: 9001,
          accounted_invoice_id: state.accountedInvoiceId,
          idempotency_key: 'orderbridge:test:9001',
          date_paid: new Date('2026-12-20T09:00:00Z'),
          reference: 'REF1',
        }],
      }
    }
    if (sql.includes("state = 'synced'") && sql.includes('document_id IS NULL')) {
      if (state.state !== 'synced' || !state.journalEntryId || state.documentId) return { rows: [] }
      return {
        rows: [{
          ps_order_id: 9001,
          accounted_invoice_id: state.accountedInvoiceId,
          journal_entry_id: state.journalEntryId,
        }],
      }
    }
    if (sql.includes('WITH old AS')) {
      if (params[2] === 'synced') {
        state.state = 'synced'
        if (sql.includes('journal_entry_id = $4')) state.journalEntryId = (params[3] as string | null) ?? null
        if (sql.includes('document_id = NULL')) state.documentId = null
        return { rows: [{ id: 'transfer-1', state: 'synced', changed: true }] }
      }
    }
    if (sql.includes('SELECT customer_name, reference, date_add, raw FROM orderbridge.ps_orders')) {
      return {
        rows: [{
          customer_name: 'Test Kund',
          reference: 'REF1',
          date_add: new Date('2026-12-20T08:00:00Z'),
          raw: {
            reference: 'REF1',
            payment: 'Stripe',
            order_rows: [{ product_name: 'Pryl', product_quantity: 1, unit_price_tax_incl: '100.00' }],
          },
        }],
      }
    }
    if (sql.includes('UPDATE orderbridge.transfers') && sql.includes('document_id = $1')) {
      if (!state.documentId) state.documentId = params[0] as string
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO orderbridge.event_log')) return { rows: [] }
    throw new Error(`oväntad SQL i V2-test: ${sql.trim().slice(0, 160)}`)
  })
  return { pool: { query } as unknown as Pool, query }
}

type AccStub = AccountedClient & {
  getInvoice: ReturnType<typeof vi.fn>
  markSent: ReturnType<typeof vi.fn>
  markPaid: ReturnType<typeof vi.fn>
  uploadDocument: ReturnType<typeof vi.fn>
  linkDocument: ReturnType<typeof vi.fn>
}

function stubAcc(opts: {
  invoice: AccountedInvoiceFull
  journalEntryId: string
  documentId: string
  failUpload?: () => boolean
  failLink?: () => boolean
}): AccStub {
  return {
    getInvoice: vi.fn(async () => opts.invoice),
    markSent: vi.fn(async () => ({})),
    markPaid: vi.fn(async () => ({ journal_entry_id: opts.journalEntryId })),
    uploadDocument: vi.fn(async () => {
      if (opts.failUpload?.()) throw new Error('WORM nere')
      return { id: opts.documentId }
    }),
    linkDocument: vi.fn(async () => {
      if (opts.failLink?.()) throw new Error('dokumentlänk 500')
      return {}
    }),
  } as unknown as AccStub
}

const invoice: AccountedInvoiceFull = {
  id: 'inv-1',
  status: 'draft',
  invoice_number: 'F-42',
  currency: 'SEK',
  vat_treatment: null,
  delivery_country: 'SE',
  subtotal: 100,
  vat_amount: 25,
  total: 125,
}

const ctx: AutoMarkPaidContext = {
  storeId: 'store-1',
  storeKey: 'test-store',
  storeName: 'Test Store',
  tz: 'Europe/Stockholm',
  orderCutoff: null,
  orderWindowEnd: null,
  dryRun: false,
  testMode: false,
  bookingMode: 'auto',
}

describe('F26/V2: orderunderlag backfill efter lyckad mark-paid', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('misslyckad attachUnderlag -> nästa körning backfillar utan ny markPaid', async () => {
    const journalEntryId = randomUUID()
    const documentId = randomUUID()
    const state: TransferState = {
      state: 'accounted_created',
      accountedInvoiceId: invoice.id,
      journalEntryId: null,
      documentId: null,
    }
    let failUpload = true
    const { pool } = stubPool(state)
    const acc = stubAcc({
      invoice,
      journalEntryId,
      documentId,
      failUpload: () => failUpload,
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await autoMarkPaid(pool, acc, ctx)

    expect(acc.markPaid).toHaveBeenCalledTimes(1)
    expect(state.state).toBe('synced')
    expect(state.journalEntryId).toBe(journalEntryId)
    expect(state.documentId).toBeNull()

    failUpload = false
    await autoMarkPaid(pool, acc, ctx)

    expect(acc.markPaid).toHaveBeenCalledTimes(1)
    expect(acc.uploadDocument).toHaveBeenCalledTimes(2)
    expect(acc.linkDocument).toHaveBeenCalledTimes(1)
    expect(state.documentId).toBe(documentId)

    await autoMarkPaid(pool, acc, ctx)
    expect(acc.uploadDocument).toHaveBeenCalledTimes(2)
    expect(acc.linkDocument).toHaveBeenCalledTimes(1)
  })

  it('lyckad körning laddar/länkar underlaget exakt en gång', async () => {
    const journalEntryId = randomUUID()
    const documentId = randomUUID()
    const state: TransferState = {
      state: 'accounted_created',
      accountedInvoiceId: invoice.id,
      journalEntryId: null,
      documentId: null,
    }
    const { pool } = stubPool(state)
    const acc = stubAcc({ invoice, journalEntryId, documentId })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await autoMarkPaid(pool, acc, ctx)
    await autoMarkPaid(pool, acc, ctx)

    expect(acc.uploadDocument).toHaveBeenCalledTimes(1)
    expect(acc.linkDocument).toHaveBeenCalledTimes(1)
    expect(acc.uploadDocument).toHaveBeenCalledWith(
      'underlag-ps-9001.pdf', expect.any(Buffer), 'ob-underlag:store-1:9001', false,
    )
    expect(acc.linkDocument).toHaveBeenCalledWith(
      documentId, journalEntryId, 'ob-underlag-link:store-1:9001', false,
    )
    expect(state).toMatchObject({ state: 'synced', journalEntryId, documentId })
  })

  it('lyckat normalt mark-paid-flöde är oförändrat', async () => {
    const journalEntryId = randomUUID()
    const documentId = randomUUID()
    const state: TransferState = {
      state: 'accounted_created',
      accountedInvoiceId: invoice.id,
      journalEntryId: null,
      documentId: null,
    }
    const { pool } = stubPool(state)
    const acc = stubAcc({ invoice, journalEntryId, documentId })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await autoMarkPaid(pool, acc, ctx)

    expect(acc.markSent).toHaveBeenCalledTimes(1)
    expect(acc.markPaid).toHaveBeenCalledTimes(1)
    expect(acc.markPaid).toHaveBeenCalledWith(
      invoice.id,
      expect.objectContaining({ payment_date: '2026-12-20' }),
      'orderbridge:test:9001:markpaid',
      false,
    )
    expect(state).toMatchObject({ state: 'synced', journalEntryId, documentId })
  })

  it('länkfel efter uppladdning: backfill återanvänder samma idempotensnycklar', async () => {
    const journalEntryId = randomUUID()
    const documentId = randomUUID()
    const state: TransferState = {
      state: 'accounted_created',
      accountedInvoiceId: invoice.id,
      journalEntryId: null,
      documentId: null,
    }
    let failLink = true
    const { pool } = stubPool(state)
    const acc = stubAcc({
      invoice,
      journalEntryId,
      documentId,
      failLink: () => failLink,
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await autoMarkPaid(pool, acc, ctx)
    expect(state.documentId).toBeNull()

    failLink = false
    await autoMarkPaid(pool, acc, ctx)

    expect(state.documentId).toBe(documentId)
    expect(acc.markPaid).toHaveBeenCalledTimes(1)
    expect(acc.uploadDocument.mock.calls.map((call) => call[2])).toEqual([
      'ob-underlag:store-1:9001',
      'ob-underlag:store-1:9001',
    ])
    expect(acc.linkDocument.mock.calls.map((call) => call[2])).toEqual([
      'ob-underlag-link:store-1:9001',
      'ob-underlag-link:store-1:9001',
    ])
  })
})
