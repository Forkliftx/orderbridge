/**
 * F63: payout-verifikatet bokförs på bankradens datum (landningsdatumet),
 * medan beskrivningarna fortsatt identifierar payout-datumet.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { bookPayoutNow, runPayoutBooking } from '../src/stripe/payoutRunner.js'

interface BankRow {
  id: string
  date: string
  amount: number
  description: string | null
  journal_entry_id: string | null
  store_id?: string | null
  reference?: string | null
}

interface JournalEntryInput {
  fiscal_period_id: string
  entry_date: string
  description: string
  lines: Array<{ line_description?: string }>
}

const payout = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  store_id: 'store-a',
  stripe_txn_id: 'txn_p1',
  amount_net: '239.03',
  amount_fees: '5.47',
  amount_gross: '244.50',
  payout_date: '2026-12-31',
  state: 'new',
  journal_entry_id: null,
  bank_transaction_id: null,
  document_id: null,
  blocked_reason: null,
  raw: {
    payout: { txn_id: 'txn_p1', amount: 23903, created: 1, description: null },
    charges: [],
    attribution_exact: true,
  },
  ...over,
})

function makePool(opts: { pending: Array<ReturnType<typeof payout>> }) {
  const updates: Array<{ sql: string; params: unknown[] }> = []
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM orderbridge.account_mappings')) return { rows: [] }
    if (sql.includes("WHERE store_id = $1::uuid AND state = 'new'")) return { rows: opts.pending }
    if (sql.includes('WHERE p.id = $1::uuid')) return { rows: opts.pending }
    if (sql.includes('document_id IS NULL OR bank_transaction_id IS NULL')) return { rows: [] }
    if (sql.includes("p.state <> 'skipped'")) return { rows: opts.pending }
    updates.push({ sql, params })
    return { rows: [], rowCount: 1 }
  })
  return { pool: { query } as unknown as Pool, updates }
}

function makeAcc(bankRows: BankRow[]) {
  return {
    listTransactions: vi.fn(async () => bankRows),
    linkTransactionToJournalEntry: vi.fn(async () => ({})),
    listFiscalPeriods: vi.fn(async () => [
      { id: 'fp-2026', period_start: '2026-12-01', period_end: '2026-12-31', status: 'open' },
      { id: 'fp-2027', period_start: '2027-01-01', period_end: '2027-01-31', status: 'open' },
    ]),
    createJournalEntry: vi.fn(async () => ({ id: 'je-1', status: 'draft', voucher_series: 'A', voucher_number: 1 })),
    commitJournalEntry: vi.fn(async () => ({ id: 'je-1', status: 'posted' })),
    uploadDocument: vi.fn(async () => ({ id: 'doc-1' })),
    linkDocument: vi.fn(async () => ({})),
  }
}

const bank = (over: Partial<BankRow> = {}): BankRow => ({
  id: 'bank-1',
  date: '2026-12-31',
  amount: 239.03,
  description: 'STRIPE payout',
  journal_entry_id: null,
  ...over,
})

describe('F63: bokföringsdatum följer bankradens landningsdatum', () => {
  it('årsskifte: payout 2026-12-31 med bankrad 2027-01-04 bokförs i 2027 och behåller payout-datum i beskrivningen', async () => {
    const p1 = payout({ payout_date: '2026-12-31' })
    const { pool } = makePool({ pending: [p1] })
    const acc = makeAcc([bank({ date: '2027-01-04' })])

    const out = await runPayoutBooking(pool, acc as never, 'store-a')

    expect(out).toEqual({ booked: 1, waiting_bank: 0, backfilled: 0, errors: [] })
    expect(acc.createJournalEntry).toHaveBeenCalledTimes(1)
    const entry = acc.createJournalEntry.mock.calls[0]![0] as JournalEntryInput
    expect(entry.entry_date).toBe('2027-01-04')
    expect(entry.fiscal_period_id).toBe('fp-2027')
    expect(entry.description).toBe('Stripe-utbetalning 2026-12-31 (net 239.03 kr, avgifter 5.47 kr)')
    expect(entry.lines.map((line) => line.line_description)).toEqual([
      'Stripe-utbetalning 2026-12-31: net till bankkonto',
      'Stripe-utbetalning 2026-12-31: Stripe-avgifter ex moms (omvänd skatt.)',
      'Stripe-utbetalning 2026-12-31: kvittning Fordran Stripe',
    ])
  })

  it('samma dag: bankradens datum lika med payout-datumet ger oförändrat entry_date och period', async () => {
    const p1 = payout({ payout_date: '2026-12-10' })
    const { pool } = makePool({ pending: [p1] })
    const acc = makeAcc([bank({ date: '2026-12-10' })])

    const out = await runPayoutBooking(pool, acc as never, 'store-a')

    expect(out).toEqual({ booked: 1, waiting_bank: 0, backfilled: 0, errors: [] })
    const entry = acc.createJournalEntry.mock.calls[0]![0] as JournalEntryInput
    expect(entry.entry_date).toBe('2026-12-10')
    expect(entry.fiscal_period_id).toBe('fp-2026')
  })

  it('utan bankrad: waiting_bank och reason är oförändrade, ingen bokföring sker', async () => {
    const p1 = payout()
    const { pool, updates } = makePool({ pending: [p1] })
    const acc = makeAcc([])

    const out = await runPayoutBooking(pool, acc as never, 'store-a')

    expect(out).toEqual({ booked: 0, waiting_bank: 1, backfilled: 0, errors: [] })
    expect(acc.createJournalEntry).not.toHaveBeenCalled()
    expect(acc.commitJournalEntry).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)

    const manual = await bookPayoutNow(pool, acc, p1.id)
    expect(manual).toEqual({
      ok: false,
      reason: 'no matching unbooked bank transaction found for payout txn_p1',
    })
    expect(acc.createJournalEntry).not.toHaveBeenCalled()
  })
})
