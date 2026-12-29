/**
 * Verifierar att resolveDiscrepancy använder avvikelsens UUID i stället för
 * arrayindex, och att avvikelsen måste tillhöra transfern.
 */
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import { buildPanelServer } from '../src/panel/server.js'

const DB_URL = process.env.OB_TEST_DB_URL
const cfg = { password: 'hemligt', sessionSecret: 's' }
const indexHtml = fs.readFileSync(new URL('../src/panel/public/index.html', import.meta.url), 'utf8')

const DISC_1 = '11111111-1111-4111-8111-111111111111'
const DISC_2 = '22222222-2222-4222-8222-222222222222'
const DISC_OTHER = '33333333-3333-4333-8333-333333333333'

async function login(app: ReturnType<typeof buildPanelServer>) {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
  const cookie = r.cookies.find((c: { name: string }) => c.name === 'ob_session')
  return { cookieHeader: `ob_session=${cookie?.value}`, csrf: r.json().csrfToken as string }
}

function seedMemoryTransfer(repo: MemoryRepo, id: string, psOrderId: number, discrepancyId: string) {
  return repo.seed({
    id, psOrderId, state: 'blocked',
    discrepancies: [
      { id: discrepancyId, type: 'payment_mismatch', severity: 'red', details: {}, resolvedAt: null },
    ],
  })
}

