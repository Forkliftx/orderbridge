import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  InvalidTransferTransitionError,
  TRANSFER_STATES,
  isAllowedTransferTransition,
  transitionTransfer,
  type Queryable,
  type TransferState,
} from '../src/lib/transferState.js'

function makeAtomicDb(initialState: string) {
  let state = initialState
  let queue = Promise.resolve()
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const events: string[] = []

  const query = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params })
    const toIdx = Number(sql.match(/SET state = \$(\d+)/u)?.[1])
    const expectedMatch = sql.match(/AND state = \$(\d+)::text/u)
    const expected = expectedMatch ? params[Number(expectedMatch[1]) - 1] : undefined
    const allowedMatch = sql.match(/AND old\.state IN \(([^)]+)\)/u)
    const allowed = [...(allowedMatch?.[1] ?? '').matchAll(/'([^']+)'/gu)].map((m) => m[1])
    const to = String(params[toIdx - 1])

    const run = queue.then(() => {
      if (!sql.includes('FOR UPDATE') || !sql.includes('t.state = old.state')) {
        throw new Error('transitionTransfer saknar radlås eller optimistisk state-vakt')
      }
      if (expected !== undefined && state !== expected) {
        return { rows: [], rowCount: 0 }
      }
      if (!allowed.includes(state)) {
        return { rows: [{ id: 't1', state, allowed: false, changed: false }], rowCount: 1 }
      }
      const old = state
      state = to
      const changed = old !== to
      if (changed && sql.includes('WHERE old_state IS DISTINCT FROM state')) {
        events.push(`${old}->${to}`)
      }
      return { rows: [{ id: 't1', state, allowed: true, changed }], rowCount: 1 }
    })
    queue = run.then(() => undefined)
    return run
  }

  return { db: { query } as unknown as Queryable, calls, events, state: () => state }
}

describe('V13: transitionTransfer – optimistisk state-kontroll och övergångsvalidering', () => {
  it('övergång från rätt state lyckas och expectedState läggs sist i parametrarna', async () => {
    const fake = makeAtomicDb('validated')
    const r = await transitionTransfer(fake.db, { id: 't1' }, 'classified',
      { actor: 'worker', expectedState: 'validated' })

    expect(r).toEqual({ changed: true, state: 'classified' })
    expect(fake.state()).toBe('classified')
    expect(fake.events).toEqual(['validated->classified'])
    expect(fake.calls[0]!.sql).toContain('FOR UPDATE')
    expect(fake.calls[0]!.sql).toContain('t.state = old.state')
    expect(fake.calls[0]!.sql).toContain('AND state = $5::text')
    expect(fake.calls[0]!.params).toEqual(['t1', 'classified', 'worker', expect.any(String), 'validated'])
  })

  it('övergång när raden är i annat state nekas utan UPDATE eller event', async () => {
    const fake = makeAtomicDb('classified')
    const r = await transitionTransfer(fake.db, { id: 't1' }, 'accounted_created',
      { actor: 'worker', expectedState: 'validated' })

    expect(r).toBeNull()
    expect(fake.state()).toBe('classified')
    expect(fake.events).toEqual([])
  })

  it('historik/event skrivs bara för faktiska övergångar', async () => {
    const fake = makeAtomicDb('classified')
    const noop = await transitionTransfer(fake.db, { id: 't1' }, 'classified',
      { actor: 'worker', expectedState: 'classified' })
    expect(noop).toEqual({ changed: false, state: 'classified' })
    expect(fake.events).toEqual([])
    expect(fake.calls[0]!.sql).toContain('WHERE old_state IS DISTINCT FROM state')

    await expect(transitionTransfer(fake.db, { id: 't1' }, 'synced', { actor: 'worker' }))
      .rejects.toBeInstanceOf(InvalidTransferTransitionError)
    expect(fake.state()).toBe('classified')
    expect(fake.events).toEqual([])

    const changed = await transitionTransfer(fake.db, { id: 't1' }, 'accounted_created',
      { actor: 'worker', expectedState: 'classified' })
    expect(changed).toEqual({ changed: true, state: 'accounted_created' })
    expect(fake.events).toEqual(['classified->accounted_created'])
  })

  it('samtidiga övergångar: en vinner, den andra nekas och bara ett event skrivs', async () => {
    const fake = makeAtomicDb('validated')
    const opts = { actor: 'worker' as const, expectedState: 'validated' as const }
    const results = await Promise.all([
      transitionTransfer(fake.db, { id: 't1' }, 'classified', opts),
      transitionTransfer(fake.db, { id: 't1' }, 'classified', opts),
    ])

    expect(results.filter((r) => r !== null)).toHaveLength(1)
    expect(results.filter((r) => r === null)).toHaveLength(1)
    expect(fake.state()).toBe('classified')
    expect(fake.events).toEqual(['validated->classified'])
  })

  it('expectedState ändrar inte setSql-parametrarnas index (F14 oförändrat)', async () => {
    const fake = makeAtomicDb('classified')
    await transitionTransfer(fake.db, { storeId: 's1', psOrderId: 2569 }, 'accounted_created', {
      actor: 'worker',
      expectedState: 'classified',
      setSql: 'accounted_invoice_id = $4',
      params: ['inv-1'],
    })

    expect(fake.calls[0]!.sql).toContain('accounted_invoice_id = $4')
    expect(fake.calls[0]!.sql).toContain('AND state = $7::text')
    expect(fake.calls[0]!.params).toEqual([
      's1', 2569, 'accounted_created', 'inv-1', 'worker', expect.any(String), 'classified',
    ])
  })

  it('alla befintliga övergångsvägar i state-maskinen är fortsatt tillåtna', () => {
    const allowed: Array<[TransferState, TransferState]> = [
      ['imported', 'validated'],
      ['validated', 'classified'],
      ['validated', 'blocked'],
      ['validated', 'failed'],
      ['classified', 'accounted_created'],
      ['classified', 'blocked'],
      ['classified', 'failed'],
      ['accounted_created', 'synced'],
      ['accounted_created', 'classified'],
      ['accounted_created', 'failed'],
      ['synced', 'classified'],
      ['blocked', 'classified'],
      ['blocked', 'validated'],
      ['failed', 'imported'],
      ['failed', 'validated'],
      ['failed', 'classified'],
      ['failed', 'accounted_created'],
      ['manual', 'validated'],
      ['imported', 'manual'],
      ['validated', 'manual'],
      ['classified', 'manual'],
      ['accounted_created', 'manual'],
      ['synced', 'manual'],
      ['blocked', 'manual'],
      ['failed', 'manual'],
      // clearManual återställer manual till exakt källstate (radlåst och
      // kontrollerat mot RESTORABLE_MANUAL_STATES i repot).
      ['manual', 'imported'],
      ['manual', 'validated'],
      ['manual', 'classified'],
      ['manual', 'accounted_created'],
      ['manual', 'synced'],
      ['manual', 'blocked'],
      ['manual', 'failed'],
    ]
    for (const [from, to] of allowed) {
      expect(isAllowedTransferTransition(from, to), `${from} -> ${to}`).toBe(true)
    }
    for (const state of TRANSFER_STATES) {
      expect(isAllowedTransferTransition(state, state), `${state} -> ${state}`).toBe(true)
    }

    const forbidden: Array<[TransferState, TransferState]> = [
      ['imported', 'accounted_created'],
      ['validated', 'accounted_created'],
      ['classified', 'synced'],
      ['accounted_created', 'validated'],
      ['synced', 'validated'],
      ['synced', 'accounted_created'],
      ['blocked', 'synced'],
      // manual -> classified/synced är tillåtna eftersom clearManual
      // återställer exakt källstate (se allowed-listan ovan).
    ]
    for (const [from, to] of forbidden) {
      expect(isAllowedTransferTransition(from, to), `${from} -> ${to}`).toBe(false)
    }
  })
})

