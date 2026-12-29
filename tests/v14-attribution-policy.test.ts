/**
 * Verifierar att icke-exakt attribution (attribution_exact=false) behandlas
 * som avsiktlig saldo-utbetalning: manuella och instant-utbetalningar betalar
 * ut väntande saldo där per-order-attribution inte är möjlig. Sådan payout
 * klassificeras som state='new' (inte blocked) och bokförs mot aggregerat
 * 1962-saldo. En exakt payout ska fortsatt få full order-attribution.
 */

import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import { attribute } from '../src/stripe/attribution.js'
import { buildPayoutLines } from '../src/stripe/payoutBooking.js'
import { runPayoutBooking } from '../src/stripe/payoutRunner.js'
import { computeAmounts, resolvePayoutState, upsertPayout } from '../src/stripe/payoutSync.js'
import type { PayoutRow } from '../src/stripe/payoutTypes.js'

const DB_URL = process.env.OB_TEST_DB_URL

const STORE_CUTOFF = '2026-11-19'
const STORE_WINDOW_END = '2026-12-31'
const payoutAt = (iso: string) => Math.floor(Date.parse(`${iso}T12:00:00Z`) / 1000)

type JournalLine = {
  account_number: string
  debit_amount: number
  credit_amount: number
}

type JournalEntryInput = {
  lines: JournalLine[]
  [key: string]: unknown
}

describe('V14: attribution_exact=false är avsiktlig saldo-bokföring', () => {
  it('resolvePayoutState: icke-exakt attribution efter cutoff klassas som new, inte blocked', () => {
    const st = resolvePayoutState({
      payoutDate: '2026-11-22', cutoff: STORE_CUTOFF,
      exact: false, obCount: 0, cardChargeCount: 0,
    })
    expect(st.state).toBe('new')
    expect(st.state).not.toBe('blocked')
    expect(st.reason).toMatch(/Balance payout/i)
  })

  it('saldo-vägen: 1000 kr instant payout (10 kr avgift) krediterar 1962 med netto+avgift', () => {
    const created = payoutAt('2026-11-22')
    const payout = {
      txn_id: 'po_v14_instant', amount: 100000, fee: 1000,
      created, description: 'STRIPE PAYOUT',
    }
    const [attributed] = attribute([payout], [])
    expect(attributed.exact).toBe(false)

    const amounts = computeAmounts(attributed.payout, attributed.charges)
    expect(amounts).toMatchObject({ net: 1000, fees: 10, gross: 1010, exact: false })

    const row = {
      id: 'p1', store_id: 's1', stripe_txn_id: payout.txn_id,
      amount_net: amounts.net, amount_fees: amounts.fees, amount_gross: amounts.gross,
      payout_date: '2026-11-22', state: 'new',
      journal_entry_id: null, bank_transaction_id: null, document_id: null,
      blocked_reason: null,
      raw: {
        payout: attributed.payout,
        charges: attributed.charges,
        attribution_exact: attributed.exact,
      },
    } satisfies PayoutRow

    const lines = buildPayoutLines(row)
    const byAcc = (account: string) => lines.filter((l) => l.account_number === account)
    expect(byAcc('1930')[0]?.debit_amount).toBe(1000)
    expect(byAcc('6065')[0]?.debit_amount).toBe(10)
    expect(byAcc('1962')[0]?.credit_amount).toBe(1010)
  })

  it('exakt payout: behåller ordercharges och får full order-attribution', () => {
    const created = payoutAt('2026-11-22')
    const payout = {
      txn_id: 'po_v14_exact', amount: 23903,
      created, description: 'STRIPE PAYOUT',
    }
    const charge = {
      txn_id: 'ch_v14_exact', type: 'charge', amount: 24450, fee: 547, net: 23903,
      available_on: created - 60, created: created - 120, description: 'Default Shop V14REF1',
    }
    const [result] = attribute([payout], [charge])
    expect(result.exact).toBe(true)
    expect(result.charges).toHaveLength(1)
    expect(result.charges[0]).toMatchObject({
      txn_id: 'ch_v14_exact', ps_reference: 'V14REF1',
    })

    const amounts = computeAmounts(result.payout, result.charges)
    expect(amounts).toMatchObject({ net: 239.03, fees: 5.47, gross: 244.5, exact: true })
  })
})

