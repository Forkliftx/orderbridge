/**
 * payoutBooking.ts — bokför en Stripe-utbetalning i Accounted.
 *
 * ETT verifikat per payout. Momsen skickas via vat_code på fee-raden, och
 * Accounteds server genererar de fiktiva momsrader (ing. 2645 / utg. 2614,
 * netto noll) och ruta 21-underlaget automatiskt. Våra explicita rader är:
 *
 *   Dr bankkonto  netto som landade på banken         (bankraden konsumeras separat)
 *   Dr avgiftskonto  avgifter netto — bär vat_code {eu_services, 25 %}
 *   Cr Fordran Stripe  bruttots hela kredit (kvittar orderbokföringens debet)
 *
 * Servern tillför ovanpå: Dr 2645 + Cr 2614 (kvittar varandra) + underlagsrad
 * för ruta 21 (inköp av tjänster från annat EU-land). Verifikatet förblir
 * balanserat eftersom våra rader balanserar varandra och momsparet gör det.
 * Summan på avgiftskontot = avgifterna (kort + instant); Fordran Stripe-krediten
 * = bruttot. Standardkontona 1930/6065/1962 kan överstyras via kontomappningen.
 * Två fall (attribution.ts): EXAKT attribuering → brutto = ordernas bruttosumma
 * (per-order underlag). SALDO-utbetalning (instant/manuell/del) → brutto =
 * netto + avgifter. I båda fallen gäller invarianten net+fees==gross.
 * Manuella/instant-utbetalningar betalar ut väntande saldo där per-order-
 * attribution är omöjlig per konstruktion och matchas mot bankraden.
 * Attribution_exact=false bokförs därför via saldovägen, inte blockeras.
 *
 * Verifikatet skapas som DRAFT (source_type manual; "stripe_payout" är en
 * motordriven källtyp som API:t inte accepterar) och committas direkt — bokföringen sker
 * automatiskt per sync-runda, precis som orderkedjan.
 */

import { AccountedClient } from '../accounted/AccountedClient.js'
import { DEFAULT_ACCOUNT_MAPPING, type AccountMapping } from '../domain/accountMapping.js'
import { oreToString, toOre } from '../domain/money.js'
import { isExternalMutationBlocked, type ExternalMutationGate } from '../lib/mutationGate.js'
import {
  isPayoutBookingRow,
  type PayoutBookingRow,
  type PayoutOreAmounts,
  type PayoutRow,
} from './payoutTypes.js'

/** Moms vid omvänd skatteskyldighet (EU-tjänst, Stripe Payments Europe, Irland). */
const VAT_RATE = 0.25
// Momskontona 2645/2614 sätts av Accounteds server via vat_code på fee-raden
// (ruta 21-underlag + 30/48); inga manuella momsrader skickas.

export interface BookResult {
  journal_entry_id: string
  voucher_label?: string
  dry_run?: boolean
}

/** Payout-verifikatets rader (Accounted wire-format, kronor). Exporterad för tester.
 *
 *  Fee-raden (6065) bär vat_code {kind: 'eu_services', rate: 0.25}.
 *  Accounteds server genererar då de fiktiva momsraderna (ing. 2645 + utg. 2614)
 *  och underlagsraden automatiskt, vilket fyller ruta 21 (inköpsunderlag) +
 *  30/48 i momsdeklarationen. 6065 är rätt kostnadskonto — mekaniken, inte
 *  kontot, styr rutan.
 *  Med vat_code skickas avgiften NETTO om momsen (fees ex moms);
 *  momsen (25 % av fees) bokförs av servern på 2645/2614 som kvittar — netto
 *  noll. Bank-/1962-rader påverkas inte.
 */