const DB_URL = process.env.OB_TEST_DB_URL
describe.skipIf(!DB_URL)('V13: Postgres – radlåsning och samtidiga övergångar', () => {
  it('en samtidig övergång vinner, den andra nekas och ogiltig övergång skriver inget event', async () => {
    const pool = new Pool({ connectionString: DB_URL, max: 4 })
    const storeKey = `v13-${randomUUID().slice(0, 8)}`
    const psOrderId = 900_000 + Math.floor(Math.random() * 90_000)
    let storeId: string | null = null
    let transferId: string | null = null
    try {
      const store = await pool.query(
        `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
         VALUES ($1, $1, 'https://example.invalid', '\\x00'::bytea) RETURNING id`, [storeKey])
      storeId = String(store.rows[0].id)
      await pool.query(
        `INSERT INTO orderbridge.ps_orders (id, store_id, reference, current_state, customer_id, currency,
           total_paid_ore, total_products_ore, date_add, raw)
         VALUES ($1, $2::uuid, 'V13REF', 2, 1, 'SEK', 100, 100, now(), '{}'::jsonb)`,
        [psOrderId, storeId])
      const tr = await pool.query(
        `INSERT INTO orderbridge.transfers (store_id, ps_order_id, state, idempotency_key)
         VALUES ($1::uuid, $2, 'validated', $3) RETURNING id`,
        [storeId, psOrderId, `orderbridge:${storeKey}:${psOrderId}`])
      transferId = String(tr.rows[0].id)

      const opts = { actor: 'worker' as const, expectedState: 'validated' as const }
      const results = await Promise.all([
        transitionTransfer(pool, { id: transferId }, 'classified', opts),
        transitionTransfer(pool, { id: transferId }, 'classified', opts),
      ])
      expect(results.filter((r) => r?.changed === true)).toHaveLength(1)
      expect(results.filter((r) => r === null)).toHaveLength(1)

      const row = (await pool.query(
        'SELECT state FROM orderbridge.transfers WHERE id = $1::uuid', [transferId])).rows[0]
      expect(row.state).toBe('classified')
      const events = (await pool.query(
        `SELECT details->>'to' AS to_state FROM orderbridge.event_log
          WHERE transfer_id = $1::uuid AND action = 'state_transition'`, [transferId])).rows
      expect(events.map((e) => e.to_state)).toEqual(['classified'])

      await expect(transitionTransfer(pool, { id: transferId }, 'synced', { actor: 'worker' }))
        .rejects.toBeInstanceOf(InvalidTransferTransitionError)
      const after = (await pool.query(
        'SELECT state FROM orderbridge.transfers WHERE id = $1::uuid', [transferId])).rows[0]
      expect(after.state).toBe('classified')
      const afterEvents = (await pool.query(
        `SELECT count(*)::int AS n FROM orderbridge.event_log
          WHERE transfer_id = $1::uuid AND action = 'state_transition'`, [transferId])).rows[0].n
      expect(afterEvents).toBe(1)
    } finally {
      if (transferId) await pool.query('DELETE FROM orderbridge.event_log WHERE transfer_id = $1::uuid', [transferId]).catch(() => {})
      if (storeId) await pool.query('DELETE FROM orderbridge.stores WHERE id = $1::uuid', [storeId]).catch(() => {})
      await pool.end()
    }
  })
})
