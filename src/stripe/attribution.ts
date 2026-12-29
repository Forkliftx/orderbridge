/**
 * attribution.ts — koppla Stripes charges till payouts.
 *
 * Stripes balance_transactions har ingen explicit "ingående transaktioner"-
 * lista på payout-posten i listvyn (payout-fältet är null), men redovisnings-
 * logiken är deterministisk: en payout betalar ut allt som blivit tillgängligt
 * sedan förra utbetalningen. Vi attribuerar därför girigt i tillgänglighets-
 * ordning (available_on, sedan created) och KONTROLLERAR beloppsumman:
 *
 *   sum(order.net) === payout.amount - feeSum  →  grön attribuering (attribution_exact)
 *   annars                                     →  SALDO-utbetalning (instant/manuell/
 *     delutbetalning av aggregerat saldo): BOKFÖRS mot 1962 som saldokonto
 *     (se payoutSync), inte blockeras. Manuella/instant-utbetalningar betalar ut
 *     väntande saldo där per-order-attribution är omöjlig per konstruktion;
 *     matchningen sker mot bankraden.
 *
 * En avvikelse sparas synligt (attribution_exact=false + blocked_reason som
 * notis i panelen) men ska inte "rättas" till blockering.
 */

import type { PayoutCharge, PayoutRaw, PayoutTxn } from './payoutTypes.js'

export interface AttributionResult {
  payout: PayoutTxn
  charges: PayoutCharge[]
  exact: boolean
}

/**
 * Attribuera charges till payouts. Båda listorna förväntas sortera i datum-
 * ordning från Stripe (listvyn är kronologisk). En payout "claimar" alla ännu
 * oclaimade transaktioner vars available_on <= payout.created.
 * Refunds (negativa belopp) ingår naturligt: deras net minskar summan.
 */
export function attribute(payouts: PayoutTxn[], charges: Array<{
  txn_id: string; type: string; amount: number; fee: number; net: number
  available_on: number; created: number; description: string | null
}>): AttributionResult[] {
  // payout_fee (instant/manuell utbetalningsavgift) skapas sekunder EFTER sin
  // payout-post; dess available_on ligger därför efter payoutens created och
  // kan bryta available_on-loopen. Fee claimas i stället via tidsnärhet.
  const FEE_WINDOW_S = 600
  const fees = charges.filter((c) => c.type === 'payout_fee')
  const orders = charges.filter((c) => c.type !== 'payout_fee')

  const results: AttributionResult[] = []
  const pending = [...orders].sort((a, b) => a.available_on - b.available_on || a.created - b.created)
  const used = new Set<string>()
  const usedFees = new Set<string>()

  for (const p of [...payouts].sort((a, b) => a.created - b.created)) {
    const mine: PayoutCharge[] = []
    for (const f of fees) {
      if (usedFees.has(f.txn_id)) continue
      if (Math.abs(f.created - p.created) <= FEE_WINDOW_S) {
        usedFees.add(f.txn_id)
        mine.push({ ...f, ps_reference: extractPsReference(f.description) })
      }
    }
    for (const c of pending) {
      if (used.has(c.txn_id)) continue
      if (c.available_on > p.created) break   // sorterat: resten är senare
      used.add(c.txn_id)
      mine.push({ ...c, ps_reference: extractPsReference(c.description) })
    }
    // Exakthetskontroll: summan av ordernas netton SKA vara utbetalnings-
    // beloppet PLUS ev. instant-avgift (payout_fee dras från utbetalnings-
    // beloppet: payout.amount = sum(net) - fee). Fee är en avgift, inte underlag.
    const orders = mine.filter((c) => c.type !== 'payout_fee')
    const sumNet = orders.reduce((s, c) => s + c.net, 0)
    const feeSum = mine.filter((c) => c.type === 'payout_fee').reduce((s, c) => s + c.amount, 0)
    results.push({ payout: p, charges: mine, exact: sumNet === p.amount - feeSum })
  }
  return results
}

/**
 * Stripes charge-beskrivningar varierar per butik:
 *   "<butik> <REF>" (REF = PS:ns orderreferens)
 *   "<host> / Reference: <REF> / Order: <nummer>"
 * Returnerar referensen eller null. "Reference:"-matchen är medvetet generisk:
 * en främmande referens nekas ändå av ps_orders-kontrollen i upsertPayout
 * (isOb kräver att referensen är import-hit för just denna butik).
 */
export function extractPsReference(description: string | null): string | null {
  if (!description) return null
  const legacy = description.match(/^Default Shop\s+([A-Z0-9]+)\s*$/)
  if (legacy?.[1]) return legacy[1]
  const ref = description.match(/Reference:\s*([A-Z0-9]+)/)
  return ref?.[1] ?? null
}

/** Bygg raw-JSON:n som lagras i orderbridge.stripe_payouts.raw (underlag). */
export function buildRaw(r: AttributionResult): PayoutRaw {
  return {
    payout: r.payout,
    charges: r.charges,
    attribution_exact: r.exact,
  }
}