describe.skipIf(!DB_URL)('V14: Postgres — upsertPayout + payoutRunner pinnar saldo- och orderflödet', () => {
  const dbUrl = DB_URL as string

  async function withRollback(fn: (client: PoolClient, pool: Pool) => Promise<void>) {
    const rawPool = new Pool({ connectionString: dbUrl, max: 1 })
    const client = await rawPool.connect()
    try {
      await client.query('BEGIN')
      await fn(client, client as unknown as Pool)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
      await rawPool.end()
    }
  }

  async function seedStore(client: PoolClient) {
    const key = `v14-${randomUUID().slice(0, 8)}`
    const r = await client.query(
      `INSERT INTO orderbridge.stores
         (key, name, ps_url, ps_api_key_enc, test_mode, currency, payout_cutoff, payout_window_end)
       VALUES ($1, 'V14 Test', 'https://example.invalid', '\\x00'::bytea,
               false, 'SEK', $2::date, $3::date)
       RETURNING id`,
      [key, STORE_CUTOFF, STORE_WINDOW_END],
    )
    return { id: String(r.rows[0].id), key }
  }

  function makeAcc(bankAmount: number, bankDate: string) {
    const journalId = randomUUID()
    const docId = randomUUID()
    return {
      journalId,
      docId,
      listTransactions: vi.fn(async () => [
        {
          id: randomUUID(), date: bankDate, amount: bankAmount,
          description: `STRIPE STRIP ${bankAmount}`, journal_entry_id: null,
        },
      ]),
      linkTransactionToJournalEntry: vi.fn(async () => ({})),
      listFiscalPeriods: vi.fn(async () => [
        { id: 'fp1', period_start: '2026-11-01', period_end: '2026-11-30', status: 'open' },
      ]),
      createJournalEntry: vi.fn(async (_entry: JournalEntryInput, _key: string) => ({
        id: journalId, status: 'draft', voucher_series: 'A', voucher_number: 1,
      })),
      commitJournalEntry: vi.fn(async (_id: string, _key: string) => ({
        id: journalId, status: 'posted',
      })),
      uploadDocument: vi.fn(async () => ({ id: docId })),
      linkDocument: vi.fn(async () => ({})),
    }
  }

  it('attribution_exact=false → state=new (inte blocked) och bokförs via saldo-vägen', async () => {
    await withRollback(async (client, pool) => {
      const store = await seedStore(client)
      const created = payoutAt('2026-11-22')
      const payout = {
        txn_id: `po_v14_${randomUUID()}`, amount: 100000, fee: 1000,
        created, description: 'STRIPE PAYOUT',
      }
      const [attributed] = attribute([payout], [])
      expect(attributed.exact).toBe(false)

      const state = await upsertPayout(pool, store.id, attributed)
      expect(state).toBe('new')

      const row = (await client.query(
        `SELECT id, state, blocked_reason, amount_net, amount_fees, amount_gross, raw
           FROM orderbridge.stripe_payouts WHERE stripe_txn_id = $1`,
        [payout.txn_id],
      )).rows[0]
      expect(row.state).toBe('new')
      expect(row.state).not.toBe('blocked')
      expect(row.blocked_reason).toMatch(/Balance payout/i)
      expect(Number(row.amount_net)).toBe(1000)
      expect(Number(row.amount_fees)).toBe(10)
      expect(Number(row.amount_gross)).toBe(1010)
      expect(row.raw.attribution_exact).toBe(false)

      const acc = makeAcc(1000, '2026-11-22')
      const out = await runPayoutBooking(pool, acc as never, store.id)
      expect(out).toEqual({ booked: 1, waiting_bank: 0, backfilled: 0, errors: [] })

      const bookedRow = (await client.query(
        'SELECT state, journal_entry_id FROM orderbridge.stripe_payouts WHERE stripe_txn_id = $1',
        [payout.txn_id],
      )).rows[0]
      expect(bookedRow.state).toBe('booked')
      expect(bookedRow.journal_entry_id).toBe(acc.journalId)

      expect(acc.createJournalEntry).toHaveBeenCalledTimes(1)
      const entry = acc.createJournalEntry.mock.calls[0]?.[0]
      expect(entry).toBeTruthy()
      const byAcc = (account: string) => entry!.lines.filter((l) => l.account_number === account)
      expect(byAcc('1930')[0]?.debit_amount).toBe(1000)
      expect(byAcc('6065')[0]?.debit_amount).toBe(10)
      expect(byAcc('1962')[0]?.credit_amount).toBe(1010)
      expect(acc.linkTransactionToJournalEntry).toHaveBeenCalledTimes(1)
      expect(acc.uploadDocument).toHaveBeenCalledTimes(1)
    })
  })

  it('exakt payout → full order-attribution och bokförs mot orderbruttot', async () => {
    await withRollback(async (client, pool) => {
      const store = await seedStore(client)
      const ref = `V14${randomUUID().slice(0, 6).toUpperCase()}`
      const orderId = Number(BigInt('0x' + randomUUID().replace(/-/g, '').slice(0, 12)))
      const created = payoutAt('2026-11-22')
      await client.query(
        `INSERT INTO orderbridge.ps_orders
           (id, store_id, reference, current_state, customer_id, currency,
            total_paid_ore, total_products_ore, date_add, raw)
         VALUES ($1, $2::uuid, $3, 3, 42, 'SEK', 24450, 24450, $4::timestamptz, '{}'::jsonb)`,
        [orderId, store.id, ref, '2026-11-22T10:00:00Z'],
      )

      const payout = {
        txn_id: `po_v14_${randomUUID()}`, amount: 23903,
        created, description: 'STRIPE PAYOUT',
      }
      const charge = {
        txn_id: `ch_v14_${randomUUID()}`, type: 'charge', amount: 24450, fee: 547, net: 23903,
        available_on: created - 60, created: created - 120, description: `Default Shop ${ref}`,
      }
      const [attributed] = attribute([payout], [charge])
      expect(attributed.exact).toBe(true)
      expect(attributed.charges).toHaveLength(1)
      expect(attributed.charges[0]?.ps_reference).toBe(ref)

      const state = await upsertPayout(pool, store.id, attributed)
      expect(state).toBe('new')

      const row = (await client.query(
        `SELECT id, state, blocked_reason, amount_net, amount_fees, amount_gross, raw
           FROM orderbridge.stripe_payouts WHERE stripe_txn_id = $1`,
        [payout.txn_id],
      )).rows[0]
      expect(row.state).toBe('new')
      expect(row.blocked_reason).toBeNull()
      expect(Number(row.amount_net)).toBe(239.03)
      expect(Number(row.amount_fees)).toBe(5.47)
      expect(Number(row.amount_gross)).toBe(244.5)
      expect(row.raw.attribution_exact).toBe(true)
      expect(row.raw.charges).toHaveLength(1)
      expect(row.raw.charges[0]).toMatchObject({
        txn_id: charge.txn_id, ps_reference: ref, amount: 24450,
      })

      const acc = makeAcc(239.03, '2026-11-22')
      const out = await runPayoutBooking(pool, acc as never, store.id)
      expect(out).toEqual({ booked: 1, waiting_bank: 0, backfilled: 0, errors: [] })

      const bookedRow = (await client.query(
        'SELECT state, journal_entry_id FROM orderbridge.stripe_payouts WHERE stripe_txn_id = $1',
        [payout.txn_id],
      )).rows[0]
      expect(bookedRow.state).toBe('booked')
      expect(bookedRow.journal_entry_id).toBe(acc.journalId)

      const entry = acc.createJournalEntry.mock.calls[0]?.[0]
      expect(entry).toBeTruthy()
      const byAcc = (account: string) => entry!.lines.filter((l) => l.account_number === account)
      expect(byAcc('1930')[0]?.debit_amount).toBe(239.03)
      expect(byAcc('6065')[0]?.debit_amount).toBe(5.47)
      expect(byAcc('1962')[0]?.credit_amount).toBe(244.5)
    })
  })
})
