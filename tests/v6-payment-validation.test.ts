/**
 * Verifierar att betalningsval aldrig accepterar negativa eller del-öre-belopp,
 * fel valuta, duplicerade betalnings-ID:n eller belopp som överskrider
 * orderbeloppet. Samma regler gäller validateOrder, worker-val och
 * selectPayments i båda repon.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { normalizePs16Order, normalizePs16Payments } from '../src/ps/normalize.js'
import { validateOrder } from '../src/domain/validation.js'
import { continueTransfer, type OrderCtx } from '../src/pipeline/worker.js'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'

const fx = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8')) as Record<string, any>
const rawPayment = () => fx('ps_payments.json').order_payments[0] as Record<string, unknown>
const normalOrder = () => normalizePs16Order(fx('ps_order_se_25.json').orders[0])
const paymentsWith = (overrides: Array<Record<string, unknown>>) =>
  normalizePs16Payments(overrides.map((over) => ({ ...rawPayment(), ...over })))
const normalPayments = () => paymentsWith([{}])

describe('V6: validateOrder — betalningsrader', () => {
  it('(4) frisk normalorder med rätt valuta och positiva belopp passerar', () => {
    const r = validateOrder(normalOrder(), normalPayments(), 'SEK')
    expect(r.ok).toBe(true)
    expect(r.discrepancies).toEqual([])
  })

  it('(1) negativt belopp nekas som röd payment_mismatch', () => {
    const r = validateOrder(normalOrder(), paymentsWith([{ id: 'neg-1', amount: '-1.00' }]), 'SEK')
    expect(r.ok).toBe(false)
    const d = r.discrepancies.find((x) => x.details.reason === 'invalid_payment_amount')
    expect(d).toMatchObject({
      type: 'payment_mismatch',
      severity: 'red',
      details: { payment_id: 'neg-1', amount_ore: -100 },
    })
  })

  it('(2) fel valuta nekas som röd currency_mismatch', () => {
    const p = normalizePs16Payments(
      [{ ...rawPayment(), id: 'eur-1', amount: '244.50', id_currency: '3' }],
      { currencyById: new Map([['3', 'EUR']]), defaultCurrency: 'SEK' },
    )
    const r = validateOrder(normalOrder(), p, 'SEK')
    expect(r.ok).toBe(false)
    const d = r.discrepancies.find((x) => x.type === 'currency_mismatch' && x.details.payment_id === 'eur-1')
    expect(d?.severity).toBe('red')
    expect(d?.details).toMatchObject({
      reason: 'payment_currency_mismatch',
      paymentCurrency: 'EUR',
      orderCurrency: 'SEK',
      storeCurrency: 'SEK',
    })
  })

  it('(3) duplicerat betalnings-ID nekas även när summan stämmer', () => {
    const p = paymentsWith([
      { id: 'dup-1', amount: '122.25' },
      { id: 'dup-1', amount: '122.25' },
    ])
    const r = validateOrder(normalOrder(), p, 'SEK')
    expect(r.ok).toBe(false)
    const d = r.discrepancies.find((x) => x.details.reason === 'duplicate_payment_id')
    expect(d).toMatchObject({
      type: 'payment_mismatch',
      severity: 'red',
      details: { payment_id: 'dup-1', count: 2 },
    })
  })

  it('icke-heltal i öre och betalning över orderbeloppet nekas', () => {
    const fractional = normalPayments()
    fractional[0]!.amountOre = 24450.5
    const r1 = validateOrder(normalOrder(), fractional, 'SEK')
    expect(r1.ok).toBe(false)
    expect(r1.discrepancies.some((x) => x.details.reason === 'invalid_payment_amount')).toBe(true)

    const r2 = validateOrder(normalOrder(), paymentsWith([{ id: 'too-big', amount: '244.51' }]), 'SEK')
    expect(r2.ok).toBe(false)
    expect(r2.discrepancies.some((x) => x.details.reason === 'payment_exceeds_order_total')).toBe(true)
  })

  it('sparade selected_payment_ids måste vara unika och finnas i betalningarna', () => {
    const p = paymentsWith([
      { id: 'p-1', amount: '100.00' },
      { id: 'p-2', amount: '144.50' },
    ])
    const dup = validateOrder(normalOrder(), p, 'SEK', ['p-1', 'p-1'])
    expect(dup.ok).toBe(false)
    expect(dup.discrepancies.some((x) => x.details.reason === 'duplicate_payment_id' && x.details.selection === true)).toBe(true)

    const missing = validateOrder(normalOrder(), p, 'SEK', ['p-1', 'saknas'])
    expect(missing.ok).toBe(false)
    expect(missing.discrepancies.some((x) => x.details.reason === 'selected_payment_not_found')).toBe(true)
  })
})

describe('V6: MemoryRepo.selectPayments — samma regler som PostgresRepo', () => {
  const seedRepo = (payments: Array<Record<string, unknown>>) => {
    const repo = new MemoryRepo()
    repo.seed({
      id: 'v6-mem', state: 'blocked', blockedReason: 'payment_mismatch',
      totalPaidInclOre: 24450, orderCurrency: 'SEK', storeCurrency: 'SEK',
      payments: payments as any,
    })
    return repo
  }

  it('(1) nekar negativt belopp och lämnar raden blockerad', async () => {
    const repo = seedRepo([
      { id: 'm1', method: 'Card', transactionId: 't1', amountOre: 24450, currency: 'SEK', date: '' },
      { id: 'm2', method: 'Card', transactionId: 't2', amountOre: 100, currency: 'SEK', date: '' },
      { id: 'm3', method: 'Card', transactionId: 't3', amountOre: -100, currency: 'SEK', date: '' },
    ])
    const r = await repo.selectPayments('v6-mem', ['m1', 'm2', 'm3'], 'panel')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('positive integer')
    expect((await repo.getTransfer('v6-mem'))?.state).toBe('blocked')
  })

  it('(2) nekar fel valuta', async () => {
    const repo = seedRepo([{ id: 'm1', method: 'Card', transactionId: 't1', amountOre: 24450, currency: 'EUR', date: '' }])
    const r = await repo.selectPayments('v6-mem', ['m1'], 'panel')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('currency')
  })

  it('(3) nekar duplicerade betalnings-ID:n', async () => {
    const repo = seedRepo([{ id: 'm1', method: 'Card', transactionId: 't1', amountOre: 24450, currency: 'SEK', date: '' }])
    const r = await repo.selectPayments('v6-mem', ['m1', 'm1'], 'panel')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('duplicate payment id')
  })

  it('nekar betalning över orderbeloppet och tillåter frisk kombination', async () => {
    const repo = seedRepo([{ id: 'm1', method: 'Card', transactionId: 't1', amountOre: 24451, currency: 'SEK', date: '' }])
    const bad = await repo.selectPayments('v6-mem', ['m1'], 'panel')
    expect(bad.ok).toBe(false)
    expect(bad.reason).toContain('exceeds order total')

    const healthy = seedRepo([{ id: 'm1', method: 'Card', transactionId: 't1', amountOre: 24450, currency: 'SEK', date: '' }])
    const ok = await healthy.selectPayments('v6-mem', ['m1'], 'panel')
    expect(ok.ok).toBe(true)
    expect((await healthy.getTransfer('v6-mem'))?.state).toBe('validated')
  })
})

const DB_URL = process.env.OB_TEST_DB_URL
describe.skipIf(!DB_URL)('V6: PostgresRepo + worker mot testdatabas', () => {
  let pool: Pool
  let repo: PostgresRepo
  let storeId = ''
  let storeKey = ''
  let seq = 0

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL })
    repo = new PostgresRepo(pool)
    storeKey = `v6-pay-${randomUUID().slice(0, 8)}`
    const res = await pool.query(
      `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc, currency)
       VALUES ($1, $1, 'https://example.invalid', '\\x00'::bytea, 'SEK')
       RETURNING id`, [storeKey])
    storeId = String(res.rows[0].id)
  })

  afterAll(async () => {
    if (storeId) await pool.query('DELETE FROM orderbridge.stores WHERE id = $1::uuid', [storeId])
    await pool?.end()
  })

  const seedCase = async (payments: Array<{ amountOre: number; currency: string }>, orderId = 890000 + ++seq) => {
    const paymentIds: string[] = []
    await pool.query(
      `INSERT INTO orderbridge.ps_orders (id, store_id, reference, current_state, customer_id, currency,
         total_paid_ore, total_products_ore, date_add, raw)
       VALUES ($1, $2::uuid, $3, 3, 1, 'SEK', 24450, 24450, now(), '{}'::jsonb)`,
      [orderId, storeId, `V6-${orderId}`])
    for (let i = 0; i < payments.length; i++) {
      const payment = payments[i]!
      const id = `v6-${storeKey}-${orderId}-${i}`
      paymentIds.push(id)
      await pool.query(
        `INSERT INTO orderbridge.ps_order_payments (id, store_id, order_id, payment_method, transaction_id,
           amount_ore, currency, payment_date, raw)
         VALUES ($1, $2::uuid, $3, 'Card', $4, $5, $6, now(), '{}'::jsonb)`,
        [id, storeId, orderId, `txn-${id}`, payment.amountOre, payment.currency])
    }
    const tr = await pool.query(
      `INSERT INTO orderbridge.transfers (store_id, ps_order_id, state, blocked_reason, idempotency_key)
       VALUES ($1::uuid, $2, 'blocked', 'payment_mismatch', $3) RETURNING id`,
      [storeId, orderId, `v6:${storeKey}:${orderId}:${randomUUID()}`])
    return { orderId, transferId: String(tr.rows[0].id), paymentIds }
  }

  it('(1) nekar negativt belopp', async () => {
    const c = await seedCase([
      { amountOre: 24450, currency: 'SEK' },
      { amountOre: 100, currency: 'SEK' },
      { amountOre: -100, currency: 'SEK' },
    ])
    const r = await repo.selectPayments(c.transferId, c.paymentIds, 'panel')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('positive integer')
    const tr = await pool.query('SELECT state FROM orderbridge.transfers WHERE id = $1::uuid', [c.transferId])
    expect(tr.rows[0].state).toBe('blocked')
  })

  it('(2) nekar fel valuta', async () => {
    const c = await seedCase([{ amountOre: 24450, currency: 'EUR' }])
    const r = await repo.selectPayments(c.transferId, c.paymentIds, 'panel')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('currency')
  })

  it('(3) nekar duplicerade betalnings-ID:n', async () => {
    const c = await seedCase([{ amountOre: 24450, currency: 'SEK' }])
    const r = await repo.selectPayments(c.transferId, [c.paymentIds[0]!, c.paymentIds[0]!], 'panel')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('duplicate payment id')
  })

  it('(4) tillåter frisk normalbetalning med rätt valuta och positivt belopp', async () => {
    const c = await seedCase([{ amountOre: 24450, currency: 'SEK' }])
    const r = await repo.selectPayments(c.transferId, c.paymentIds, 'panel')
    expect(r).toEqual({ ok: true })
    const tr = await pool.query(
      'SELECT state, blocked_reason, selected_payment_ids FROM orderbridge.transfers WHERE id = $1::uuid', [c.transferId])
    expect(tr.rows[0]).toMatchObject({
      state: 'validated', blocked_reason: null, selected_payment_ids: c.paymentIds,
    })
  })

  it('(5) workern sätter blocked_reason + avvikelse när validering misslyckas', async () => {
    const order = normalOrder()
    await pool.query(
      `INSERT INTO orderbridge.ps_orders (id, store_id, reference, current_state, customer_id, currency,
         total_paid_ore, total_products_ore, date_add, raw)
       VALUES ($1, $2::uuid, $3, 3, 1, $4, $5, $5, now(), '{}'::jsonb)`,
      [order.psOrderId, storeId, order.reference, order.currency, order.totalPaidInclOre])
    const tr = await pool.query(
      `INSERT INTO orderbridge.transfers (store_id, ps_order_id, state, idempotency_key)
       VALUES ($1::uuid, $2, 'validated', $3) RETURNING id`,
      [storeId, order.psOrderId, `v6-worker:${storeKey}:${randomUUID()}`])
    const transferId = String(tr.rows[0].id)
    const payments = paymentsWith([{ id: 'worker-neg', amount: '-1.00' }])
    const summary = { fetched: 1, imported: 0, skipped: 0, blocked: 0, classified: 0, exported: 0, failed: 0 }
    const ctx = {
      tz: 'Europe/Stockholm', storeId, storeKey, storeName: storeKey,
      storeCurrency: 'SEK', order, payments, dryRun: false, summary,
    } as unknown as OrderCtx

    await continueTransfer(pool, repo, ctx)

    const after = await pool.query(
      'SELECT state, blocked_reason FROM orderbridge.transfers WHERE id = $1::uuid', [transferId])
    expect(after.rows[0]).toMatchObject({ state: 'blocked', blocked_reason: 'payment_mismatch' })
    const discs = await pool.query(
      `SELECT type, severity, details FROM orderbridge.order_discrepancies
        WHERE transfer_id = $1::uuid ORDER BY created_at`, [transferId])
    expect(discs.rows).toHaveLength(1)
    expect(discs.rows[0]).toMatchObject({
      type: 'payment_mismatch', severity: 'red', details: { reason: 'invalid_payment_amount' },
    })
    expect(summary.blocked).toBe(1)
  })
})
