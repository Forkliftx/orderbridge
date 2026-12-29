/**
 * Verifierar att date_paid härleds från PS-betalningens senaste payment_date
 * och inte från orderdatumet. PS 1.6-orders saknar date_paid; motsvarande
 * betalningstidpunkt finns i order_payments.date_add (speglad som
 * ps_order_payments.payment_date). deriveDatePaid väljer senaste payment_date
 * och faller tillbaka på date_add om betalningsrader saknas. saveOrder skriver
 * date_add och date_paid till skilda parametrar.
 */
import { describe, expect, it, vi } from 'vitest'
import { deriveDatePaid, saveOrder } from '../src/pipeline/saveOrder.js'
import type { NormalizedOrder, NormalizedPayment } from '../src/ps/normalize.js'

const payment = (id: string, date: string): NormalizedPayment => ({
  psPaymentId: id,
  orderReference: 'REF',
  paymentMethod: 'Card via Stripe',
  transactionId: 'ch_' + id,
  amountOre: 10000,
  currency: 'SEK',
  paymentDate: new Date(date),
  raw: {},
})

const order = (dateAdd: string): NormalizedOrder => ({
  psOrderId: 9001,
  reference: 'REF',
  currentState: 3,
  customerId: 42,
  currency: 'SEK',
  totalPaidInclOre: 10000,
  totalPaidTaxExclOre: 8000,
  totalProductsExclOre: 8000,
  totalProductsInclOre: 10000,
  totalShippingExclOre: 0,
  totalShippingInclOre: 0,
  totalDiscountOre: 0,
  carrierRateBps: null,
  dateAdd: new Date(dateAdd),
  dateUpd: new Date(dateAdd),
  raw: {},
  items: [],
})

describe('F5: deriveDatePaid', () => {
  it('en betalning: betaldatum = payment_date, inte date_add', () => {
    const d = deriveDatePaid(order('2026-11-16T08:13:48Z'), [payment('1', '2026-11-16T08:14:23Z')])
    expect(d.toISOString()).toBe('2026-11-16T08:14:23.000Z')
  })

  it('flera betalningar: senaste payment_date (ordern är betald när sista kommit)', () => {
    const d = deriveDatePaid(order('2026-11-20T17:30:18Z'), [
      payment('8', '2026-11-20T17:30:18Z'),
      payment('9', '2026-11-20T17:32:21Z'),
    ])
    expect(d.toISOString()).toBe('2026-11-20T17:32:21.000Z')
  })

  it('oordnade rader: senaste oavsett ordning', () => {
    const d = deriveDatePaid(order('2026-11-20T17:30:18Z'), [
      payment('9', '2026-11-20T17:32:21Z'),
      payment('8', '2026-11-20T17:30:18Z'),
    ])
    expect(d.toISOString()).toBe('2026-11-20T17:32:21.000Z')
  })

  it('inga betalningsrader: faller tillbaka på date_add', () => {
    const d = deriveDatePaid(order('2026-11-16T08:13:48Z'), [])
    expect(d.toISOString()).toBe('2026-11-16T08:13:48.000Z')
  })
})

describe('F5: saveOrder skriver date_paid till rätt parameter', () => {
  it('date_paid = senaste payment_date, date_add = orderns date_add', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = []
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params: params ?? [] })
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const pool = {
      connect: vi.fn(async () => client),
    } as never
    await saveOrder(pool, 's1', order('2026-11-16T08:13:48Z'),
      [payment('7', '2026-11-16T08:14:23Z'), payment('8', '2026-11-16T08:14:24Z')],
      { name: 'Kund', email: null }, null)
    const insert = calls.find((c) => c.sql.includes('INSERT INTO orderbridge.ps_orders '))!
    // Kolumnordning: ... date_add ($15), date_paid ($16)
    expect(insert.params[14]).toBe('2026-11-16T08:13:48.000Z')
    expect(insert.params[15]).toBe('2026-11-16T08:14:24.000Z')
  })
})
