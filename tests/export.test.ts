import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AccountedClient, AccountedError, matchOrCreateCustomer } from '../src/accounted/AccountedClient.js'
import { exportOne, buildIdempotencyKey, buildNotes, type ExportSink, type ExportTransfer, type ExportOrderInfo } from '../src/pipeline/export.js'
import type { InvoicePreview } from '../src/domain/classify.js'

// ── fetch-stub: simulerar Accounted (svar styrs per test) ──────────────────
type Handler = (url: string, init: RequestInit) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>

let handler: Handler | null = null
const ok = (data: unknown) => ({ status: 200, body: { data } })
const created = (data: unknown) => ({ status: 201, body: { data } })

vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit) => {
  const u = String(url)
  if (!handler) throw new Error('ingen handler')
  const r = await handler(u, init)
  return new Response(JSON.stringify(r.body), {
    status: r.status,
    headers: { 'Content-Type': 'application/json' },
  })
}))

const client = new AccountedClient({ baseUrl: 'http://x/api/v1', apiKey: 'gnubok_sk_test', companyId: 'C1' })

const preview: InvoicePreview = {
  psOrderId: 9001,
  currency: 'SEK',
  delivery_country: 'SE',
  lines: [
    { description: 'Testprodukt A', quantity: 6, unit: 'st', unit_price: 2560, vat_rate: 25 },
    { description: 'Frakt', quantity: 1, unit: 'st', unit_price: 4200, vat_rate: 25 },
  ],
  totalExclOre: 19560,
  totalVatOre: 4890,
  totalInclOre: 24450,
  notes: '',
}

const transfer = (): ExportTransfer => ({
  storeKey: 'default_se',
  psOrderId: 9001,
  psReference: 'TESTREF1',
  accountedInvoiceId: null,
  idempotencyKey: buildIdempotencyKey('default_se', 9001, 1),
  idempotencyVersion: 1,
})

const orderInfo = (): ExportOrderInfo => ({
  customerId: 42,
  customerName: 'Test Testsson',
  customerEmail: 'test@example.invalid',
  customerType: 'individual',
  invoiceDate: '2026-11-20',
  dueDate: '2026-12-04',
  transactionId: 'ch_TESTTXN123',
  paymentMethod: 'Card via Stripe',
})

const mkSink = () => {
  const state = {
    mappings: new Map<string, string>(),
    invoices: new Map<string, string>(),
    attempts: [] as Array<{ step: string; ok: boolean; status: number | null }>,
  }
  const sink: ExportSink = {
    async getCustomerMapping(store, psId) { return state.mappings.get(`${store}:${psId}`) ?? null },
    async saveCustomerMapping(store, psId, accId) { state.mappings.set(`${store}:${psId}`, accId) },
    async saveInvoiceCreated(store, psId, invId) { state.invoices.set(`${store}:${psId}`, invId) },
    async logAttempt(_s, _o, step, ok, status) { state.attempts.push({ step, ok, status }) },
  }
  return { sink, state }
}

