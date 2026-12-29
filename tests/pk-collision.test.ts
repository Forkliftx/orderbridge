import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { Pool } from 'pg'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { normalizePs16Order, normalizePs16Payments } from '../src/ps/normalize.js'
import { saveOrder } from '../src/pipeline/saveOrder.js'

const fx = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'))

/**
 * Verifierar att PS-id:n är per butik. Två butiker med samma PS-order-id ska
 * kunna lagras parallellt, både i panelens minnesrepo och (när OB_TEST_DB_URL
 * finns) i Postgres med komposit-PK (store_id, id).
 */
describe('F8: samma PS-order-id i två butiker (minnesrepo)', () => {
  it('två transfers med samma psOrderId men olika butik samexisterar', async () => {
    const repo = new MemoryRepo()
    repo.seed({ id: 't-sk', storeKey: 'demo_eu', storeName: 'Demo Shop', psOrderId: 9 })
    repo.seed({ id: 't-cp', storeKey: 'default_se', storeName: 'Default Shop', psOrderId: 9 })
    const list = await repo.listTransfers({})
    expect(list).toHaveLength(2)
    expect(list.map((t) => t.storeKey).sort()).toEqual(['default_se', 'demo_eu'])
    expect(await repo.getTransfer('t-sk')).not.toBeNull()
    expect(await repo.getTransfer('t-cp')).not.toBeNull()
  })
})

const DB_URL = process.env.OB_TEST_DB_URL
describe.skipIf(!DB_URL)('F8: komposit-PK (store_id, id) mot testdatabas', () => {
  it('två butiker med samma PS-order-id 9001 + simulerad kollision: båda raderna lever', async () => {
    const pool = new Pool({ connectionString: DB_URL })
    try {
      const order = normalizePs16Order(fx('ps_order_se_25.json').orders[0])
      const payments = normalizePs16Payments(fx('ps_payments.json').order_payments)
      const cust = { name: 'Testkund', email: null }

      // Testbutiker: 012 seedar demo_eu; default_se skapas av panelen i prod.
      // Testet säkerställer att båda finns (idempotent).
      for (const key of ['demo_eu', 'default_se']) {
        await pool.query(
          `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
           VALUES ($1, $1, 'https://example.invalid', '\\x00'::bytea) ON CONFLICT (key) DO NOTHING`, [key])
      }
      const stores = (await pool.query(
        "SELECT id, key FROM orderbridge.stores WHERE key IN ('demo_eu','default_se')")).rows
      const idOf = (key: string) => String(stores.find((s) => s.key === key)!.id)
      const sk = idOf('demo_eu')
      const cp = idOf('default_se')

      // Rensa ev. rester från tidigare körning (testdata i EN testdatabas)
      await pool.query(
        'DELETE FROM orderbridge.ps_orders WHERE id = $1 AND store_id IN ($2::uuid, $3::uuid)',
        [order.psOrderId, sk, cp])

      // Simulerad kollision: samma PS-order-id (9001), samma item-id (3773) och
      // samma payment-id (2527) i BÅDA butikerna.
      await saveOrder(pool, sk, order, payments, cust, null)
      await saveOrder(pool, cp, order, payments, cust, null)

      const orders = (await pool.query(
        'SELECT store_id, id FROM orderbridge.ps_orders WHERE id = $1 AND store_id IN ($2::uuid, $3::uuid)',
        [order.psOrderId, sk, cp])).rows
      expect(orders).toHaveLength(2)

      const items = (await pool.query(
        'SELECT store_id, order_id FROM orderbridge.ps_order_items WHERE id = $1 AND store_id IN ($2::uuid, $3::uuid)',
        [order.items[0]!.psOrderDetailId, sk, cp])).rows
      expect(items).toHaveLength(2)

      const pays = (await pool.query(
        'SELECT store_id, order_id FROM orderbridge.ps_order_payments WHERE id = $1 AND store_id IN ($2::uuid, $3::uuid)',
        [payments[0]!.psPaymentId, sk, cp])).rows
      expect(pays).toHaveLength(2)

      // Idempotens: andra importen för samma butik ändrar inte antalet rader
      await saveOrder(pool, sk, order, payments, cust, null)
      const again = (await pool.query(
        'SELECT count(*)::int AS n FROM orderbridge.ps_orders WHERE id = $1 AND store_id IN ($2::uuid, $3::uuid)',
        [order.psOrderId, sk, cp])).rows[0].n
      expect(again).toBe(2)

      // Städning
      await pool.query(
        'DELETE FROM orderbridge.ps_orders WHERE id = $1 AND store_id IN ($2::uuid, $3::uuid)',
        [order.psOrderId, sk, cp])
    } finally {
      await pool.end()
    }
  })
})
