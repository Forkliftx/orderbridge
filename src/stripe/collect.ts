/**
 * collect.ts — CLI som körs på gateway-sidan: hämtar Stripe-payouts
 * och skriver attribuerad JSON på stdout. Nyckeln (STRIPE_API_KEY-sentinel)
 * finns bara här — målservern får aldrig se den.
 *
 *   node dist/stripe/collect.js --store=<storeId> [--after=<unix>] > payouts.json
 *
 * Utdata: { store_id, payouts: [ { payout, charges, attribution_exact } ] }
 * Piped vidare till ingest.js på målservern via SSH.
 */

import { listBalanceTransactions } from './StripeClient.js'
import { attribute, extractPsReference } from './attribution.js'
import { installConsoleTee } from '../lib/debugLog.js'

async function main() {
  // Alltid-på debuglogg — stdout (payout-JSON) oförändrad, fel/varningar
  // speglas till logs/debug.jsonl. OBS: tee wrappar bara console.*, stdout-skrivning
  // av data påverkas inte (orig anropas först i wrappen).
  installConsoleTee('collect')
  const args = Object.fromEntries(process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=')
    return [k, v ?? 'true']
  }))
  const apiKey = process.env.STRIPE_API_KEY
  const storeId = args.store
  if (!apiKey) { console.error('saknar env: STRIPE_API_KEY'); process.exit(2) }
  if (!storeId) { console.error('användning: collect.js --store=<uuid> [--after=<unix>]'); process.exit(2) }
  const after = args.after ? Number(args.after) : undefined

  const payouts = (await listBalanceTransactions({ apiKey, type: 'payout', createdAfter: after }))
    .map((t) => ({ txn_id: t.id, amount: -t.amount, fee: t.fee, created: t.created, description: t.description }))
  // Hämta även type='payment': Stripes typfilter är inte tillförlitligt över
  // konton, och vissa inkasso-transaktioner syns bara som 'payment'. Samma
  // transaktion kan dyka upp i flera typfilter → dedupe på id innan
  // attribuering, annars dubbelräknas beloppet i exakthetskontrollen.
  const chargeLists = await Promise.all([
    listBalanceTransactions({ apiKey, type: 'charge', createdAfter: after }),
    listBalanceTransactions({ apiKey, type: 'payment', createdAfter: after }),
    listBalanceTransactions({ apiKey, type: 'refund', createdAfter: after }),
    // payout_fee = avgift för instant/manuell utbetalning (t.ex. 10 kr).
    // Negativt amount (dras från saldot), fee=0.
    // Attribueras till payouten och bokförs på 6065 som kortavgifterna.
    listBalanceTransactions({ apiKey, type: 'payout_fee', createdAfter: after }),
  ])
  const seen = new Set<string>()
  const charges = chargeLists.flat()
    .filter((t) => { if (seen.has(t.id)) return false; seen.add(t.id); return true })
    .map((t) => ({
      txn_id: t.id, type: t.type, amount: t.amount, fee: t.fee, net: t.net,
      available_on: t.available_on, created: t.created, description: t.description,
      ps_reference: extractPsReference(t.description),
    }))
  process.stdout.write(JSON.stringify({ store_id: storeId, payouts: attribute(payouts, charges) }))
}

main().catch((e) => { console.error(e); process.exit(1) })
