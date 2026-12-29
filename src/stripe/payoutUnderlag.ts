/**
 * payoutUnderlag.ts — underlags-PDF per Stripe-utbetalning (BFL 5–7 kap).
 *
 * Samma spår som orderunderlagen: Accounted-fakturan har inget eget
 * dokument från Stripe (payouten är en bankhändelse, inte ett underlag i
 * sig), så OrderBridge genererar en sammanställning ur payoutens raw-data:
 * utbetalningsdatum, netto, samtliga ingående transaktioner (orderreferens,
 * belopp, avgift, netto) och totalsumman. Laddas upp till WORM-arkivet och
 * länkas till payout-verifikatet.
 */

import { buildUnderlagPdf, type UnderlagData } from '../domain/underlagPdf.js'
import { oreToString, toOre } from '../domain/money.js'
import { isPayoutBookingRow, type PayoutBookingRow, type PayoutRow } from './payoutTypes.js'

/** Bygg underlaget för en bokförd payout. Kronor med två decimaler. */
export function buildPayoutUnderlagPdf(row: PayoutBookingRow | PayoutRow): Buffer {
  const netOre = isPayoutBookingRow(row) ? row.amount_net_ore : toOre(row.amount_net)
  const feesOre = isPayoutBookingRow(row) ? row.amount_fees_ore : toOre(row.amount_fees)
  const grossOre = isPayoutBookingRow(row) ? row.amount_gross_ore : toOre(row.amount_gross)
  const charges = row.raw.charges
  const data: UnderlagData = {
    title: `Underlag Stripe-utbetalning ${row.payout_date}`,
    meta: [
      `Stripe-transaktion: ${row.stripe_txn_id}`,
      `Ankomst på bankkonto: ${row.payout_date}`,
      `Netto utbetalt: ${oreToString(netOre)} kr`,
      `Totala Stripe-avgifter: ${oreToString(feesOre)} kr (kreditkortskostnad)`,
      `Brutto kvittat mot Fordran Stripe: ${oreToString(grossOre)} kr`,
      `Ingående transaktioner: ${charges.length} st`,
      ...(row.raw.attribution_exact
        ? []
        : ['Typ: SALDO-utbetalning (instant/manuell) — inga ordrar specifikt attribuerade, kvittat mot aggregerat Fordran Stripe-saldo']),
    ],
    rows: charges.map((c) => ({
      text: `${c.ps_reference ? `Order ${c.ps_reference}` : (c.description ?? c.txn_id)} (${c.type})`,
      amount: `belopp ${oreToString(c.amount)} / avgift ${oreToString(c.fee)} / netto ${oreToString(c.net)}`,
    })),
    total: `Netto ${oreToString(netOre)} kr`,
    footer: 'Automatiskt genererat underlag fran OrderBridge (Stripe balance_transactions). ' +
      'Avgifterna ar bokforda som en post per utbetalning, inte per order.',
  }
  return buildUnderlagPdf(data)
}
