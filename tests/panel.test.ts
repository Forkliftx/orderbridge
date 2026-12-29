import { describe, it, expect, beforeEach } from 'vitest'
import { buildPanelServer } from '../src/panel/server.js'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
// Förväntade kalenderdagar ska ligga i installationens tidszon — aldrig UTC
import { todayIn } from '../src/lib/seTime.js'
import type { TransferView } from '../src/panel/repo.js'

const cfg = { password: 'hemligt', sessionSecret: 's' }

const mkApp = () => {
  const repo = new MemoryRepo()
  const app = buildPanelServer(repo, cfg)
  return { repo, app }
}

/** Login och returnera cookies+csrf för vidare anrop. */
async function login(app: ReturnType<typeof buildPanelServer>) {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
  const cookie = (r.cookies[0]?.name === 'ob_session' ? r.cookies[0] : r.cookies.find((c: { name: string }) => c.name === 'ob_session'))
  const csrf = r.json().csrfToken
  const cookieHeader = `ob_session=${cookie?.value}`
  return { cookieHeader, csrf }
}

const seedBlocked = (repo: MemoryRepo, overrides: Partial<TransferView> = {}) => repo.seed({
  id: 't1', psOrderId: 9001, psReference: 'REF1', state: 'blocked',
  blockedReason: 'payment_mismatch',
  discrepancies: [{ type: 'payment_mismatch', severity: 'red', details: {}, resolvedAt: null }],
  snapshot: { psOrderId: 9001, classifiedAt: '', deliveryCountry: 'SE', exportOrder: false,
    lines: [{ kind: 'product', description: 'Testprodukt A', quantity: 6, unitPriceExclOre: 2560, lineTotalExclOre: 15360, rateBps: 2500, vatAmountOre: 3840, lineTotalInclOre: 19200, basis: 'od:1' }],
    totalExclOre: 19560, totalVatOre: 4890, totalInclOre: 24450, orderTotalPaidInclOre: 24450, warnings: [] },
  totalPaidInclOre: 24450,
  payments: [{ id: 'pay-1', method: 'Card', transactionId: 'ch_X', amountOre: 24450, date: '' }],
  ...overrides,
})

describe('panel: auth + CSRF', () => {
  let app: ReturnType<typeof buildPanelServer>
  let repo: MemoryRepo
  beforeEach(() => { ({ repo, app } = mkApp()) })

  it('utan login = 401 på alla GET', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/dashboard' })
    expect(r.statusCode).toBe(401)
  })
  it('fel lösenord = 401; rate-limit efter 10 försök/min', async () => {
    for (let i = 0; i < 10; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'fel' } })
      expect(r.statusCode).toBe(401)
    }
    const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
    expect(r.statusCode).toBe(429) // rätt lösenord men rate-limitad
  })
  it('POST utan CSRF-token = 403 även med giltig session', async () => {
    const { cookieHeader } = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/retry', headers: { cookie: cookieHeader } })
    expect(r.statusCode).toBe(403)
  })
  it('GET med giltig session funkar', async () => {
    const { cookieHeader } = await login(app)
    const r = await app.inject({ method: 'GET', url: '/api/dashboard', headers: { cookie: cookieHeader } })
    expect(r.statusCode).toBe(200)
  })
  it('session- och CSRF-tokens är 32 slumpbytes i hex', async () => {
    const first = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
    const second = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
    const firstCookie = first.cookies.find((c) => c.name === 'ob_session')?.value ?? ''
    const secondCookie = second.cookies.find((c) => c.name === 'ob_session')?.value ?? ''
    const [firstSessionId, firstSessionSig] = firstCookie.split('.')
    const [secondSessionId, secondSessionSig] = secondCookie.split('.')
    const hex32 = /^[0-9a-f]{64}$/
    expect(firstSessionId).toMatch(hex32)
    expect(firstSessionSig).toMatch(hex32)
    expect(secondSessionId).toMatch(hex32)
    expect(secondSessionSig).toMatch(hex32)
    expect(first.json().csrfToken).toMatch(hex32)
    expect(second.json().csrfToken).toMatch(hex32)
    expect(firstSessionId).not.toBe(secondSessionId)
    expect(first.json().csrfToken).not.toBe(second.json().csrfToken)
  })
  it('session-cookien kräver giltig HMAC-signatur', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
    const signed = r.cookies.find((c) => c.name === 'ob_session')?.value ?? ''
    const rawToken = signed.split('.')[0]
    const raw = await app.inject({ method: 'GET', url: '/api/dashboard', headers: { cookie: `ob_session=${rawToken}` } })
    expect(raw.statusCode).toBe(401)
    const tampered = `${signed.slice(0, -1)}${signed.endsWith('0') ? '1' : '0'}`
    const bad = await app.inject({ method: 'GET', url: '/api/dashboard', headers: { cookie: `ob_session=${tampered}` } })
    expect(bad.statusCode).toBe(401)
  })
  it('session-cookien får Secure endast när trafiken går via HTTPS', async () => {
    const httpApp = mkApp().app
    const http = await httpApp.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
    expect(http.cookies.find((c) => c.name === 'ob_session')?.secure).toBeFalsy()

    const httpsApp = mkApp().app
    httpsApp.addHook('onRequest', async (req) => {
      Object.defineProperty(req, 'protocol', { value: 'https', configurable: true })
    })
    const https = await httpsApp.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
    expect(https.cookies.find((c) => c.name === 'ob_session')?.secure).toBe(true)
  })
})

