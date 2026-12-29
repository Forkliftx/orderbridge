/**
 * stripe-payout.test.ts — tester för attribuering + payout-kontering.
 *
 * Aritmetikens heliga trianglar:
 *   sum(charge.net) == payout.amount        (attribuering exakt)
 *   verifikat: Dr 1930 + Dr 6065 == Cr 1962 (balans)
 *   6065 == sum(fees), 1962 == sum(brutto)
 */

import { describe, expect, it, vi } from 'vitest'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import { DEFAULT_ACCOUNT_MAPPING, type AccountMapping } from '../src/domain/accountMapping.js'
import { attribute, extractPsReference } from '../src/stripe/attribution.js'
import { bookPayout, buildPayoutLines } from '../src/stripe/payoutBooking.js'
import type { PayoutBookingRow, PayoutRow } from '../src/stripe/payoutTypes.js'

// Exempeldata i öre med realistiska payout-, avgifts- och nettobelopp.
const charge = (id: string, amount: number, fee: number, avail: number, ref: string | null) => ({
  txn_id: id, type: 'charge', amount, fee, net: amount - fee,
  available_on: avail, created: avail, description: ref ? `Default Shop ${ref}` : 'Annat',
  ps_reference: ref,
})

describe('extractPsReference', () => {
  it('plockar PS-referensen ur "Default Shop LEGACYREF1"', () => {
    expect(extractPsReference('Default Shop LEGACYREF1')).toBe('LEGACYREF1')
  })
  it('okänd beskrivning → null', () => {
    expect(extractPsReference('STRIPE PAYOUT')).toBeNull()
    expect(extractPsReference(null)).toBeNull()
  })
})

describe('attribute', () => {
  const payouts = [
    { txn_id: 'po_txn_1', amount: 201560, created: 1000, description: 'STRIPE PAYOUT' },
    { txn_id: 'po_txn_2', amount: 100, created: 2000, description: 'STRIPE PAYOUT' },
  ]
  it('claimar charges i tillgänglighetsordning och markerar exakt summa', () => {
    const charges = [charge('t1', 24450, 547, 900, 'LEGACYREF1'), charge('t2', 23903, 0, 950, 'X')]
    // t1.net 23903 + t2.net 23903 = 47806 != 201560 → inte exakt
    const r = attribute(payouts, charges)
    expect(r[0].charges.map((c) => c.txn_id)).toEqual(['t1', 't2'])
    expect(r[0].exact).toBe(false)
  })
  it('exakt summa → exact=true', () => {
    const charges = [charge('t1', 24450, 547, 900, 'LEGACYREF1')]  // net 23903
    const ps = [{ txn_id: 'po', amount: 23903, created: 1000, description: null }]
    const r = attribute(ps, charges)
    expect(r[0].exact).toBe(true)
    expect(r[0].charges[0].ps_reference).toBe('LEGACYREF1')
  })
})