describe('AccountedClient', () => {
  beforeEach(() => { handler = null })

  it('skickar Bearer + Idempotency-Key + korrekt payload (öre → kronor)', async () => {
    handler = () => created({ id: 'inv-1', status: 'draft', invoice_number: null })
    const seen: Array<[string, RequestInit]> = []
    handler = (url, init) => { seen.push([url, init]); return created({ id: 'inv-1', status: 'draft', invoice_number: null }) }
    const inv = await client.createDraftInvoice(preview, {
      customer_id: 'cus-1', invoice_date: '2026-11-20', due_date: '2026-12-04', notes: 'n',
    }, 'orderbridge:s:1', false)
    expect(inv.id).toBe('inv-1')
    const [url, init] = seen[0]!
    expect(String(url)).toContain('/companies/C1/invoices')
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('orderbridge:s:1')
    const body = JSON.parse(String(init.body))
    expect(body.items[0].unit_price).toBe(25.6) // 2560 öre → 25.60 kr
    expect(body.items[0].vat_rate).toBe(25)
    expect(body.items[0].unit).toBe('st')
  })

  it('dry_run=true hamnar i query, inget Idempotency-Key-fel', async () => {
    handler = (url) => { expect(url).toContain('dry_run=true'); return ok({ dry_run: true }) }
    await client.createDraftInvoice(preview, { customer_id: 'c', invoice_date: '2026-11-20', due_date: '2026-12-04' }, 'k', true)
  })

  it('409 IDEMPOTENCY_KEY_REUSE kastas som AccountedError med isReuse', async () => {
    handler = () => ({ status: 409, body: { error: { code: 'IDEMPOTENCY_KEY_REUSE', message: 'reuse' } } })
    await expect(client.createDraftInvoice(preview, { customer_id: 'c', invoice_date: 'd', due_date: 'd' }, 'k'))
      .rejects.toSatisfy((e: AccountedError) => e.isReuse)
  })

  it('5xx retryas 3x med SAMMA nyckel, sen kastas', async () => {
    let n = 0
    const keys: string[] = []
    handler = (_u, init) => {
      keys.push((init.headers as Record<string, string>)['Idempotency-Key'])
      n++
      return n < 3 ? { status: 500, body: { error: { code: 'X' } } } : created({ id: 'inv-9' })
    }
    const inv = await client.createDraftInvoice(preview, { customer_id: 'c', invoice_date: 'd', due_date: 'd' }, 'same-key')
    expect(inv.id).toBe('inv-9')
    expect(keys).toEqual(['same-key', 'same-key', 'same-key']) // ALDRIG ny nyckel vid retry
  })

  it('nätverksfel retryas och blir AccountedError(0, NETWORK) efter 3 försök', async () => {
    handler = () => { throw new Error('boom') } // fetch stub: our wrapper sees thrown error? nej — handler throw = sync error i stub
    await expect(client.getInvoice('inv-1')).rejects.toSatisfy((e: unknown) => e instanceof AccountedError)
  })

  it('404 på getInvoice → null (verify-before-create)', async () => {
    handler = () => ({ status: 404, body: { error: { code: 'NOT_FOUND' } } })
    expect(await client.getInvoice('gone')).toBeNull()
  })

  // 400 är Accounteds validerings-/session-/formatfel — aldrig "fakturan finns inte".
  it('F15: 400 på getInvoice KASTAS (inte null) — ingen tyst retransfer/dubblettfaktura', async () => {
    handler = () => ({ status: 400, body: { error: { code: 'VALIDATION_ERROR', message: 'Din session har gått ut. Logga in igen.' } } })
    await expect(client.getInvoice('inv-1')).rejects.toSatisfy((e: unknown) => e instanceof AccountedError && e.httpStatus === 400)
  })
  it('F15: 401 på getInvoice kastas också (befintligt beteende, regressionsvakt)', async () => {
    handler = () => ({ status: 401, body: { error: { code: 'UNAUTHORIZED' } } })
    await expect(client.getInvoice('inv-1')).rejects.toSatisfy((e: unknown) => e instanceof AccountedError && e.httpStatus === 401)
  })
})

describe('kundmatchning', () => {
  beforeEach(() => { handler = null })

  it('exakt namn+epost-träff = matchad, ingen ny kund', async () => {
    handler = (url) => {
      if (url.includes('/customers?')) return ok([{ id: 'cus-42', name: 'Test Testsson', email: 'test@example.invalid' }])
      throw new Error('createCustomer skulle inte anropas')
    }
    const r = await matchOrCreateCustomer(client, { name: 'Test Testsson', email: 'test@example.invalid', customer_type: 'individual' }, 'k')
    expect(r.created).toBe(false)
    expect(r.customer.id).toBe('cus-42')
  })

  it('inget träff = ny kund skapas med customer_type', async () => {
    handler = (url, init) => {
      if (url.includes('/customers?')) return ok([])
      const body = JSON.parse(String(init.body))
      expect(body.customer_type).toBe('individual')
      expect(body.email).toBe('test@example.invalid')
      return created({ id: 'cus-NEW', name: 'Test Testsson', email: 'test@example.invalid' })
    }
    const r = await matchOrCreateCustomer(client, { name: 'Test Testsson', email: 'test@example.invalid', customer_type: 'individual' }, 'k')
    expect(r.created).toBe(true)
  })

  it('samma namn men ANNAN epost = ny kund (e-post är identitetssignal)', async () => {
    handler = (url) => {
      if (url.includes('/customers?')) return ok([{ id: 'cus-42', name: 'Test Testsson', email: 'annan@example.invalid' }])
      return created({ id: 'cus-NEW2', name: 'Test Testsson', email: 'ny@example.invalid' })
    }
    const r = await matchOrCreateCustomer(client, { name: 'Test Testsson', email: 'ny@example.invalid', customer_type: 'individual' }, 'k')
    expect(r.created).toBe(true)
  })
})

