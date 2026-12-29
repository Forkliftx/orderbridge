/**
 * payoutSync.ts — state- och persistslogik för Stripe-payouts i
 * orderbridge.stripe_payouts.
 *
 * Insamlingen sker i collect.ts på gateway-sidan (payout, charge, payment,
 * refund, payout_fee) och skickas till ingest.ts som anropar upsertPayout().
 *
 * upsertPayout() klassificerar och persisterar varje payout i
 * orderbridge.stripe_payouts med state:
 *       - efter payout_window_end            → deferred (utanför aktiv period)
 *       - före payout_cutoff                 → skipped (payouts före
 *                                              OrderBridge-epoken)
 *       - attribution_exact=false            → new (saldo-utbetalning): manuella/instant-
 *                                              utbetalningar betalar ut väntande
 *                                              saldo där per-order-attribution är
 *                                              omöjlig per konstruktion. Bokförs mot
 *                                              aggregerat 1962-saldo (gross =
 *                                              net+fees) och matchas mot bankraden.
 *       - exakt men inga ordercharges        → skipped (inte en weborder; ingen
 *                                              OrderBridge-ordringång)
 *       - blandat (OB + icke-OB)             → blocked — vi kan inte veta om de
 *                                              icke-OB transaktionerna är utanför
 *                                              OrderBridge eller något vi missat;
 *                                              aldrig gissa
 *       - exakt + minst en OB-charge         → new (bokföringsklar)
 *
 *     Not: "alla har PS-referens men vissa OB-order saknas i Accounted" kan
 *     inte hända innan startdatumet — syncen börjar vid OrderBridge-epoken
 *     (payout_cutoff) och bokför bara payouts
 *     som helt täcker OrderBridge-bokförd verksamhet.
 */

import { Pool } from 'pg'
import { attribute, buildRaw } from './attribution.js'
import { oreToString, toOre } from '../domain/money.js'
import type { PayoutBookingRow, PayoutOreAmounts } from './payoutTypes.js'
import { dateKeyIn, SE_TZ } from '../lib/seTime.js' // installationens tidszon för payout-datum

/** Bakåtkompatibel SEK-vy för befintliga tester/anropare. Produktionsflödet
 *  använder computeAmountsOre och håller heltal i öre fram till API-gränsen. */
export function computeAmounts(
  payout: { amount: number; fee?: number },
  charges: Array<{ type: string; amount: number; fee: number; net: number }>,
): { net: number; fees: number; gross: number; exact: boolean } {
  const amounts = computeAmountsOre(payout, charges)
  return {
    net: amounts.net_ore / 100,
    fees: amounts.fees_ore / 100,
    gross: amounts.gross_ore / 100,
    exact: amounts.exact,
  }
}

/**
 * Räkna ut net/fees/gross i heltalsöre ur en attribuerad payout. Ren funktion
 * — testbar utan DB. Stripe levererar redan öre, så hela payout-kedjan håller
 * sig till exakta heltal fram till Accounted-API-gränsen (se payoutBooking).
 *
 * payout_fee (instant/manuell utbetalning) har NEGATIVT amount och fee=0:
 * kostnaden sitter i amount. Den lyfts ur orderbeloppen och räknas som en
 * avgift så att den bokförs på 6065 (samma behandling som kortavgifterna,
 * 0 % moms).
 */
export function computeAmountsOre(
  payout: { amount: number; fee?: number },
  charges: Array<{ type: string; amount: number; fee: number; net: number }>,
): PayoutOreAmounts & { exact: boolean } {
  const payoutFees = charges.filter((c) => c.type === 'payout_fee')
  const cardCharges = charges.filter((c) => c.type !== 'payout_fee')
  // Instant-avgiften kan sitta på två ställen:
  //  a) på payout-radens eget fee-fält (normalfallet), och/eller
  //  b) som separat payout_fee-transaktion (negativt amount).
  // Dubbelräkning skyddas: feeTxnSum dras av från payout.fee.
  const feeTxnSum = payoutFees.reduce((s, c) => s + c.amount, 0) // negativt
  const instantFee = (payout.fee ?? 0) - feeTxnSum
  const net_ore = payout.amount
  const fees_ore = cardCharges.reduce((s, c) => s + c.fee, 0) + instantFee
  // Banken far amount = sum(order-net) - instantFee, dvs exakt attribuering
  // kraver sum(order-net) == amount + instantFee.
  const exact = cardCharges.reduce((s, c) => s + c.net, 0) === payout.amount + instantFee
  // Exakt attribuering: brutto = ordernas bruttosumma (kvittar orderbokforingen
  // pa 1962). SALDO-utbetalning (instant/manuell/del): ingen ordermatchning —
  // brutto = netto + avgifter, dvs 1962 kvittas mot saldouttaget. Aggregat-
  // invarianten haller i bada fallen:
  //   sum(payout-net) + sum(6065) = sum(order-net) - F + sum(cardFees) + F.
  const gross_ore = exact
    ? cardCharges.reduce((s, c) => s + c.amount, 0)
    : net_ore + fees_ore
  return { net_ore, fees_ore, gross_ore, exact }
}

