/**
 * Verifierar att payout-belopp hålls som heltal i öre ända till
 * Accounted-API-gränsen. Testerna pinnar de bokförda raderna
 * (Dr 1930 / Dr 6065 / Cr 1962) så att öre-exaktheten inte ändrar något belopp.
 * Den enda tillåtna konverteringen är öre → kronor när
 * Accounted-verifikatets rader byggs i payoutBooking.buildPayoutLines.
 */

import { describe, expect, it, vi } from 'vitest'
import { attribute } from '../src/stripe/attribution.js'
import { buildPayoutLines } from '../src/stripe/payoutBooking.js'
import { computeAmountsOre, pendingPayouts } from '../src/stripe/payoutSync.js'
import type {
  PayoutBookingRow,
  PayoutCharge,
  PayoutOreAmounts,
  PayoutTxn,
} from '../src/stripe/payoutTypes.js'

const CREATED = 1795568000

function bookingRow(
  payout: PayoutTxn,
  charges: PayoutCharge[],
  amounts: PayoutOreAmounts,
): PayoutBookingRow {
  return {
    id: 'payout-s7',
    store_id: 'store-s7',
    stripe_txn_id: payout.txn_id,
    amount_net_ore: amounts.net_ore,
    amount_fees_ore: amounts.fees_ore,
    amount_gross_ore: amounts.gross_ore,
    payout_date: '2026-11-22',
    state: 'new',
    journal_entry_id: null,
    bank_transaction_id: null,
    document_id: null,
    blocked_reason: null,
    raw: {
      payout,
      charges,
      attribution_exact: true,
    },
  }
}

describe('S7: payout-belopp i heltalsöre fram till Accounted-API-gränsen', () => {
  it.each([
    {
      label: '48720 öre utan avgift',
      netOre: 48720,
      feeOre: 0,
      grossOre: 48720,
      expected: { bank: 487.2, fees: 0, stripe: 487.2 },
    },
    {
      label: '1000000 öre med avgift',
      netOre: 1000000,
      feeOre: 2750,
      grossOre: 1002750,
      expected: { bank: 10000, fees: 27.5, stripe: 10027.5 },
    },
    {
      label: '58099 öre med avgift i öre',
      netOre: 58099,
      feeOre: 1234,
      grossOre: 59333,
      expected: { bank: 580.99, fees: 12.34, stripe: 593.33 },
    },
  ])('$label → bokförda rader är identiska med de tidigare flyttalsbeloppen', ({ netOre, feeOre, grossOre, expected }) => {
    const payout: PayoutTxn = {
      txn_id: `po_s7_${netOre}`,
      amount: netOre,
      created: CREATED,
      description: 'STRIPE PAYOUT',
    }
    const charge = {
      txn_id: `ch_s7_${netOre}`,
      type: 'charge',
      amount: grossOre,
      fee: feeOre,
      net: netOre,
      available_on: CREATED - 60,
      created: CREATED - 120,
      description: 'Default Shop S7REF',
    }
    const [attributed] = attribute([payout], [charge])
    expect(attributed?.exact).toBe(true)

    const amounts = computeAmountsOre(attributed!.payout, attributed!.charges)
    expect(amounts).toEqual({
      net_ore: netOre,
      fees_ore: feeOre,
      gross_ore: grossOre,
      exact: true,
    })

    const row = bookingRow(attributed!.payout, attributed!.charges, amounts)
    expect(Number.isInteger(row.amount_net_ore)).toBe(true)
    expect(Number.isInteger(row.amount_fees_ore)).toBe(true)
    expect(Number.isInteger(row.amount_gross_ore)).toBe(true)

    const lines = buildPayoutLines(row)
    const line = (account: string) => lines.find((l) => l.account_number === account)
    expect(line('1930')?.debit_amount).toBe(expected.bank)
    expect(line('6065')?.debit_amount).toBe(expected.fees)
    expect(line('1962')?.credit_amount).toBe(expected.stripe)
  })

  it('instant-payout 100000 öre + 1000 öre avgift → Dr 1930 1000 kr, Dr 6065 10 kr, Cr 1962 1010 kr', () => {
    const payout: PayoutTxn = {
      txn_id: 'po_s7_instant',
      amount: 100000,
      fee: 1000,
      created: CREATED,
      description: 'STRIPE PAYOUT',
    }
    const [attributed] = attribute([payout], [])
    expect(attributed?.exact).toBe(false)

    const amounts = computeAmountsOre(attributed!.payout, attributed!.charges)
    expect(amounts).toEqual({ net_ore: 100000, fees_ore: 1000, gross_ore: 101000, exact: false })
    expect(Number.isInteger(amounts.net_ore)).toBe(true)
    expect(Number.isInteger(amounts.fees_ore)).toBe(true)
    expect(Number.isInteger(amounts.gross_ore)).toBe(true)

    const lines = buildPayoutLines(bookingRow(attributed!.payout, attributed!.charges, amounts))
    const line = (account: string) => lines.find((l) => l.account_number === account)
    expect(line('1930')?.debit_amount).toBe(1000)
    expect(line('6065')?.debit_amount).toBe(10)
    expect(line('1962')?.credit_amount).toBe(1010)
  })

  it('pendingPayouts skickar heltalsöre (inga kron-flyttal) mellan payoutSync och payoutBooking', async () => {
    const pool = {
      query: vi.fn(async () => ({
        rows: [{
          id: 'payout-s7',
          store_id: 'store-s7',
          stripe_txn_id: 'txn_s7_pending',
          amount_net: '580.99',
          amount_fees: '12.34',
          amount_gross: '593.33',
          payout_date: '2026-11-22',
          state: 'new',
          journal_entry_id: null,
          bank_transaction_id: null,
          document_id: null,
          blocked_reason: null,
          raw: {
            payout: { txn_id: 'txn_s7_pending', amount: 58099, created: CREATED, description: null },
            charges: [],
            attribution_exact: false,
          },
        }],
      })),
    }

    const [row] = await pendingPayouts(pool as never, 'store-s7')
    expect(row).toBeTruthy()
    expect(row).toMatchObject({
      amount_net_ore: 58099,
      amount_fees_ore: 1234,
      amount_gross_ore: 59333,
    })
    expect(Number.isInteger(row!.amount_net_ore)).toBe(true)
    expect(Number.isInteger(row!.amount_fees_ore)).toBe(true)
    expect(Number.isInteger(row!.amount_gross_ore)).toBe(true)
    expect('amount_net' in row!).toBe(false)
    expect('amount_fees' in row!).toBe(false)
    expect('amount_gross' in row!).toBe(false)

    const lines = buildPayoutLines(row!)
    const line = (account: string) => lines.find((l) => l.account_number === account)
    expect(line('1930')?.debit_amount).toBe(580.99)
    expect(line('6065')?.debit_amount).toBe(12.34)
    expect(line('1962')?.credit_amount).toBe(593.33)
  })
})