describe('panel: retry/unblock/avvikelser', () => {
  let app: ReturnType<typeof buildPanelServer>
  let repo: MemoryRepo
  beforeEach(() => { ({ repo, app } = mkApp()) })

  it('retry på failed → föregående state', async () => {
    repo.seed({ id: 't1', psOrderId: 1, state: 'failed', priorState: 'classified' })
    const { cookieHeader, csrf } = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/retry', headers: { cookie: cookieHeader, 'x-csrf-token': csrf } })
    expect(r.statusCode).toBe(200)
    expect(r.json().newState).toBe('classified')
  })
  it('retry på icke-failed = 409', async () => {
    repo.seed({ id: 't2', psOrderId: 2, state: 'synced' })
    const { cookieHeader, csrf } = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t2/retry', headers: { cookie: cookieHeader, 'x-csrf-token': csrf } })
    expect(r.statusCode).toBe(409)
  })
  it('unblock vägrar med olöst RÖD avvikelse', async () => {
    seedBlocked(repo)
    const { cookieHeader, csrf } = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/unblock', headers: { cookie: cookieHeader, 'x-csrf-token': csrf } })
    expect(r.statusCode).toBe(409)
    expect(r.json().reason).toContain('red')
  })
  it('kvitta röd avvikelse → unblock OK → classified', async () => {
    seedBlocked(repo)
    const { cookieHeader, csrf } = await login(app)
    const discId = repo.transfers.get('t1')!.discrepancies[0]!.id
    const r1 = await app.inject({ method: 'POST', url: `/api/transfers/t1/discrepancies/${discId}/resolve`, headers: { cookie: cookieHeader, 'x-csrf-token': csrf } })
    expect(r1.statusCode).toBe(200)
    const r2 = await app.inject({ method: 'POST', url: '/api/transfers/t1/unblock', headers: { cookie: cookieHeader, 'x-csrf-token': csrf } })
    expect(r2.statusCode).toBe(200)
    const t = await repo.getTransfer('t1')
    expect(t?.state).toBe('classified')
  })
})

