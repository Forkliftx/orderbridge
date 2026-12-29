import { describe, it, expect } from 'vitest'
import { Pool } from 'pg'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'

/**
 * Verifierar att state_transition-eventet speglar den verkliga
 * raduppdateringen, och att retry() återställer failed till föregående state
 * från transfers.failed_from_state (satt i samma UPDATE), aldrig från event_log.
 */

describe('F2/F13: MemoryRepo — state_transition loggas bara vid faktisk övergång', () => {
  it('retry använder failedFromState (inte event_log-brus)', async () => {
    const repo = new MemoryRepo()
    repo.seed({ id: 't1', psOrderId: 1, state: 'failed', priorState: 'imported' })
    // Felaktig state_transition till 'blocked' i loggen; retry ska ignorera den
    await repo.logEvent('t1', 'worker', 'state_transition', { to: 'blocked' })
    const t = repo.transfers.get('t1')!
    t.failedFromState = 'classified'
    const r = await repo.retry('t1', 'panel')
    expect(r).toEqual({ ok: true, newState: 'classified' })
    expect(t.state).toBe('classified')
    expect(t.failedFromState).toBeNull() // lämnade failed → rensad
  })

  it('unblock loggar state_transition till det faktiska målet', async () => {
    const repo = new MemoryRepo()
    repo.seed({ id: 't1', psOrderId: 1, state: 'blocked' })
    await repo.unblock('t1', 'panel')
    const ev = repo.transfers.get('t1')!.events.filter((e) => e.action === 'state_transition')
    expect(ev).toHaveLength(1)
    expect(ev[0]!.details.to).toBe('validated')
  })

  it('selectPayments / prepareRetransfer / markInvoiceCreated loggar var sin faktisk övergång', async () => {
    const repo = new MemoryRepo()
    repo.seed({
      id: 't1', psOrderId: 1, state: 'blocked', totalPaidInclOre: 100,
      payments: [{ id: 'p1', method: 'Card', transactionId: 'ch', amountOre: 100, date: '' }],
    })
    await repo.selectPayments('t1', ['p1'], 'panel')
    await repo.markInvoiceCreated('t1', 'inv-1')
    await repo.prepareRetransfer('t1', 'panel')
    const tos = repo.transfers.get('t1')!.events
      .filter((e) => e.action === 'state_transition').map((e) => e.details.to)
    expect(tos).toEqual(['validated', 'accounted_created', 'classified'])
  })

  it('ingen state_transition när state inte ändras', async () => {
    const repo = new MemoryRepo()
    repo.seed({ id: 't1', psOrderId: 1, state: 'classified' })
    await repo.prepareRetransfer('t1', 'panel') // classified → classified
    const ev = repo.transfers.get('t1')!.events.filter((e) => e.action === 'state_transition')
    expect(ev).toHaveLength(0)
  })
})

