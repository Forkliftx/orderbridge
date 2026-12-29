import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool as PoolType } from 'pg'
import { buildPanelServer } from '../src/panel/server.js'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import { parseEnvFile } from '../src/panel/envFile.js'
import { AccountedClient } from '../src/accounted/AccountedClient.js'

const cfg = { password: 'hemligt', sessionSecret: 's' }
const CID = '11111111-1111-4111-8111-111111111111'
const CID_2 = '22222222-2222-4222-8222-222222222222'
const ACC_KEY = 'acc_secret_key_123456'
const NEW_KEY = 'acc_new_secret_987654'

async function login(app: ReturnType<typeof buildPanelServer>) {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
  const cookie = r.cookies.find((c: { name: string }) => c.name === 'ob_session')
  return { cookieHeader: `ob_session=${cookie?.value}`, csrf: r.json().csrfToken as string }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function seedAccounted(repo: MemoryRepo, key = ACC_KEY) {
  const r = await repo.updateAccountedSettings({
    url: 'http://accounted.test:3000/api/v1',
    cid: CID,
    key,
  }, 'test')
  expect(r.ok).toBe(true)
}

const originalEnvFile = process.env.OB_ENV_FILE
let tmpDir = ''

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (originalEnvFile === undefined) delete process.env.OB_ENV_FILE
  else process.env.OB_ENV_FILE = originalEnvFile
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true })
    tmpDir = ''
  }
})