describe('panel: välj betalningsrader (PS 8.x dubbelregistrering)', () => {
  let app: ReturnType<typeof buildPanelServer>
  let repo: MemoryRepo
  beforeEach(() => { ({ repo, app } = mkApp()) })

  /** Två betalningsrader à 340 kr för ordertotal 340 kr: en med txn-id och en
   *  dubblett utan. Röd payment_mismatch + gul missing_txn_id. */
  const seedDouble = () => seedBlocked(repo, {
    id: 't1', totalPaidInclOre: 34000,
    discrepancies: [
      { type: 'payment_mismatch', severity: 'red', details: {}, resolvedAt: null },
      { type: 'missing_txn_id', severity: 'yellow', details: {}, resolvedAt: null },
    ],
    payments: [
      { id: 'pay-1', method: ' via Stripe', transactionId: 'ch_X', amountOre: 34000, date: '2026-11-16' },
      { id: 'pay-2', method: 'Stripe payment module', transactionId: null, amountOre: 34000, date: '2026-11-16' },
    ],
  })

  it('välja raden med txn-id: kvittar avvikelser + state validated + payments filtrerade', async () => {
    seedDouble()
    const { cookieHeader, csrf } = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/select-payments',
      payload: { paymentIds: ['pay-1'] }, headers: { cookie: cookieHeader, 'x-csrf-token': csrf } })
    expect(r.statusCode).toBe(200)
    const t = await repo.getTransfer('t1')
    expect(t?.state).toBe('validated')
    expect(t?.payments).toHaveLength(1)
    expect(t?.payments[0]?.transactionId).toBe('ch_X')
    expect(t?.discrepancies.every(d => d.resolvedAt)).toBe(true)
  })
  it('vägrar när valda rader inte summerar till ordertotalen', async () => {
    seedDouble()
    const { cookieHeader, csrf } = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/select-payments',
      payload: { paymentIds: ['pay-1', 'pay-2'] }, headers: { cookie: cookieHeader, 'x-csrf-token': csrf } })
    expect(r.statusCode).toBe(409)
    expect(r.json().reason).toContain('öre')
    const t = await repo.getTransfer('t1')
    expect(t?.state).toBe('blocked')
  })
  it('vägrar okända payment-id:n och tom lista', async () => {
    seedDouble()
    const { cookieHeader, csrf } = await login(app)
    const r1 = await app.inject({ method: 'POST', url: '/api/transfers/t1/select-payments',
      payload: { paymentIds: ['finns-ej'] }, headers: { cookie: cookieHeader, 'x-csrf-token': csrf } })
    expect(r1.statusCode).toBe(409)
    const r2 = await app.inject({ method: 'POST', url: '/api/transfers/t1/select-payments',
      payload: {}, headers: { cookie: cookieHeader, 'x-csrf-token': csrf } })
    expect(r2.statusCode).toBe(400)
  })
  it('vägrar transfer som inte är blockerad', async () => {
    seedDouble()
    repo.transfers.get('t1')!.state = 'synced'
    const { cookieHeader, csrf } = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/select-payments',
      payload: { paymentIds: ['pay-1'] }, headers: { cookie: cookieHeader, 'x-csrf-token': csrf } })
    expect(r.statusCode).toBe(409)
  })
})

describe('panel: returknapp (credit_notes)', () => {
  let app: ReturnType<typeof buildPanelServer>
  let repo: MemoryRepo
  beforeEach(() => { ({ repo, app } = mkApp()); seedBlocked(repo, { state: 'synced', discrepancies: [] }) })

  const post = (url: string, payload: unknown, h: { cookieHeader: string; csrf: string }) =>
    app.inject({ method: 'POST', url, headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload })

  it('retur skapas som review_case (ALDRIG auto-export, D18)', async () => {
    const h = await login(app)
    const r = await post('/api/transfers/t1/credit', { reason: 'kund returnerade 1 st', rows: [{ description: 'Testprodukt A', quantity: 1, amountInclOre: 3200, vatBps: 2500 }] }, h)
    expect(r.statusCode).toBe(200)
    const c = r.json().credit
    expect(c.status).toBe('review_case')
    expect(repo.transfers.get('t1')!.events.at(-1)?.action).toBe('credit_requested')
  })
  it('cap: kreditera mer än fakturan totalt = 409', async () => {
    const h = await login(app)
    const r = await post('/api/transfers/t1/credit', { reason: 'för mycket', rows: [{ description: 'Testprodukt A', quantity: 10, amountInclOre: 40000, vatBps: 2500 }] }, h)
    expect(r.statusCode).toBe(409)
    expect(r.json().reason).toContain('cap')
  })
  it('cap: delreturer summeras — andra returen över gränsen = 409', async () => {
    const h = await login(app)
    // raden är 19200 inkl; kreditera 16000, sen 4000 → över
    const r1 = await post('/api/transfers/t1/credit', { reason: 'del 1', rows: [{ description: 'Testprodukt A', quantity: 5, amountInclOre: 16000, vatBps: 2500 }] }, h)
    expect(r1.statusCode).toBe(200)
    const r2 = await post('/api/transfers/t1/credit', { reason: 'del 2', rows: [{ description: 'Testprodukt A', quantity: 2, amountInclOre: 4000, vatBps: 2500 }] }, h)
    expect(r2.statusCode).toBe(409)
  })
  it('fel momssats på raden = 409 (12%-rad krediteras aldrig 25%)', async () => {
    const h = await login(app)
    const r = await post('/api/transfers/t1/credit', { reason: 'fel sats', rows: [{ description: 'Testprodukt A', quantity: 1, amountInclOre: 3200, vatBps: 1200 }] }, h)
    expect(r.statusCode).toBe(409)
    expect(r.json().reason).toContain('VAT rate')
  })
  it('okänd rad = 409', async () => {
    const h = await login(app)
    const r = await post('/api/transfers/t1/credit', { reason: 'x', rows: [{ description: 'Finns inte', quantity: 1, amountInclOre: 100, vatBps: 2500 }] }, h)
    expect(r.statusCode).toBe(409)
  })
})