describe('V9: resolveDiscrepancy med UUID (MemoryRepo + API)', () => {
  it('(1) kvittering med UUID löser rätt avvikelse', async () => {
    const repo = new MemoryRepo()
    repo.seed({
      id: 't1', psOrderId: 9001, state: 'blocked',
      discrepancies: [
        { id: DISC_1, type: 'payment_mismatch', severity: 'red', details: {}, resolvedAt: null },
        { id: DISC_2, type: 'missing_txn_id', severity: 'yellow', details: {}, resolvedAt: null },
      ],
    })
    const app = buildPanelServer(repo, cfg)
    const h = await login(app)

    const detail = await app.inject({ method: 'GET', url: '/api/transfers/t1', headers: { cookie: h.cookieHeader } })
    expect(detail.statusCode).toBe(200)
    expect(detail.json().discrepancies.map((d: { id: string }) => d.id)).toEqual([DISC_1, DISC_2])

    const r = await app.inject({
      method: 'POST', url: `/api/transfers/t1/discrepancies/${DISC_2}/resolve`,
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(r.statusCode).toBe(200)
    const t = await repo.getTransfer('t1')
    expect(t?.discrepancies.find((d) => d.id === DISC_2)?.resolvedAt).not.toBeNull()
    expect(t?.discrepancies.find((d) => d.id === DISC_1)?.resolvedAt).toBeNull()
    expect(t?.events.at(-1)?.action).toBe('discrepancy_resolved')
    expect(t?.events.at(-1)?.details.discrepancyId).toBe(DISC_2)
  })

  it('(2) UUID som tillhör annan transfer nekas (404) och ändrar inget', async () => {
    const repo = new MemoryRepo()
    seedMemoryTransfer(repo, 't1', 9001, DISC_1)
    seedMemoryTransfer(repo, 't2', 9002, DISC_OTHER)
    const app = buildPanelServer(repo, cfg)
    const h = await login(app)

    const r = await app.inject({
      method: 'POST', url: `/api/transfers/t1/discrepancies/${DISC_OTHER}/resolve`,
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(r.statusCode).toBe(404)
    expect((await repo.getTransfer('t1'))?.discrepancies[0]?.resolvedAt).toBeNull()
    expect((await repo.getTransfer('t2'))?.discrepancies[0]?.resolvedAt).toBeNull()
    expect((await repo.getTransfer('t1'))?.events.some((e) => e.action === 'discrepancy_resolved')).toBe(false)
  })

  it('(3) okänt UUID nekas (404) och ändrar inget', async () => {
    const repo = new MemoryRepo()
    seedMemoryTransfer(repo, 't1', 9001, DISC_1)
    const app = buildPanelServer(repo, cfg)
    const h = await login(app)

    const r = await app.inject({
      method: 'POST', url: `/api/transfers/t1/discrepancies/${randomUUID()}/resolve`,
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(r.statusCode).toBe(404)
    expect((await repo.getTransfer('t1'))?.discrepancies[0]?.resolvedAt).toBeNull()
    expect((await repo.getTransfer('t1'))?.events.some((e) => e.action === 'discrepancy_resolved')).toBe(false)
  })
})

describe('V9: PostgresRepo SQL-kontrakt utan testdatabas', () => {
  it('kvitterar med id + transfer_id (ingen ORDER BY/index) och loggar discrepancyId', async () => {
    const transferId = randomUUID()
    const discrepancyId = randomUUID()
    const calls: Array<{ sql: string; params: unknown[] }> = []
    const fakePool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params })
        if (sql.includes('UPDATE orderbridge.order_discrepancies')) {
          return { rows: [{ id: discrepancyId, type: 'payment_mismatch', severity: 'red' }], rowCount: 1 }
        }
        return { rows: [], rowCount: 1 }
      },
    } as unknown as Pool
    const repo = new PostgresRepo(fakePool)

    expect(await repo.resolveDiscrepancy(transferId, discrepancyId, 'panel')).toBe(true)
    const update = calls.find((c) => c.sql.includes('UPDATE orderbridge.order_discrepancies'))
    expect(update?.sql).toMatch(/id\s*=\s*\$1::uuid/)
    expect(update?.sql).toMatch(/transfer_id\s*=\s*\$3::uuid/)
    expect(update?.sql).toContain('RETURNING id, type, severity')
    expect(update?.params).toEqual([discrepancyId, 'panel', transferId])
    expect(calls.some((c) => c.sql.includes('ORDER BY'))).toBe(false)
    const event = calls.find((c) => c.sql.includes('INSERT INTO orderbridge.event_log'))
    expect(event?.params[3]).toBe(JSON.stringify({ discrepancyId, type: 'payment_mismatch', severity: 'red' }))
  })

  it('returnerar false utan UPDATE/event för okänt UUID och gammalt index', async () => {
    const calls: string[] = []
    const fakePool = {
      query: async (sql: string) => { calls.push(sql); return { rows: [], rowCount: 0 } },
    } as unknown as Pool
    const repo = new PostgresRepo(fakePool)

    expect(await repo.resolveDiscrepancy(randomUUID(), randomUUID(), 'panel')).toBe(false)
    expect(calls.filter((sql) => sql.includes('event_log'))).toEqual([])
    calls.length = 0
    expect(await repo.resolveDiscrepancy(randomUUID(), '0', 'panel')).toBe(false)
    expect(calls).toEqual([])
  })
})

describe.skipIf(!DB_URL)('V9: PostgresRepo mot testdatabas', () => {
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

  async function seedTransfer(client: PoolClient, discrepancies: Array<{
    id?: string
    type: string
    severity: 'red' | 'yellow'
    createdAt?: string
  }>) {
    const key = `v9-${randomUUID().slice(0, 12)}`
    const psOrderId = 9_000_000_000 + Math.floor(Math.random() * 1_000_000_000)
    const store = await client.query(
      `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
       VALUES ($1, 'V9 Test', 'https://example.invalid', '\\x00'::bytea)
       RETURNING id`, [key])
    const storeId = String(store.rows[0].id)
    await client.query(
      `INSERT INTO orderbridge.ps_orders
         (id, store_id, reference, current_state, customer_id, currency,
          total_paid_ore, total_products_ore, date_add, raw)
       VALUES ($1, $2::uuid, $3, 2, 1, 'SEK', 100, 100, now(), '{}'::jsonb)`,
      [psOrderId, storeId, `V9-${key}`])
    const transfer = await client.query(
      `INSERT INTO orderbridge.transfers (store_id, ps_order_id, state, idempotency_key)
       VALUES ($1::uuid, $2, 'blocked', $3)
       RETURNING id`, [storeId, psOrderId, `v9:${key}`])
    const transferId = String(transfer.rows[0].id)
    for (const d of discrepancies) {
      await client.query(
        `INSERT INTO orderbridge.order_discrepancies
           (id, transfer_id, type, severity, details, created_at)
         VALUES ($1::uuid, $2::uuid, $3, $4, '{}'::jsonb, $5::timestamptz)`,
        [d.id ?? randomUUID(), transferId, d.type, d.severity, d.createdAt ?? new Date().toISOString()])
    }
    return { transferId }
  }

  it('(1)+(4) kvitterar rätt UUID och är stabil vid identiska created_at', async () => {
    await withRollback(async (client, pool) => {
      const sameCreatedAt = '2026-12-20T12:00:00.000Z'
      const ids = [randomUUID(), randomUUID(), randomUUID()]
      const { transferId } = await seedTransfer(client, [
        { id: ids[0], type: 'payment_mismatch', severity: 'red', createdAt: sameCreatedAt },
        { id: ids[1], type: 'missing_payment', severity: 'red', createdAt: sameCreatedAt },
        { id: ids[2], type: 'vat_unclear', severity: 'yellow', createdAt: sameCreatedAt },
      ])
      const repo = new PostgresRepo(pool)

      const first = await repo.getTransfer(transferId)
      const second = await repo.getTransfer(transferId)
      expect(first?.discrepancies).toHaveLength(3)
      expect(first!.discrepancies.map((d) => d.id)).toEqual(second!.discrepancies.map((d) => d.id))

      const target = first!.discrepancies[1]!
      expect(await repo.resolveDiscrepancy(transferId, target.id, 'panel')).toBe(true)

      const rows = (await client.query<{ id: string; resolved_at: Date | string | null; resolved_by: string | null }>(
        `SELECT id, resolved_at, resolved_by FROM orderbridge.order_discrepancies
         WHERE transfer_id = $1::uuid`, [transferId])).rows
      const byId = new Map(rows.map((row) => [String(row.id), row]))
      for (const d of first!.discrepancies) {
        if (d.id === target.id) {
          expect(byId.get(d.id)?.resolved_at).not.toBeNull()
          expect(byId.get(d.id)?.resolved_by).toBe('panel')
        } else {
          expect(byId.get(d.id)?.resolved_at).toBeNull()
        }
      }
      const events = (await client.query<{ details: { discrepancyId?: string } }>(
        `SELECT details FROM orderbridge.event_log
         WHERE transfer_id = $1::uuid AND action = 'discrepancy_resolved'`, [transferId])).rows
      expect(events).toHaveLength(1)
      expect(events[0]!.details.discrepancyId).toBe(target.id)
    })
  })

  it('(2) UUID som tillhör annan transfer nekas och lämnar båda orörda', async () => {
    await withRollback(async (client, pool) => {
      const ownId = randomUUID()
      const otherId = randomUUID()
      const { transferId: t1 } = await seedTransfer(client, [
        { id: ownId, type: 'payment_mismatch', severity: 'red' },
      ])
      const { transferId: t2 } = await seedTransfer(client, [
        { id: otherId, type: 'missing_payment', severity: 'red' },
      ])
      const repo = new PostgresRepo(pool)

      expect(await repo.resolveDiscrepancy(t1, otherId, 'panel')).toBe(false)

      const rows = (await client.query<{ id: string; transfer_id: string; resolved_at: Date | string | null }>(
        `SELECT id, transfer_id, resolved_at FROM orderbridge.order_discrepancies
         WHERE id = ANY($1::uuid[])`, [[ownId, otherId]])).rows
      const byId = new Map(rows.map((row) => [String(row.id), row]))
      expect(byId.get(ownId)?.resolved_at).toBeNull()
      expect(byId.get(otherId)?.resolved_at).toBeNull()
      expect(byId.get(otherId)?.transfer_id).toBe(t2)
      expect(byId.get(ownId)?.transfer_id).toBe(t1)

      const events = await client.query(
        `SELECT id FROM orderbridge.event_log
         WHERE transfer_id = ANY($1::uuid[]) AND action = 'discrepancy_resolved'`, [[t1, t2]])
      expect(events.rowCount).toBe(0)
    })
  })

  it('(3) okänt UUID nekas och ändrar inget', async () => {
    await withRollback(async (client, pool) => {
      const ownId = randomUUID()
      const { transferId } = await seedTransfer(client, [
        { id: ownId, type: 'payment_mismatch', severity: 'red' },
      ])
      const repo = new PostgresRepo(pool)

      expect(await repo.resolveDiscrepancy(transferId, randomUUID(), 'panel')).toBe(false)

      const row = (await client.query<{ resolved_at: Date | string | null }>(
        `SELECT resolved_at FROM orderbridge.order_discrepancies WHERE id = $1::uuid`, [ownId])).rows[0]
      expect(row?.resolved_at).toBeNull()
      const events = await client.query(
        `SELECT id FROM orderbridge.event_log WHERE transfer_id = $1::uuid AND action = 'discrepancy_resolved'`,
        [transferId])
      expect(events.rowCount).toBe(0)
    })
  })
})

describe('V9: frontend skickar avvikelsens UUID', () => {
  it('Resolve-knappen bär d.id och anropet skickar dataset.id', () => {
    expect(indexHtml).toMatch(/<button data-id="\$\{escapeAttr\(d\.id\)\}">\$\{escapeHtml\(t\('state\.resolve'\)\)\}<\/button>/)
    expect(indexHtml).toContain('/discrepancies/${encodeURIComponent(b.dataset.id)}/resolve')
    expect(indexHtml).not.toContain('b.dataset.i}')
    expect(indexHtml).not.toContain('data-i=')
  })
})
