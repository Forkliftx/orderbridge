import { describe, it, expect } from 'vitest'
import { Pool } from 'pg'
import type { Pool as PoolType } from 'pg'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'

/**
 * Verifierar att panelens sökning (listTransfers) matchar betalningar per
 * butik via EXISTS mot ps_order_payments. Utan store_id i EXISTS-villkoret kan
 * en order i butik A matcha butik B:s betalnings-txn när båda har samma
 * ps_order-id. EXISTS ska därför kräva
 * p.store_id = t.store_id AND p.order_id = t.ps_order_id.
 */
describe('F7-kusin: panel-sökning är per butik (MemoryRepo)', () => {
  it('samma psOrderId i två butiker; txn-id i butik A matchar inte butik B', async () => {
    const repo = new MemoryRepo()
    repo.seed({
      id: 't-a', storeKey: 'butik_a', storeName: 'A', psOrderId: 9,
      payments: [{ id: 'p-a', method: 'Card', transactionId: 'txn-only-in-a', amountOre: 100, date: '' }],
    })
    repo.seed({ id: 't-b', storeKey: 'butik_b', storeName: 'B', psOrderId: 9, payments: [] })

    const hit = await repo.listTransfers({ q: 'txn-only-in-a' })
    expect(hit.map((t) => t.id)).toEqual(['t-a'])
    expect(hit.some((t) => t.storeKey === 'butik_b')).toBe(false)
  })
})

describe('F7-kusin: EXISTS i PostgresRepo.listTransfers är store-scopad (SQL-shape)', () => {
  it('sökfrågan binder p.store_id = t.store_id', async () => {
    const seen: string[] = []
    const fakePool = {
      query: async (sql: string) => { seen.push(sql); return { rows: [] } },
      connect: async () => { throw new Error('not used') },
    } as unknown as PoolType
    const repo = new PostgresRepo(fakePool)
    await repo.listTransfers({ q: 'txn' })
    const main = seen.find((s) => s.includes('EXISTS (SELECT 1 FROM orderbridge.ps_order_payments p'))
    expect(main).toBeDefined()
    expect(main).toMatch(/p\.store_id\s*=\s*t\.store_id/)
    expect(main).toMatch(/p\.order_id\s*=\s*t\.ps_order_id/)
  })
})

const DB_URL = process.env.OB_TEST_DB_URL
describe.skipIf(!DB_URL)('F7-kusin: EXISTS per butik mot testdatabas', () => {
  it('txn i butik A matchar inte butik B:s transfer med samma ps_order_id', async () => {
    const pool = new Pool({ connectionString: DB_URL })
    try {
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

      // Rensa rester
      await pool.query('DELETE FROM orderbridge.ps_orders WHERE id = $1 AND store_id IN ($2::uuid, $3::uuid)', [9101, sk, cp])
      await pool.query("DELETE FROM orderbridge.transfers WHERE ps_order_id = $1 AND idempotency_key LIKE 'f7cousin:%'", [9101])

      // Samma ps_order_id i båda butikerna; betalningsrad (txn) bara i butik A
      for (const sid of [sk, cp]) {
        await pool.query(
          `INSERT INTO orderbridge.ps_orders (id, store_id, reference, current_state, customer_id, currency,
             total_paid_ore, total_products_ore, date_add, raw)
           VALUES (9101, $1::uuid, 'F7C', 2, 1, 'SEK', 100, 100, now(), '{}'::jsonb)`, [sid])
      }
      await pool.query(
        `INSERT INTO orderbridge.ps_order_payments (id, store_id, order_id, payment_method, transaction_id,
           amount_ore, currency, payment_date, raw)
         VALUES ('f7cousin-pay-a', $1::uuid, 9101, 'Card', 'f7cousin-txn', 100, 'SEK', now(), '{}'::jsonb)`, [sk])
      for (const sid of [sk, cp]) {
        await pool.query(
          `INSERT INTO orderbridge.transfers (store_id, ps_order_id, state, idempotency_key)
           VALUES ($1::uuid, 9101, 'validated', $2)`,
          [sid, `f7cousin:${sid}:9101:v1`])
      }

      const repo = new PostgresRepo(pool)
      const hits = (await repo.listTransfers({ q: 'f7cousin-txn' })).filter((t) => t.psOrderId === 9101)
      // Träff bara i butik A (demo_eu), aldrig butik B
      expect(hits.map((t) => t.storeKey)).toEqual(['demo_eu'])

      await pool.query('DELETE FROM orderbridge.ps_orders WHERE id = $1 AND store_id IN ($2::uuid, $3::uuid)', [9101, sk, cp])
      await pool.query("DELETE FROM orderbridge.transfers WHERE ps_order_id = $1 AND idempotency_key LIKE 'f7cousin:%'", [9101])
    } finally {
      await pool.end()
    }
  })
})
