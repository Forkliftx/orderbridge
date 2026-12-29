import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { Pool } from 'pg'
import { normalizePs16Order } from '../src/ps/normalize.js'
import { Ps16Client } from '../src/ps/Ps16Client.js'
import { lastSyncDate } from '../src/pipeline/watermark.js'

const fx = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'))

/**
 * Verifierar att sync-fönstret inte missar backdaterade eller sent betalda
 * ordrar. Vattenmärket följer PS date_upd (raw->>'date_upd') i stället för
 * MAX(date_add), medan fönstergränserna fortsatt gäller date_add (from/to).
 */

const rawOrder = (over: Record<string, unknown>) => ({
  ...fx('ps_order_se_25.json').orders[0],
  ...over,
})

describe('F3: normalize mappar date_upd', () => {
  it('date_upd läses från raw (skild från date_add)', () => {
    const o = normalizePs16Order(rawOrder({ date_add: '2026-11-30 20:25:34', date_upd: '2026-12-09 20:54:41' }))
    expect(o.dateAdd.toISOString()).toBe('2026-11-30T20:25:34.000Z')
    expect(o.dateUpd.toISOString()).toBe('2026-12-09T20:54:41.000Z')
  })

  it('saknad date_upd faller tillbaka på date_add', () => {
    const o = normalizePs16Order(rawOrder({ date_add: '2026-11-30 20:25:34', date_upd: undefined }))
    expect(o.dateUpd.toISOString()).toBe(o.dateAdd.toISOString())
  })
})

describe('F3: Ps16Client-filter — since på date_upd, from/to på date_add', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  const stub = (orders: Record<string, unknown>[]) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ orders }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })))
  }
  const client = new Ps16Client({ url: 'http://ps.invalid', apiKey: '***', currencyIso: 'SEK' })
  const paid = [2, 3]

  it('sent betald order med gammalt date_add fångas av date_upd >= since', async () => {
    stub([
      // Efterregistrerad/backdaterad order: gammalt date_add, nytt date_upd
      rawOrder({ id: '2561', date_add: '2026-11-30 20:25:34', date_upd: '2026-12-09 20:54:41' }),
      // Redan importerad, orörd
      rawOrder({ id: '2560', date_add: '2026-11-30 19:20:40', date_upd: '2026-11-30 19:20:41' }),
    ])
    const since = new Date('2026-12-04T00:00:00.000Z')
    const rows = await client.fetchOrders({ paidStateIds: paid, since })
    expect(rows.map((o) => o.psOrderId)).toEqual([2561])
  })

  it('date_upd-fönstret lurar inte in ordrar utanför aktivt date_add-fönster', async () => {
    stub([
      // Utanför fönstret (date_add före cutoff) men date_upd sent → får ALDRIG hämtas
      rawOrder({ id: '2553', date_add: '2026-11-20 21:54:27', date_upd: '2026-12-09 20:50:17' }),
      // Utanför fönstret (date_add efter window_end) men date_upd sent → får ALDRIG hämtas
      rawOrder({ id: '9999', date_add: '2027-01-02 10:00:00', date_upd: '2027-01-02 10:00:01' }),
      // Inom fönstret och date_upd >= since → hämtas
      rawOrder({ id: '2566', date_add: '2026-12-12 21:12:44', date_upd: '2026-12-12 21:12:44' }),
    ])
    const rows = await client.fetchOrders({
      paidStateIds: paid,
      since: new Date('2026-12-04T00:00:00.000Z'),
      from: new Date('2026-12-09T00:00:00.000Z'),
      to: new Date('2026-12-31T22:59:59.999Z'),
    })
    expect(rows.map((o) => o.psOrderId)).toEqual([2566])
  })

  it('utan since (ny butik) + from-golv: bara fönstrets ordrar', async () => {
    stub([
      rawOrder({ id: '2553', date_add: '2026-11-20 21:54:27', date_upd: '2026-12-09 20:50:17' }),
      rawOrder({ id: '2566', date_add: '2026-12-12 21:12:44', date_upd: '2026-12-12 21:12:44' }),
    ])
    const rows = await client.fetchOrders({
      paidStateIds: paid,
      from: new Date('2026-12-09T00:00:00.000Z'),
      to: new Date('2026-12-31T22:59:59.999Z'),
    })
    expect(rows.map((o) => o.psOrderId)).toEqual([2566])
  })
})

const DB_URL = process.env.OB_TEST_DB_URL
describe.skipIf(!DB_URL)('F3: vattenmärke lastSyncDate mot testdatabas', () => {
  const insertOrder = async (pool: Pool, storeId: string, id: number, dateAdd: string, dateUpd: string | null) => {
    const raw: Record<string, unknown> = { id: String(id), date_add: dateAdd }
    if (dateUpd !== null) raw.date_upd = dateUpd
    await pool.query(
      `INSERT INTO orderbridge.ps_orders (id, store_id, reference, current_state, customer_id, currency,
         total_paid_ore, total_products_ore, date_add, raw)
       VALUES ($1, $2::uuid, 'F3REF', 2, 1, 'SEK', 100, 100, $3, $4::jsonb)
       ON CONFLICT (store_id, id) DO UPDATE SET date_add = EXCLUDED.date_add, raw = EXCLUDED.raw`,
      [id, storeId, dateAdd, JSON.stringify(raw)])
  }

  it('MAX(date_upd) vinner över max(date_add); fallback till date_add vid saknad/ogiltig date_upd', async () => {
    const pool = new Pool({ connectionString: DB_URL })
    try {
      const key = 'f3-watermark-test'
      await pool.query(
        `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
         VALUES ($1, $1, 'https://example.invalid', '\\x00'::bytea) ON CONFLICT (key) DO NOTHING`, [key])
      const storeId = String((await pool.query('SELECT id FROM orderbridge.stores WHERE key = $1', [key])).rows[0].id)
      await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid', [storeId])

      // Tom butik → NULL (full import)
      expect(await lastSyncDate(pool, storeId)).toBeNull()

      // Gammal date_add men sent date_upd = sent betald order
      await insertOrder(pool, storeId, 1001, '2026-11-30T20:25:34.000Z', '2026-12-09 20:54:41')
      await insertOrder(pool, storeId, 1002, '2026-12-08T21:12:44.000Z', '2026-12-08 21:12:44')
      // Ogiltig date_upd → fallback date_add, får inte förgifta vattenmärket
      await insertOrder(pool, storeId, 1003, '2026-12-10T10:00:00.000Z', '0000-00-00 00:00:00')
      await insertOrder(pool, storeId, 1004, '2026-12-11T10:00:00.000Z', null)

      const wm = await lastSyncDate(pool, storeId)
      expect(wm?.toISOString()).toBe('2026-12-11T10:00:00.000Z')
      // Rad 1001 blir kvar som kandidat via date_upd. Med bara 1001 och 1002
      // sätts vattenmärket av date_upd-raden, inte av högsta date_add.
      await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid AND id IN (1003, 1004)', [storeId])
      const wm2 = await lastSyncDate(pool, storeId)
      expect(wm2?.toISOString()).toBe('2026-12-09T20:54:41.000Z')

      await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid', [storeId])
    } finally {
      await pool.end()
    }
  })
})