export interface PayoutStateInput {
  payoutDate: string
  cutoff: string
  /** Fönstrets SLUT (payout_window_end, YYYY-MM-DD). Payouts EFTER detta
   *  datum parkeras som 'deferred' — de bokförs aldrig förrän användaren flyttar
   *  fönstret framåt. NULL/undefined = öppet framåt. */
  windowEnd?: string | null
  exact: boolean
  obCount: number
  cardChargeCount: number
}

/**
 * Ren tillståndslogik (testbar utan DB). Icke-exakt attribuering efter cutoff
 * = saldo-utbetalning (instant/manuell): den ska BOKFÖRAS mot det aggregerade
 * 1962-saldot, inte blockeras. Manuella/
 * instant-utbetalningar betalar ut väntande saldo där per-order-attribution är
 * omöjlig per konstruktion; matchningen sker mot bankraden.
 * Efter cutoff är allt Stripe-saldo OrderBridge-verksamhet, och beloppen
 * garantiseras av invarianten net+fees==gross (se computeAmounts) +
 * bankradsmatchningen. blocked_reason används även för new-rader som notis i
 * panelen.
 */
export function resolvePayoutState(
  i: PayoutStateInput,
): { state: 'new' | 'blocked' | 'skipped' | 'deferred'; reason: string | null } {
  // Utanför aktivt fönster framåt → parkera (inte fel, inte vår period än).
  // Re-evalueras automatiskt varje collect-runda när fönstret flyttas.
  if (i.windowEnd && i.payoutDate > i.windowEnd) {
    return {
      state: 'deferred',
      reason: `After payout_window_end (${i.windowEnd}): waiting outside the active period — move the window forward in Settings to activate.`,
    }
  }
  if (i.payoutDate < i.cutoff) {
    return {
      state: 'skipped',
      reason: `Before payout_cutoff (${i.cutoff}): Visma era, not OrderBridge activity.`,
    }
  }
  if (!i.exact) {
    return {
      state: 'new',
      reason: 'Balance payout (instant/manual): booked against the aggregated Stripe receivable balance, no order attribution.',
    }
  }
  if (i.cardChargeCount === 0) {
    return { state: 'skipped', reason: 'No incoming transactions found.' }
  }
  if (i.obCount === 0) {
    return {
      state: 'skipped',
      reason: 'None of the incoming order transactions is an imported OrderBridge order (Visma era or not a web order).',
    }
  }
  if (i.obCount < i.cardChargeCount) {
    return {
      state: 'blocked',
      reason: `Mixed content: ${i.obCount}/${i.cardChargeCount} transactions are OrderBridge orders; the rest are Visma era or unknown. Review manually.`,
    }
  }
  return { state: 'new', reason: null }
}

/**
 * Normalisera ett pg-datum (DATE → JS Date-objekt) eller datumsträng till
 * "YYYY-MM-DD". String(Date).slice(0,10) ger veckodagsnamn i stället för datum.
 */
export function toIsoDate(v: unknown): string | null {
  if (v == null) return null
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  return String(v).slice(0, 10)
}

