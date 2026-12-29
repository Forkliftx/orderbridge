import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { runMigrations } from '../src/lib/migrationRunner.js'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import { buildPanelServer } from '../src/panel/server.js'
import type { PayoutView, StoreSettingsView } from '../src/panel/repo.js'

const DB_URL = process.env.OB_TEST_DB_URL
const MIGRATIONS_DIR = `${process.cwd()}/migrations`
const cfg = { password: 'hemligt', sessionSecret: 's' }
const STORE_ID = '11111111-1111-4111-8111-111111111111'
const MISSING_ID = '22222222-2222-4222-8222-222222222222'

async function login(app: ReturnType<typeof buildPanelServer>) {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
  const cookie = r.cookies.find((c: { name: string }) => c.name === 'ob_session')
  return { cookieHeader: `ob_session=${cookie?.value}`, csrf: r.json().csrfToken as string }
}

function seedStore(repo: MemoryRepo) {
  repo.seedStoreSettings({
    id: STORE_ID,
    key: 'shop_se',
    name: 'Shop',
    test_mode: true,
    customer_type_mode: 'b2c_only',
    order_cutoff: null,
    order_window_end: null,
    payout_cutoff: null,
    payout_window_end: null,
    stripe_key_env: null,
    ps_key_env: null,
    stripe_key_pattern: 'OB_STRIPE_KEY_SHOP_SE',
    ps_key_pattern: 'OB_PS_KEY_SHOP_SE',
    stripe_key_status: 'missing',
    ps_key_status: 'missing',
    ps_url: 'https://shop.se',
  } as StoreSettingsView)
  repo.seed({ id: 't1', storeKey: 'shop_se', psOrderId: 9001, state: 'synced' })
  repo.seed({ id: 't2', storeKey: 'shop_se', psOrderId: 9002, state: 'validated' })
  repo.seedPsOrder('shop_se', 9003)
  repo.seedPayout({
    id: 'p1',
    stripe_txn_id: 'txn_p1',
    payout_date: '2026-12-20',
    amount_net: 100,
    amount_fees: 5,
    amount_gross: 105,
    state: 'new',
    blocked_reason: null,
    journal_entry_id: null,
    bank_transaction_id: null,
    document_id: null,
    store_key: 'shop_se',
    store_name: 'Shop',
  } as PayoutView)
}