const DB_URL = process.env.OB_TEST_DB_URL
describe.skipIf(!DB_URL)('F2/F13: Postgres — sanningsenliga events + retry ur failed_from_state', () => {
  it('transitionTransfer loggar faktiskt state; retry ignorerar event_log-brus', async () => {
    const pool = new Pool({ connectionString: DB_URL })
    try {
      // egen butik + order + transfer
      const key = 'f2f13-test'
      await pool.query(
        `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
         VALUES ($1, $1, 'https://example.invalid', '\\x00'::bytea) ON CONFLICT (key) DO NOTHING`, [key])
      const storeId = String((await pool.query('SELECT id FROM orderbridge.stores WHERE key = $1', [key])).rows[0].id)
      await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid', [storeId])
      await pool.query(
        `INSERT INTO orderbridge.ps_orders (id, store_id, reference, current_state, customer_id, currency,
           total_paid_ore, total_products_ore, date_add, raw)
         VALUES (777, $1::uuid, 'F2REF', 2, 1, 'SEK', 100, 100, now(), '{}'::jsonb)`, [storeId])
      const tr = await pool.query(
        `INSERT INTO orderbridge.transfers (store_id, ps_order_id, state, idempotency_key)
         VALUES ($1::uuid, 777, 'classified', $2)
         RETURNING id`, [storeId, `orderbridge:${key}:777:v1`])
      const id = String(tr.rows[0].id)

      const { transitionTransfer } = await import('../src/lib/transferState.js')
      // classified → classified = ingen övergång (inga nya events)
      const noop = await transitionTransfer(pool, { id }, 'classified', { actor: 'worker' })
      expect(noop).toEqual({ changed: false, state: 'classified' })
      // classified → failed: failed_from_state = classified, event to='failed'
      const f = await transitionTransfer(pool, { id }, 'failed', { actor: 'worker' })
      expect(f).toEqual({ changed: true, state: 'failed' })
      const row = (await pool.query(
        'SELECT state, failed_from_state FROM orderbridge.transfers WHERE id = $1::uuid', [id])).rows[0]
      expect(row.state).toBe('failed')
      expect(row.failed_from_state).toBe('classified')

      // Felaktig state_transition till 'blocked' i event_log; retry ska använda failed_from_state
      await pool.query(
        `INSERT INTO orderbridge.event_log (transfer_id, actor, action, details)
         VALUES ($1::uuid, 'worker', 'state_transition', '{"to":"blocked"}'::jsonb)`, [id])

      const repo = new PostgresRepo(pool)
      const r = await repo.retry(id, 'panel')
      expect(r).toEqual({ ok: true, newState: 'classified' })
      const after = (await pool.query(
        'SELECT state, failed_from_state FROM orderbridge.transfers WHERE id = $1::uuid', [id])).rows[0]
      expect(after.state).toBe('classified')
      expect(after.failed_from_state).toBeNull()

      const events = (await pool.query(
        `SELECT action, details->>'to' AS to_state FROM orderbridge.event_log
         WHERE transfer_id = $1::uuid ORDER BY created_at`, [id])).rows
      const transitions = events.filter((e) => e.action === 'state_transition').map((e) => e.to_state)
      expect(transitions).toEqual(['failed', 'blocked', 'classified'])

      await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid', [storeId])
    } finally {
      await pool.end()
    }
  })

  it('Postgres: unblock loggar state_transition till faktiskt mål (classified med snapshot)', async () => {
    const pool = new Pool({ connectionString: DB_URL })
    try {
      const key = 'f2f13-test'
      const storeId = String((await pool.query('SELECT id FROM orderbridge.stores WHERE key = $1', [key])).rows[0].id)
      await pool.query(
        `INSERT INTO orderbridge.ps_orders (id, store_id, reference, current_state, customer_id, currency,
           total_paid_ore, total_products_ore, date_add, raw)
         VALUES (778, $1::uuid, 'R', 2, 1, 'SEK', 100, 100, now(), '{}'::jsonb)
         ON CONFLICT (store_id, id) DO NOTHING`, [storeId])
      const tr = await pool.query(
        `INSERT INTO orderbridge.transfers (store_id, ps_order_id, state, blocked_reason, vat_snapshot, idempotency_key)
         VALUES ($1::uuid, 778, 'blocked', 'payment_mismatch', '{}'::jsonb, $2)
         ON CONFLICT (store_id, ps_order_id) DO UPDATE SET state = 'blocked', blocked_reason = 'payment_mismatch'
         RETURNING id`, [storeId, `orderbridge:${key}:778:v1`])
      const id = String(tr.rows[0].id)
      await pool.query('DELETE FROM orderbridge.event_log WHERE transfer_id = $1::uuid', [id])

      const repo = new PostgresRepo(pool)
      const r = await repo.unblock(id, 'panel')
      expect(r.ok).toBe(true)
      const row = (await pool.query('SELECT state FROM orderbridge.transfers WHERE id = $1::uuid', [id])).rows[0]
      expect(row.state).toBe('classified')
      const ev = (await pool.query(
        `SELECT details->>'to' AS to_state FROM orderbridge.event_log
         WHERE transfer_id = $1::uuid AND action = 'state_transition'`, [id])).rows
      expect(ev.map((e) => e.to_state)).toEqual(['classified'])

      await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid AND id = 778', [storeId])
    } finally {
      await pool.end()
    }
  })
})