function payoutAmountsOre(row: PayoutBookingRow | PayoutRow): PayoutOreAmounts {
  if (isPayoutBookingRow(row)) {
    return {
      net_ore: row.amount_net_ore,
      fees_ore: row.amount_fees_ore,
      gross_ore: row.amount_gross_ore,
    }
  }
  // Bakåtkompatibel väg för äldre PayoutRow-fixtures (kronor). Produktionsraden
  // från payoutSync är alltid PayoutBookingRow med heltal i öre.
  return {
    net_ore: toOre(row.amount_net),
    fees_ore: toOre(row.amount_fees),
    gross_ore: toOre(row.amount_gross),
  }
}

export function buildPayoutLines(
  row: PayoutBookingRow | PayoutRow,
  accounts: AccountMapping = DEFAULT_ACCOUNT_MAPPING,
): Array<{
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description: string
  vat_code?: { kind: 'eu_services'; rate: number }
}> {
  const { net_ore, fees_ore, gross_ore } = payoutAmountsOre(row)
  // Säkerhetsinvarianter: net+fees==gross gäller i BÅDA fallen (exakt
  // orderattribution och saldo-utbetalning). Bokföringsmotorer ska inte lita
  // på sina indata — en aritmetisk avvikelse ska kasta fel, inte bokföras.
  if (Math.abs(net_ore + fees_ore - gross_ore) > 1) {
    throw new Error(`payout ${row.stripe_txn_id}: net+fees != gross (${net_ore}+${fees_ore} != ${gross_ore} ore)`)
  }
  // Accounted /journal-entries tar emot kronor med decimaler och
  // AccountedClient.createJournalEntry konverterar inte beloppen internt.
  // Därför sker den enda öre→kron-flyttalskonverteringen här, direkt i
  // API-gränsen. Allt före denna rad är heltal i öre.
  const toKr = (ore: number): number => ore / 100
  const d = `Stripe-utbetalning ${row.payout_date}`
  return [
    { account_number: accounts.bank, debit_amount: toKr(net_ore), credit_amount: 0, line_description: `${d}: net till bankkonto` },
    // Avgiftens NETTO = underlaget ex den fiktiva svenska momsen (Stripe tog
    // aldrig moms — den självbedöms). radbelopp = fees; servern lägger 25 %
    // moms (Dr 2645 / Cr 2614) OCH ruta 21-underlaget ovanpå. Verifikatet
    // balanserar redan utan momsen (net + fees = gross) och förblir balanserat
    // när serverns momsrader läggs till — de kvittar varandra.
    { account_number: accounts.stripe_fees, debit_amount: toKr(fees_ore), credit_amount: 0, line_description: `${d}: Stripe-avgifter ex moms (omvänd skatt.)`, vat_code: { kind: 'eu_services', rate: VAT_RATE } },
    { account_number: accounts.ar_stripe, debit_amount: 0, credit_amount: toKr(gross_ore), line_description: `${d}: kvittning Fordran Stripe` },
  ]
}

/** Skapa + committa payout-verifikatet med idempotensnyckel per txn-id. */
export async function bookPayout(
  acc: AccountedClient,
  row: PayoutBookingRow | PayoutRow,
  fiscalPeriodId: string,
  gate: boolean | ExternalMutationGate = false,
  accounts: AccountMapping = DEFAULT_ACCOUNT_MAPPING,
  entryDate: string = row.payout_date,
): Promise<BookResult> {
  const lines = buildPayoutLines(row, accounts)
  const amounts = payoutAmountsOre(row)
  if (isExternalMutationBlocked(gate)) {
    return { journal_entry_id: '', dry_run: true }
  }
  const key = `ob-payout:v4:${row.stripe_txn_id}`
  const draft = await acc.createJournalEntry({
    fiscal_period_id: fiscalPeriodId,
    entry_date: entryDate,
    description: `Stripe-utbetalning ${row.payout_date} (net ${oreToString(amounts.net_ore)} kr, avgifter ${oreToString(amounts.fees_ore)} kr)`,
    lines,
  }, key)
  const committed = await acc.commitJournalEntry(draft.id, `${key}:commit`)
  return { journal_entry_id: committed.id, voucher_label: committed.voucher_label }
}