describe('panel: radera butik — rutter', () => {
  it('ogiltigt UUID ger 400 (inte 500) på både stats och delete', async () => {
    const repo = new MemoryRepo()
    seedStore(repo)
    const app = buildPanelServer(repo, cfg)
    const h = await login(app)

    const stats = await app.inject({
      method: 'GET',
      url: '/api/settings/stores/inte-ett-uuid/delete-stats',
      headers: { cookie: h.cookieHeader },
    })
    expect(stats.statusCode).toBe(400)
    expect(stats.json().reason).toContain('UUID')

    const del = await app.inject({
      method: 'POST',
      url: '/api/settings/stores/inte-ett-uuid/delete',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(del.statusCode).toBe(400)
    expect(del.json().reason).toContain('UUID')
    expect((await repo.listStoreSettings()).find((s) => s.id === STORE_ID)).toBeTruthy()
  })

  it('saknad butik ger 404 på både stats och delete', async () => {
    const app = buildPanelServer(new MemoryRepo(), cfg)
    const h = await login(app)

    const stats = await app.inject({
      method: 'GET',
      url: `/api/settings/stores/${MISSING_ID}/delete-stats`,
      headers: { cookie: h.cookieHeader },
    })
    expect(stats.statusCode).toBe(404)

    const del = await app.inject({
      method: 'POST',
      url: `/api/settings/stores/${MISSING_ID}/delete`,
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(del.statusCode).toBe(404)
  })

  it('happy path: stats 200 med räkneverk och delete 200, butiken försvinner', async () => {
    const repo = new MemoryRepo()
    seedStore(repo)
    const app = buildPanelServer(repo, cfg)
    const h = await login(app)
    const expectedCounts = { transfers: 2, transfersSynced: 1, psOrders: 3, stripePayouts: 1 }

    const stats = await app.inject({
      method: 'GET',
      url: `/api/settings/stores/${STORE_ID}/delete-stats`,
      headers: { cookie: h.cookieHeader },
    })
    expect(stats.statusCode).toBe(200)
    expect(stats.json()).toEqual({ storeName: 'Shop', ...expectedCounts })

    const del = await app.inject({
      method: 'POST',
      url: `/api/settings/stores/${STORE_ID}/delete`,
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(del.statusCode).toBe(200)
    expect(del.json()).toEqual({ deleted: true, storeName: 'Shop', counts: expectedCounts })

    const list = await app.inject({
      method: 'GET', url: '/api/settings/stores', headers: { cookie: h.cookieHeader },
    })
    expect(list.json().find((s: { id: string }) => s.id === STORE_ID)).toBeUndefined()
  })

  it('SPA:n har 2-stegsdialog med varning och rätt API-anrop', () => {
    const html = readFileSync(new URL('../src/panel/public/index.html', import.meta.url), 'utf8')
    expect(html).toContain('Radera butik')
    expect(html).toContain('Ja, radera butiken')
    expect(html).toContain('Avbryt')
    expect(html).toContain('All OB-historik för butiken raderas permanent')
    expect(html).toContain('Fakturor i Accounted och data i PrestaShop påverkas INTE')
    expect(html).toContain('/api/settings/stores/${tr.dataset.id}/delete-stats')
    expect(html).toContain('/api/settings/stores/${tr.dataset.id}/delete')
  })
})

describe.skipIf(!DB_URL)('Postgres: butiksradering cascadar och behåller sync_runs', () => {
  beforeAll(async () => {
    const pool = new Pool({ connectionString: DB_URL, max: 1 })
    try {
      await runMigrations(pool, { migrationsDir: MIGRATIONS_DIR })
    } finally {
      await pool.end()
    }
  })

  it('raderar butik + transfer + ps_order + stripe_payout, men behåller sync_runs (store_id NULL)', async () => {
    const admin = new Pool({ connectionString: DB_URL, max: 2 })
    const key = `store-delete-${randomUUID().slice(0, 8)}`
    const psOrderId = 7_000_000_000 + Math.floor(Math.random() * 1_000_000_000)
    const txnId = `po_${randomUUID()}`
    let storeId: string | null = null
    let syncRunId: string | null = null
    try {
      storeId = String((await admin.query(
        `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
         VALUES ($1, 'Delete Me', 'https://example.invalid', '\\x00'::bytea)
         RETURNING id`, [key])).rows[0].id)
      await admin.query(
        `INSERT INTO orderbridge.ps_orders
           (id, store_id, reference, current_state, customer_id, currency,
            total_paid_ore, total_products_ore, date_add, raw)
         VALUES ($1, $2::uuid, $3, 2, 1, 'SEK', 100, 100, now(), '{}'::jsonb)`,
        [psOrderId, storeId, `DEL-${key}`])
      await admin.query(
        `INSERT INTO orderbridge.transfers (store_id, ps_order_id, state, idempotency_key)
         VALUES ($1::uuid, $2, 'synced', $3)`,
        [storeId, psOrderId, `orderbridge:${key}:${psOrderId}:v1`])
      await admin.query(
        `INSERT INTO orderbridge.stripe_payouts
           (store_id, stripe_txn_id, amount_net, amount_fees, amount_gross, payout_date, raw)
         VALUES ($1::uuid, $2, 100, 5, 105, '2026-12-20', '{}'::jsonb)`,
        [storeId, txnId])
      syncRunId = String((await admin.query(
        `INSERT INTO orderbridge.sync_runs (store_id, trigger, imported_n)
         VALUES ($1::uuid, 'manual', 1)
         RETURNING id`, [storeId])).rows[0].id)

      const client = await admin.connect()
      let result
      try {
        await client.query('SET ROLE orderbridge_app')
        const query = client.query.bind(client)
        const transactionPool = {
          query,
          connect: async () => ({ query, release: () => undefined }),
        } as unknown as Pool
        result = await new PostgresRepo(transactionPool).deleteStore(storeId)
      } finally {
        await client.query('RESET ROLE').catch(() => {})
        client.release()
      }

      expect(result).toEqual({
        ok: true,
        storeName: 'Delete Me',
        counts: { transfers: 1, transfersSynced: 1, psOrders: 1, stripePayouts: 1 },
      })

      const remaining = (await admin.query(
        `SELECT
           (SELECT COUNT(*)::int FROM orderbridge.stores WHERE id = $1::uuid) AS stores,
           (SELECT COUNT(*)::int FROM orderbridge.transfers WHERE store_id = $1::uuid) AS transfers,
           (SELECT COUNT(*)::int FROM orderbridge.ps_orders WHERE store_id = $1::uuid) AS ps_orders,
           (SELECT COUNT(*)::int FROM orderbridge.stripe_payouts WHERE store_id = $1::uuid) AS stripe_payouts`,
        [storeId])).rows[0]
      expect(remaining).toEqual({ stores: 0, transfers: 0, ps_orders: 0, stripe_payouts: 0 })

      const sync = await admin.query(
        'SELECT store_id FROM orderbridge.sync_runs WHERE id = $1::uuid', [syncRunId])
      expect(sync.rowCount).toBe(1)
      expect(sync.rows[0].store_id).toBeNull()

      const event = await admin.query(
        `SELECT actor, action, details FROM orderbridge.event_log WHERE store_id = $1::uuid`,
        [storeId])
      expect(event.rowCount).toBe(1)
      expect(event.rows[0]).toMatchObject({
        actor: 'panel',
        action: 'store_deleted',
        details: {
          storeName: 'Delete Me',
          transfers: 1,
          transfersSynced: 1,
          psOrders: 1,
          stripePayouts: 1,
        },
      })
    } finally {
      if (storeId) {
        await admin.query('DELETE FROM orderbridge.event_log WHERE store_id = $1::uuid', [storeId]).catch(() => {})
        await admin.query('DELETE FROM orderbridge.stripe_payouts WHERE stripe_txn_id = $1', [txnId]).catch(() => {})
        await admin.query('DELETE FROM orderbridge.stores WHERE id = $1::uuid', [storeId]).catch(() => {})
      }
      if (syncRunId) {
        await admin.query('DELETE FROM orderbridge.sync_runs WHERE id = $1::uuid', [syncRunId]).catch(() => {})
      }
      await admin.end()
    }
  })
})