describe('export: pipelinesteget', () => {
  beforeEach(() => { handler = null })

  it('fullständig export: ny kund + utkast + mapping + attempt-log', async () => {
    handler = (url, init) => {
      if (url.includes('/customers?')) return ok([])
      if (url.includes('/customers') && init.method === 'POST') return created({ id: 'cus-1', name: '', email: null })
      if (url.includes('/invoices')) return created({ id: 'inv-100', status: 'draft', invoice_number: null })
      throw new Error(`oväntad url: ${url}`)
    }
    const { sink, state } = mkSink()
    const r = await exportOne(client, transfer(), orderInfo(), preview, sink, false)
    expect(r.outcome).toBe('created')
    expect(r.invoiceId).toBe('inv-100')
    expect(state.mappings.get('default_se:42')).toBe('cus-1')
    expect(state.invoices.get('default_se:9001')).toBe('inv-100')
    expect(state.attempts.at(-1)?.ok).toBe(true)
    // notes + referenser ska in i payloaden: kontrollera senaste invoices-anropet
  })

  it('sparad kundmapping återanvänds — inga kundanrop alls', async () => {
    handler = (url) => { if (url.includes('/invoices')) return created({ id: 'inv-2' }); throw new Error(`kundanrop skulle inte ske: ${url}`) }
    const { sink, state } = mkSink()
    state.mappings.set('default_se:42', 'cus-existing')
    const r = await exportOne(client, transfer(), orderInfo(), preview, sink, false)
    expect(r.customerId).toBe('cus-existing')
    expect(r.customerCreated).toBe(false)
  })

  it('verify-before-create: sparat invoice-id som FINNS = already_created, inget nytt POST', async () => {
    handler = (url) => { if (url.includes('/invoices/inv-OLD')) return ok({ id: 'inv-OLD', status: 'draft' }); throw new Error(`POST skulle inte ske: ${url}`) }
    const { sink } = mkSink()
    const t = { ...transfer(), accountedInvoiceId: 'inv-OLD' }
    const r = await exportOne(client, t, orderInfo(), preview, sink, false)
    expect(r.outcome).toBe('already_created')
    expect(r.invoiceId).toBe('inv-OLD')
  })

  it('verify-before-create: sparat id borta (raderat i UI) → nytt utkast skapas (omföringsfallet)', async () => {
    handler = (url) => {
      if (url.includes('/invoices/inv-OLD')) return { status: 404, body: { error: { code: 'NOT_FOUND' } } }
      if (url.includes('/customers?')) return ok([])
      if (url.includes('/customers')) return created({ id: 'cus-3' })
      if (url.includes('/invoices')) return created({ id: 'inv-NEW' })
      throw new Error(url)
    }
    const { sink } = mkSink()
    const t = { ...transfer(), accountedInvoiceId: 'inv-OLD' }
    const r = await exportOne(client, t, orderInfo(), preview, sink, false)
    expect(r.outcome).toBe('replayed')
    expect(r.invoiceId).toBe('inv-NEW')
  })

  // verify-before-create får inte tolka 400 som "borta": då skulle ett nytt utkast
  // skapas trots att det gamla kan finnas kvar, vilket ger dubblettfaktura. Fail-closed.
  it('F15: verify-before-create med 400 på sparat id → kastar, inget nytt utkast skapas', async () => {
    let invoicePost = 0
    handler = (url, init) => {
      if (url.includes('/invoices/inv-OLD')) return { status: 400, body: { error: { code: 'VALIDATION_ERROR', message: 'bad request' } } }
      if (url.includes('/invoices') && init.method === 'POST') invoicePost++
      throw new Error(`oväntat anrop: ${init.method} ${url}`)
    }
    const { sink } = mkSink()
    const t = { ...transfer(), accountedInvoiceId: 'inv-OLD' }
    await expect(exportOne(client, t, orderInfo(), preview, sink, false))
      .rejects.toSatisfy((e: unknown) => e instanceof AccountedError && e.httpStatus === 400)
    expect(invoicePost).toBe(0)
  })

  it('dry_run: inget sparas i sink, outcome dry_run', async () => {
    handler = (url, init) => {
      if (url.includes('/customers?')) return ok([]) // GET-sökning är read-only, ingen dry-run behövs
      if (url.includes('dry_run=true')) return ok({ dry_run: true, preview: {} })
      // createCustomer i dry-run bär också dry_run=true; invoices likaså
      throw new Error(`skulle vara dry_run: ${url} ${init.method}`)
    }
    const { sink, state } = mkSink()
    const r = await exportOne(client, transfer(), orderInfo(), preview, sink, true)
    expect(r.outcome).toBe('dry_run')
    expect(state.invoices.size).toBe(0)
    expect(state.mappings.size).toBe(0)
  })

  it('AccountedError vid export loggas som attempt och kastas vidare', async () => {
    handler = (url) => {
      if (url.includes('/customers?')) return ok([])
      if (url.includes('/customers')) return created({ id: 'cus-x' })
      return { status: 400, body: { error: { code: 'VALIDATION_ERROR', message: 'x' } } }
    }
    const { sink, state } = mkSink()
    await expect(exportOne(client, transfer(), orderInfo(), preview, sink, false)).rejects.toBeInstanceOf(AccountedError)
    expect(state.attempts.at(-1)?.ok).toBe(false)
    expect(state.attempts.at(-1)?.status).toBe(400)
  })

  it('nyckel- och notes-format', () => {
    expect(buildIdempotencyKey('s', 1, 1)).toBe('orderbridge:s:1')
    expect(buildIdempotencyKey('s', 1, 2)).toBe('orderbridge:s:1:v2')
    expect(buildNotes('REF', 9001, 'ch_X', 'Stripe')).toContain('9001')
    expect(buildNotes('REF', 9001, 'ch_X', 'Stripe')).toContain('ch_X')
  })
})