describe('buildPayoutLines', () => {
  const row = {
    id: 'x', store_id: 's', stripe_txn_id: 'txn_1',
    amount_net: 239.03, amount_fees: 5.47, amount_gross: 244.50,
    payout_date: '2026-11-22', state: 'new' as const,
    journal_entry_id: null, bank_transaction_id: null, document_id: null,
    blocked_reason: null,
    raw: { payout: { txn_id: 't', amount: 23903, created: 1, description: null }, charges: [], attribution_exact: true },
  } as unknown as PayoutRow

  it('balanserar: sum(debet) == sum(kredit)', () => {
    const lines = buildPayoutLines(row)
    const d = lines.reduce((s, l) => s + l.debit_amount, 0)
    const c = lines.reduce((s, l) => s + l.credit_amount, 0)
    expect(d.toFixed(2)).toBe(c.toFixed(2))
  })
  it('kvittar 1962 med bruttot (244,50), bokför avgift 5,47 på 6065 med vat_code', () => {
    const lines = buildPayoutLines(row)
    const get = (acc: string) => lines.filter((l) => l.account_number === acc)
    expect(get('1962')[0].credit_amount).toBe(244.50)
    expect(get('6065')[0].debit_amount).toBe(5.47)
    expect(get('1930')[0].debit_amount).toBe(239.03)
    // Momsen läggs av servern via vat_code — inga manuella 2645/2614-rader
    // (ruta 21-underlaget + 30/48 genereras automatiskt).
    expect(get('2645')).toHaveLength(0)
    expect(get('2614')).toHaveLength(0)
    const fee = get('6065')[0]
    expect(fee.vat_code).toEqual({ kind: 'eu_services', rate: 0.25 })
  })
  it('computeAmounts: instant-payout-avgift (payout_fee) bokförs som avgift, inte order', async () => {
    const { computeAmounts } = await import('../src/stripe/payoutSync.js')
    // Simulering av en manuell utbetalning: en order 244,50 kr (avgift 5,47)
    // + payout_fee -10,00 kr (instant). Payouten till banken = 229,03 kr.
    const charges = [
      { type: 'charge', amount: 24450, fee: 547, net: 23903 },
      { type: 'payout_fee', amount: -1000, fee: 0 },         // -10,00 kr
    ]
    const a = computeAmounts({ amount: 22903 }, charges)
    expect(a.net).toBe(229.03)   // till banken
    expect(a.fees).toBe(15.47)   // 5,47 kort + 10,00 instant → 6065
    expect(a.gross).toBe(244.50) // orderbrutto → 1962 (exakt attribuering)
    expect(a.exact).toBe(true)
  })
  it('computeAmounts: SALDO-utbetalning — instant-avgift pa payout-raden (live 2026-11-22)', async () => {
    const { computeAmounts } = await import('../src/stripe/payoutSync.js')
    // Saldo-utbetalning: payout amount=-100000, fee=1000, net=-101000 (inga ordrar)
    const a = computeAmounts({ amount: 100000, fee: 1000 }, [])
    expect(a.net).toBe(1000)
    expect(a.fees).toBe(10)
    expect(a.gross).toBe(1010)      // saldouttag ur 1962
    expect(a.exact).toBe(false)
    expect((a.net + a.fees).toFixed(2)).toBe(a.gross.toFixed(2))
  })
  it('computeAmounts: instant-avgift som separat payout_fee-transaktion (alternativ form)', async () => {
    const { computeAmounts } = await import('../src/stripe/payoutSync.js')
    const a = computeAmounts({ amount: 100000 }, [{ type: 'payout_fee', amount: -1000, fee: 0, net: -1000 }])
    expect(a.fees).toBe(10)
    expect(a.gross).toBe(1010)
  })
  it('computeAmounts: exakt attribuering MED instant-avgift — sum(net) = amount + fee', async () => {
    const { computeAmounts } = await import('../src/stripe/payoutSync.js')
    // Order 244,50 (avgift 5,47, net 239,03) + instant-avgift 10 pa payout-raden
    // → banken far 229,03
    const a = computeAmounts(
      { amount: 22903, fee: 1000 },
      [{ type: 'charge', amount: 24450, fee: 547, net: 23903 }],
    )
    expect(a.net).toBe(229.03)
    expect(a.fees).toBe(15.47)
    expect(a.gross).toBe(244.50)
    expect(a.exact).toBe(true)
  })
  it('resolvePayoutState: saldo-utbetalning efter cutoff → new (inte blocked)', async () => {
    const { resolvePayoutState } = await import('../src/stripe/payoutSync.js')
    const st = resolvePayoutState({ payoutDate: '2026-11-22', cutoff: '2026-11-19', exact: false, obCount: 0, cardChargeCount: 0 })
    expect(st.state).toBe('new')
    expect(st.reason).toMatch(/Balance/i)
    expect(st.reason).not.toContain('1962')
  })
  it('resolvePayoutState: blandat innehåll efter cutoff → blocked', async () => {
    const { resolvePayoutState } = await import('../src/stripe/payoutSync.js')
    const st = resolvePayoutState({ payoutDate: '2026-11-25', cutoff: '2026-11-19', exact: true, obCount: 1, cardChargeCount: 3 })
    expect(st.state).toBe('blocked')
  })
  it('015: payout efter window_end → deferred (parkera, inte fel/boka)', async () => {
    const { resolvePayoutState } = await import('../src/stripe/payoutSync.js')
    // Payout efter fönstrets slutdatum ska parkeras som deferred
    const st = resolvePayoutState({ payoutDate: '2027-01-05', cutoff: '2026-12-01', windowEnd: '2026-12-31', exact: true, obCount: 2, cardChargeCount: 2 })
    expect(st.state).toBe('deferred')
    expect(st.reason).toMatch(/window_end|period/i)
    // Fönstret flyttat framåt → samma payout blir new (re-eval vid nästa collect)
    const st2 = resolvePayoutState({ payoutDate: '2027-01-05', cutoff: '2027-01-01', windowEnd: '2027-12-31', exact: true, obCount: 2, cardChargeCount: 2 })
    expect(st2.state).toBe('new')
  })
  it('015: payout INOM fönstret påverkas ej av window_end', async () => {
    const { resolvePayoutState } = await import('../src/stripe/payoutSync.js')
    const st = resolvePayoutState({ payoutDate: '2026-12-15', cutoff: '2026-12-01', windowEnd: '2026-12-31', exact: false, obCount: 0, cardChargeCount: 0 })
    expect(st.state).toBe('new')
    // windowEnd = null/undefined = öppet framåt (bakåtkompatibelt)
    const st2 = resolvePayoutState({ payoutDate: '2027-03-01', cutoff: '2026-12-01', exact: false, obCount: 0, cardChargeCount: 0 })
    expect(st2.state).toBe('new')
  })
  it('attribute: payout_fee claimas via tidsnarhet (+1 s), inte available_on', () => {
    // Avgiftsrad skapad 1 sekund efter payout-posten matchas via tidsnärhet
    const payout = { txn_id: 'po', amount: 100000, created: 1000, description: null }
    const fee = { txn_id: 'f1', type: 'payout_fee', amount: -1000, fee: 0, net: -1000,
      available_on: 2000, created: 1001, description: 'Instant Payout fee' }
    const [r] = attribute([payout], [fee])
    expect(r.charges.map((c) => c.txn_id)).toContain('f1')
    expect(r.exact).toBe(false)  // saldo-utbetalning, inte ordermatchning
  })
  it('attribute: fee utan payout inom 600 s claimas inte', () => {
    const payout = { txn_id: 'po', amount: 50000, created: 1000, description: null }
    const fee = { txn_id: 'f1', type: 'payout_fee', amount: -1000, fee: 0, net: -1000,
      available_on: 900, created: 5000, description: null }
    const [r] = attribute([payout], [fee])
    expect(r.charges).toHaveLength(0)
  })
  it('vägrar payout där net+avgift != brutto', () => {
    expect(() => buildPayoutLines({ ...row, amount_gross: 999 } as PayoutRow)).toThrow()
  })
})

