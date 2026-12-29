/**
 * Verifierar att bankmatchning bara sker vid en entydig kandidat och med rätt
 * butiks- och referensscope.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { runPayoutBooking } from '../src/stripe/payoutRunner.js'

interface BankRow {
  id: string
  date: string
  amount: number
  description: string | null
  journal_entry_id: string | null
  store_id?: string | null
  reference?: string | null
}

const payout = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  store_id: 'store-a',
  stripe_txn_id: 'txn_p1',
  amount_net: '239.03',
  amount_fees: '5.47',
  amount_gross: '244.50',
  payout_date: '2026-12-10',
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

function makePool(opts: {
  pending: Array<ReturnType<typeof payout>>
  competitors?: Array<ReturnType<typeof payout>>
  backfill?: Array<ReturnType<typeof payout>>
}) {
  const updates: Array<{ sql: string; params: unknown[] }> = []
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM orderbridge.account_mappings')) return { rows: [] }
    if (sql.includes("WHERE store_id = $1::uuid AND state = 'new'")) return { rows: opts.pending }
    if (sql.includes('document_id IS NULL OR bank_transaction_id IS NULL')) return { rows: opts.backfill ?? [] }
    if (sql.includes("p.state <> 'skipped'")) return { rows: opts.competitors ?? opts.pending }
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
      { id: 'fp1', period_start: '2026-12-01', period_end: '2026-12-31', status: 'open' },
    ]),
    createJournalEntry: vi.fn(async () => ({ id: 'je-1', status: 'draft', voucher_series: 'A', voucher_number: 1 })),
    commitJournalEntry: vi.fn(async () => ({ id: 'je-1', status: 'posted' })),
    uploadDocument: vi.fn(async () => ({ id: 'doc-1' })),
    linkDocument: vi.fn(async () => ({})),
  }
}

const bank = (over: Partial<BankRow> = {}): BankRow => ({
  id: 'bank-1',
  date: '2026-12-10',
  amount: 239.03,
  description: 'STRIPE cadpl',
  journal_entry_id: null,
  ...over,
})

describe('V15: bankmatchning kräver entydigt scope', () => {
  it('entydig matchning bokför och länkar bankraden som tidigare', async () => {
    const p1 = payout()
    const { pool, updates } = makePool({ pending: [p1], competitors: [p1] })
    const acc = makeAcc([bank()])

    const out = await runPayoutBooking(pool, acc as never, 'store-a')

    expect(out).toEqual({ booked: 1, waiting_bank: 0, backfilled: 0, errors: [] })
    expect(acc.linkTransactionToJournalEntry).toHaveBeenCalledWith('bank-1', 'je-1', 'ob-payout-link:txn_p1')
    const bookedUpdate = updates.find((u) => u.sql.includes("SET state = 'booked'"))
    expect(bookedUpdate?.params[1]).toBe('bank-1')
  })

  it('två bankkandidater med samma belopp och datum avvisas utan att någon konsumeras', async () => {
    const p1 = payout()
    const { pool, updates } = makePool({ pending: [p1], competitors: [p1] })
    const bankRows = [bank(), bank({ id: 'bank-2' })]
    const acc = makeAcc(bankRows)

    const out = await runPayoutBooking(pool, acc as never, 'store-a')

    expect(out.booked).toBe(0)
    expect(out.waiting_bank).toBe(1)
    expect(acc.linkTransactionToJournalEntry).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
    expect(bankRows.every((row) => row.journal_entry_id === null)).toBe(true)
  })

  it('belopp som matchar flera payouts i olika butiker avvisas', async () => {
    const p1 = payout()
    const p2 = payout({ id: 'p2', store_id: 'store-b', stripe_txn_id: 'txn_p2' })
    const { pool, updates } = makePool({ pending: [p1], competitors: [p1, p2] })
    const bankRows = [bank()]
    const acc = makeAcc(bankRows)

    const out = await runPayoutBooking(pool, acc as never, 'store-a')

    expect(out.booked).toBe(0)
    expect(out.waiting_bank).toBe(1)
    expect(acc.linkTransactionToJournalEntry).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
    expect(bankRows[0]?.journal_entry_id).toBeNull()
  })

  it('bankrad med annan store_id eller annan unik referens får inte matchas över butiksgräns', async () => {
    const p1 = payout()
    const { pool, updates } = makePool({ pending: [p1], competitors: [p1] })
    const acc = makeAcc([bank({ store_id: 'store-b' })])

    const out = await runPayoutBooking(pool, acc as never, 'store-a')

    expect(out.booked).toBe(0)
    expect(out.waiting_bank).toBe(1)
    expect(acc.linkTransactionToJournalEntry).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
  })

  it('bankrad med matchande store_id begränsar konkurrenter till samma butik', async () => {
    const p1 = payout()
    const p2 = payout({ id: 'p2', store_id: 'store-b', stripe_txn_id: 'txn_p2' })
    const { pool } = makePool({ pending: [p1], competitors: [p1, p2] })
    const acc = makeAcc([bank({ store_id: 'store-a' })])

    const out = await runPayoutBooking(pool, acc as never, 'store-a')

    expect(out.booked).toBe(1)
    expect(acc.linkTransactionToJournalEntry).toHaveBeenCalledWith('bank-1', 'je-1', 'ob-payout-link:txn_p1')
  })

  it('avvisad matchning lämnar bankraden oberörd och tillgänglig för nästa entydiga runda', async () => {
    const p1 = payout()
    const p2 = payout({ id: 'p2', stripe_txn_id: 'txn_p2' })
    const competitors = [p1, p2]
    const { pool, updates } = makePool({ pending: [p1], competitors })
    const bankRows = [bank()]
    const acc = makeAcc(bankRows)

    const first = await runPayoutBooking(pool, acc as never, 'store-a')
    expect(first.booked).toBe(0)
    expect(first.waiting_bank).toBe(1)
    expect(acc.linkTransactionToJournalEntry).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
    expect(bankRows[0]?.journal_entry_id).toBeNull()

    competitors.length = 0
    const second = await runPayoutBooking(pool, acc as never, 'store-a')
    expect(second.booked).toBe(1)
    expect(acc.linkTransactionToJournalEntry).toHaveBeenCalledWith('bank-1', 'je-1', 'ob-payout-link:txn_p1')
  })

  it('unik payout-referens i bankbeskrivningen löser ut identiska payouts', async () => {
    const p1 = payout()
    const p2 = payout({ id: 'p2', stripe_txn_id: 'txn_p2' })
    const { pool } = makePool({ pending: [p1], competitors: [p1, p2] })
    const acc = makeAcc([bank({ description: 'STRIPE payout txn_p1' })])

    const out = await runPayoutBooking(pool, acc as never, 'store-a')

    expect(out.booked).toBe(1)
    expect(acc.linkTransactionToJournalEntry).toHaveBeenCalledWith('bank-1', 'je-1', 'ob-payout-link:txn_p1')
  })

  it('bankrad dag +4 efter payout-datum bokförs (fönster +7, julhelg-regression)', async () => {
    // Regression 2026-12-29: payout 2026-12-24, bankrad 2026-12-28 (dag +4).
    // Gamla fönstret +3 träffade aldrig; nya +7 ska träffa och boka.
    const p1 = payout({ payout_date: '2026-12-24' })
    const { pool } = makePool({ pending: [p1], competitors: [p1] })
    const acc = makeAcc([bank({ date: '2026-12-28', description: 'STRIPE STRIP' })])

    const out = await runPayoutBooking(pool, acc as never, 'store-a')

    expect(out.booked).toBe(1)
    // Verifiera också anropet: fönstret ska vara -3/+7 kring payout-datumet
    const call = acc.listTransactions.mock.calls[0]![0] as Record<string, string>
    expect(call.date_from).toBe('2026-12-21')
    expect(call.date_to).toBe('2026-12-31')
  })

  it('två same-amount payouts 7 dagar apart avvisas (guard kalibrerad för -3/+7)', async () => {
    // Regression 2026-12-29: med gamla guardarna (±6 sibling-query, daysApart<=3)
    // missades en syslon 7 dagar bort trots att båda payout-fönstren överlappar
    // samma bankrad. Med uppdaterade guardar (±10 sibling, sibling-window-check)
    // ska detta vara ambiguous → waiting_bank, aldrig fel auto-bokföring.
    //
    // p1 date 2026-12-10, fönster [12-07, 12-17]
    // p2 date 2026-12-17, fönster [12-14, 12-24]
    // Bankrad 2026-12-15 ligger i BÅDA fönstren → ambiguous
    const p1 = payout({ id: 'p1', stripe_txn_id: 'txn_p1', payout_date: '2026-12-10' })
    const p2 = payout({ id: 'p2', stripe_txn_id: 'txn_p2', payout_date: '2026-12-17' })
    const { pool } = makePool({ pending: [p1], competitors: [p1, p2] })
    const acc = makeAcc([bank({ date: '2026-12-15', description: 'STRIPE STRIP' })])

    const out = await runPayoutBooking(pool, acc as never, 'store-a')

    expect(out.booked).toBe(0)
    expect(out.waiting_bank).toBe(1)
    expect(acc.createJournalEntry).not.toHaveBeenCalled()
  })
})
