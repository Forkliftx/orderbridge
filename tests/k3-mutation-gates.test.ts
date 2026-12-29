import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { AccountedClient } from '../src/accounted/AccountedClient.js'
import { isExternalMutationBlocked } from '../src/lib/mutationGate.js'
import { bookPayout } from '../src/stripe/payoutBooking.js'
import { runPayoutBooking } from '../src/stripe/payoutRunner.js'
import type { PayoutRow } from '../src/stripe/payoutTypes.js'
import { attachUnderlag, autoMarkPaid } from '../src/pipeline/worker.js'

const mockAcc = () => ({
  getInvoice: vi.fn(),
  markSent: vi.fn(),
  markPaid: vi.fn(),
  uploadDocument: vi.fn(),
  linkDocument: vi.fn(),
  listTransactions: vi.fn(),
  listFiscalPeriods: vi.fn(),
  createJournalEntry: vi.fn(),
  commitJournalEntry: vi.fn(),
  linkTransactionToJournalEntry: vi.fn(),
})

const mockPool = () => ({ query: vi.fn() })

const payoutRow = (): PayoutRow => ({
  id: 'payout-row-1',
  store_id: 'store-1',
  stripe_txn_id: 'txn_k3',
  amount_net: 100,
  amount_fees: 5,
  amount_gross: 105,
  payout_date: '2026-12-20',
  state: 'new',
  journal_entry_id: null,
  bank_transaction_id: null,
  document_id: null,
  blocked_reason: null,
  raw: {
    payout: { txn_id: 'txn_k3', amount: 10000, created: 1, description: null },
    charges: [],
    attribution_exact: true,
  },
})

const invoice = {
  id: 'inv-1', status: 'draft', invoice_number: null, currency: 'SEK',
  vat_treatment: null, delivery_country: 'SE', subtotal: 0, vat_amount: 0, total: 0,
}

describe('K3: central mutationsspärr', () => {
  it.each([
    { dryRun: true, testMode: false },
    { dryRun: false, testMode: true },
    { dryRun: true, testMode: true },
  ])('dryRun/test_mode blockerar: %o', (gate) => {
    expect(isExternalMutationBlocked(gate)).toBe(true)
  })

  it('live (varken dryRun eller test_mode) är inte blockerad', () => {
    expect(isExternalMutationBlocked({ dryRun: false, testMode: false })).toBe(false)
    expect(isExternalMutationBlocked(false)).toBe(false)
  })
})

describe('K3: externa klienter anropas aldrig i dry-run/test_mode', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    { dryRun: true, testMode: false },
    { dryRun: false, testMode: true },
  ])('autoMarkPaid: inga Accounted- eller DB-anrop %o', async ({ dryRun, testMode }) => {
    const pool = mockPool()
    const acc = mockAcc()
    await autoMarkPaid(pool as unknown as Pool, acc as unknown as AccountedClient, {
      storeId: 'store-1', storeKey: 'store', storeName: 'Store', tz: 'Europe/Stockholm',
      orderCutoff: null, orderWindowEnd: null, dryRun, testMode,
    })
    expect(pool.query).not.toHaveBeenCalled()
    expect(acc.getInvoice).not.toHaveBeenCalled()
    expect(acc.markSent).not.toHaveBeenCalled()
    expect(acc.markPaid).not.toHaveBeenCalled()
    expect(acc.uploadDocument).not.toHaveBeenCalled()
    expect(acc.linkDocument).not.toHaveBeenCalled()
  })

  it.each([
    { dryRun: true, testMode: false },
    { dryRun: false, testMode: true },
  ])('attachUnderlag: inga dokument- eller DB-anrop %o', async ({ dryRun, testMode }) => {
    const pool = mockPool()
    const acc = mockAcc()
    await attachUnderlag(
      acc as unknown as AccountedClient,
      pool as unknown as Pool,
      'store-1', 123, invoice, 'je-1', 'Europe/Stockholm', { dryRun, testMode },
    )
    expect(pool.query).not.toHaveBeenCalled()
    expect(acc.uploadDocument).not.toHaveBeenCalled()
    expect(acc.linkDocument).not.toHaveBeenCalled()
  })

  it.each([
    { dryRun: true, testMode: false },
    { dryRun: false, testMode: true },
  ])('runPayoutBooking + bookPayout: inga Accounted- eller DB-anrop %o', async ({ dryRun, testMode }) => {
    const pool = mockPool()
    const acc = mockAcc()
    const out = await runPayoutBooking(
      pool as unknown as Pool,
      acc as unknown as AccountedClient,
      'store-1',
      { dryRun, testMode },
    )
    expect(out).toEqual({ booked: 0, waiting_bank: 0, backfilled: 0, errors: [] })
    expect(pool.query).not.toHaveBeenCalled()
    for (const fn of Object.values(acc)) expect(fn).not.toHaveBeenCalled()

    const booked = await bookPayout(acc as unknown as AccountedClient, payoutRow(), 'period-1', { dryRun, testMode })
    expect(booked.dry_run).toBe(true)
    expect(acc.createJournalEntry).not.toHaveBeenCalled()
    expect(acc.commitJournalEntry).not.toHaveBeenCalled()
  })

  it('AccountedClient skickar dry_run=true på alla stödda skrivningar', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      urls.push(String(url))
      return new Response(JSON.stringify({ data: { id: 'doc-1', status: 'draft' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))
    const client = new AccountedClient({
      baseUrl: 'http://accounted.invalid/api/v1', apiKey: 'test', companyId: 'company-1',
    })

    await client.markSent('inv-1', 'k1', true)
    await client.markPaid('inv-1', { payment_date: '2026-12-20', lines: [] }, 'k2', true)
    await client.createJournalEntry({
      fiscal_period_id: 'p1', entry_date: '2026-12-20', description: 'test', lines: [],
    }, 'k3', true)
    await client.commitJournalEntry('je-1', 'k4', true)
    await client.linkTransactionToJournalEntry('txn-1', 'je-1', 'k5', true)
    await client.uploadDocument('underlag.pdf', Buffer.from('pdf'), 'k6', true)
    await client.linkDocument('doc-1', 'je-1', 'k7', true)

    expect(urls).toHaveLength(7)
    expect(urls.every((u) => u.includes('dry_run=true'))).toBe(true)
  })
})
