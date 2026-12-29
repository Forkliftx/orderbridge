/**
 * payoutTypes.ts — typer och konstanter för Stripe-payoutmodulen.
 *
 * Modellen: avgiften bokförs EN gång per utbetalning —
 * aldrig per PS-order. Stripes balance_transactions är källan:
 *   - type=payout   → själva utbetalningen (amount = NETTO som landar på 1930)
 *   - type=charge   → orderinkassot (amount = BRUTTO i 1962, fee = avgiften)
 *   - type=payout_fee → avgift för instant/manuell utbetalning: amount NEGATIVT
 *     (kostnaden = -amount), bokförs på 6065 som kortavgifterna
 * En payouts ingående charges identifieras genom attribuering (available_on
 * <= payout.created, ej redan claimade); summan av nettorna SKA vara lika med
 * payout-beloppet — annars flaggas raden för granskning istället för att gissas.
 *
 * Bokföringsverifikat per payout (balanserat):
 *   Dr 1930 (netto från bank) + Dr 6065 (summa avgifter) = Cr 1962 (brutto)
 */

import { DEFAULT_ACCOUNT_MAPPING } from '../domain/accountMapping.js'

/** En claimad balance_transaction (charge/refund) som ingår i en payout. */
export interface PayoutCharge {
  txn_id: string
  type: string            // charge | refund | payout_fee | …
  amount: number          // brutto i öre (negativt för refund)
  fee: number             // avgift i öre
  net: number             // amount - fee
  available_on: number    // unix
  created: number
  description: string | null
  /** PS-orderreferens om transaktionen matchar en OrderBridge-order (t.ex. "<butik> <REF>"). */
  ps_reference: string | null
}

/** Själva payout-posten från Stripe. */
export interface PayoutTxn {
  txn_id: string          // txn_… (balance_transaction type=payout)
  amount: number          // netto i öre, positivt (beloppet till banken)
  created: number         // unix — ankomstdatum
  description: string | null
  /** Avgift på själva utbetalningsraden (öre) — instant-payoutens 1 %/10 kr
   *  sitter här, inte som separat payout_fee-transaktion. Vanliga payouts: 0. */
  fee?: number
}

/** Raw-JSON som samlas in gateway-side och lagras i stripe_payouts.raw. */
export interface PayoutRaw {
  payout: PayoutTxn
  charges: PayoutCharge[]
  /** true om summan av charge-nettar exakt matchar payout-beloppet (grön attribuering). */
  attribution_exact: boolean
}

/** Payout-rad i kronor för DB/UI och äldre anropare. Den interna
 *  bokföringskedjan använder PayoutBookingRow med heltalsöre i stället. */
export interface PayoutRow {
  id: string
  store_id: string
  stripe_txn_id: string
  amount_net: number        // kr (DB/UI; bokföring använder amount_net_ore)
  amount_fees: number       // kr (DB/UI; bokföring använder amount_fees_ore)
  amount_gross: number     // kr (DB/UI; bokföring använder amount_gross_ore)
  payout_date: string       // YYYY-MM-DD
  state: 'new' | 'booked' | 'blocked' | 'skipped' | 'deferred'
  journal_entry_id: string | null
  bank_transaction_id: string | null
  document_id: string | null
  blocked_reason: string | null
  raw: PayoutRaw
}

/** Exact payout-belopp i heltalsöre för den interna payout-kedjan. */
export interface PayoutOreAmounts {
  net_ore: number
  fees_ore: number
  gross_ore: number
}

/**
 * Payout-rad mellan payoutSync och payoutBooking.
 *
 * Alla belopp är heltal i öre ända fram till Accounted-API-gränsen
 * (payoutBooking.ts), där de konverteras till kronor för /journal-entries.
 * Den befintliga tabellen stripe_payouts lagrar numeric(14,2) i kronor, men
 * DB-läsningen konverterar den exakta decimalsträngen direkt till öre via
 * toOre och skickar aldrig vidare kron-flyttal i denna typ.
 */
export interface PayoutBookingRow extends Omit<PayoutRow, 'amount_net' | 'amount_fees' | 'amount_gross'> {
  amount_net_ore: number
  amount_fees_ore: number
  amount_gross_ore: number
}

export function isPayoutBookingRow(row: PayoutRow | PayoutBookingRow): row is PayoutBookingRow {
  return 'amount_net_ore' in row
}

/** Kontering för payout-bokningen. */
export const PAYOUT_ACCOUNTS = {
  /** Standardkonton — enda sanningskällan är DEFAULT_ACCOUNT_MAPPING. */
  bank: DEFAULT_ACCOUNT_MAPPING.bank,
  /** Fordran mot Stripe (sätts upp per order av mark-paid-flödet). */
  stripe: DEFAULT_ACCOUNT_MAPPING.ar_stripe,
  /** Kostnader kreditkort — Stripe-avgifterna (bokförs en gång per payout). */
  fees: DEFAULT_ACCOUNT_MAPPING.stripe_fees,
} as const

/** Payout-tillstånd i orderbridge.stripe_payouts.state. */
export const PAYOUT_STATES = {
  NEW: 'new',          // insamlad, bokföring väntar
  BOOKED: 'booked',    // verifikat postat (+ bankrad länkad om den funnits)
  BLOCKED: 'blocked',  // attribuering/tveksamhet — manuell granskning
  SKIPPED: 'skipped',  // före OrderBridge-epoken: innehåller inga OrderBridge-ordrar
  DEFERRED: 'deferred', // efter payout_window_end — parkerad utanför aktiv
                       // period; re-evalueras automatiskt vid nästa collect-runda
                       // när fönstret flyttas framåt (upserten kör varje timme)
} as const