/** Upserta en attribuerad payout. Returnerar radens state. */
export async function upsertPayout(
  pool: Pool,
  storeId: string,
  r: ReturnType<typeof attribute>[number],
  tz: string = SE_TZ, // installationens tidszon (ingest läser settings en gång)
): Promise<'new' | 'blocked' | 'skipped' | 'deferred'> {
  const raw = buildRaw(r)
  const amounts = computeAmountsOre(r.payout, raw.charges)
  const { net_ore, fees_ore, gross_ore } = amounts
  // OB-kontrollen nedan ska bara röra ORDERtransaktioner — payout_fee är en
  // avgift, inte en order.
  const cardCharges = raw.charges.filter((c) => c.type !== 'payout_fee')
  const payoutDate = dateKeyIn(tz, new Date(r.payout.created * 1000)) // kalenderdag i installationens zon, inte UTC-dagen

  // Cutoff + fönsterslut: payouts före OrderBridge-epoken markeras skipped
  // oavsett attribuering, aldrig blocked (de är inte tveksamma, de är bara inte
  // vår verksamhet). Cutoff är PER BUTIK (stores.payout_cutoff, settings-sidan)
  // med fallback på globala settings.payout_cutoff. payout_window_end är
  // fönstrets SLUT — payouts efter det parkeras som 'deferred' och re-evalueras
  // automatiskt nästa collect-runda
  // (collect-skriptet upsertar allt varje timme) när fönstret flyttas framåt.
  const storeCut = await pool.query(
    'SELECT payout_cutoff, payout_window_end FROM orderbridge.stores WHERE id = $1::uuid', [storeId])
  // pg DATE-kolumner levereras som JS Date-objekt. String(Date).slice(0,10)
  // ger ett veckodagsnamn, vilket gör lexikografiska datumjämförelser fel.
  // Normalisera därför både cutoff och window_end till YYYY-MM-DD.
  const storeCutoff = toIsoDate(storeCut.rows[0]?.payout_cutoff)
  const storeWindowEnd = toIsoDate(storeCut.rows[0]?.payout_window_end)
  let cutoff: string
  if (storeCutoff) {
    cutoff = storeCutoff
  } else {
    const cutoffRow = await pool.query(
      "SELECT value FROM orderbridge.settings WHERE key = 'payout_cutoff'")
    cutoff = (cutoffRow.rows[0]?.value as string | undefined) ?? '2026-11-19'
  }

  // Tillståndslogik — se filhuvudet. OBS: ps_reference matchar ALLA webshop-
  // ordrar (även före OrderBridge-epoken), så riktig
  // sanning är vilka referenser som finns i orderbridge.ps_orders.
  const refs = cardCharges.map((c) => c.ps_reference).filter((r): r is string => r != null)
  const known = new Set<string>()
  if (refs.length > 0) {
    const res = await pool.query(
      'SELECT DISTINCT reference FROM orderbridge.ps_orders WHERE reference = ANY($1::text[]) AND store_id = $2::uuid',
      [refs, storeId])
    for (const row of res.rows) known.add(row.reference)
  }
  // En charge "tillhör OrderBridge" om dess referens är import-hit; en charge
  // UTAN referens är något annat än en weborder (t.ex. manuell Stripe-faktura)
  // och räknas som okänd tills den identifieras.
  const isOb = (c: typeof cardCharges[number]) => c.ps_reference != null && known.has(c.ps_reference)
  const obCount = cardCharges.filter(isOb).length

  const st = resolvePayoutState({
    payoutDate, cutoff, windowEnd: storeWindowEnd,
    exact: amounts.exact, obCount, cardChargeCount: cardCharges.length,
  })
  const state = st.state
  const blockedReason = st.reason

  await pool.query(
    `INSERT INTO orderbridge.stripe_payouts
       (store_id, stripe_txn_id, amount_net, amount_fees, amount_gross, payout_date, state, blocked_reason, raw)
     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     ON CONFLICT (stripe_txn_id) DO UPDATE
       SET amount_net = EXCLUDED.amount_net,
           amount_fees = EXCLUDED.amount_fees,
           amount_gross = EXCLUDED.amount_gross,
           payout_date = EXCLUDED.payout_date,
           state = CASE WHEN orderbridge.stripe_payouts.state = 'booked'
                        THEN 'booked' ELSE EXCLUDED.state END,
           blocked_reason = EXCLUDED.blocked_reason,
           raw = EXCLUDED.raw,
           updated_at = now()`,
    // DB-kolumnerna är numeric(14,2) i kronor. Skicka exakt decimalsträng — aldrig
    // flyttal — så att inget öre kan tappas på vägen in i persistence.
    [storeId, r.payout.txn_id, oreToString(net_ore), oreToString(fees_ore), oreToString(gross_ore), payoutDate, state, blockedReason, JSON.stringify(raw)],
  )
  return state
}

/** Konvertera en DB-rad (numeric levereras som exakt decimalsträng) till den
 *  interna bokföringsraden med heltal i öre. DB-kronfälten släpps inte vidare:
 *  mellan payoutSync och payoutBooking passerar endast heltal i öre. */
export function toPayoutBookingRow(row: Record<string, unknown>): PayoutBookingRow {
  const { amount_net, amount_fees, amount_gross, ...rest } = row
  return {
    ...rest,
    amount_net_ore: toOre(amount_net as string | number),
    amount_fees_ore: toOre(amount_fees as string | number),
    amount_gross_ore: toOre(amount_gross as string | number),
  } as unknown as PayoutBookingRow
}

/** Hämta bokföringsklara payouts (state=new) för bokföringssteget.
 *  PG numeric kommer som STRING — konvertera den exakta decimalsträngen till
 *  heltalsöre via toOre (inte Number + flyttal), så payoutBooking får exakta
 *  belopp hela vägen till Accounted-API-gränsen. */
export async function pendingPayouts(pool: Pool, storeId: string): Promise<PayoutBookingRow[]> {
  const res = await pool.query(
    `SELECT id, store_id, stripe_txn_id, amount_net, amount_fees, amount_gross,
            payout_date::text AS payout_date, state, journal_entry_id, bank_transaction_id,
            document_id, blocked_reason, raw
     FROM orderbridge.stripe_payouts
     WHERE store_id = $1::uuid AND state = 'new'
     ORDER BY payout_date`,
    [storeId],
  )
  return (res.rows as Array<Record<string, unknown>>).map(toPayoutBookingRow)
}