describe('kontomappning i payout', () => {
  const row: PayoutBookingRow = {
    id: 'payout-mapping',
    store_id: 'store-mapping',
    stripe_txn_id: 'txn_mapping',
    amount_net_ore: 23903,
    amount_fees_ore: 547,
    amount_gross_ore: 24450,
    payout_date: '2026-11-22',
    state: 'new',
    journal_entry_id: null,
    bank_transaction_id: null,
    document_id: null,
    blocked_reason: null,
    raw: {
      payout: { txn_id: 'txn_mapping', amount: 23903, created: 1, description: null },
      charges: [],
      attribution_exact: true,
    },
  }

  const customMapping: AccountMapping = {
    ...DEFAULT_ACCOUNT_MAPPING,
    bank: '1941',
    stripe_fees: '6071',
    ar_stripe: '1971',
  }

  it('använder anpassade bank-, avgifts- och fordringskonton', () => {
    expect(buildPayoutLines(row, customMapping)).toEqual([
      {
        account_number: '1941',
        debit_amount: 239.03,
        credit_amount: 0,
        line_description: 'Stripe-utbetalning 2026-11-22: net till bankkonto',
      },
      {
        account_number: '6071',
        debit_amount: 5.47,
        credit_amount: 0,
        line_description: 'Stripe-utbetalning 2026-11-22: Stripe-avgifter ex moms (omvänd skatt.)',
        vat_code: { kind: 'eu_services', rate: 0.25 },
      },
      {
        account_number: '1971',
        debit_amount: 0,
        credit_amount: 244.5,
        line_description: 'Stripe-utbetalning 2026-11-22: kvittning Fordran Stripe',
      },
    ])
  })

  it('standardmappning ger oförändrade konton och belopp', () => {
    const implicit = buildPayoutLines(row)
    expect(implicit).toEqual(buildPayoutLines(row, DEFAULT_ACCOUNT_MAPPING))
    expect(implicit).toEqual([
      {
        account_number: '1930',
        debit_amount: 239.03,
        credit_amount: 0,
        line_description: 'Stripe-utbetalning 2026-11-22: net till bankkonto',
      },
      {
        account_number: '6065',
        debit_amount: 5.47,
        credit_amount: 0,
        line_description: 'Stripe-utbetalning 2026-11-22: Stripe-avgifter ex moms (omvänd skatt.)',
        vat_code: { kind: 'eu_services', rate: 0.25 },
      },
      {
        account_number: '1962',
        debit_amount: 0,
        credit_amount: 244.5,
        line_description: 'Stripe-utbetalning 2026-11-22: kvittning Fordran Stripe',
      },
    ])
  })

  it('bookPayout skickar anpassade konton till createJournalEntry', async () => {
    const createJournalEntry = vi.fn(async (_entry: unknown, _key: string) => ({
      id: 'je-draft',
      status: 'draft',
      voucher_series: 'A',
      voucher_number: 1,
    }))
    const commitJournalEntry = vi.fn(async (id: string, _key: string) => ({
      id,
      status: 'posted',
      voucher_label: 'A-1',
    }))
    const acc = { createJournalEntry, commitJournalEntry } as unknown as AccountedClient

    const result = await bookPayout(acc, row, 'period-1', false, customMapping)

    expect(result).toEqual({ journal_entry_id: 'je-draft', voucher_label: 'A-1' })
    expect(createJournalEntry).toHaveBeenCalledTimes(1)
    const entry = createJournalEntry.mock.calls[0]![0] as {
      fiscal_period_id: string
      entry_date: string
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number; vat_code?: unknown }>
    }
    expect(entry.fiscal_period_id).toBe('period-1')
    expect(entry.entry_date).toBe('2026-11-22')
    expect(entry.lines.map((line) => line.account_number)).toEqual(['1941', '6071', '1971'])
    expect(entry.lines[1]).toMatchObject({
      debit_amount: 5.47,
      credit_amount: 0,
      vat_code: { kind: 'eu_services', rate: 0.25 },
    })
    expect(createJournalEntry.mock.calls[0]![1]).toBe('ob-payout:v4:txn_mapping')
    expect(commitJournalEntry).toHaveBeenCalledWith('je-draft', 'ob-payout:v4:txn_mapping:commit')
  })
})

