import { describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Pool } from 'pg'
import { parsePsDate } from '../src/lib/seTime.js'
import { normalizePs16Order, normalizePs16Payments } from '../src/ps/normalize.js'
import { lastSyncDate } from '../src/pipeline/watermark.js'

const fx = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'))

const rawOrder = (over: Record<string, unknown>) => ({
  ...fx('ps_order_se_25.json').orders[0],
  ...over,
})

const rawPayment = (over: Record<string, unknown>) => ({
  ...fx('ps_payments.json').order_payments[0],
  ...over,
})

const TZS = ['UTC', 'Europe/Stockholm', 'America/New_York', 'Asia/Tokyo', 'Pacific/Auckland']

describe('V12: explicit UTC-tolkning av PS-datum', () => {
  const originalTz = process.env.TZ
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ
    else process.env.TZ = originalTz
  })

  it('"YYYY-MM-DD HH:mm:ss" tolkas som UTC oavsett processens TZ', () => {
    for (const tz of TZS) {
      process.env.TZ = tz
      expect(parsePsDate('2026-11-30 20:25:34').toISOString()).toBe('2026-11-30T20:25:34.000Z')
      expect(parsePsDate('2026-12-09 20:54:41').toISOString()).toBe('2026-12-09T20:54:41.000Z')
    }
  })

  it('normalize och betalningar ger samma instans oavsett processens TZ', () => {
    for (const tz of TZS) {
      process.env.TZ = tz
      const o = normalizePs16Order(rawOrder({
        date_add: '2026-11-30 20:25:34',
        date_upd: '2026-12-09 20:54:41',
      }))
      expect(o.dateAdd.toISOString()).toBe('2026-11-30T20:25:34.000Z')
      expect(o.dateUpd.toISOString()).toBe('2026-12-09T20:54:41.000Z')

      const p = normalizePs16Payments([rawPayment({ date_add: '2026-11-20 17:30:18' })])
      expect(p[0]!.paymentDate.toISOString()).toBe('2026-11-20T17:30:18.000Z')
    }
  })

  it('ogiltiga datum ger Invalid Date som tidigare och kastar inte', () => {
    for (const value of ['0000-00-00 00:00:00', '', 'inte-ett-datum', undefined, null]) {
      expect(Number.isNaN(parsePsDate(value).getTime())).toBe(true)
      expect(Number.isNaN(new Date(String(value)).getTime())).toBe(true)
    }

    const o = normalizePs16Order(rawOrder({ date_add: '0000-00-00 00:00:00', date_upd: undefined }))
    expect(Number.isNaN(o.dateAdd.getTime())).toBe(true)
    expect(Number.isNaN(o.dateUpd.getTime())).toBe(true)

    const p = normalizePs16Payments([rawPayment({ date_add: '0000-00-00 00:00:00' })])
    expect(Number.isNaN(p[0]!.paymentDate.getTime())).toBe(true)
  })

  it('andra datumformat med explicit zon delegeras oförändrat', () => {
    expect(parsePsDate('2026-11-30T20:25:34Z').toISOString()).toBe('2026-11-30T20:25:34.000Z')
    expect(parsePsDate('2026-11-30T20:25:34+01:00').toISOString()).toBe('2026-11-30T19:25:34.000Z')
    expect(parsePsDate('2026-11-30').toISOString()).toBe('2026-11-30T00:00:00.000Z')
  })

  it('friska ordrar och betalningar får oförändrade datum', () => {
    const o = normalizePs16Order(fx('ps_order_se_25.json').orders[0])
    expect(o.psOrderId).toBe(9001)
    expect(o.totalPaidInclOre).toBe(24450)
    expect(o.dateAdd.toISOString()).toBe('2026-11-19T20:33:24.000Z')
    expect(o.dateUpd.toISOString()).toBe('2026-11-19T20:33:24.000Z')

    const p = normalizePs16Payments(fx('ps_payments.json').order_payments)
    expect(p[0]!.paymentDate.toISOString()).toBe('2026-11-19T20:33:24.000Z')
  })
})

const DB_URL = process.env.OB_TEST_DB_URL
describe.skipIf(!DB_URL)('V12: normalize och watermark ger samma instans', () => {
  it('lastSyncDate tolkar naiva PS-strängar identiskt med normalize', async () => {
    const pool = new Pool({ connectionString: DB_URL })
    let storeId: string | null = null
    try {
      const key = `v12-tz-parse-test-${randomUUID()}`
      const baseId = 100_000_000 + Math.floor(Math.random() * 900_000_000)
      await pool.query(
        `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
         VALUES ($1, $1, 'https://example.invalid', '\\x00'::bytea)`, [key])
      storeId = String((await pool.query('SELECT id FROM orderbridge.stores WHERE key = $1', [key])).rows[0].id)
      await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid', [storeId])

      const insertOrder = async (id: number, normalized: ReturnType<typeof normalizePs16Order>, raw: Record<string, unknown>) => {
        await pool.query(
          `INSERT INTO orderbridge.ps_orders (id, store_id, reference, current_state, customer_id, currency,
             total_paid_ore, total_products_ore, date_add, raw)
           VALUES ($1, $2::uuid, 'V12REF', 2, 1, 'SEK', 100, 100, $3, $4::jsonb)`,
          [id, storeId, normalized.dateAdd.toISOString(), JSON.stringify(raw)])
      }

      // date_upd i raw ska ge samma instans som normalizePs16Order().dateUpd.
      const updRaw = rawOrder({ id: String(baseId), date_add: '2026-11-30 20:25:34', date_upd: '2026-12-09 20:54:41' })
      const updNormalized = normalizePs16Order(updRaw)
      await insertOrder(baseId, updNormalized, updRaw)
      const wmUpd = await lastSyncDate(pool, storeId)
      expect(wmUpd?.toISOString()).toBe(updNormalized.dateUpd.toISOString())
      expect(wmUpd?.toISOString()).toBe('2026-12-09T20:54:41.000Z')
      await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid', [storeId])

      // Ogiltig date_upd faller tillbaka på date_add — samma instans som dateAdd.
      const invalidRaw = rawOrder({ id: String(baseId + 1), date_add: '2026-11-30 20:25:34', date_upd: '0000-00-00 00:00:00' })
      const invalidNormalized = normalizePs16Order(invalidRaw)
      await insertOrder(baseId + 1, invalidNormalized, invalidRaw)
      const wmInvalid = await lastSyncDate(pool, storeId)
      expect(wmInvalid?.toISOString()).toBe(invalidNormalized.dateAdd.toISOString())
      expect(wmInvalid?.toISOString()).toBe('2026-11-30T20:25:34.000Z')
      await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid', [storeId])

      // Saknad date_upd faller också tillbaka på date_add.
      const noUpdRaw = rawOrder({ id: String(baseId + 2), date_add: '2026-11-19 20:33:24', date_upd: undefined })
      const noUpdNormalized = normalizePs16Order(noUpdRaw)
      await insertOrder(baseId + 2, noUpdNormalized, noUpdRaw)
      const wmNoUpd = await lastSyncDate(pool, storeId)
      expect(wmNoUpd?.toISOString()).toBe(noUpdNormalized.dateAdd.toISOString())
      expect(wmNoUpd?.toISOString()).toBe('2026-11-19T20:33:24.000Z')
    } finally {
      if (storeId) {
        await pool.query('DELETE FROM orderbridge.stores WHERE id = $1::uuid', [storeId]).catch(() => {})
      }
      await pool.end()
    }
  })
})