describe('panel: Accounted-anslutning (GET/sätt + maskning)', () => {
  async function mkPostgresPanel() {
    tmpDir = await mkdtemp(join(tmpdir(), 'ob-accounted-'))
    const envFile = join(tmpDir, '.env')
    await writeFile(envFile, [
      '# befintlig konfiguration',
      'OB_DB_URL=postgresql://app:pw@db/ob',
      'OB_ACC_URL=http://accounted.local:3000/api/v1',
      `OB_ACC_CID=${CID}`,
      `OB_ACC_KEY=${ACC_KEY}`,
      '',
    ].join('\n'), { mode: 0o600 })
    process.env.OB_ENV_FILE = envFile
    // Login skriver panelens lösenordshash till settings; övriga svar räcker
    // med tomma rader eftersom account-rutterna läser/skriver .env direkt.
    const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as PoolType
    const repo = new PostgresRepo(pool)
    const app = buildPanelServer(repo, cfg)
    return { app, envFile }
  }

  it('GET kräver session och visar befintliga värden med maskad OB_ACC_KEY', async () => {
    const { app } = await mkPostgresPanel()
    const unauth = await app.inject({ method: 'GET', url: '/api/settings/accounted' })
    expect(unauth.statusCode).toBe(401)

    const h = await login(app)
    const r = await app.inject({ method: 'GET', url: '/api/settings/accounted', headers: { cookie: h.cookieHeader } })
    expect(r.statusCode).toBe(200)
    const body = r.json()
    expect(body).toMatchObject({
      ok: true,
      url: 'http://accounted.local:3000/api/v1',
      cid: CID,
      key_configured: true,
      key_masked: '••••••••',
      complete: true,
      activation: 'next-sync-start',
    })
    expect(body.note).toContain('nästa sync-start')
    expect(body.note).toContain('i compose startar ob-sync om varje runda')
    expect(body.note).toContain('i systemd-prod vid nästa timerkörning')
    expect(r.body).not.toContain(ACC_KEY)
  })

  it('POST validerar URL (http/https) och CID (UUID) innan .env rörs', async () => {
    const { app, envFile } = await mkPostgresPanel()
    const before = await readFile(envFile, 'utf8')
    const h = await login(app)

    const noCsrf = await app.inject({
      method: 'POST', url: '/api/settings/accounted',
      headers: { cookie: h.cookieHeader }, payload: { url: 'https://accounted.example/api/v1' },
    })
    expect(noCsrf.statusCode).toBe(403)

    const badUrl = await app.inject({
      method: 'POST', url: '/api/settings/accounted',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
      payload: { url: 'ftp://accounted.example/api/v1', cid: CID },
    })
    expect(badUrl.statusCode).toBe(400)
    expect(badUrl.json().reason).toContain('OB_ACC_URL')

    const badCid = await app.inject({
      method: 'POST', url: '/api/settings/accounted',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
      payload: { url: 'https://accounted.example/api/v1', cid: 'inte-en-uuid' },
    })
    expect(badCid.statusCode).toBe(400)
    expect(badCid.json().reason).toContain('OB_ACC_CID')
    expect(await readFile(envFile, 'utf8')).toBe(before)
  })

  it('POST uppdaterar URL/CID utan att kräva nyckel och behåller befintlig nyckel', async () => {
    const { app, envFile } = await mkPostgresPanel()
    const h = await login(app)
    const r = await app.inject({
      method: 'POST', url: '/api/settings/accounted',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
      payload: { url: 'https://accounted.example.com/api/v1/', cid: CID_2 },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ ok: true, url: 'https://accounted.example.com/api/v1', cid: CID_2, key_configured: true })
    expect(r.body).not.toContain(ACC_KEY)

    const values = parseEnvFile(envFile)
    expect(values.get('OB_ACC_URL')).toBe('https://accounted.example.com/api/v1')
    expect(values.get('OB_ACC_CID')).toBe(CID_2)
    expect(values.get('OB_ACC_KEY')).toBe(ACC_KEY)
    expect(await readFile(envFile, 'utf8')).toContain('# befintlig konfiguration')
  })

  it('POST sätter ny OB_ACC_KEY och returnerar den aldrig i klartext', async () => {
    const { app, envFile } = await mkPostgresPanel()
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) })
    const h = await login(app)
    const r = await app.inject({
      method: 'POST', url: '/api/settings/accounted',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
      payload: { url: 'http://accounted.local:3000/api/v1', cid: CID, key: NEW_KEY },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ ok: true, key_configured: true, key_masked: '••••••••' })
    expect(r.body).not.toContain(NEW_KEY)
    expect(parseEnvFile(envFile).get('OB_ACC_KEY')).toBe(NEW_KEY)

    const get = await app.inject({ method: 'GET', url: '/api/settings/accounted', headers: { cookie: h.cookieHeader } })
    expect(get.body).not.toContain(NEW_KEY)
    expect(logs.join('\n')).not.toContain(NEW_KEY)
  })

  it('POST accepterar OB_ACC_* fältnamn och vägrar spara den maskerade nyckeln', async () => {
    const { app, envFile } = await mkPostgresPanel()
    const h = await login(app)
    const masked = await app.inject({
      method: 'POST', url: '/api/settings/accounted',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
      payload: { OB_ACC_URL: 'https://accounted.example.com/api/v1', OB_ACC_CID: CID, OB_ACC_KEY: '••••••••' },
    })
    expect(masked.statusCode).toBe(400)
    expect(masked.json().reason).toContain('OB_ACC_KEY')
    expect(parseEnvFile(envFile).get('OB_ACC_KEY')).toBe(ACC_KEY)

    const r = await app.inject({
      method: 'POST', url: '/api/settings/accounted',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
      payload: { OB_ACC_URL: 'https://accounted.example.com/api/v1', OB_ACC_CID: CID_2, OB_ACC_KEY: NEW_KEY },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ ok: true, url: 'https://accounted.example.com/api/v1', cid: CID_2, key_configured: true })
    expect(r.body).not.toContain(NEW_KEY)
    expect(parseEnvFile(envFile).get('OB_ACC_KEY')).toBe(NEW_KEY)
  })
})

