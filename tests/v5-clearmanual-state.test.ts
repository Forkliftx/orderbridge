/**
 * Verifierar att clearManual aldrig återaktiverar en order till 'validated'
 * när den tidigare var blocked/accounted_created/synced/failed.
 * manual_from_state sparas vid markManual och återställs exakt vid clearManual.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import { runMigrations } from '../src/lib/migrationRunner.js'
import type { TransferView } from '../src/panel/repo.js'

type State = TransferView['state']

interface Scenario {
  name: string
  state: State
  blockedReason?: string | null
  accountedInvoiceId?: string | null
  failedFromState?: State | null
  expectedState: State
}

const EXPORTABLE_STATES = new Set<State>(['imported', 'validated', 'classified'])
const EXISTING_INVOICE = '00000000-0000-4000-8000-000000000001'
const BOOKED_INVOICE = '00000000-0000-4000-8000-000000000002'

const scenarios: Scenario[] = [
  { name: 'validated (säkert state)', state: 'validated', expectedState: 'validated' },
  { name: 'classified (säkert state)', state: 'classified', expectedState: 'classified' },
  { name: 'blocked (bevarar blocked_reason)', state: 'blocked', blockedReason: 'vat_unclear', expectedState: 'blocked' },
  { name: 'accounted_created', state: 'accounted_created', accountedInvoiceId: EXISTING_INVOICE, expectedState: 'accounted_created' },
  { name: 'synced (aldrig exportbar)', state: 'synced', accountedInvoiceId: BOOKED_INVOICE, expectedState: 'synced' },
  { name: 'failed (bevarar failed_from_state)', state: 'failed', blockedReason: 'timeout', failedFromState: 'classified', expectedState: 'failed' },
]

function seedMemoryScenario(repo: MemoryRepo, scenario: Scenario): void {
  repo.seed({
    id: 't1',
    psOrderId: 9,
    state: scenario.state,
    blockedReason: scenario.blockedReason ?? null,
    accountedInvoiceId: scenario.accountedInvoiceId ?? null,
    failedFromState: scenario.failedFromState ?? null,
  })
}

describe('V5: clearManual — MemoryRepo', () => {
  it.each(scenarios)('$name: återställer exakt källstate', async (scenario) => {
    const repo = new MemoryRepo()
    seedMemoryScenario(repo, scenario)

    expect(await repo.markManual('t1', 'manuell bokning', 'panel')).toEqual({ ok: true, state: 'manual' })
    const marked = await repo.getTransfer('t1')
    expect(marked?.state).toBe('manual')
    expect(marked?.manual).toBe(true)
    expect(marked?.manualNote).toBe('manuell bokning')
    expect(marked?.blockedReason).toBe(scenario.blockedReason ?? null)
    expect(marked?.accountedInvoiceId).toBe(scenario.accountedInvoiceId ?? null)

    expect(await repo.clearManual('t1', 'panel')).toEqual({ ok: true, newState: scenario.expectedState })
    const after = await repo.getTransfer('t1')
    expect(after?.state).toBe(scenario.expectedState)
    expect(after?.manual).toBe(false)
    expect(after?.manualNote).toBeNull()
    expect(after?.blockedReason).toBe(scenario.blockedReason ?? null)
    expect(after?.accountedInvoiceId).toBe(scenario.accountedInvoiceId ?? null)
    if (scenario.expectedState === 'synced') {
      expect(EXPORTABLE_STATES.has(after!.state)).toBe(false)
    }
    expect(after!.events.filter((e) => e.action === 'state_transition').map((e) => e.details.to))
      .toEqual(['manual', scenario.expectedState])
  })

  it('failed: failed_from_state bevaras så retry fungerar efter clear', async () => {
    const repo = new MemoryRepo()
    repo.seed({ id: 't1', psOrderId: 9, state: 'failed', failedFromState: 'classified' })
    await repo.markManual('t1', null, 'panel')
    expect(repo.transfers.get('t1')?.failedFromState).toBe('classified')
    expect(await repo.clearManual('t1', 'panel')).toEqual({ ok: true, newState: 'failed' })
    expect(repo.transfers.get('t1')?.failedFromState).toBe('classified')
    expect(await repo.retry('t1', 'panel')).toEqual({ ok: true, newState: 'classified' })
  })

  it('legacy manual utan manual_from_state nekas säkert', async () => {
    const repo = new MemoryRepo()
    repo.seed({ id: 't1', psOrderId: 9, state: 'manual', manual: true, manualNote: 'legacy' })
    const r = await repo.clearManual('t1', 'panel')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('manual state unknown')
    const t = await repo.getTransfer('t1')
    expect(t?.state).toBe('manual')
    expect(t?.manual).toBe(true)
  })
})

const DB_URL = process.env.OB_TEST_DB_URL
describe.skipIf(!DB_URL)('V5: clearManual — PostgresRepo + MemoryRepo-konsistens', () => {
  const pool = new Pool({ connectionString: DB_URL })
  const storeKey = `v5-clear-manual-${process.pid}`
  let storeId = ''
  let nextOrderId = 9500

  beforeAll(async () => {
    await runMigrations(pool)
    await pool.query(
      `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
       VALUES ($1, $1, 'https://example.invalid', '\\x00'::bytea)
       ON CONFLICT (key) DO NOTHING`, [storeKey])
    storeId = String((await pool.query('SELECT id FROM orderbridge.stores WHERE key = $1', [storeKey])).rows[0].id)
    await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid', [storeId])
  })

  afterAll(async () => {
    await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid', [storeId])
    await pool.end()
  })

  async function createTransfer(scenario: Scenario, overrides: {
    manual?: boolean
    manualNote?: string | null
    manualFromState?: string | null
  } = {}): Promise<string> {
    const psOrderId = nextOrderId++
    await pool.query(
      `INSERT INTO orderbridge.ps_orders (id, store_id, reference, current_state, customer_id, currency,
         total_paid_ore, total_products_ore, date_add, raw)
       VALUES ($1, $2::uuid, $3, 2, 1, 'SEK', 100, 100, now(), '{}'::jsonb)`,
      [psOrderId, storeId, `V5-${psOrderId}`])
    const tr = await pool.query(
      `INSERT INTO orderbridge.transfers
         (store_id, ps_order_id, state, blocked_reason, manual, manual_note, manual_from_state,
          accounted_invoice_id, failed_from_state, idempotency_key)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid, $9, $10)
       RETURNING id`,
      [storeId, psOrderId, scenario.state, scenario.blockedReason ?? null,
       overrides.manual === true, overrides.manualNote ?? null, overrides.manualFromState ?? null,
       scenario.accountedInvoiceId ?? null, scenario.failedFromState ?? null,
       `orderbridge:${storeKey}:${psOrderId}:v1`])
    return String(tr.rows[0].id)
  }

  async function pgObserved(id: string) {
    const row = (await pool.query(
      `SELECT state, manual, manual_note, manual_from_state, blocked_reason,
              accounted_invoice_id, failed_from_state
       FROM orderbridge.transfers WHERE id = $1::uuid`, [id])).rows[0]
    return {
      state: String(row.state),
      manual: row.manual === true,
      manualNote: (row.manual_note as string | null) ?? null,
      manualFromState: (row.manual_from_state as string | null) ?? null,
      blockedReason: (row.blocked_reason as string | null) ?? null,
      accountedInvoiceId: row.accounted_invoice_id ? String(row.accounted_invoice_id) : null,
      failedFromState: (row.failed_from_state as string | null) ?? null,
    }
  }

  it.each(scenarios)('$name: samma resultat i PostgresRepo som MemoryRepo', async (scenario) => {
    const memory = new MemoryRepo()
    seedMemoryScenario(memory, scenario)
    const memMark = await memory.markManual('t1', 'manuell bokning', 'panel')
    const memClear = await memory.clearManual('t1', 'panel')
    const memAfter = memory.transfers.get('t1')!

    const id = await createTransfer(scenario)
    const repo = new PostgresRepo(pool)
    const pgMark = await repo.markManual(id, 'manuell bokning', 'panel')
    const pgClear = await repo.clearManual(id, 'panel')
    const pgAfter = await pgObserved(id)

    expect(pgMark).toEqual(memMark)
    expect(pgClear).toEqual(memClear)
    expect(pgClear).toEqual({ ok: true, newState: scenario.expectedState })
    expect(pgAfter).toEqual({
      state: memAfter.state,
      manual: memAfter.manual,
      manualNote: memAfter.manualNote,
      manualFromState: memAfter.manualFromState ?? null,
      blockedReason: memAfter.blockedReason,
      accountedInvoiceId: memAfter.accountedInvoiceId,
      failedFromState: memAfter.failedFromState ?? null,
    })
    if (scenario.expectedState === 'synced') {
      expect(EXPORTABLE_STATES.has(pgAfter.state as State)).toBe(false)
    }
    const transitions = (await pool.query(
      `SELECT details->>'to' AS to_state FROM orderbridge.event_log
       WHERE transfer_id = $1::uuid AND action = 'state_transition' ORDER BY created_at`, [id])).rows
      .map((r) => r.to_state)
    expect(transitions).toEqual(['manual', scenario.expectedState])

    if (scenario.state === 'failed') {
      expect(await repo.retry(id, 'panel')).toEqual({ ok: true, newState: 'classified' })
    }
  })

  it('legacy manual utan manual_from_state nekas och lämnas orörd i Postgres', async () => {
    const id = await createTransfer(
      { name: 'legacy', state: 'manual', expectedState: 'manual' },
      { manual: true, manualNote: 'legacy' },
    )
    const repo = new PostgresRepo(pool)
    const r = await repo.clearManual(id, 'panel')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('manual state unknown')
    expect(await pgObserved(id)).toMatchObject({
      state: 'manual',
      manual: true,
      manualNote: 'legacy',
      manualFromState: null,
    })
  })
})
