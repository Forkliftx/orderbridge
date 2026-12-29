/**
 * Verifierar manuell-flaggan (state='manual'). En order som bokförs manuellt i
 * Accounted utanför OrderBridge märks med manual=true så att workern hoppar
 * över den helt: ingen validering, ingen avvikelseomräkning, ingen export och
 * ingen mark-paid. Utan flaggan kan en order med kvitterad röd avvikelse
 * släppas igenom och dubbelbokföras.
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { Pool } from 'pg'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import { buildPanelServer } from '../src/panel/server.js'
import { decideTransferAction } from '../src/pipeline/transferDispatch.js'
import { exportOne, ManualTransferExportError, type ExportSink, type ExportTransfer } from '../src/pipeline/export.js'
import { AccountedClient } from '../src/accounted/AccountedClient.js'
import type { InvoicePreview } from '../src/domain/classify.js'

const cfg = { password: 'hemligt', sessionSecret: 's' }

async function login(app: ReturnType<typeof buildPanelServer>) {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
  const c = r.cookies.find((x: { name: string }) => x.name === 'ob_session')
  return { cookieHeader: `ob_session=${c?.value}`, csrf: r.json().csrfToken as string }
}

describe('manuell-flagga: worker-dispatch respekterar manual', () => {
  it('manual=true ⇒ skip (oavsett state)', () => {
    expect(decideTransferAction({ state: 'manual', manual: true })).toBe('skip')
    expect(decideTransferAction({ state: 'blocked', manual: true })).toBe('skip')
    expect(decideTransferAction({ state: 'validated', manual: true })).toBe('skip')
    expect(decideTransferAction({ state: 'classified', manual: true })).toBe('skip')
  })
  it('state=manual utan flaggan (trasig rad) ⇒ skip ändå', () => {
    expect(decideTransferAction({ state: 'manual', manual: false })).toBe('skip')
  })
  it('ny order (ingen rad) ⇒ process; classified/validated ⇒ continue; övriga ⇒ skip', () => {
    expect(decideTransferAction(null)).toBe('process')
    expect(decideTransferAction({ state: 'classified', manual: false })).toBe('continue')
    expect(decideTransferAction({ state: 'validated', manual: false })).toBe('continue')
    expect(decideTransferAction({ state: 'blocked', manual: false })).toBe('skip')
    expect(decideTransferAction({ state: 'synced', manual: false })).toBe('skip')
    expect(decideTransferAction({ state: 'failed', manual: false })).toBe('skip')
  })
  it('avmarkerad (manual=false) ⇒ bearbetas igen (validated → continue)', () => {
    expect(decideTransferAction({ state: 'validated', manual: false })).toBe('continue')
  })
})

describe('manuell-flagga: worker-koden har skydd på ALLA ingångar (source-shape)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/pipeline/worker.ts'), 'utf8')
  it('huvudloopen använder decideTransferAction (manual=true ⇒ skip)', () => {
    expect(src).toMatch(/decideTransferAction\(existing\)/)
  })
  it('mark-paid, status-verify och pending utesluter manual = false i SQL', () => {
    expect(src).toMatch(/dry_run_exported = false AND t\.manual = false/)
    expect(src).toMatch(/dry_run_exported = false AND manual = false/)
    expect(src).toMatch(/state IN \('classified','validated'\) AND manual = false/)
  })
  it('processOrder och continueTransfer avbryter på manual', () => {
    expect(src).toMatch(/if \(ensured\.manual\) return/)
    expect(src).toMatch(/if \(tid\.manual === true\) return/)
  })
})

describe('manuell-flagga: export av manual=true NEKAS (sista skyddsnätet)', () => {
  const client = new AccountedClient({ baseUrl: 'http://x/api/v1', apiKey: '***', companyId: 'C1' })
  const preview = {
    psOrderId: 9, currency: 'SEK', delivery_country: 'SE',
    lines: [{ description: 'A', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 25 }],
    totalExclOre: 10000, totalVatOre: 2500, totalInclOre: 12500, notes: '',
  } as InvoicePreview
  const transfer = (over: Partial<ExportTransfer> = {}): ExportTransfer => ({
    storeKey: 'demo_eu', psOrderId: 9, psReference: 'R9', accountedInvoiceId: null,
    idempotencyKey: 'orderbridge:demo_eu:9', idempotencyVersion: 1, manual: true, ...over,
  })
  const order = {
    customerId: 1, customerName: 'K', customerEmail: null, customerType: 'individual' as const,
    invoiceDate: '2026-12-16', dueDate: '2026-12-30', transactionId: null, paymentMethod: null, deliveryAddress: null,
  }
  const mkSink = () => {
    const attempts: Array<{ ok: boolean; err: unknown }> = []
    const sink: ExportSink = {
      async getCustomerMapping() { return null },
      async saveCustomerMapping() {},
      async saveInvoiceCreated() {},
      async logAttempt(_s, _o, _step, ok, _status, error) { attempts.push({ ok, err: error }) },
    }
    return { sink, attempts }
  }

  afterEach(() => { vi.unstubAllGlobals() })

  it('manual=true ⇒ ManualTransferExportError, inget nätanrop, attempt loggas som misslyckat', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const { sink, attempts } = mkSink()
    await expect(exportOne(client, transfer({ manual: true }), order, preview, sink, false))
      .rejects.toBeInstanceOf(ManualTransferExportError)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(attempts).toHaveLength(1)
    expect(attempts[0]!.ok).toBe(false)
    expect(String(attempts[0]!.err)).toContain('manual')
  })
})

describe('manuell-flagga: panel-endpoints + MemoryRepo', () => {
  let app: ReturnType<typeof buildPanelServer>
  let repo: MemoryRepo
  beforeEach(() => {
    repo = new MemoryRepo()
    app = buildPanelServer(repo, cfg)
  })

  it('POST /api/transfers/:id/manual utan session = 403 (auth-hook)', async () => {
    repo.seed({ id: 't1', psOrderId: 9, state: 'blocked' })
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/manual', payload: { note: 'x' } })
    expect(r.statusCode).toBe(403)
  })
  it('POST /api/transfers/:id/manual utan CSRF = 403', async () => {
    repo.seed({ id: 't1', psOrderId: 9, state: 'blocked' })
    const { cookieHeader } = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/manual', headers: { cookie: cookieHeader }, payload: { note: 'x' } })
    expect(r.statusCode).toBe(403)
  })
  it('märk manuell: manual=true + note + state=manual + state_transition-event {to, note}', async () => {
    repo.seed({ id: 't1', psOrderId: 9, state: 'blocked' })
    const { cookieHeader, csrf } = await login(app)
    const r = await app.inject({
      method: 'POST', url: '/api/transfers/t1/manual',
      headers: { cookie: cookieHeader, 'x-csrf-token': csrf },
      payload: { note: 'bokförd manuell 25% moms' },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ ok: true, state: 'manual' })
    const t = await repo.getTransfer('t1')
    expect(t?.manual).toBe(true)
    expect(t?.manualNote).toBe('bokförd manuell 25% moms')
    expect(t?.state).toBe('manual')
    const ev = t!.events.filter((e) => e.action === 'state_transition')
    expect(ev).toHaveLength(1)
    expect(ev[0]!.details).toMatchObject({ to: 'manual', note: 'bokförd manuell 25% moms' })
    // GET /api/transfers/:id exponerar flaggan för panelens badge
    const g = await app.inject({ method: 'GET', url: '/api/transfers/t1', headers: { cookie: cookieHeader } })
    expect(g.json().manual).toBe(true)
    expect(g.json().manualNote).toBe('bokförd manuell 25% moms')
  })
  it('märk manuell två gånger = 409; okänd transfer = 409', async () => {
    repo.seed({ id: 't1', psOrderId: 9, state: 'blocked' })
    const { cookieHeader, csrf } = await login(app)
    const h = { cookie: cookieHeader, 'x-csrf-token': csrf }
    expect((await app.inject({ method: 'POST', url: '/api/transfers/t1/manual', headers: h, payload: {} })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/api/transfers/t1/manual', headers: h, payload: {} })).statusCode).toBe(409)
    expect((await app.inject({ method: 'POST', url: '/api/transfers/nope/manual', headers: h, payload: {} })).statusCode).toBe(409)
  })
  it('retry på manual = 409 (workern/panelen får inte återaktivera via retry)', async () => {
    repo.seed({ id: 't1', psOrderId: 9, state: 'manual', manual: true, manualNote: 'x' })
    const { cookieHeader, csrf } = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/retry', headers: { cookie: cookieHeader, 'x-csrf-token': csrf } })
    expect(r.statusCode).toBe(409)
  })
  it('återaktivera från blocked: manual=false, note NULL, state blocked + blocked_reason bevaras', async () => {
    repo.seed({ id: 't1', psOrderId: 9, state: 'blocked', blockedReason: 'vat_unclear' })
    const { cookieHeader, csrf } = await login(app)
    const h = { cookie: cookieHeader, 'x-csrf-token': csrf }
    await app.inject({ method: 'POST', url: '/api/transfers/t1/manual', headers: h, payload: { note: 'x' } })
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/manual/clear', headers: h })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ ok: true, newState: 'blocked' })
    const t = await repo.getTransfer('t1')
    expect(t?.manual).toBe(false)
    expect(t?.manualNote).toBeNull()
    expect(t?.state).toBe('blocked')
    expect(t?.blockedReason).toBe('vat_unclear')
    // återaktivera en icke-manuell rad = 409
    expect((await app.inject({ method: 'POST', url: '/api/transfers/t1/manual/clear', headers: h })).statusCode).toBe(409)
  })
})

const DB_URL = process.env.OB_TEST_DB_URL
describe.skipIf(!DB_URL)('manuell-flagga: Postgres (testDB) — markManual/clearManual atomärt via transitionTransfer', () => {
  it('manual + note + state=manual i EN övergång; clear → blocked; retry nekas', async () => {
    const pool = new Pool({ connectionString: DB_URL })
    try {
      const key = 'manual-test'
      await pool.query(
        `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
         VALUES ($1, $1, 'https://example.invalid', '\\x00'::bytea) ON CONFLICT (key) DO NOTHING`, [key])
      const storeId = String((await pool.query('SELECT id FROM orderbridge.stores WHERE key = $1', [key])).rows[0].id)
      await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid', [storeId])
      await pool.query(
        `INSERT INTO orderbridge.ps_orders (id, store_id, reference, current_state, customer_id, currency,
           total_paid_ore, total_products_ore, date_add, raw)
         VALUES (909, $1::uuid, 'MANREF', 2, 1, 'SEK', 100, 100, now(), '{}'::jsonb)`, [storeId])
      const tr = await pool.query(
        `INSERT INTO orderbridge.transfers (store_id, ps_order_id, state, blocked_reason, idempotency_key)
         VALUES ($1::uuid, 909, 'blocked', 'vat_unclear', $2)
         RETURNING id`, [storeId, `orderbridge:${key}:909:v1`])
      const id = String(tr.rows[0].id)
      const repo = new PostgresRepo(pool)

      const m = await repo.markManual(id, 'bokförd manuell 25% moms', 'panel')
      expect(m).toEqual({ ok: true, state: 'manual' })
      const row = (await pool.query(
        'SELECT state, manual, manual_note FROM orderbridge.transfers WHERE id = $1::uuid', [id])).rows[0]
      expect(row.state).toBe('manual')
      expect(row.manual).toBe(true)
      expect(row.manual_note).toBe('bokförd manuell 25% moms')
      const ev = (await pool.query(
        `SELECT actor, details FROM orderbridge.event_log
         WHERE transfer_id = $1::uuid AND action = 'state_transition' ORDER BY created_at DESC LIMIT 1`, [id])).rows[0]
      expect(ev.actor).toBe('panel')
      expect(ev.details).toMatchObject({ to: 'manual', note: 'bokförd manuell 25% moms' })

      // dubbelmärkning nekas
      expect((await repo.markManual(id, null, 'panel')).ok).toBe(false)
      // retry på manual nekas
      expect(await repo.retry(id, 'panel')).toEqual({ ok: false })

      const c = await repo.clearManual(id, 'panel')
      expect(c).toEqual({ ok: true, newState: 'blocked' })
      const row2 = (await pool.query(
        'SELECT state, manual, manual_note, blocked_reason, manual_from_state FROM orderbridge.transfers WHERE id = $1::uuid', [id])).rows[0]
      expect(row2.state).toBe('blocked')
      expect(row2.manual).toBe(false)
      expect(row2.manual_note).toBeNull()
      expect(row2.blocked_reason).toBe('vat_unclear')
      expect(row2.manual_from_state).toBeNull()
      expect((await repo.clearManual(id, 'panel')).ok).toBe(false)

      // markManual på blockerade raden igen → state_transition-event to='manual' (andra eventet)
      const m2 = await repo.markManual(id, null, 'panel')
      expect(m2.ok).toBe(true)
      const tos = (await pool.query(
        `SELECT details->>'to' AS to FROM orderbridge.event_log
         WHERE transfer_id = $1::uuid AND action = 'state_transition' ORDER BY created_at`, [id])).rows.map((r) => r.to)
      expect(tos).toEqual(['manual', 'blocked', 'manual'])

      await pool.query('DELETE FROM orderbridge.ps_orders WHERE store_id = $1::uuid', [storeId])
    } finally {
      await pool.end()
    }
  })
})
