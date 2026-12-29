/**
 * Verifierar att saveOrder är atomär, uppdaterar current_state vid omimport
 * och skriver leveransadressens ISO-landskod.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { normalizePs16Order, normalizePs16Payments, type NormalizedOrder, type NormalizedPayment } from '../src/ps/normalize.js'
import { saveOrder } from '../src/pipeline/saveOrder.js'

const DB_URL = process.env.OB_TEST_DB_URL
const fx = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'))

function makeOrder(psOrderId: number, currentState = 3): NormalizedOrder {
  const raw = structuredClone(fx('ps_order_se_25.json').orders[0]) as Record<string, unknown>
  raw.id = String(psOrderId)
  raw.id_customer = String(psOrderId)
  raw.current_state = String(currentState)
  const rows = (raw.associations as { order_rows: Record<string, unknown>[] }).order_rows
  rows[0]!.id = String(psOrderId * 10 + 1)
  return normalizePs16Order(raw)
}

function makePayments(psOrderId: number): NormalizedPayment[] {
  const raw = structuredClone(fx('ps_payments.json').order_payments[0]) as Record<string, unknown>
  raw.id = `${psOrderId}-pay`
  return normalizePs16Payments([raw])
}

function deliveryAddress(country: string | null) {
  return {
    address1: 'Testgatan 1', address2: null, postcode: '111 22', city: 'Stockholm',
    country, phone: null, alias: null, company: null, vat_number: null,
  }
}

describe.skipIf(!DB_URL)('S1: saveOrder — transaktion, omimport och delivery_country', () => {
  let pool: Pool
  let storeId = ''
  const storeKey = `s1_saveorder_${randomUUID().slice(0, 8)}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL })
    const r = await pool.query(
      `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
       VALUES ($1, 'S1 Test', 'https://example.invalid', '\\x00'::bytea) RETURNING id`,
      [storeKey])
    storeId = String(r.rows[0].id)
  })

  afterAll(async () => {
    try {
      if (storeId) {
        await pool.query('DELETE FROM orderbridge.customers WHERE store_id = $1::uuid', [storeId])
        await pool.query('DELETE FROM orderbridge.stores WHERE id = $1::uuid', [storeId])
      }
    } finally {
      await pool.end()
    }
  })

  async function cleanupOrder(psOrderId: number) {
    await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid AND id = $2', [storeId, psOrderId])
  }

  it('a) atomaritet: tvingat fel i betalningssteget rullar tillbaka order och rader', async () => {
    const psOrderId = 9901
    await cleanupOrder(psOrderId)
    const order = makeOrder(psOrderId)
    const payments = makePayments(psOrderId)
    payments[0]!.currency = 'TOOLONG' // char(3) i DB ⇒ fel efter att order + rader redan skrivits

    await expect(saveOrder(pool, storeId, order, payments, { name: 'Atomisk Kund', email: null }, deliveryAddress('SE')))
      .rejects.toThrow()

    const orders = await pool.query(
      'SELECT 1 FROM orderbridge.ps_orders WHERE store_id = $1::uuid AND id = $2', [storeId, psOrderId])
    const items = await pool.query(
      'SELECT 1 FROM orderbridge.ps_order_items WHERE store_id = $1::uuid AND order_id = $2', [storeId, psOrderId])
    const pays = await pool.query(
      'SELECT 1 FROM orderbridge.ps_order_payments WHERE store_id = $1::uuid AND order_id = $2', [storeId, psOrderId])
    expect(orders.rowCount).toBe(0)
    expect(items.rowCount).toBe(0)
    expect(pays.rowCount).toBe(0)
  })

  it('b) omimport uppdaterar current_state även när kundnamn redan finns', async () => {
    const psOrderId = 9902
    await cleanupOrder(psOrderId)
    await saveOrder(pool, storeId, makeOrder(psOrderId, 2), makePayments(psOrderId),
      { name: 'Befintlig Kund', email: 'kund@example.invalid' }, deliveryAddress('SE'))

    await saveOrder(pool, storeId, makeOrder(psOrderId, 3), makePayments(psOrderId),
      { name: '', email: null }, deliveryAddress('SE'))

    const row = (await pool.query(
      'SELECT current_state, customer_name, customer_email FROM orderbridge.ps_orders WHERE store_id = $1::uuid AND id = $2',
      [storeId, psOrderId])).rows[0]
    expect(row.current_state).toBe(3)
    expect(row.customer_name).toBe('Befintlig Kund')
    expect(row.customer_email).toBe('kund@example.invalid')
  })

  it('c) delivery_country sparas som leveransadressens ISO-landskod, inte null', async () => {
    const psOrderId = 9903
    await cleanupOrder(psOrderId)
    await saveOrder(pool, storeId, makeOrder(psOrderId), makePayments(psOrderId),
      { name: 'Exportkund', email: null }, deliveryAddress('NO'))

    const row = (await pool.query(
      'SELECT delivery_country, delivery_address FROM orderbridge.ps_orders WHERE store_id = $1::uuid AND id = $2',
      [storeId, psOrderId])).rows[0]
    expect(row.delivery_country).toBe('NO')
    expect(row.delivery_country).not.toBeNull()
    expect((row.delivery_address as { country?: string | null }).country).toBe('NO')
  })

  it('d) normalflödet: ny order sparas komplett med order, rader, betalningar och kund', async () => {
    const psOrderId = 9904
    await cleanupOrder(psOrderId)
    const order = makeOrder(psOrderId)
    const payments = makePayments(psOrderId)
    await saveOrder(pool, storeId, order, payments,
      { name: 'Normal Kund', email: 'normal@example.invalid' }, deliveryAddress('SE'))

    const orderRow = (await pool.query(
      `SELECT reference, current_state, customer_id, customer_name, customer_email, delivery_country
       FROM orderbridge.ps_orders WHERE store_id = $1::uuid AND id = $2`,
      [storeId, psOrderId])).rows[0]
    expect(orderRow).toMatchObject({
      reference: order.reference,
      current_state: order.currentState,
      customer_name: 'Normal Kund',
      customer_email: 'normal@example.invalid',
      delivery_country: 'SE',
    })
    expect(String(orderRow.customer_id)).toBe(String(order.customerId))

    const itemRows = (await pool.query(
      'SELECT product_name, product_reference FROM orderbridge.ps_order_items WHERE store_id = $1::uuid AND order_id = $2',
      [storeId, psOrderId])).rows
    expect(itemRows).toHaveLength(order.items.length)
    expect(itemRows[0]).toMatchObject({
      product_name: order.items[0]!.name,
      product_reference: order.items[0]!.productReference,
    })

    const payRows = (await pool.query(
      'SELECT payment_method, transaction_id FROM orderbridge.ps_order_payments WHERE store_id = $1::uuid AND order_id = $2',
      [storeId, psOrderId])).rows
    expect(payRows).toHaveLength(payments.length)
    expect(payRows[0]).toMatchObject({
      payment_method: payments[0]!.paymentMethod,
      transaction_id: payments[0]!.transactionId,
    })

    const customerRow = (await pool.query(
      'SELECT name FROM orderbridge.customers WHERE store_id = $1::uuid AND ps_customer_id = $2',
      [storeId, order.customerId])).rows[0]
    expect(customerRow?.name).toBe(`Kund ${order.customerId}`)
  })
})