describe('panel: omföring', () => {
  let app: ReturnType<typeof buildPanelServer>
  let repo: MemoryRepo
  beforeEach(() => { ({ repo, app } = mkApp()); seedBlocked(repo, { state: 'synced', discrepancies: [], accountedInvoiceId: 'inv-1' }) })

  it('prepareRetransfer: version +1, ny nyckel, state classified, event loggas', async () => {
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/retransfer', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf } })
    expect(r.statusCode).toBe(200)
    expect(r.json().newKey).toBe('orderbridge:default_se:9001:v2')
    const t = repo.transfers.get('t1')!
    expect(t.idempotencyVersion).toBe(2)
    expect(t.accountedInvoiceId).toBeNull()
    expect(t.state).toBe('classified')
    expect(t.events.at(-1)?.action).toBe('retransfer_prepared')
  })
  it('omföring av importerad/validated = 409', async () => {
    repo.seed({ id: 't3', psOrderId: 3, state: 'validated' })
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t3/retransfer', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf } })
    expect(r.statusCode).toBe(409)
  })
})

describe('panel: sök', () => {
  it('sök på PS-nr, referens och txn-ID', async () => {
    const { repo, app } = mkApp()
    seedBlocked(repo, { state: 'synced', discrepancies: [] })
    repo.seed({ id: 't2', psOrderId: 9002, psReference: 'ZZTOP', payments: [{ method: 'Klarna', transactionId: 'klarna_99', amountOre: 1, date: '' }] })
    const h = await login(app)
    for (const q of ['9002', 'zztop', 'klarna_99', 'ZZTOP']) {
      const r = await app.inject({ method: 'GET', url: `/api/transfers?q=${encodeURIComponent(q)}`, headers: { cookie: h.cookieHeader } })
      expect(r.json().transfers).toHaveLength(1)
    }
    const rNone = await app.inject({ method: 'GET', url: '/api/transfers?q=nada', headers: { cookie: h.cookieHeader } })
    expect(rNone.json().transfers).toHaveLength(0)
  })
})

describe('panel: omföring — verify + direkt export', () => {
  const mkAppX = (verifyExists: boolean, syncOk = true) => {
    const repo = new MemoryRepo()
    const app = buildPanelServer(repo, { ...cfg,
      verifyInvoice: async () => verifyExists,
      runSyncForOrder: async () => ({ ok: syncOk, output: syncOk ? 'sync klar' : 'boom' }),
    })
    return { repo, app }
  }
  it('utkast FINNS i Accounted → 409, ingen omföring', async () => {
    const { repo, app } = mkAppX(true)
    seedBlocked(repo, { state: 'accounted_created', discrepancies: [], accountedInvoiceId: 'inv-1' })
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/retransfer', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf } })
    expect(r.statusCode).toBe(409)
    expect(r.json().reason).toContain('already in Accounted')
    expect(repo.transfers.get('t1')!.idempotencyVersion).toBe(1) // oförändrad
  })
  it('utkast BORT i Accounted → omföring + direkt export körs', async () => {
    const { repo, app } = mkAppX(false)
    seedBlocked(repo, { state: 'accounted_created', discrepancies: [], accountedInvoiceId: 'inv-1' })
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/retransfer', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf } })
    expect(r.statusCode).toBe(200)
    expect(r.json().exported).toBe(true)
    expect(r.json().newKey).toBe('orderbridge:default_se:9001:v2')
  })
  it('misslyckad direkt export → rapporteras, state classified kvarstår', async () => {
    const { repo, app } = mkAppX(false, false)
    seedBlocked(repo, { state: 'accounted_created', discrepancies: [], accountedInvoiceId: 'inv-1' })
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/transfers/t1/retransfer', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf } })
    expect(r.statusCode).toBe(200)
    expect(r.json().exported).toBe(false)
    expect(r.json().reason).toContain('boom')
  })
})

