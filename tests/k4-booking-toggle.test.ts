/**
 * Verifierar bokföringstoggeln auto/approve:
 *  - settings/repo: booking_mode (saknad rad = auto), validering i panelen
 *  - worker: auto exporterar automatiskt; approve stoppar export, mark-paid och
 *    payout-bokföring; nästa sync i auto exporterar väntande transfer
 *  - manuella Bokför-flöden: exakt en bokning och valideringsgater
 *  - panel-endpoints och UI-kontraktet
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import { classifyOrder } from '../src/domain/classify.js'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import { buildPanelServer } from '../src/panel/server.js'
import type { StoreSettingsView, TransferView } from '../src/panel/repo.js'
import {
  autoMarkPaid,
  bookTransferNow,
  continueTransfer,
  processOrder,
  type OrderCtx,
} from '../src/pipeline/worker.js'
import { normalizePs16Order, normalizePs16Payments } from '../src/ps/normalize.js'
import type { Ps16Client } from '../src/ps/Ps16Client.js'
import { bookPayoutNow, runPayoutBooking } from '../src/stripe/payoutRunner.js'

const DB_URL = process.env.OB_TEST_DB_URL
const fixture = (name: string) => JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'),
) as Record<string, any>
const makeOrder = () => {
  const order = normalizePs16Order(fixture('ps_order_se_25.json').orders[0])
  order.raw = { ...(order.raw as Record<string, unknown>), id_address_delivery: '1' }
  return order
}
const makePayments = () => normalizePs16Payments(fixture('ps_payments.json').order_payments)

const cfg = { password: 'hemligt', sessionSecret: 's' }

async function login(app: ReturnType<typeof buildPanelServer>) {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
  const cookie = r.cookies.find((c: { name: string }) => c.name === 'ob_session')
  return { cookieHeader: `ob_session=${cookie?.value}`, csrf: r.json().csrfToken as string }
}

const makeAcc = (overrides: Partial<AccountedClient> = {}) => ({
  getInvoice: vi.fn(async () => null),
  markSent: vi.fn(async () => ({})),
  markPaid: vi.fn(async () => ({ journal_entry_id: randomUUID() })),
  uploadDocument: vi.fn(async () => ({ id: randomUUID() })),
  linkDocument: vi.fn(async () => ({})),
  listTransactions: vi.fn(async () => [] as unknown[]),
  listFiscalPeriods: vi.fn(async () => [] as unknown[]),
  createJournalEntry: vi.fn(async () => ({ id: randomUUID(), status: 'draft', voucher_series: 'A', voucher_number: 1 })),
  commitJournalEntry: vi.fn(async () => ({ id: randomUUID(), status: 'posted' })),
  linkTransactionToJournalEntry: vi.fn(async () => ({})),
  createDraftInvoice: vi.fn(async () => ({ id: randomUUID(), status: 'draft', invoice_number: null })),
  ...overrides,
}) as unknown as AccountedClient & Record<string, ReturnType<typeof vi.fn>>

const makePs = (over: { country?: string | null } = {}) => ({
  fetchDeliveryCountry: vi.fn(async () => over.country === undefined ? 'SE' : over.country),
  fetchCustomer: vi.fn(async () => ({ name: 'Test Kund', email: 'test@example.invalid' })),
  fetchDeliveryAddress: vi.fn(async () => null),
}) as unknown as Ps16Client

const makeSummary = () => ({ fetched: 1, imported: 1, skipped: 0, blocked: 0, classified: 0, exported: 0, failed: 0 })

const makeOrderCtx = (over: Partial<OrderCtx> & { acc: AccountedClient; ps: Ps16Client }): OrderCtx => ({
  tz: 'Europe/Stockholm',
  storeId: over.storeId ?? 'store-1',
  storeKey: over.storeKey ?? 'test-store',
  storeName: over.storeName ?? 'Test Store',
  storeCurrency: 'SEK',
  order: over.order ?? makeOrder(),
  payments: over.payments ?? makePayments(),
  ps: over.ps,
  acc: over.acc,
  dryRun: false,
  cfg: {} as OrderCtx['cfg'],
  summary: over.summary ?? makeSummary(),
  ...over,
})

const storeSettings = (over: Partial<StoreSettingsView> = {}): StoreSettingsView => ({
  id: 's1', key: 'k4-store', name: 'K4 Store', test_mode: false,
  order_cutoff: null, order_window_end: null, payout_cutoff: null, payout_window_end: null,
  stripe_key_env: null, ps_key_env: null,
  stripe_key_pattern: 'OB_STRIPE_KEY_K4_STORE', ps_key_pattern: 'OB_PS_KEY_K4_STORE',
  stripe_key_status: 'missing', ps_key_status: 'missing', ps_url: 'https://example.invalid',
  ...over,
})

const bookableTransfer = (over: Partial<TransferView> = {}): TransferView => ({
  id: 't1', storeKey: 'k4-store', storeName: 'K4 Store', psOrderId: 9001, psReference: 'TESTREF1',
  state: 'classified', manual: false, manualNote: null, blockedReason: 'awaiting_approval',
  idempotencyKey: 'orderbridge:k4-store:9001', idempotencyVersion: 1,
  accountedInvoiceId: null, dryRunExported: false, attemptCount: 0, totalPaidInclOre: 24450,
  customerName: 'Test Kund', customerEmail: 'test@example.invalid', deliveryAddress: null,
  snapshot: {
    psOrderId: 9001, classifiedAt: '', deliveryCountry: 'SE', exportOrder: false,
    lines: [{ kind: 'product', description: 'Testprodukt A', quantity: 6, unitPriceExclOre: 2560,
      lineTotalExclOre: 15360, rateBps: 2500, vatAmountOre: 3840, lineTotalInclOre: 19200, basis: 'od:1' }],
    totalExclOre: 19560, totalVatOre: 4890, totalInclOre: 24450, orderTotalPaidInclOre: 24450, warnings: [],
  },
  discrepancies: [],
  payments: [{ id: 'pay-1', method: 'Card via Stripe', transactionId: 'ch_TESTTXN123', amountOre: 24450, date: '2026-11-19' }],
  events: [], attempts: [],
  ...over,
})

describe('K4: inställning och PanelRepo', () => {
  it('MemoryRepo: saknad inställning = auto; set/get bevarar approve/auto', async () => {
    const repo = new MemoryRepo()
    expect(await repo.getBookingMode()).toBe('auto')
    await repo.setBookingMode('approve', 'panel')
    expect(await repo.getBookingMode()).toBe('approve')
    await repo.setBookingMode('auto', 'panel')
    expect(await repo.getBookingMode()).toBe('auto')
  })

  it('PostgresRepo följer bridge_mode-mönstret för booking_mode (SQL/JSON)', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = []
    let stored: unknown = null
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params })
        if (sql.includes("SELECT value FROM orderbridge.settings WHERE key = 'booking_mode'")) {
          return { rows: stored === null ? [] : [{ value: stored }], rowCount: stored === null ? 0 : 1 }
        }
        return { rows: [], rowCount: 1 }
      }),
    }
    const repo = new PostgresRepo(pool as unknown as Pool)

    expect(await repo.getBookingMode()).toBe('auto')
    stored = { mode: 'approve' }
    expect(await repo.getBookingMode()).toBe('approve')
    stored = { mode: 'live' }
    expect(await repo.getBookingMode()).toBe('auto')

    await repo.setBookingMode('approve', 'panel')
    const set = calls.find((c) => c.sql.includes("VALUES ('booking_mode'"))
    expect(set).toBeTruthy()
    expect(set!.sql).toContain('ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()')
    expect(JSON.parse(String(set!.params[0]))).toEqual({ mode: 'approve' })
  })

  it('GET/POST /api/settings/booking-mode validerar strikt', async () => {
    const repo = new MemoryRepo()
    const app = buildPanelServer(repo, cfg)
    const h = await login(app)
    const get = () => app.inject({ method: 'GET', url: '/api/settings/booking-mode', headers: { cookie: h.cookieHeader } })
    const post = (payload: unknown) => app.inject({
      method: 'POST', url: '/api/settings/booking-mode',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: payload as Record<string, unknown>,
    })

    expect((await get()).json()).toEqual({ mode: 'auto' })
    expect((await post({ mode: 'approve' })).statusCode).toBe(200)
    expect((await get()).json()).toEqual({ mode: 'approve' })
    expect((await post({ mode: 'auto' })).statusCode).toBe(200)
    expect((await get()).json()).toEqual({ mode: 'auto' })

    for (const bad of [{ mode: 'live' }, { mode: 'APPROVE' }, { mode: '' }, { mode: null }, { mode: 1 }, {}, [{ mode: 'auto' }]]) {
      const r = await post(bad)
      expect(r.statusCode, JSON.stringify(bad)).toBe(400)
      expect((await get()).json()).toEqual({ mode: 'auto' })
    }
  })

  it('nya settings-endpoints kräver session/CSRF som övriga panelen', async () => {
    const app = buildPanelServer(new MemoryRepo(), cfg)
    expect((await app.inject({ method: 'GET', url: '/api/settings/booking-mode' })).statusCode).toBe(401)
    const h = await login(app)
    const noCsrf = await app.inject({
      method: 'POST', url: '/api/settings/booking-mode',
      headers: { cookie: h.cookieHeader }, payload: { mode: 'approve' },
    })
    expect(noCsrf.statusCode).toBe(403)
  })
})

describe('K4: manuella bokförings-endpoints (MemoryRepo + callback)', () => {
  it('POST /api/transfer/:id/book (och plural alias) anropar callbacken exakt en gång', async () => {
    const repo = new MemoryRepo()
    repo.seed(bookableTransfer())
    repo.seedStoreSettings(storeSettings())
    const bookTransfer = vi.fn(async () => ({ ok: true, state: 'synced', accountedInvoiceId: 'inv-1' }))
    const app = buildPanelServer(repo, { ...cfg, bookTransfer })
    const h = await login(app)

    const singular = await app.inject({
      method: 'POST', url: '/api/transfer/t1/book',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(singular.statusCode).toBe(200)
    expect(singular.json()).toMatchObject({ ok: true, state: 'synced' })
    expect(bookTransfer).toHaveBeenCalledTimes(1)
    expect(bookTransfer).toHaveBeenCalledWith('t1')

    const plural = await app.inject({
      method: 'POST', url: '/api/transfers/t1/book',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(plural.statusCode).toBe(200)
    expect(bookTransfer).toHaveBeenCalledTimes(2)
  })

  it('transfer-endpointen nekar fel state, manual, öppna avvikelser, test_mode och dry-run', async () => {
    const mk = async (t: Partial<TransferView>, opts: { testMode?: boolean; dryRun?: boolean } = {}) => {
      const repo = new MemoryRepo()
      repo.seed(bookableTransfer(t))
      repo.seedStoreSettings(storeSettings({ test_mode: opts.testMode === true }))
      repo.dryRunMode = opts.dryRun === true
      const bookTransfer = vi.fn(async () => ({ ok: true, state: 'synced' }))
      const app = buildPanelServer(repo, { ...cfg, bookTransfer })
      const h = await login(app)
      const r = await app.inject({
        method: 'POST', url: '/api/transfer/t1/book',
        headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
      })
      return { r, bookTransfer }
    }

    const wrongState = await mk({ state: 'synced', blockedReason: null })
    expect(wrongState.r.statusCode).toBe(409)
    expect(wrongState.bookTransfer).not.toHaveBeenCalled()

    const manual = await mk({ manual: true })
    expect(manual.r.statusCode).toBe(409)
    expect(manual.bookTransfer).not.toHaveBeenCalled()

    const open = await mk({ discrepancies: [{ type: 'payment_mismatch', severity: 'red', details: {}, resolvedAt: null }] })
    expect(open.r.statusCode).toBe(409)
    expect(open.bookTransfer).not.toHaveBeenCalled()

    const testMode = await mk({}, { testMode: true })
    expect(testMode.r.statusCode).toBe(409)
    expect(testMode.bookTransfer).not.toHaveBeenCalled()

    const dryRun = await mk({}, { dryRun: true })
    expect(dryRun.r.statusCode).toBe(409)
    expect(dryRun.bookTransfer).not.toHaveBeenCalled()

    const repo = new MemoryRepo()
    repo.seed(bookableTransfer())
    const app = buildPanelServer(repo, cfg) // ingen bookTransfer-callback
    const h = await login(app)
    const unavailable = await app.inject({
      method: 'POST', url: '/api/transfer/t1/book',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(unavailable.statusCode).toBe(503)
  })

  it('POST /api/payouts/:id/book bokar bara vald rad och respekterar state/test_mode/dry-run', async () => {
    const payout = (over: Partial<ReturnType<MemoryRepo['seedPayout']>> = {}) => ({
      id: 'p1', stripe_txn_id: 'txn_p1', payout_date: '2026-12-20',
      amount_net: 239.03, amount_fees: 5.47, amount_gross: 244.50,
      state: 'new', blocked_reason: null, journal_entry_id: null, bank_transaction_id: null,
      document_id: null, store_key: 'k4-store', store_name: 'K4 Store', ...over,
    })

    const repo = new MemoryRepo()
    repo.seedPayout(payout())
    repo.seedPayout(payout({ id: 'p2', stripe_txn_id: 'txn_p2' }))
    repo.seedStoreSettings(storeSettings())
    const bookPayout = vi.fn(async () => ({ ok: true, state: 'booked', journalEntryId: 'je-1' }))
    const app = buildPanelServer(repo, { ...cfg, bookPayout })
    const h = await login(app)
    const post = (id: string) => app.inject({
      method: 'POST', url: `/api/payouts/${id}/book`,
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })

    const r = await post('p1')
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ ok: true, state: 'booked' })
    expect(bookPayout).toHaveBeenCalledTimes(1)
    expect(bookPayout).toHaveBeenCalledWith('p1')

    expect((await post('nope')).statusCode).toBe(404)
    repo.payouts.get('p1')!.state = 'booked'
    expect((await post('p1')).statusCode).toBe(409)
    repo.payouts.get('p2')!.state = 'new'
    repo.seedStoreSettings(storeSettings({ test_mode: true }))
    expect((await post('p2')).statusCode).toBe(409)
    repo.seedStoreSettings(storeSettings({ test_mode: false }))
    repo.dryRunMode = true
    expect((await post('p2')).statusCode).toBe(409)
    expect(bookPayout).toHaveBeenCalledTimes(1)
  })
})

describe('K4: worker-gating (auto/approve)', () => {
  it('approve: autoMarkPaid gör inga DB- eller Accounted-anrop', async () => {
    const pool = { query: vi.fn() }
    const acc = makeAcc()
    await autoMarkPaid(pool as unknown as Pool, acc, {
      storeId: 'store-1', storeKey: 'k4-store', storeName: 'K4 Store', tz: 'Europe/Stockholm',
      orderCutoff: null, orderWindowEnd: null, dryRun: false, testMode: false, bookingMode: 'approve',
    })
    expect(pool.query).not.toHaveBeenCalled()
    for (const fn of Object.values(acc)) expect(fn).not.toHaveBeenCalled()
  })

  it('approve: runPayoutBooking avbryts före DB/Accounted; auto är oförändrat', async () => {
    const pool = { query: vi.fn() }
    const acc = makeAcc()
    const out = await runPayoutBooking(pool as unknown as Pool, acc, 'store-1', {
      dryRun: false, testMode: false, bookingMode: 'approve',
    })
    expect(out).toEqual({ booked: 0, waiting_bank: 0, backfilled: 0, errors: [] })
    expect(pool.query).not.toHaveBeenCalled()
    for (const fn of Object.values(acc)) expect(fn).not.toHaveBeenCalled()
  })

  it('sync-koden skyddar payout-bokföringen bakom bookingMode === auto', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/pipeline/worker.ts'), 'utf8')
    expect(src).toMatch(/if \(bookingMode === 'auto'\) \{[\s\S]{0,300}runPayoutBooking\(/)
    expect(src).toMatch(/continueTransfer\(pool, repo, \{[^}]*bookingMode/)
    expect(src).toMatch(/processOrder\(pool, repo, \{[^}]*bookingMode/)
    expect(src).toMatch(/autoMarkPaid\(pool, acc, \{[^}]*bookingMode/)
  })

  it('UI exponerar toggle, awaiting_approval och båda Bokför-knapparna med bekräftelse', () => {
    const html = fs.readFileSync(path.join(__dirname, '../src/panel/public/index.html'), 'utf8')
    expect(html).toContain("api('GET', '/api/settings/booking-mode')")
    expect(html).toContain("api('POST', '/api/settings/booking-mode', { mode: next })")
    expect(html).toContain('id="bookingModeSel"')
    expect(html).toContain('value="auto"')
    expect(html).toContain('value="approve"')
    expect(html).toContain('awaiting_approval')
    expect(html).toContain('id="bookTransfer"')
    expect(html).toContain('/api/transfer/${encodeURIComponent(id)}/book')
    expect(html).toContain('class="bookPayout primary"')
    expect(html).toContain('/api/payouts/${encodeURIComponent(id)}/book')
    expect(html).toContain("confirm(t('book.confirm'))")
    expect(html).toContain("confirm(t('payouts.book_confirm'))")
  })
})

describe.skipIf(!DB_URL)('K4: Postgres-integration — settings, worker-gating och manuella bokningar', () => {
  const dbUrl = DB_URL as string

  async function withRollback(fn: (client: PoolClient, pool: Pool) => Promise<void>) {
    const rawPool = new Pool({ connectionString: dbUrl, max: 1 })
    const client = await rawPool.connect()
    try {
      await client.query('BEGIN')
      // processOrder/saveOrder kräver en Pool vars connect() ger en client. I
      // withRollback ska alla anrop ändå gå på samma redan öppna transaktion.
      const query = client.query.bind(client)
      const transactionPool = {
        query,
        connect: async () => ({ query, release: () => undefined }),
      } as unknown as Pool
      await fn(client, transactionPool)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
      await rawPool.end()
    }
  }

  async function seedStore(client: PoolClient, opts: { testMode?: boolean } = {}) {
    const key = `k4-${randomUUID().slice(0, 8)}`
    const r = await client.query(
      `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc, test_mode, currency)
       VALUES ($1, 'K4 Test', 'https://example.invalid', '\\x00'::bytea, $2, 'SEK')
       RETURNING id`,
      [key, opts.testMode === true],
    )
    return { id: String(r.rows[0].id), key }
  }

  async function seedManualTransfer(client: PoolClient, opts: {
    testMode?: boolean
    snapshotCountry?: string | null
    warnings?: string[]
  } = {}) {
    const store = await seedStore(client, { testMode: opts.testMode })
    const order = makeOrder()
    const payments = makePayments()
    const snapshot = classifyOrder(order, opts.snapshotCountry === undefined ? 'SE' : opts.snapshotCountry).snapshot
    if (opts.warnings) snapshot.warnings = opts.warnings
    const customerId = randomUUID()
    await client.query(
      `INSERT INTO orderbridge.ps_orders
         (id, store_id, reference, current_state, customer_id, customer_name, customer_email,
          currency, total_paid_ore, total_products_ore, date_add, date_paid, raw)
       VALUES ($1, $2::uuid, $3, 3, $4, 'Test Kund', 'test@example.invalid',
               'SEK', 24450, 15360, $5, $6, $7::jsonb)`,
      [order.psOrderId, store.id, order.reference, order.customerId,
        order.dateAdd.toISOString(), order.dateAdd.toISOString(), JSON.stringify(order.raw)],
    )
    for (const p of payments) {
      await client.query(
        `INSERT INTO orderbridge.ps_order_payments
           (id, store_id, order_id, payment_method, transaction_id, amount_ore, currency, payment_date, raw)
         VALUES ($1, $2::uuid, $3, $4, $5, $6, 'SEK', $7, $8::jsonb)`,
        [p.psPaymentId, store.id, order.psOrderId, p.paymentMethod, p.transactionId,
          p.amountOre, p.paymentDate.toISOString(), JSON.stringify(p.raw)],
      )
    }
    await client.query(
      `INSERT INTO orderbridge.customer_mappings
         (store_id, ps_customer_id, accounted_customer_id, matched_by)
       VALUES ($1::uuid, $2, $3::uuid, 'matched')`,
      [store.id, order.customerId, customerId],
    )
    const tr = await client.query(
      `INSERT INTO orderbridge.transfers
         (store_id, ps_order_id, state, blocked_reason, idempotency_key, idempotency_version,
          vat_snapshot, manual, dry_run_exported)
       VALUES ($1::uuid, $2, 'classified', 'awaiting_approval', $3, 1, $4::jsonb, false, false)
       RETURNING id`,
      [store.id, order.psOrderId, `orderbridge:${store.key}:${order.psOrderId}`, JSON.stringify(snapshot)],
    )
    return { store, order, payments, snapshot, transferId: String(tr.rows[0].id) }
  }

  async function seedPayout(client: PoolClient, storeId: string, opts: {
    gross?: number
    suffix?: string
    payoutDate?: string
  } = {}) {
    const suffix = opts.suffix ?? randomUUID().slice(0, 12)
    const txn = `txn_k4_${suffix}`
    const raw = {
      payout: { txn_id: txn, amount: 23903, created: 1797763200, description: null },
      charges: [{
        txn_id: `ch_k4_${suffix}`, type: 'charge', amount: 24450, fee: 547, net: 23903,
        available_on: 1797763000, created: 1797762000, description: 'Order TESTREF1', ps_reference: 'TESTREF1',
      }],
      attribution_exact: true,
    }
    const r = await client.query(
      `INSERT INTO orderbridge.stripe_payouts
         (store_id, stripe_txn_id, amount_net, amount_fees, amount_gross, payout_date, state, raw)
       VALUES ($1::uuid, $2, 239.03, 5.47, $3, $5::date, 'new', $4::jsonb)
       RETURNING id`,
      [storeId, txn, opts.gross ?? 244.50, JSON.stringify(raw), opts.payoutDate ?? '2026-12-20'],
    )
    return { id: String(r.rows[0].id), txn }
  }

  it('PostgresRepo: booking_mode default auto, set/get och ogiltigt värde = auto', async () => {
    await withRollback(async (client, pool) => {
      await client.query("DELETE FROM orderbridge.settings WHERE key = 'booking_mode'")
      const repo = new PostgresRepo(pool)
      expect(await repo.getBookingMode()).toBe('auto')
      await repo.setBookingMode('approve', 'panel')
      expect(await repo.getBookingMode()).toBe('approve')
      const row = (await client.query("SELECT value FROM orderbridge.settings WHERE key = 'booking_mode'")).rows[0]
      expect(row.value).toEqual({ mode: 'approve' })
      await repo.setBookingMode('auto', 'panel')
      expect(await repo.getBookingMode()).toBe('auto')
      await client.query("UPDATE orderbridge.settings SET value = '{\"mode\":\"live\"}'::jsonb WHERE key = 'booking_mode'")
      expect(await repo.getBookingMode()).toBe('auto')
    })
  })

  it('auto: processOrder exporterar och bokför som tidigare', async () => {
    await withRollback(async (client, pool) => {
      const store = await seedStore(client)
      await client.query(
        `INSERT INTO orderbridge.customer_mappings (store_id, ps_customer_id, accounted_customer_id, matched_by)
         VALUES ($1::uuid, 42, $2::uuid, 'matched')`, [store.id, randomUUID()],
      )
      const invoiceId = randomUUID()
      const acc = makeAcc({
        createDraftInvoice: vi.fn(async () => ({ id: invoiceId, status: 'draft', invoice_number: null })),
        getInvoice: vi.fn(async () => ({ id: invoiceId, status: 'draft', invoice_number: null,
          currency: 'SEK', vat_treatment: null, delivery_country: 'SE', subtotal: 195.60, vat_amount: 48.90, total: 244.50 })),
      })
      const ctx = makeOrderCtx({
        storeId: store.id, storeKey: store.key, storeName: 'K4 Test', acc, ps: makePs(), bookingMode: 'auto',
      })
      const repo = new PostgresRepo(pool)
      await processOrder(pool, repo, ctx)

      expect(acc.createDraftInvoice).toHaveBeenCalledTimes(1)
      expect(ctx.summary.exported).toBe(1)
      const row = (await client.query(
        'SELECT state, blocked_reason, accounted_invoice_id FROM orderbridge.transfers WHERE store_id = $1::uuid',
        [store.id])).rows[0]
      expect(row.state).toBe('accounted_created')
      expect(row.blocked_reason).toBeNull()
      expect(row.accounted_invoice_id).toBe(invoiceId)
    })
  })

  it('approve: processOrder/continueTransfer exporterar inte och lämnar awaiting_approval', async () => {
    await withRollback(async (client, pool) => {
      const store = await seedStore(client)
      await client.query(
        `INSERT INTO orderbridge.customer_mappings (store_id, ps_customer_id, accounted_customer_id, matched_by)
         VALUES ($1::uuid, 42, $2::uuid, 'matched')`, [store.id, randomUUID()],
      )
      const acc = makeAcc()
      const repo = new PostgresRepo(pool)
      const base = {
        storeId: store.id, storeKey: store.key, storeName: 'K4 Test', acc, ps: makePs(), bookingMode: 'approve' as const,
      }
      const ctx = makeOrderCtx(base)
      await processOrder(pool, repo, ctx)
      await continueTransfer(pool, repo, makeOrderCtx(base))

      expect(acc.createDraftInvoice).not.toHaveBeenCalled()
      const row = (await client.query(
        'SELECT state, blocked_reason FROM orderbridge.transfers WHERE store_id = $1::uuid',
        [store.id])).rows[0]
      expect(row.state).toBe('classified')
      expect(row.blocked_reason).toBe('awaiting_approval')
    })
  })

  it('approve: öppna K9-varningar exporterar inte och sätter inte awaiting_approval', async () => {
    await withRollback(async (client, pool) => {
      const store = await seedStore(client)
      const acc = makeAcc()
      const repo = new PostgresRepo(pool)
      const ctx = makeOrderCtx({
        storeId: store.id, storeKey: store.key, storeName: 'K4 Test', acc,
        ps: makePs({ country: null }), bookingMode: 'approve',
      })
      await processOrder(pool, repo, ctx)

      expect(acc.createDraftInvoice).not.toHaveBeenCalled()
      const tr = (await client.query(
        'SELECT id, state, blocked_reason, vat_snapshot FROM orderbridge.transfers WHERE store_id = $1::uuid',
        [store.id])).rows[0]
      expect(tr.state).toBe('classified')
      expect(tr.blocked_reason).toBeNull()
      expect((tr.vat_snapshot as { warnings: string[] }).warnings.length).toBeGreaterThan(0)
      const disc = await client.query(
        'SELECT type, severity FROM orderbridge.order_discrepancies WHERE transfer_id = $1::uuid', [tr.id])
      expect(disc.rows).toEqual([{ type: 'classification_warning', severity: 'yellow' }])

      await continueTransfer(pool, repo, ctx)
      expect(acc.createDraftInvoice).not.toHaveBeenCalled()
      const afterContinue = (await client.query(
        'SELECT state, blocked_reason FROM orderbridge.transfers WHERE id = $1::uuid', [tr.id])).rows[0]
      expect(afterContinue.state).toBe('classified')
      expect(afterContinue.blocked_reason).toBeNull()
    })
  })

  it('approve → auto: nästa continueTransfer rensar awaiting_approval och exporterar', async () => {
    await withRollback(async (client, pool) => {
      const store = await seedStore(client)
      await client.query(
        `INSERT INTO orderbridge.customer_mappings (store_id, ps_customer_id, accounted_customer_id, matched_by)
         VALUES ($1::uuid, 42, $2::uuid, 'matched')`, [store.id, randomUUID()],
      )
      const invoiceId = randomUUID()
      const acc = makeAcc({
        createDraftInvoice: vi.fn(async () => ({ id: invoiceId, status: 'draft', invoice_number: null })),
        getInvoice: vi.fn(async () => ({ id: invoiceId, status: 'draft', invoice_number: null,
          currency: 'SEK', vat_treatment: null, delivery_country: 'SE', subtotal: 195.60, vat_amount: 48.90, total: 244.50 })),
      })
      const repo = new PostgresRepo(pool)
      const common = { storeId: store.id, storeKey: store.key, storeName: 'K4 Test', acc, ps: makePs() }
      await processOrder(pool, repo, makeOrderCtx({ ...common, bookingMode: 'approve' }))
      expect(acc.createDraftInvoice).not.toHaveBeenCalled()

      await continueTransfer(pool, repo, makeOrderCtx({ ...common, bookingMode: 'auto' }))
      expect(acc.createDraftInvoice).toHaveBeenCalledTimes(1)
      const row = (await client.query(
        'SELECT state, blocked_reason, accounted_invoice_id FROM orderbridge.transfers WHERE store_id = $1::uuid',
        [store.id])).rows[0]
      expect(row.state).toBe('accounted_created')
      expect(row.blocked_reason).toBeNull()
      expect(row.accounted_invoice_id).toBe(invoiceId)
    })
  })

  it('auto: autoMarkPaid bokför en utfärdad OrderBridge-faktura som tidigare', async () => {
    await withRollback(async (client, pool) => {
      const { store, transferId, order } = await seedManualTransfer(client)
      const invoiceId = randomUUID()
      const journalId = randomUUID()
      await client.query(
        `UPDATE orderbridge.transfers
            SET state = 'accounted_created', blocked_reason = NULL, accounted_invoice_id = $2::uuid
          WHERE id = $1::uuid`, [transferId, invoiceId],
      )
      const acc = makeAcc({
        getInvoice: vi.fn(async () => ({ id: invoiceId, status: 'draft', invoice_number: 'F-77',
          currency: 'SEK', vat_treatment: null, delivery_country: 'SE', subtotal: 195.60, vat_amount: 48.90, total: 244.50 })),
        markPaid: vi.fn(async () => ({ journal_entry_id: journalId })),
      })
      await autoMarkPaid(pool, acc, {
        storeId: store.id, storeKey: store.key, storeName: 'K4 Test', tz: 'Europe/Stockholm',
        orderCutoff: null, orderWindowEnd: null, dryRun: false, testMode: false, bookingMode: 'auto',
      })

      expect(acc.markSent).toHaveBeenCalledTimes(1)
      expect(acc.markPaid).toHaveBeenCalledTimes(1)
      const row = (await client.query(
        'SELECT state FROM orderbridge.transfers WHERE id = $1::uuid', [transferId])).rows[0]
      expect(row.state).toBe('synced')
      expect(order.psOrderId).toBe(9001)
    })
  })

  it('bookTransferNow: bokar exakt en gång (exportOne + markSent + markPaid), andra anropet nekas', async () => {
    await withRollback(async (client, pool) => {
      const { transferId } = await seedManualTransfer(client)
      const invoiceId = randomUUID()
      const journalId = randomUUID()
      const docId = randomUUID()
      const acc = makeAcc({
        createDraftInvoice: vi.fn(async () => ({ id: invoiceId, status: 'draft', invoice_number: null })),
        getInvoice: vi.fn(async () => ({ id: invoiceId, status: 'draft', invoice_number: 'F-100',
          currency: 'SEK', vat_treatment: null, delivery_country: 'SE', subtotal: 195.60, vat_amount: 48.90, total: 244.50 })),
        markPaid: vi.fn(async () => ({ journal_entry_id: journalId })),
        uploadDocument: vi.fn(async () => ({ id: docId })),
      })

      const first = await bookTransferNow(pool, acc, transferId)
      expect(first.ok).toBe(true)
      expect(first.state).toBe('synced')
      expect(acc.createDraftInvoice).toHaveBeenCalledTimes(1)
      expect(acc.markSent).toHaveBeenCalledTimes(1)
      expect(acc.markPaid).toHaveBeenCalledTimes(1)
      expect(acc.uploadDocument).toHaveBeenCalledTimes(1)
      expect(acc.linkDocument).toHaveBeenCalledTimes(1)

      const row = (await client.query(
        'SELECT state, blocked_reason, accounted_invoice_id FROM orderbridge.transfers WHERE id = $1::uuid',
        [transferId])).rows[0]
      expect(row.state).toBe('synced')
      expect(row.blocked_reason).toBeNull()
      expect(row.accounted_invoice_id).toBe(invoiceId)

      const second = await bookTransferNow(pool, acc, transferId)
      expect(second.ok).toBe(false)
      expect(second.reason).toContain('already booked')
      expect(acc.createDraftInvoice).toHaveBeenCalledTimes(1)
      expect(acc.markPaid).toHaveBeenCalledTimes(1)
    })
  })

  it('bookTransferNow: öppna avvikelser och K9-varningar blockerar före export', async () => {
    await withRollback(async (client, pool) => {
      const { transferId } = await seedManualTransfer(client)
      await client.query(
        `INSERT INTO orderbridge.order_discrepancies (transfer_id, type, severity, details)
         VALUES ($1::uuid, 'payment_mismatch', 'red', '{}'::jsonb)`, [transferId],
      )
      const acc = makeAcc()
      const r1 = await bookTransferNow(pool, acc, transferId)
      expect(r1.ok).toBe(false)
      expect(r1.reason).toContain('open discrepancies')
      expect(acc.createDraftInvoice).not.toHaveBeenCalled()

      await client.query('DELETE FROM orderbridge.order_discrepancies WHERE transfer_id = $1::uuid', [transferId])
      await client.query(
        `UPDATE orderbridge.transfers
            SET vat_snapshot = jsonb_set(vat_snapshot, '{warnings}', '["delivery country missing"]'::jsonb)
          WHERE id = $1::uuid`, [transferId],
      )
      const r2 = await bookTransferNow(pool, acc, transferId)
      expect(r2.ok).toBe(false)
      expect(r2.reason).toContain('open classification warning')
      expect(acc.createDraftInvoice).not.toHaveBeenCalled()
    })
  })

  it('bookTransferNow: K3 test_mode/dry-run och K10 fail-closed blockerar', async () => {
    await withRollback(async (client, pool) => {
      const first = await seedManualTransfer(client, { testMode: true })
      const acc = makeAcc()
      const r1 = await bookTransferNow(pool, acc, first.transferId)
      expect(r1.ok).toBe(false)
      expect(r1.reason).toContain('test_mode')
      expect(acc.createDraftInvoice).not.toHaveBeenCalled()

      const second = await seedManualTransfer(client)
      await client.query(
        `INSERT INTO orderbridge.settings (key, value) VALUES ('dry_run_mode', '{"enabled":true}'::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      )
      const r2 = await bookTransferNow(pool, acc, second.transferId)
      expect(r2.ok).toBe(false)
      expect(r2.reason).toContain('dry-run')
      expect(acc.createDraftInvoice).not.toHaveBeenCalled()

      await client.query("DELETE FROM orderbridge.settings WHERE key = 'dry_run_mode'")
      const invalidInvoiceId = randomUUID()
      const badAcc = makeAcc({
        createDraftInvoice: vi.fn(async () => ({ id: invalidInvoiceId, status: 'draft', invoice_number: null })),
        getInvoice: vi.fn(async () => ({ id: invalidInvoiceId, status: 'draft', invoice_number: 'F-BAD',
          currency: 'SEK', vat_treatment: null, delivery_country: 'SE', subtotal: 100, vat_amount: 10, total: 200 })),
      })
      const r3 = await bookTransferNow(pool, badAcc, second.transferId)
      expect(r3.ok).toBe(false)
      expect(r3.reason).toContain('stämmer inte')
      expect(badAcc.markPaid).not.toHaveBeenCalled()
    })
  })

  it('bookTransferNow: opts testMode/dryRun blockerar innan DB-anrop', async () => {
    const query = vi.fn()
    const acc = makeAcc()
    const pool = { query } as unknown as Pool
    expect((await bookTransferNow(pool, acc, 'id', { testMode: true })).ok).toBe(false)
    expect((await bookTransferNow(pool, acc, 'id', { dryRun: true })).ok).toBe(false)
    expect(query).not.toHaveBeenCalled()
    for (const fn of Object.values(acc)) expect(fn).not.toHaveBeenCalled()
  })

  it('bookPayoutNow: bokar bara vald pending-rad (en i taget) och andra anropet nekas', async () => {
    await withRollback(async (client, pool) => {
      const store = await seedStore(client)
      const p1 = await seedPayout(client, store.id, { suffix: 'one' })
      const p2 = await seedPayout(client, store.id, { suffix: 'two', payoutDate: '2026-12-01' })
      const journalId = randomUUID()
      const docId = randomUUID()
      const acc = makeAcc({
        listTransactions: vi.fn(async () => [{ id: randomUUID(), date: '2026-12-20', amount: 239.03,
          description: 'Stripe payout', journal_entry_id: null }]),
        listFiscalPeriods: vi.fn(async () => [{ id: randomUUID(), period_start: '2026-12-01', period_end: '2026-12-31', status: 'open' }]),
        createJournalEntry: vi.fn(async () => ({ id: journalId, status: 'draft', voucher_series: 'A', voucher_number: 1 })),
        commitJournalEntry: vi.fn(async () => ({ id: journalId, status: 'posted' })),
        uploadDocument: vi.fn(async () => ({ id: docId })),
      })

      const first = await bookPayoutNow(pool, acc, p1.id)
      expect(first.ok).toBe(true)
      expect(first.state).toBe('booked')
      expect(first.journalEntryId).toBe(journalId)
      expect(acc.createJournalEntry).toHaveBeenCalledTimes(1)
      expect(acc.linkTransactionToJournalEntry).toHaveBeenCalledTimes(1)
      expect(acc.uploadDocument).toHaveBeenCalledTimes(1)
      expect(acc.linkDocument).toHaveBeenCalledTimes(1)

      const rows = (await client.query(
        'SELECT id, state, journal_entry_id, document_id FROM orderbridge.stripe_payouts WHERE store_id = $1::uuid ORDER BY stripe_txn_id',
        [store.id])).rows
      const booked = rows.find((r) => r.id === p1.id)!
      const stillNew = rows.find((r) => r.id === p2.id)!
      expect(booked.state).toBe('booked')
      expect(booked.journal_entry_id).toBe(journalId)
      expect(booked.document_id).toBe(docId)
      expect(stillNew.state).toBe('new')
      expect(stillNew.journal_entry_id).toBeNull()

      const listed = await new PostgresRepo(pool).listPayouts()
      expect(listed.find((p) => p.id === p1.id)).toMatchObject({ id: p1.id, state: 'booked' })

      const second = await bookPayoutNow(pool, acc, p1.id)
      expect(second.ok).toBe(false)
      expect(second.reason).toContain('not pending')
      expect(acc.createJournalEntry).toHaveBeenCalledTimes(1)
    })
  })

  it('bookPayoutNow: saknad bankrad, K10-fel och K3 test_mode/dry-run blockerar', async () => {
    await withRollback(async (client, pool) => {
      const store = await seedStore(client)
      const pNoBank = await seedPayout(client, store.id, { suffix: 'nobank', gross: 244.50, payoutDate: '2026-11-20' })
      const accNoBank = makeAcc({ listTransactions: vi.fn(async () => []) })
      const rNoBank = await bookPayoutNow(pool, accNoBank, pNoBank.id)
      expect(rNoBank.ok).toBe(false)
      expect(rNoBank.reason).toContain('no matching unbooked bank transaction')
      expect(accNoBank.createJournalEntry).not.toHaveBeenCalled()

      const pBadMath = await seedPayout(client, store.id, { suffix: 'badmath', gross: 999.00 })
      const accBadMath = makeAcc({
        listTransactions: vi.fn(async () => [{ id: randomUUID(), date: '2026-12-20', amount: 239.03,
          description: 'Stripe payout', journal_entry_id: null }]),
        listFiscalPeriods: vi.fn(async () => [{ id: randomUUID(), period_start: '2026-12-01', period_end: '2026-12-31', status: 'open' }]),
      })
      const rBadMath = await bookPayoutNow(pool, accBadMath, pBadMath.id)
      expect(rBadMath.ok).toBe(false)
      expect(rBadMath.reason).toContain('net+fees != gross')
      expect(accBadMath.createJournalEntry).not.toHaveBeenCalled()

      await client.query('UPDATE orderbridge.stores SET test_mode = true WHERE id = $1::uuid', [store.id])
      const accTest = makeAcc()
      const rTest = await bookPayoutNow(pool, accTest, pNoBank.id)
      expect(rTest.ok).toBe(false)
      expect(rTest.reason).toContain('test_mode')
      expect(accTest.listTransactions).not.toHaveBeenCalled()

      await client.query('UPDATE orderbridge.stores SET test_mode = false WHERE id = $1::uuid', [store.id])
      await client.query(
        `INSERT INTO orderbridge.settings (key, value) VALUES ('dry_run_mode', '{"enabled":true}'::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      )
      const rDry = await bookPayoutNow(pool, accTest, pNoBank.id)
      expect(rDry.ok).toBe(false)
      expect(rDry.reason).toContain('dry-run')
      expect(accTest.listTransactions).not.toHaveBeenCalled()
    })
  })

  it('bookPayoutNow: opts testMode/dryRun blockerar innan DB-anrop', async () => {
    const query = vi.fn()
    const acc = makeAcc()
    const pool = { query } as unknown as Pool
    expect((await bookPayoutNow(pool, acc, 'id', { testMode: true })).ok).toBe(false)
    expect((await bookPayoutNow(pool, acc, 'id', { dryRun: true })).ok).toBe(false)
    expect(query).not.toHaveBeenCalled()
    for (const fn of Object.values(acc)) expect(fn).not.toHaveBeenCalled()
  })
})