describe('panel: anslutningstest mot Accounted', () => {
  function mkPanel() {
    const repo = new MemoryRepo()
    const app = buildPanelServer(repo, cfg)
    return { repo, app }
  }

  it('lyckat anrop: GET med Bearer, limit=1, tydligt OK-svar utan nyckel', async () => {
    const { repo, app } = mkPanel()
    await seedAccounted(repo)
    const seen: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      seen.push({ url: String(url), init })
      return jsonResponse({ data: [] })
    }))
    const h = await login(app)
    const r = await app.inject({
      method: 'POST', url: '/api/settings/accounted/test',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ ok: true, status: 'ok', http_status: 200 })
    expect(r.json().message).toContain('OK')
    expect(r.body).not.toContain(ACC_KEY)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe(`http://accounted.test:3000/api/v1/companies/${CID}/invoices?limit=1`)
    expect((seen[0]!.init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${ACC_KEY}`)
  })

  it('401 från Accounted: tydligt unauthorized-svar (inte panelens session-401) och ingen retry', async () => {
    const { repo, app } = mkPanel()
    await seedAccounted(repo)
    const fetchMock = vi.fn(async () => jsonResponse({ error: { code: 'UNAUTHORIZED' } }, 401))
    vi.stubGlobal('fetch', fetchMock)
    const h = await login(app)
    const r = await app.inject({
      method: 'POST', url: '/api/settings/accounted/test',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ ok: false, status: 'unauthorized', http_status: 401 })
    expect(r.json().message).toContain('401')
    expect(r.body).not.toContain(ACC_KEY)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('nätverksfel: tydligt inte-nådd-svar', async () => {
    const { repo, app } = mkPanel()
    await seedAccounted(repo)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    const h = await login(app)
    const r = await app.inject({
      method: 'POST', url: '/api/settings/accounted/test',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ ok: false, status: 'unreachable', http_status: null })
    expect(r.json().message).toContain('Inte nådd')
  })

  it('timeout: avbryter anropet och svarar timeout', async () => {
    const { repo } = mkPanel()
    await seedAccounted(repo)
    vi.stubGlobal('fetch', vi.fn((_url: string | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })))
    // Kortare aborttid i testet; samma AccountedClient-väg och route-mappning
    // som standardens 5 sekunder, utan att göra testsviten långsam.
    const fastTimeoutApp = buildPanelServer(repo, {
      ...cfg,
      testAccountedConnection: (connection) => new AccountedClient({
        baseUrl: connection.url,
        apiKey: connection.key,
        companyId: connection.cid,
      }).testConnection(25),
    })
    const hFast = await login(fastTimeoutApp)
    const r = await fastTimeoutApp.inject({
      method: 'POST', url: '/api/settings/accounted/test',
      headers: { cookie: hFast.cookieHeader, 'x-csrf-token': hFast.csrf },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ ok: false, status: 'timeout', http_status: null })
    expect(r.json().message).toContain('Timeout')
    expect(r.body).not.toContain(ACC_KEY)
  })

  it('saknad konfiguration = 400; session och CSRF krävs', async () => {
    const { app } = mkPanel()
    const unauth = await app.inject({ method: 'POST', url: '/api/settings/accounted/test' })
    expect(unauth.statusCode).toBe(403)
    expect(unauth.json()).toEqual({ error: 'csrf' })
    const h = await login(app)
    const noCsrf = await app.inject({ method: 'POST', url: '/api/settings/accounted/test', headers: { cookie: h.cookieHeader } })
    expect(noCsrf.statusCode).toBe(403)
    const missing = await app.inject({
      method: 'POST', url: '/api/settings/accounted/test',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(missing.statusCode).toBe(400)
    expect(missing.json()).toMatchObject({ ok: false, status: 'not_configured' })
    expect(missing.json().reason).toContain('OB_ACC_URL')
  })
})

describe('panel: onboarding-wizard', () => {
  const seedStore = (repo: MemoryRepo) => repo.seedStoreSettings({
    id: 's1', key: 'shop_se', name: 'Shop', test_mode: true,
    customer_type_mode: 'b2c_only', currency: 'SEK', paid_state_ids: [2, 3],
    order_cutoff: null, order_window_end: null, payout_cutoff: null, payout_window_end: null,
    stripe_key_env: null, ps_key_env: null,
    stripe_key_pattern: 'OB_STRIPE_KEY_SHOP_SE', ps_key_pattern: 'OB_PS_KEY_SHOP_SE',
    stripe_key_status: 'missing', ps_key_status: 'missing', ps_url: 'https://shop.se',
  })

  it('visas när stores är tomt och inga env-nycklar finns; kräver session', async () => {
    const repo = new MemoryRepo()
    const app = buildPanelServer(repo, cfg)
    expect((await app.inject({ method: 'GET', url: '/api/onboarding' })).statusCode).toBe(401)
    const h = await login(app)
    const r = await app.inject({ method: 'GET', url: '/api/onboarding', headers: { cookie: h.cookieHeader } })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({
      ok: true,
      show_wizard: true,
      stores_count: 0,
      env_keys_present: false,
      dismissed: false,
    })
  })

  it('visas INTE när butiker finns (befintlig/prod-installation)', async () => {
    const repo = new MemoryRepo()
    seedStore(repo)
    const app = buildPanelServer(repo, cfg)
    const h = await login(app)
    const r = await app.inject({ method: 'GET', url: '/api/onboarding', headers: { cookie: h.cookieHeader } })
    expect(r.json()).toMatchObject({ show_wizard: false, stores_count: 1 })
  })

  it('visas inte när Accounted-env-nycklar redan finns', async () => {
    const repo = new MemoryRepo()
    await seedAccounted(repo)
    const app = buildPanelServer(repo, cfg)
    const h = await login(app)
    const r = await app.inject({ method: 'GET', url: '/api/onboarding', headers: { cookie: h.cookieHeader } })
    expect(r.json()).toMatchObject({ show_wizard: false, env_keys_present: true, accounted_ready: true })
  })

  it('kan avfärdas (sparas) med CSRF och återkommer inte', async () => {
    const repo = new MemoryRepo()
    const app = buildPanelServer(repo, cfg)
    const h = await login(app)
    const noCsrf = await app.inject({ method: 'POST', url: '/api/onboarding/dismiss', headers: { cookie: h.cookieHeader } })
    expect(noCsrf.statusCode).toBe(403)
    const dismissed = await app.inject({
      method: 'POST', url: '/api/onboarding/dismiss',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(dismissed.statusCode).toBe(200)
    expect(dismissed.json()).toMatchObject({ ok: true, dismissed: true, show_wizard: false })
    const get = await app.inject({ method: 'GET', url: '/api/onboarding', headers: { cookie: h.cookieHeader } })
    expect(get.json()).toMatchObject({ show_wizard: false, dismissed: true })
  })
})

describe('panel: valuta/paid_state_ids + sync-status + UI', () => {
  it('stores-API returnerar currency och paid_state_ids (default SEK/{2,3})', async () => {
    const repo = new MemoryRepo()
    const app = buildPanelServer(repo, cfg)
    const h = await login(app)
    const created = await app.inject({
      method: 'POST', url: '/api/settings/stores',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
      payload: { key: 'minshop_se', name: 'Min Shop', ps_url: 'https://minshop.se' },
    })
    expect(created.statusCode).toBe(200)
    expect(created.json().storeKey).toBe('minshop_se')
    const stores = (await app.inject({ method: 'GET', url: '/api/settings/stores', headers: { cookie: h.cookieHeader } })).json()
    expect(stores[0]).toMatchObject({ currency: 'SEK', paid_state_ids: [2, 3] })
  })

  it('PostgresRepo mappar currency och paid_state_ids från stores', async () => {
    const pool = {
      query: async (sql: string) => {
        if (!sql.includes('FROM orderbridge.stores')) return { rows: [] }
        return {
          rows: [{
            id: '33333333-3333-4333-8333-333333333333', key: 'shop_se', name: 'Shop', test_mode: true,
            customer_type_mode: 'b2c_only', ps_url: 'https://shop.se', currency: 'EUR', paid_state_ids: [3],
            order_cutoff: null, order_window_end: null, payout_cutoff: null, payout_window_end: null,
            stripe_key_env: null, ps_key_env: null,
          }],
        }
      },
    } as unknown as PoolType
    const rows = await new PostgresRepo(pool).listStoreSettings()
    expect(rows[0]).toMatchObject({ currency: 'EUR', paid_state_ids: [3] })
  })

  it('sync-status kräver session och ger tydligt JSON-svar', async () => {
    const repo = new MemoryRepo()
    repo.lastSync = { at: '2026-12-22T10:00:00.000Z', imported: 2, exported: 1, failed: 0 }
    const app = buildPanelServer(repo, cfg)
    expect((await app.inject({ method: 'GET', url: '/api/sync-status' })).statusCode).toBe(401)
    const h = await login(app)
    const r = await app.inject({ method: 'GET', url: '/api/sync-status', headers: { cookie: h.cookieHeader } })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ ok: true, lastSync: { imported: 2, exported: 1, failed: 0 }, dryRunMode: false })
  })

  it('SPA:n innehåller Accounted-sektionen, testknapp, avfärdbar wizard och read-only-notis', async () => {
    const html = await readFile(new URL('../src/panel/public/index.html', import.meta.url), 'utf8')
    expect(html).toContain('Accounted-anslutning')
    expect(html).toContain('Testa anslutning')
    expect(html).toContain('OB_ACC_URL')
    expect(html).toContain('OB_ACC_CID')
    expect(html).toContain('OB_ACC_KEY')
    expect(html).toContain('Avfärda guiden')
    expect(html).toContain('ändras via konfiguration — kontakta support/README')
    expect(html).toContain('OB_PS_KEY_')
    expect(html).toContain('syncStatusView')
  })
})