// ── Nyckelvärde → .env + ps_url-endpoint ─────────────────────────────────
describe('panel: settings — nyckelinput + API-endpoint', () => {
  const seedStore = (repo: MemoryRepo, overrides: Record<string, unknown> = {}) => {
    repo.seedStoreSettings({
      id: 's1', key: 'demo_eu', name: 'Demo Shop', test_mode: true,
      order_cutoff: null, order_window_end: null, payout_cutoff: null, payout_window_end: null,
      stripe_key_env: 'OB_STRIPE_KEY_DEMO_EU', ps_key_env: 'OB_PS_KEY_DEMO_EU',
      stripe_key_status: 'missing', ps_key_status: 'per_store', ps_url: 'https://demo-shop.eu',
      ...overrides,
    } as Parameters<MemoryRepo['seedStoreSettings']>[0])
  }
  const mk = () => { const repo = new MemoryRepo(); const app = buildPanelServer(repo, cfg); return { repo, app } }

  it('env-key: butikens eget namn accepteras', async () => {
    const { repo, app } = mk()
    seedStore(repo)
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/settings/stores/s1/env-key', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { name: 'OB_STRIPE_KEY_DEMO_EU', value: 'sk_live_test_12345678' } })
    expect(r.statusCode).toBe(200)
    expect(r.json().ok).toBe(true)
  })

  it('env-key: främmande namn NEKAS (annan butiks nyckel)', async () => {
    const { repo, app } = mk()
    seedStore(repo)
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/settings/stores/s1/env-key', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { name: 'OB_PS_KEY_DEFAULT_SE', value: 'whatever_12345678' } })
    expect(r.statusCode).toBe(400)
    expect(r.json().reason).toContain('invalid key name')
  })

  it('env-key: panel-lösenord kan ALDRIG skrivas via nyckelflödet', async () => {
    const { repo, app } = mk()
    seedStore(repo)
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/settings/stores/s1/env-key', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { name: 'OB_PANEL_PASSWORD', value: 'overwrite-attempt_1234' } })
    // rutt-allowlisten stoppar (namnet finns inte i butikens fält)…
    expect(r.statusCode).toBe(400)
    // …och repo-lagrets härdning fångar även direkta anrop:
    const deep = await repo.writeEnvKey('OB_SESSION_SECRET', 'x'.repeat(30))
    expect(deep.ok).toBe(false)
  })

  it('env-key: utan CSRF = 403', async () => {
    const { repo, app } = mk()
    seedStore(repo)
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/settings/stores/s1/env-key', headers: { cookie: h.cookieHeader }, payload: { name: 'OB_STRIPE_KEY_DEMO_EU', value: 'sk_live_test_12345678' } })
    expect(r.statusCode).toBe(403)
  })

  // OBS: ps_url normaliseras och valideras via repoValidation.ts, som delas av
  // MemoryRepo och PostgresRepo. Här verifieras att värdet sparas och returneras
  // i listan; valideringsfallen testas separat.
  it('ps_url: vardet sparas och returneras i listan', async () => {
    const { repo, app } = mk()
    seedStore(repo)
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/settings/stores/s1', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { ps_url: 'https://example.com' } })
    expect(r.statusCode).toBe(200)
    const stores = (await app.inject({ method: 'GET', url: '/api/settings/stores', headers: { cookie: h.cookieHeader } })).json()
    expect(stores.find((s: { key: string }) => s.key === 'demo_eu').ps_url).toBe('https://example.com')
  })
})