// ── pg-DATE-normalisering + referensformat + payment-typ ─────────────────
describe('015f: pg-DATE-normalisering + SK-referensformat + payment-typ', () => {
  const skDesc = 'demo-shop.eu / Reference: DEMOREF1 / Order: 6'

  it('toIsoDate: pg DATE (JS-Date-objekt) → ISO, inte "Sun Nov 01"', async () => {
    const { toIsoDate } = await import('../src/stripe/payoutSync.js')
    // pg levererar DATE-kolumner som Date-objekt (UTC-midnatt)
    const pgDate = new Date('2026-11-01T00:00:00.000Z')
    expect(toIsoDate(pgDate)).toBe('2026-11-01')
    // strängvärden (settings-tabellens jsonb) passeras rakt igenom
    expect(toIsoDate('2026-12-31')).toBe('2026-12-31')
    expect(toIsoDate(null)).toBeNull()
    // String(Date) ger engelskt datumformat ("Sun Nov 01"), som inte kan
    // jämföras lexikalt med ISO-datum.
    expect(String(pgDate).slice(0, 10)).not.toBe('2026-11-01')
  })

  it('resolvePayoutState: in-window payout med ISO-cutoff blir INTE skipped', async () => {
    const { resolvePayoutState } = await import('../src/stripe/payoutSync.js')
    const r = resolvePayoutState({
      payoutDate: '2026-11-25', cutoff: '2026-11-01', windowEnd: '2026-12-31',
      exact: true, obCount: 1, cardChargeCount: 1,
    })
    expect(r.state).toBe('new')
    expect(r.reason).toBeNull()
  })

  it('extractPsReference: Demo Shops format "…/ Reference: X / Order: N"', () => {
    expect(extractPsReference(skDesc)).toBe('DEMOREF1')
    // äldre referensformat fungerar oförändrat
    expect(extractPsReference('Default Shop LEGACYREF1')).toBe('LEGACYREF1')
    expect(extractPsReference('STRIPE PAYOUT')).toBeNull()
  })

  it('attribute: type "payment" (Stripe PaymentIntent-epoken) attribueras som order', () => {
    const payout = { txn_id: 'po_1', amount: 32583, created: 1795568250 }
    const payment = {
      txn_id: 'txn_3Ud', type: 'payment', amount: 34000, fee: 1417, net: 32583,
      available_on: 1795568250 - 50000, created: 1795568250 - 600000,
      description: skDesc,
    }
    const [r] = attribute([payout], [payment])
    expect(r.exact).toBe(true)              // sum(net) == payout.amount
    expect(r.charges).toHaveLength(1)
  })
})
