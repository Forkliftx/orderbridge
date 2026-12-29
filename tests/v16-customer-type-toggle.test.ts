/**
 * Verifierar kundtypsläge per butik:
 *  - b2c_only (default) skickar alltid 'individual'
 *  - b2c_b2b använder endast leveransadressens vat_number som markör (company ignoreras)
 *  - business-klassificering: SE => swedish_business, EU => eu_business, övrigt => non_eu_business
 *  - saknat/okänt läge => fail-closed b2c_only
 *  - underlagets belopp/momsrader är identiska oavsett kundtypsläge
 *  - panelens per-butiksinställning och PS 8.2:s saknade tomma nycklar
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import type { AccountedClient } from '../src/accounted/AccountedClient.js'
import type { InvoicePreview } from '../src/domain/classify.js'
import { runMigrations } from '../src/lib/migrationRunner.js'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import type { StoreSettingsView } from '../src/panel/repo.js'
import { buildPanelServer } from '../src/panel/server.js'
import { bookTransferNow, continueTransfer, processOrder, type OrderCtx } from '../src/pipeline/worker.js'
import { normalizePs16Order, normalizePs16Payments, type NormalizedOrder, type NormalizedPayment } from '../src/ps/normalize.js'
import { Ps16Client } from '../src/ps/Ps16Client.js'

const DB_URL = process.env.OB_TEST_DB_URL
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations')
const fixture = (name: string) => JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'),
) as Record<string, any>

const makeOrder = (psOrderId: number, opts: { zeroVat?: boolean } = {}): NormalizedOrder => {
  const order = normalizePs16Order(fixture('ps_order_se_25.json').orders[0])
  order.psOrderId = psOrderId
  order.raw = { ...(order.raw as Record<string, unknown>), id_address_delivery: '1' }
  if (opts.zeroVat) {
    // Exportordrar (DE/NO) ska passera klassificeringen utan momsvarning: PS:s
    // NOK-/exportpriser bär redan 0 % moms, så fixturen görs momsneutral här.
    order.items = order.items.map((item) => ({
      ...item,
      unitPriceInclOre: item.unitPriceExclOre,
      totalInclOre: item.totalExclOre,
      rateBps: 0,
    }))
    order.totalProductsInclOre = order.totalProductsExclOre
    order.totalShippingInclOre = order.totalShippingExclOre
    order.carrierRateBps = 0
    order.totalPaidInclOre = order.totalProductsInclOre + order.totalShippingInclOre - order.totalDiscountOre
    order.totalPaidTaxExclOre = order.totalPaidInclOre
  }
  return order
}

const makePayments = (order: NormalizedOrder): NormalizedPayment[] => {
  const payments = normalizePs16Payments(fixture('ps_payments.json').order_payments)
  return payments.map((p) => ({ ...p, amountOre: order.totalPaidInclOre }))
}

interface AddressInput {
  country?: string | null
  company?: string | null
  vat_number?: string | null
}

const makePs = (address: AddressInput) => ({
  fetchDeliveryCountry: vi.fn(async () => address.country ?? null),
  fetchCustomer: vi.fn(async () => ({ name: 'Test Kund', email: 'test@example.invalid' })),
  fetchDeliveryAddress: vi.fn(async () => ({
    address1: 'Testgatan 1',
    address2: null,
    postcode: '111 22',
    city: 'Teststad',
    country: address.country ?? null,
    phone: null,
    alias: null,
    company: address.company ?? null,
    vat_number: address.vat_number ?? null,
  })),
}) as unknown as Ps16Client

const makeAcc = (opts: { paidInvoice?: boolean } = {}) => {
  const createdCustomers: Array<Record<string, unknown>> = []
  const previews: InvoicePreview[] = []
  const acc = {
    searchCustomers: vi.fn(async () => []),
    createCustomer: vi.fn(async (input: Record<string, unknown>) => {
      createdCustomers.push(input)
      return { id: randomUUID(), name: String(input.name ?? ''), email: (input.email as string | null) ?? null }
    }),
    createDraftInvoice: vi.fn(async (preview: InvoicePreview) => {
      previews.push(preview)
      return { id: randomUUID(), status: 'draft', invoiceNumber: null }
    }),
    getInvoice: vi.fn(async (id: string) => opts.paidInvoice === true
      ? { id, status: 'paid', invoice_number: 'F-V16', currency: 'SEK', vat_treatment: null, delivery_country: 'SE', subtotal: 0, vat_amount: 0, total: 0 }
      : null),
  } as unknown as AccountedClient
  return { acc, createdCustomers, previews }
}

const makeSummary = () => ({ fetched: 1, imported: 1, skipped: 0, blocked: 0, classified: 0, exported: 0, failed: 0 })

describe('V16: hjälpare och PS-quirk', () => {
  it('b2c_only och fail-closed-lägen skickar alltid individual', async () => {
    const { deriveCustomerType } = await import('../src/domain/customerType.js')
    const vat = { vat_number: 'SE556000000001', country: 'SE', company: 'Företag AB' }
    expect(deriveCustomerType('b2c_only', vat)).toBe('individual')
    expect(deriveCustomerType(null, vat)).toBe('individual')
    expect(deriveCustomerType(undefined, vat)).toBe('individual')
    expect(deriveCustomerType('okänt_läge', vat)).toBe('individual')
  })

  it('endast vat_number är markör — company ignoreras; SE/EU/non-EU klassas rätt', async () => {
    const { deriveCustomerType } = await import('../src/domain/customerType.js')
    expect(deriveCustomerType('b2c_b2b', { vat_number: null, company: 'Privatperson AB', country: 'SE' })).toBe('individual')
    expect(deriveCustomerType('b2c_b2b', { vat_number: 'SE556000000001', country: 'SE' })).toBe('swedish_business')
    expect(deriveCustomerType('b2c_b2b', { vat_number: 'DE123456789', country: 'DE' })).toBe('eu_business')
    expect(deriveCustomerType('b2c_b2b', { vat_number: 'NO123456789MVA', country: 'NO' })).toBe('non_eu_business')
    expect(deriveCustomerType('b2c_b2b', { vat_number: 'GB123456789', country: 'GB' })).toBe('non_eu_business')
  })

  it('Ps16Client: PS 8.2 saknade tomma nycklar och PS 1.6 tomma strängar => null', async () => {
    let emptyStrings = false
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url)
      if (u.includes('/api/addresses')) {
        const address = emptyStrings
          ? { id_country: '1', address1: 'A', address2: '', postcode: '1', city: 'C', company: '', vat_number: '' }
          : { id_country: '1', address1: 'A', postcode: '1', city: 'C' }
        return new Response(JSON.stringify({ addresses: [address] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (u.includes('/api/countries')) {
        return new Response(JSON.stringify({ countries: [{ iso_code: 'SE' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      throw new Error(`oväntad URL ${u}`)
    }))
    try {
      const client = new Ps16Client({ url: 'https://ps.invalid', apiKey: 'k', currencyIso: 'SEK' })
      expect(await client.fetchDeliveryAddress(1)).toMatchObject({ company: null, vat_number: null, country: 'SE' })
      emptyStrings = true
      expect(await client.fetchDeliveryAddress(1)).toMatchObject({ company: null, vat_number: null, country: 'SE' })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('V16: panel — kundtypsläge per butik', () => {
  const cfg = { password: 'hemligt', sessionSecret: 's' }
  const login = async (app: ReturnType<typeof buildPanelServer>) => {
    const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
    const cookie = r.cookies.find((c) => c.name === 'ob_session')
    return { cookieHeader: `ob_session=${cookie?.value}`, csrf: r.json().csrfToken as string }
  }
  const seedStore = (repo: MemoryRepo, overrides: Partial<StoreSettingsView> = {}) => {
    repo.seedStoreSettings({
      id: 's1', key: 'v16-store', name: 'V16 Store', test_mode: false,
      customer_type_mode: 'b2c_only',
      order_cutoff: null, order_window_end: null, payout_cutoff: null, payout_window_end: null,
      stripe_key_env: null, ps_key_env: null,
      stripe_key_pattern: 'OB_STRIPE_KEY_V16_STORE', ps_key_pattern: 'OB_PS_KEY_V16_STORE',
      stripe_key_status: 'missing', ps_key_status: 'missing', ps_url: 'https://example.invalid',
      ...overrides,
    })
  }

  it('listar, uppdaterar och validerar customer_type_mode via befintlig butiksväg', async () => {
    const repo = new MemoryRepo()
    seedStore(repo)
    const app = buildPanelServer(repo, cfg)
    const h = await login(app)
    const list = () => app.inject({ method: 'GET', url: '/api/settings/stores', headers: { cookie: h.cookieHeader } })
    const post = (payload: unknown) => app.inject({
      method: 'POST', url: '/api/settings/stores/s1',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: payload as Record<string, unknown>,
    })

    expect((await list()).json().find((s: { id: string }) => s.id === 's1').customer_type_mode).toBe('b2c_only')
    expect((await post({ customer_type_mode: 'b2c_b2b' })).statusCode).toBe(200)
    expect((await list()).json().find((s: { id: string }) => s.id === 's1').customer_type_mode).toBe('b2c_b2b')
    expect((await post({ customer_type_mode: 'något_annat' })).statusCode).toBe(400)
    expect((await list()).json().find((s: { id: string }) => s.id === 's1').customer_type_mode).toBe('b2c_b2b')
  })

  it('UI:t har per-butiks select med svenska etiketter och förklaring', () => {
    const html = fs.readFileSync(path.join(__dirname, '../src/panel/public/index.html'), 'utf8')
    expect(html).toContain('Kundtypsläge')
    expect(html).toContain('class="f-ctm"')
    expect(html).toContain("t('settings.customer_type.b2c')")
    expect(html).toContain("t('settings.customer_type.b2c_b2b')")
    expect(html).toContain('"settings.customer_type.b2c": "Endast B2C"')
    expect(html).toContain('"settings.customer_type.b2c_b2b": "B2C+B2B"')
    expect(html).toContain('body.customer_type_mode = tr.querySelector(\'.f-ctm\').value')
    expect(html).toContain('company räknas inte')
  })
})

describe.skipIf(!DB_URL)('V16: Postgres + worker — kundtypsbeteende', () => {
  const dbUrl = DB_URL as string

  beforeAll(async () => {
    const pool = new Pool({ connectionString: dbUrl, max: 1 })
    try {
      await runMigrations(pool, { migrationsDir: MIGRATIONS_DIR })
    } finally {
      await pool.end()
    }
  })

  async function withRollback(fn: (pool: Pool) => Promise<void>): Promise<void> {
    const rawPool = new Pool({ connectionString: dbUrl, max: 1 })
    const client: PoolClient = await rawPool.connect()
    try {
      await client.query('BEGIN')
      // processOrder/saveOrder kräver en Pool vars connect() ger en client. I
      // withRollback ska alla anrop ändå gå på samma redan öppna transaktion.
      const query = client.query.bind(client)
      const transactionPool = {
        query,
        connect: async () => ({ query, release: () => undefined }),
      } as unknown as Pool
      await fn(transactionPool)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
      await rawPool.end()
    }
  }

  async function seedStore(pool: Pool, mode?: string) {
    const key = `v16-${randomUUID().slice(0, 8)}`
    const r = mode === undefined
      ? await pool.query(
        `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc, currency)
         VALUES ($1, 'V16 Test', 'https://example.invalid', '\\x00'::bytea, 'SEK')
         RETURNING id, customer_type_mode`,
        [key])
      : await pool.query(
        `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc, currency, customer_type_mode)
         VALUES ($1, 'V16 Test', 'https://example.invalid', '\\x00'::bytea, 'SEK', $2)
         RETURNING id, customer_type_mode`,
        [key, mode])
    return { id: String(r.rows[0].id), key, customer_type_mode: String(r.rows[0].customer_type_mode) }
  }

  async function runExport(pool: Pool, opts: {
    modeInDb?: string
    ctxMode?: string | null
    address: AddressInput
    order?: NormalizedOrder
    psOrderId?: number
    zeroVat?: boolean
    bookingMode?: 'auto' | 'approve'
  }) {
    const store = await seedStore(pool, opts.modeInDb)
    const order = opts.order ?? makeOrder(opts.psOrderId ?? 9001, { zeroVat: opts.zeroVat === true })
    const payments = makePayments(order)
    const ps = makePs(opts.address)
    const { acc, createdCustomers, previews } = makeAcc()
    const repo = new PostgresRepo(pool)
    const customerTypeMode = 'ctxMode' in opts ? opts.ctxMode : store.customer_type_mode
    const ctx: OrderCtx = {
      tz: 'Europe/Stockholm',
      storeId: store.id,
      storeKey: store.key,
      storeName: 'V16 Test',
      customerTypeMode,
      storeCurrency: 'SEK',
      order,
      payments,
      ps,
      acc,
      dryRun: false,
      cfg: {} as OrderCtx['cfg'],
      bookingMode: opts.bookingMode ?? 'auto',
      summary: makeSummary(),
    }
    await processOrder(pool, repo, ctx)
    const tr = (await pool.query(
      'SELECT id, vat_snapshot FROM orderbridge.transfers WHERE store_id = $1::uuid AND ps_order_id = $2',
      [store.id, order.psOrderId])).rows[0]
    return { store, order, payments, ps, acc, repo, ctx, createdCustomers, previews, transferId: tr?.id as string | undefined, snapshot: tr?.vat_snapshot as Record<string, unknown> | undefined }
  }

  it('a) b2c_only + ifyllt vat_number => individual', async () => {
    await withRollback(async (pool) => {
      const r = await runExport(pool, {
        modeInDb: 'b2c_only',
        address: { country: 'SE', vat_number: 'SE556000000001' },
        psOrderId: 9601,
      })
      expect(r.createdCustomers[0]?.customer_type).toBe('individual')
    })
  })

  it('b) b2c_b2b + vat_number + SE => swedish_business', async () => {
    await withRollback(async (pool) => {
      const r = await runExport(pool, {
        modeInDb: 'b2c_b2b',
        address: { country: 'SE', vat_number: 'SE556000000001' },
        psOrderId: 9602,
      })
      expect(r.createdCustomers[0]?.customer_type).toBe('swedish_business')
    })
  })

  it('c) b2c_b2b + vat_number + EU-land (DE) => eu_business', async () => {
    await withRollback(async (pool) => {
      const r = await runExport(pool, {
        modeInDb: 'b2c_b2b',
        address: { country: 'DE', vat_number: 'DE123456789' },
        psOrderId: 9603,
        zeroVat: true,
      })
      expect(r.createdCustomers[0]?.customer_type).toBe('eu_business')
    })
  })

  it('d) b2c_b2b + vat_number + NO => non_eu_business', async () => {
    await withRollback(async (pool) => {
      const r = await runExport(pool, {
        modeInDb: 'b2c_b2b',
        address: { country: 'NO', vat_number: 'NO123456789MVA' },
        psOrderId: 9604,
        zeroVat: true,
      })
      expect(r.createdCustomers[0]?.customer_type).toBe('non_eu_business')
    })
  })

  it('e) b2c_b2b + tomt vat_number + ifyllt company => individual (STRICT VAT)', async () => {
    await withRollback(async (pool) => {
      const r = await runExport(pool, {
        modeInDb: 'b2c_b2b',
        address: { country: 'SE', company: 'Privatpersonens Company AB', vat_number: null },
        psOrderId: 9605,
      })
      expect(r.createdCustomers[0]?.customer_type).toBe('individual')
    })
  })

  it('f) saknat/NULL/okänt läge => b2c_only-beteende (fail-closed) + DB-default/check', async () => {
    await withRollback(async (pool) => {
      const fromDefault = await runExport(pool, {
        address: { country: 'SE', vat_number: 'SE556000000001' },
        psOrderId: 9606,
      })
      expect(fromDefault.store.customer_type_mode).toBe('b2c_only')
      expect(fromDefault.createdCustomers[0]?.customer_type).toBe('individual')

      const fromNull = await runExport(pool, {
        modeInDb: 'b2c_b2b',
        ctxMode: null,
        address: { country: 'SE', vat_number: 'SE556000000001' },
        psOrderId: 9607,
      })
      expect(fromNull.createdCustomers[0]?.customer_type).toBe('individual')

      const fromUnknown = await runExport(pool, {
        modeInDb: 'b2c_b2b',
        ctxMode: 'okänt_läge',
        address: { country: 'SE', vat_number: 'SE556000000001' },
        psOrderId: 9608,
      })
      expect(fromUnknown.createdCustomers[0]?.customer_type).toBe('individual')

      await expect(pool.query(
        "UPDATE orderbridge.stores SET customer_type_mode = 'inte_ett_läge' WHERE id = $1::uuid",
        [fromDefault.store.id])).rejects.toThrow(/stores_customer_type_mode_check|check constraint/i)
    })
  })

  it('g) INVARIANT: underlagets belopp/momsrader är identiska oavsett kundtypsläge', async () => {
    await withRollback(async (pool) => {
      const order = makeOrder(9610)
      const address = { country: 'SE', company: 'Företag AB', vat_number: 'SE556000000001' }
      const b2c = await runExport(pool, { modeInDb: 'b2c_only', address, order, psOrderId: 9610 })
      const b2b = await runExport(pool, { modeInDb: 'b2c_b2b', address, order, psOrderId: 9610 })

      expect(b2c.createdCustomers[0]?.customer_type).toBe('individual')
      expect(b2b.createdCustomers[0]?.customer_type).toBe('swedish_business')
      expect(b2c.previews[0]).toEqual(b2b.previews[0])
      const withoutTimestamp = (snapshot: Record<string, unknown> | undefined) => {
        const { classifiedAt: _classifiedAt, ...rest } = snapshot ?? {}
        return rest
      }
      expect(withoutTimestamp(b2c.snapshot)).toEqual(withoutTimestamp(b2b.snapshot))
    })
  })

  it('continueTransfer läser butikens kundtypsläge (andra call-siten)', async () => {
    await withRollback(async (pool) => {
      const first = await runExport(pool, {
        modeInDb: 'b2c_b2b',
        address: { country: 'SE', vat_number: 'SE556000000001' },
        psOrderId: 9620,
        bookingMode: 'approve',
      })
      expect(first.createdCustomers).toHaveLength(0)
      const next = { ...makeAcc(), previews: [] }
      const ctx: OrderCtx = {
        ...first.ctx, acc: next.acc, bookingMode: 'auto', summary: makeSummary(),
      }
      await continueTransfer(pool, first.repo, ctx)
      expect(next.createdCustomers[0]?.customer_type).toBe('swedish_business')
    })
  })

  it('bookTransferNow läser butikens kundtypsläge via stores-join (tredje call-siten)', async () => {
    await withRollback(async (pool) => {
      const first = await runExport(pool, {
        modeInDb: 'b2c_b2b',
        address: { country: 'SE', vat_number: 'SE556000000001' },
        psOrderId: 9621,
        bookingMode: 'approve',
      })
      expect(first.transferId).toBeTruthy()
      const manual = makeAcc({ paidInvoice: true })
      const result = await bookTransferNow(pool, manual.acc, first.transferId!)
      expect(result.ok).toBe(true)
      expect(manual.createdCustomers[0]?.customer_type).toBe('swedish_business')
    })
  })
})