// ── Mönsterfallback i env-key + Ny butik ─────────────────────────────────
describe('panel: 015e — 🔑 mönsterfallback + Ny butik', () => {
  const seedStore2 = (repo: MemoryRepo, overrides: Record<string, unknown> = {}) => {
    repo.seedStoreSettings({
      id: 's1', key: 'demo_eu', name: 'Demo Shop', test_mode: true,
      order_cutoff: null, order_window_end: null, payout_cutoff: null, payout_window_end: null,
      // NULL env-namn: ruttens tillåtelse ska falla tillbaka på mönstret
      // i stället för att kräva ett sparat namn.
      stripe_key_env: null, ps_key_env: null,
      stripe_key_pattern: 'OB_STRIPE_KEY_DEMO_EU', ps_key_pattern: 'OB_PS_KEY_DEMO_EU',
      stripe_key_status: 'missing', ps_key_status: 'missing', ps_url: 'https://demo-shop.eu',
      ...overrides,
    } as Parameters<MemoryRepo['seedStoreSettings']>[0])
  }
  const mk = () => { const repo = new MemoryRepo(); const app = buildPanelServer(repo, cfg); return { repo, app } }

  it('env-key: MÖNSTER-namn accepteras utan sparat env-namn (rk_live-buggen)', async () => {
    const { repo, app } = mk()
    seedStore2(repo) // stripe_key_env = null!
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/settings/stores/s1/env-key', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { name: 'OB_STRIPE_KEY_DEMO_EU', value: 'rk_live_nyckel_5678' } })
    expect(r.statusCode).toBe(200)
    expect(r.json().ok).toBe(true)
  })

  it('env-key: främmande mönster NEKAS fortfarande', async () => {
    const { repo, app } = mk()
    seedStore2(repo)
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/settings/stores/s1/env-key', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { name: 'OB_STRIPE_KEY_ANNAN_BUTIK', value: 'rk_live_5678' } })
    expect(r.statusCode).toBe(400)
  })

  it('createStore: happy path — defaults test_mode=true + cutoff=idag', async () => {
    const { repo, app } = mk()
    const h = await login(app)
    const r = await app.inject({ method: 'POST', url: '/api/settings/stores', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { key: 'minshop_se', name: 'Min Shop', ps_url: 'https://minshop.se/api/' } })
    expect(r.statusCode).toBe(200)
    expect(r.json().ok).toBe(true)
    const stores = (await app.inject({ method: 'GET', url: '/api/settings/stores', headers: { cookie: h.cookieHeader } })).json()
    const s = stores.find((x: { key: string }) => x.key === 'minshop_se')
    expect(s.test_mode).toBe(true)          // test_mode=true som standard; live kräver explicit val
    expect(s.order_cutoff).toBe(todayIn('Europe/Stockholm')) // klipper orderhistoriken till dagens kalenderdag i installationens tidszon, inte UTC
    expect(s.stripe_key_pattern).toBe('OB_STRIPE_KEY_MINSHOP_SE') // förifyllt i SPA
    expect(s.ps_key_pattern).toBe('OB_PS_KEY_MINSHOP_SE')
  })

  it('createStore: duplikat + ogiltiga nycklar NEKAS', async () => {
    const { repo, app } = mk()
    seedStore2(repo)
    const h = await login(app)
    const dup = await app.inject({ method: 'POST', url: '/api/settings/stores', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { key: 'demo_eu', name: 'X', ps_url: 'https://x.se' } })
    expect(dup.statusCode).toBe(400)
    const badKey = await app.inject({ method: 'POST', url: '/api/settings/stores', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { key: 'SÖNDÄR TECKEN!', name: 'X', ps_url: 'https://x.se' } })
    expect(badKey.statusCode).toBe(400)
    const badUrl = await app.inject({ method: 'POST', url: '/api/settings/stores', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { key: 'okshop_se', name: 'X', ps_url: 'ftp://x' } })
    expect(badUrl.statusCode).toBe(400)
  })
})

describe('panel: 015k — installationens tidszon', () => {
  const mk = () => { const repo = new MemoryRepo(); const app = buildPanelServer(repo, cfg); return { repo, app } }

  it('GET /api/timezone: default Europe/Stockholm nar raden saknas', async () => {
    const { app } = mk()
    const h = await login(app) // auth-hook: alla /api-rutter kraver session
    const r = await app.inject({ method: 'GET', url: '/api/timezone', headers: { cookie: h.cookieHeader } })
    expect(r.statusCode).toBe(200)
    expect(r.json().tz).toBe('Europe/Stockholm')
  })

  it('POST giltig zon: sparas och las tillbaka', async () => {
    const { repo, app } = mk()
    const h = await login(app)
    const post = await app.inject({ method: 'POST', url: '/api/timezone', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { tz: 'Europe/Berlin' } })
    expect(post.statusCode).toBe(200)
    expect(post.json().ok).toBe(true)
    expect(await repo.getTimezone()).toBe('Europe/Berlin')
    const get = await app.inject({ method: 'GET', url: '/api/timezone', headers: { cookie: h.cookieHeader } })
    expect(get.json().tz).toBe('Europe/Berlin')
  })

  it('POST ogiltig zon: 400 + zonen oforandrad', async () => {
    const { repo, app } = mk()
    const h = await login(app)
    const post = await app.inject({ method: 'POST', url: '/api/timezone', headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: { tz: 'Mars/Olympus_Mons' } })
    expect(post.statusCode).toBe(400)
    expect(post.json().ok).toBe(false)
    expect(await repo.getTimezone()).toBe('Europe/Stockholm')
  })
})
