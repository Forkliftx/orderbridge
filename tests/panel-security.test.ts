import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import type { Pool as PoolType } from 'pg'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import { buildPanelServer } from '../src/panel/server.js'
import { upsertEnvKey } from '../src/panel/envFile.js'
import { getStorePsKey, getStoreStripeKey } from '../src/pipeline/config.js'
import {
  validateEnvValue,
  validatePanelUrl,
  validateStoreKeyEnvName,
} from '../src/lib/securityValidation.js'
import { buildChildEnv, parseEnvText, parseStoreRows, resolveStoreStripeKey } from '../src/stripe/syncLocal.js'

const indexHtml = readFileSync(new URL('../src/panel/public/index.html', import.meta.url), 'utf8')
// Granskar shell-skriptet när det finns i arbetskatalogen; annars hoppas den
// delen av testet över.
const syncScriptPath = new URL('../scripts/stripe-payout-sync-local.sh', import.meta.url)
const syncScript = existsSync(syncScriptPath) ? readFileSync(syncScriptPath, 'utf8') : ''

const envBackup = new Map<string, string | undefined>()
const setEnv = (key: string, value: string | undefined) => {
  if (!envBackup.has(key)) envBackup.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
afterEach(() => {
  for (const [key, value] of envBackup) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  envBackup.clear()
})

function loadEscapers(): { escapeHtml: (v: unknown) => string; escapeAttr: (v: unknown) => string } {
  const block = indexHtml.match(/\/\/ ── HTML escaping helpers[\s\S]*?\/\/ ── end HTML escaping helpers ──/)
  expect(block).not.toBeNull()
  const factory = new Function(`${block![0]}\n; return { escapeHtml, escapeAttr }`) as () => {
    escapeHtml: (v: unknown) => string
    escapeAttr: (v: unknown) => string
  }
  return factory()
}

describe('K5: XSS-escaping i panelen', () => {
  it('escapeHtml skyddar HTML-innehåll och escapeAttr skyddar attribut', () => {
    const { escapeHtml, escapeAttr } = loadEscapers()
    expect(escapeHtml('<img src=x onerror="alert(1)">')).toBe('&lt;img src=x onerror="alert(1)"&gt;')
    expect(escapeHtml('A & B')).toBe('A &amp; B')
    expect(escapeAttr('" onmouseover="alert(1)')).toBe('&quot; onmouseover=&quot;alert(1)')
    expect(escapeAttr("'><script>alert(1)</script>")).toBe('&#39;&gt;&lt;script&gt;alert(1)&lt;/script&gt;')
  })

  it('dynamiska värden interpoleras inte råa i HTML eller attribut', () => {
    const forbiddenRaw = [
      '${envName}',
      '${t.manualNote}',
      '${t.blockedReason}',
      '${t.psReference}',
      '${l.description}',
      '${p.blocked_reason}',
      '${p.transactionId}',
      '${s.name ?? s.key}',
      '${s.key}',
      '${s.ps_url ?? \'\'}',
      '${s.stripe_key_pattern}',
      '${s.ps_key_pattern}',
    ]
    for (const raw of forbiddenRaw) expect(indexHtml).not.toContain(raw)
    expect(indexHtml).not.toMatch(/(?:value|placeholder|data-id|data-pattern|data-pid)="\$\{(?!escapeAttr\()/)
  })

  it('panelens svar har CSP och säkerhetsheaders', async () => {
    const app = buildPanelServer(new MemoryRepo(), { password: 'hemligt', sessionSecret: 'secret' })
    const res = await app.inject({ method: 'GET', url: '/' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-security-policy']).toContain("default-src 'self'")
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['referrer-policy']).toBe('no-referrer')
  })
})

describe('K5/K7: URL-validering med new URL()', () => {
  it('accepterar endast http/https med hostname och normaliserar /api', () => {
    expect(validatePanelUrl('https://example.com/api/', 'ps_url')).toEqual({ ok: true, value: 'https://example.com' })
    expect(validatePanelUrl('http://example.com:8080/shop/api', 'ps_url')).toEqual({ ok: true, value: 'http://example.com:8080/shop' })
    expect(validatePanelUrl('https://example.com/path/?x=1#top', 'ps_url')).toEqual({ ok: true, value: 'https://example.com/path?x=1#top' })
  })

  it('nekar andra protokoll, saknad hostname och credentials', () => {
    for (const bad of [
      'ftp://example.com',
      'javascript:alert(1)',
      'data:text/plain,hello',
      'mailto:a@example.com',
      'https://',
      'not-a-url',
      '//example.com',
      'https://user:pass@example.com',
      'https://user@example.com',
      'https://:pass@example.com',
    ]) {
      expect(validatePanelUrl(bad, 'ps_url').ok, bad).toBe(false)
    }
  })

  it('MemoryRepo och PostgresRepo avvisar ogiltig ps_url', async () => {
    const memory = new MemoryRepo()
    const created = await memory.createStore({ key: 'shop_se', name: 'Shop', ps_url: 'https://user:pass@shop.se' }, 'test')
    expect(created.ok).toBe(false)

    const pool = fakeUpdatePool()
    const postgres = new PostgresRepo(pool as unknown as PoolType)
    const rejected = await postgres.updateStoreSettings('s1', { ps_url: 'javascript:alert(1)' }, 'test')
    expect(rejected.ok).toBe(false)
    expect(pool.calls).toHaveLength(0)
  })
})

describe('K6: strikt env-värdevalidering', () => {
  it('avvisar shell-metatecken och nyrader men accepterar normala API-nycklar', () => {
    expect(validateEnvValue('sk_live_abc_123456').ok).toBe(true)
    for (const meta of [';', '&', '|', '<', '>', '`', '$(id)', '\n', '\r']) {
      expect(validateEnvValue(`sk_live_abc${meta}123456`).ok, meta).toBe(false)
    }
  })

  it('repo och envFile avvisar farliga värden innan skrivning', async () => {
    const values = ['sk_live_abc;rm', 'sk_live_abc&&x', 'sk_live_abc|id', 'sk_live_abc`id`', 'sk_live_$(id)', 'sk_live_abc\nnext']
    const memory = new MemoryRepo()
    const postgres = new PostgresRepo({ query: async () => { throw new Error('ska inte anropas') } } as unknown as PoolType)
    for (const value of values) {
      expect((await memory.writeEnvKey('OB_STRIPE_KEY_SHOP_SE', value)).ok, value).toBe(false)
      expect((await postgres.writeEnvKey('OB_STRIPE_KEY_SHOP_SE', value)).ok, value).toBe(false)
      expect(() => upsertEnvKey('OB_STRIPE_KEY_SHOP_SE', value), value).toThrow(/invalid value/)
    }
    expect(() => upsertEnvKey('OB_DB_URL', 'postgres://secret')).toThrow(/invalid env name|sensitive/)
    expect((await memory.writeEnvKey('OB_STRIPE_KEY_SHOP_SE', 'sk_live_valid_123456')).ok).toBe(true)
  })
})

describe('K7: env-namn far bara peka pa butiksspecifika nycklar', () => {
  it('validerar prefix och blockerar kansliga namn', () => {
    expect(validateStoreKeyEnvName('ps', 'OB_PS_KEY_DEMO_EU').ok).toBe(true)
    expect(validateStoreKeyEnvName('stripe', 'OB_STRIPE_KEY_DEMO_EU').ok).toBe(true)
    for (const bad of ['OB_DB_URL', 'OB_ACC_KEY', 'OB_ACC_URL', 'OB_PANEL_PASSWORD', 'OB_SESSION_SECRET', 'OB_PS_KEY', 'STRIPE_API_KEY']) {
      expect(validateStoreKeyEnvName('ps', bad).ok, bad).toBe(false)
      expect(validateStoreKeyEnvName('stripe', bad).ok, bad).toBe(false)
    }
    expect(validateStoreKeyEnvName('ps', 'OB_STRIPE_KEY_SHOP_SE').ok).toBe(false)
    expect(validateStoreKeyEnvName('stripe', 'OB_PS_KEY_SHOP_SE').ok).toBe(false)
    expect(validateStoreKeyEnvName('ps', 'OB_PS_KEY_').ok).toBe(false)
  })

  it('config läser aldrig kansliga env-namn via ps_key_env/stripe_key_env', () => {
    setEnv('OB_DB_URL', 'postgres://hemlig')
    setEnv('OB_SESSION_SECRET', 'hemlig-session')
    setEnv('OB_PS_KEY_SHOP_SE', 'ps-key-123')
    setEnv('OB_STRIPE_KEY_SHOP_SE', 'sk_live_123')
    expect(() => getStorePsKey('shop_se', 'OB_DB_URL')).toThrow(/ogiltigt ps_key_env/)
    expect(() => getStoreStripeKey('shop_se', 'OB_SESSION_SECRET')).toThrow(/ogiltigt stripe_key_env/)
    expect(getStorePsKey('shop_se', 'OB_PS_KEY_SHOP_SE')).toBe('ps-key-123')
    expect(getStoreStripeKey('shop_se', 'OB_STRIPE_KEY_SHOP_SE')).toBe('sk_live_123')
    expect(getStorePsKey('shop_se')).toBe('ps-key-123')
    expect(getStoreStripeKey('shop_se')).toBe('sk_live_123')
  })

  it('PostgresRepo och MemoryRepo nekar env-namn utan rätt butiksprefix', async () => {
    const memory = new MemoryRepo()
    memory.seedStoreSettings({
      id: 's1', key: 'shop_se', name: 'Shop', test_mode: true,
      order_cutoff: null, order_window_end: null, payout_cutoff: null, payout_window_end: null,
      stripe_key_env: null, ps_key_env: null,
      stripe_key_pattern: 'OB_STRIPE_KEY_SHOP_SE', ps_key_pattern: 'OB_PS_KEY_SHOP_SE',
      stripe_key_status: 'missing', ps_key_status: 'missing', ps_url: 'https://shop.se',
    })
    expect((await memory.updateStoreSettings('s1', { ps_key_env: 'OB_DB_URL' }, 'test')).ok).toBe(false)
    expect((await memory.updateStoreSettings('s1', { stripe_key_env: 'OB_SESSION_SECRET' }, 'test')).ok).toBe(false)
    expect((await memory.updateStoreSettings('s1', { ps_key_env: 'OB_PS_KEY_SHOP_SE' }, 'test')).ok).toBe(true)

    const pool = fakeUpdatePool()
    const postgres = new PostgresRepo(pool as unknown as PoolType)
    const rejected = await postgres.updateStoreSettings('s1', { stripe_key_env: 'OB_ACC_KEY' }, 'test')
    expect(rejected.ok).toBe(false)
    expect(pool.calls).toHaveLength(0)
    const accepted = await postgres.updateStoreSettings('s1', { stripe_key_env: 'OB_STRIPE_KEY_SHOP_SE' }, 'test')
    expect(accepted.ok).toBe(true)
    expect(pool.calls.some((c) => c.sql.startsWith('UPDATE orderbridge.stores'))).toBe(true)
  })
})

describe('K6: Stripe-synken läser .env i Node och korsar inte shell', () => {
  it.skipIf(syncScript === '')('scriptet använder Node-modulen och sourcar inte .env', () => {
    expect(syncScript).not.toMatch(/(^|\n)\s*(source|\.)\s+\.\/\.env\b/)
    expect(syncScript).not.toContain('set -a')
    expect(syncScript).toContain('dist/stripe/syncLocal.js')
  })

  it('parseEnvText evaluerar inga shell-konstruktioner', () => {
    const parsed = parseEnvText([
      '# kommentar',
      'PLAIN=abc',
      'export QUOTED="x; touch /tmp/ska-inte-koras"',
      'SUB=$(touch /tmp/ska-inte-koras)',
      'EQUALS=a=b=c',
    ].join('\n'))
    expect(parsed.PLAIN).toBe('abc')
    expect(parsed.QUOTED).toBe('x; touch /tmp/ska-inte-koras')
    expect(parsed.SUB).toBe('$(touch /tmp/ska-inte-koras)')
    expect(parsed.EQUALS).toBe('a=b=c')
  })

  it('miljön till barnprocesser tillåter inte .env att overrida PATH/NODE_OPTIONS', () => {
    const fileEnv = parseEnvText('PATH=/tmp/evil\nNODE_OPTIONS=--require /tmp/evil.js\nOB_DB_URL=postgres://db\nSTRIPE_API_KEY=sk_live_file')
    const child = buildChildEnv({ PATH: '/usr/bin', NODE_OPTIONS: '' }, fileEnv)
    expect(child.PATH).toBe('/usr/bin')
    expect(child.NODE_OPTIONS).toBe('')
    expect(child.OB_DB_URL).toBe('postgres://db')
    expect(child.STRIPE_API_KEY).toBe('sk_live_file')
  })

  it('env-namn från DB valideras innan nyckel läses; känsliga namn läcker inte', () => {
    const env = { OB_DB_URL: 'postgres://secret', OB_STRIPE_KEY_SHOP_SE: 'sk_live_shop', STRIPE_API_KEY: 'sk_live_global' }
    expect(resolveStoreStripeKey('shop_se', 'OB_DB_URL', env)).toMatchObject({ apiKey: null, invalidExplicit: true })
    expect(resolveStoreStripeKey('shop_se', 'OB_STRIPE_KEY_OTHER', { OB_DB_URL: 'postgres://secret' }))
      .toMatchObject({ apiKey: null, invalidExplicit: false })
    expect(resolveStoreStripeKey('shop_se', null, env)).toMatchObject({ apiKey: 'sk_live_shop', source: 'pattern' })
    expect(parseStoreRows('id1|shop_se|OB_STRIPE_KEY_SHOP_SE\nid2|other_eu|')).toEqual([
      { id: 'id1', key: 'shop_se', stripeKeyEnv: 'OB_STRIPE_KEY_SHOP_SE' },
      { id: 'id2', key: 'other_eu', stripeKeyEnv: '' },
    ])
  })
})

function fakeUpdatePool() {
  const calls: Array<{ sql: string; params?: unknown[] }> = []
  return {
    calls,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params })
      if (sql.includes('SELECT order_cutoff')) {
        return {
          rows: [{ order_cutoff: null, order_window_end: null, payout_cutoff: null, payout_window_end: null }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 1 }
    },
    connect: async () => { throw new Error('ska inte anropas') },
  }
}
