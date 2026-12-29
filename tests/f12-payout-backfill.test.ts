/**
 * Verifierar att payout-flödets banklänk persisteras i
 * stripe_payouts.bank_transaction_id. Både backfill och huvudvägen sparar
 * bankradens id först när länkningen i Accounted lyckats, så att raden inte
 * matchas om varje sync eller framstår som länkad utan konsumerad bankrad.
 *
 * Testet kör runPayoutBooking mot en stubbad pool och stubbad AccountedClient
 * (ingen DB, inga nätanrop).
 */

import { describe, expect, it, vi } from 'vitest'
import { runPayoutBooking } from '../src/stripe/payoutRunner.js'

const payoutRow = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  store_id: 's1',
  stripe_txn_id: 'txn_p1',
  amount_net: '239.03',
  amount_fees: '5.47',
  amount_gross: '244.50',
  payout_date: '2026-11-22',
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

/** Minimal pool-stubb: svarar på de tre SQL-formerna payoutRunner använder. */
function stubPool(state: { pending: unknown[]; backfill: unknown[]; updates: Array<{ sql: string; params: unknown[] }> }) {
  return {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM orderbridge.account_mappings')) return { rows: [] }
      if (sql.includes("state = 'new'")) return { rows: state.pending }
      if (sql.includes('document_id IS NULL OR bank_transaction_id IS NULL')) return { rows: state.backfill }
      state.updates.push({ sql, params: params ?? [] })
      return { rows: [], rowCount: 1 }
    }),
  }
}

function stubAcc(over: { linkFails?: boolean; bankRow?: boolean } = {}) {
  const link = vi.fn(async () => {
    if (over.linkFails) throw new Error('bankradslänk 500')
    return {}
  })
  return {
    linkTransactionToJournalEntry: link,
    listTransactions: vi.fn(async () => over.bankRow === false ? [] : [
      { id: 'bank-1', date: '2026-11-22', amount: 239.03, description: 'Stripe', journal_entry_id: null },
    ]),
    listFiscalPeriods: vi.fn(async () => [{ id: 'fp1', period_start: '2026-11-01', period_end: '2026-11-30', status: 'open' }]),
    createJournalEntry: vi.fn(async () => ({ id: 'je-1', status: 'draft', voucher_series: 'A', voucher_number: 1 })),
    commitJournalEntry: vi.fn(async () => ({ id: 'je-1', status: 'posted' })),
    uploadDocument: vi.fn(async () => ({ id: 'doc-1' })),
    linkDocument: vi.fn(async () => ({})),
  }
}

describe('F12: backfill persisterar bank_transaction_id', () => {
  it('lyckad länk → UPDATE stripe_payouts SET bank_transaction_id, nästa runda matchar inte raden', async () => {
    const state = {
      pending: [],
      backfill: [payoutRow({ state: 'booked', journal_entry_id: 'je-1', document_id: 'doc-1' })],
      updates: [] as Array<{ sql: string; params: unknown[] }>,
    }
    const acc = stubAcc()
    const out = await runPayoutBooking(stubPool(state) as never, acc as never, 's1')

    expect(out.errors).toEqual([])
    expect(out.backfilled).toBe(1)
    expect(acc.linkTransactionToJournalEntry).toHaveBeenCalledWith('bank-1', 'je-1', 'ob-payout-link:txn_p1')
    const upd = state.updates.find((u) => u.sql.includes('bank_transaction_id = $1'))
    expect(upd).toBeTruthy()
    expect(upd!.params).toEqual(['bank-1', 'p1'])

    // Nästa runda: raden har nu bank_transaction_id → backfill-urvalet (WHERE
    // bank_transaction_id IS NULL) returnerar den inte; ingen ny länkning.
    const state2 = { pending: [], backfill: [] as unknown[], updates: [] as Array<{ sql: string; params: unknown[] }> }
    const acc2 = stubAcc()
    const out2 = await runPayoutBooking(stubPool(state2) as never, acc2 as never, 's1')
    expect(out2.backfilled).toBe(0)
    expect(acc2.linkTransactionToJournalEntry).not.toHaveBeenCalled()
  })

  it('misslyckad länk → ingen DB-uppdatering, felet loggas, nästa sync försöker igen', async () => {
    const state = {
      pending: [],
      backfill: [payoutRow({ state: 'booked', journal_entry_id: 'je-1', document_id: 'doc-1' })],
      updates: [] as Array<{ sql: string; params: unknown[] }>,
    }
    const acc = stubAcc({ linkFails: true })
    const out = await runPayoutBooking(stubPool(state) as never, acc as never, 's1')

    expect(out.errors).toHaveLength(1)
    expect(out.errors[0]).toMatch(/bankradslänk 500/)
    expect(out.backfilled).toBe(0)
    expect(state.updates.some((u) => u.sql.includes('bank_transaction_id'))).toBe(false)
  })

  it('ingen bankrad hittad → ingen DB-uppdatering, ingen länkning', async () => {
    const state = {
      pending: [],
      backfill: [payoutRow({ state: 'booked', journal_entry_id: 'je-1', document_id: 'doc-1' })],
      updates: [] as Array<{ sql: string; params: unknown[] }>,
    }
    const acc = stubAcc({ bankRow: false })
    const out = await runPayoutBooking(stubPool(state) as never, acc as never, 's1')

    expect(out.errors).toEqual([])
    expect(out.backfilled).toBe(0)
    expect(acc.linkTransactionToJournalEntry).not.toHaveBeenCalled()
    expect(state.updates).toHaveLength(0)
  })
})

describe('F12: huvudvägen skriver bank_transaction_id bara vid lyckad länk', () => {
  it('lyckad länk → bank_transaction_id sparas i booked-uppdateringen', async () => {
    const state = {
      pending: [payoutRow()],
      backfill: [] as unknown[],
      updates: [] as Array<{ sql: string; params: unknown[] }>,
    }
    const acc = stubAcc()
    const out = await runPayoutBooking(stubPool(state) as never, acc as never, 's1')

    expect(out.booked).toBe(1)
    expect(out.errors).toEqual([])
    const bookedUpd = state.updates.find((u) => u.sql.includes("state = 'booked'"))
    expect(bookedUpd).toBeTruthy()
    expect(bookedUpd!.params[1]).toBe('bank-1')
  })

  it('misslyckad länk → state=booked men bank_transaction_id=null (backfill tar över)', async () => {
    const state = {
      pending: [payoutRow()],
      backfill: [] as unknown[],
      updates: [] as Array<{ sql: string; params: unknown[] }>,
    }
    const acc = stubAcc({ linkFails: true })
    const out = await runPayoutBooking(stubPool(state) as never, acc as never, 's1')

    expect(out.booked).toBe(1)
    expect(out.errors).toHaveLength(1)
    const bookedUpd = state.updates.find((u) => u.sql.includes("state = 'booked'"))
    expect(bookedUpd).toBeTruthy()
    expect(bookedUpd!.params[1]).toBeNull()
  })
})
