import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Pool as PoolType } from 'pg'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import { buildPanelServer } from '../src/panel/server.js'
import {
  ALL_API_MESSAGE_CODES,
  API_MESSAGE_CODES,
  repoFailureMessage,
  withRepoMessage,
} from '../src/panel/apiMessages.js'
import type { AccountedConnectionTestResult } from '../src/accounted/AccountedClient.js'
import type { PayoutView, StoreSettingsView, TransferView } from '../src/panel/repo.js'

const HTML_PATH = resolve(process.cwd(), 'src/panel/public/index.html')
const html = readFileSync(HTML_PATH, 'utf8')

const STATIC_ATTRS = [
  'data-i18n',
  'data-i18n-placeholder',
  'data-i18n-title',
  'data-i18n-aria-label',
] as const

type StaticAttr = typeof STATIC_ATTRS[number]

function dictionarySource(id: 'i18n-sv' | 'i18n-en'): string {
  const match = html.match(new RegExp(`<script id="${id}" type="application/json">([\\s\\S]*?)</script>`))
  if (!match?.[1]) throw new Error(`Missing dictionary ${id}`)
  return match[1]
}

function dictionary(id: 'i18n-sv' | 'i18n-en'): Record<string, string> {
  return JSON.parse(dictionarySource(id)) as Record<string, string>
}

function dictionaryKeyOccurrences(id: 'i18n-sv' | 'i18n-en'): string[] {
  return [...dictionarySource(id).matchAll(/^\s*"([^"]+)"\s*:/gm)].map((m) => m[1]!)
}

function staticAttributes(): Record<StaticAttr, string[]> {
  const found: Record<StaticAttr, string[]> = {
    'data-i18n': [],
    'data-i18n-placeholder': [],
    'data-i18n-title': [],
    'data-i18n-aria-label': [],
  }
  for (const match of html.matchAll(/\b(data-i18n(?:-placeholder|-title|-aria-label)?)="([^"]+)"/g)) {
    const attr = match[1] as StaticAttr
    found[attr].push(match[2]!)
  }
  return found
}

function mainScript(): string {
  const enEnd = html.indexOf('</script>', html.indexOf('id="i18n-en"'))
  const start = html.indexOf('<script>', enEnd)
  if (enEnd < 0 || start < 0) throw new Error('Could not find main script')
  return html.slice(start)
}

const KEY_LIKE = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/

function usedI18nKeys(): Set<string> {
  const used = new Set<string>()
  for (const keys of Object.values(staticAttributes())) for (const key of keys) used.add(key)

  const script = mainScript()
  for (let i = 0; i < script.length; i++) {
    if (script.slice(i, i + 2) !== 't(') continue
    const prev = i > 0 ? script[i - 1] ?? '' : ''
    if (/[A-Za-z0-9_$.]/.test(prev)) continue
    if (script.slice(Math.max(0, i - 9), i) === 'function ') continue
    let depth = 0
    let end = i + 1
    for (; end < script.length; end++) {
      const ch = script[end]
      if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth === 0) break
      }
    }
    const args = script.slice(i + 2, end)
    for (const match of args.matchAll(/['"]([^'"]+)['"]/g)) {
      const key = match[1]!
      if (KEY_LIKE.test(key)) used.add(key)
    }
  }

  const display = script.match(/const DISPLAY = \{([\s\S]*?)\}/)
  if (display) {
    for (const match of display[1]!.matchAll(/['"]([^'"]+)['"]/g)) {
      if (KEY_LIKE.test(match[1]!)) used.add(match[1]!)
    }
  }
  return used
}

function extractInlineFunction(startMarker: string, endMarker: string): string {
  const start = html.indexOf(startMarker)
  if (start < 0) throw new Error(`Missing marker: ${startMarker}`)
  const end = html.indexOf(endMarker, start)
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`)
  return html.slice(start, end + 2)
}

function compileProductionT(lang: 'sv' | 'en'): (key: string, params?: Record<string, unknown>) => string {
  const source = extractInlineFunction('function t(key, params = {}) {', '\n}\n\nfunction applyStaticI18n')
  const factory = new Function('I18N', 'currentLang', `${source}\nreturn t;`)
  return factory({ sv: dictionary('i18n-sv'), en: dictionary('i18n-en') }, lang) as (
    key: string,
    params?: Record<string, unknown>,
  ) => string
}

interface FakeElement {
  dataset: Record<string, string>
  textContent: string | null
  attributes: Record<string, string>
  setAttribute(name: string, value: string): void
}

function compileProductionApplyStaticI18n(t: (key: string) => string): (root: { querySelectorAll(selector: string): FakeElement[] }) => void {
  const source = extractInlineFunction('function applyStaticI18n(root = document) {', '\n}\n\nfunction syncLanguageControls')
  const factory = new Function('document', 't', `${source}\nreturn applyStaticI18n;`)
  return factory({}, t) as (root: { querySelectorAll(selector: string): FakeElement[] }) => void
}

function placeholderParams(template: string): Record<string, string> {
  const names = [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!)
  return Object.fromEntries(names.map((name) => [name, `«${name}»`]))
}

describe('i18n: ordböcker och produktionsrender', () => {
  const sv = dictionary('i18n-sv')
  const en = dictionary('i18n-en')

  it('sv och en har exakt samma nycklar, inga dubbletter och inga tomma värden', () => {
    const svKeys = Object.keys(sv)
    const enKeys = Object.keys(en)
    expect(svKeys.length).toBeGreaterThan(350)
    expect(enKeys).toEqual(svKeys)
    expect(dictionaryKeyOccurrences('i18n-sv')).toEqual(svKeys)
    expect(dictionaryKeyOccurrences('i18n-en')).toEqual(enKeys)

    // settings.table.actions är medvetet en tom rubrikkolumn.
    for (const [lang, dict] of [['sv', sv], ['en', en]] as const) {
      for (const [key, value] of Object.entries(dict)) {
        expect(typeof value, `${lang}:${key}`).toBe('string')
        if (key !== 'settings.table.actions') expect(value.length, `${lang}:${key}`).toBeGreaterThan(0)
      }
    }
  })

  it('alla statiska data-i18n-attribut och t()-anrop finns i båda ordböckerna', () => {
    const used = usedI18nKeys()
    expect(used.size).toBeGreaterThan(250)
    for (const key of used) {
      expect(sv[key], `sv saknar ${key}`).toBeTypeOf('string')
      expect(en[key], `en saknar ${key}`).toBeTypeOf('string')
    }
  })

  it('produktionens t() renderar varje nyckel i båda språken utan rånycklar eller kvarlämnade platshållare', () => {
    for (const lang of ['sv', 'en'] as const) {
      const dict = lang === 'sv' ? sv : en
      const t = compileProductionT(lang)
      for (const [key, template] of Object.entries(dict)) {
        const params = placeholderParams(template)
        const rendered = t(key, params)
        expect(rendered, `${lang}:${key}`).not.toBe(key)
        expect(rendered, `${lang}:${key}`).not.toMatch(/\{\w+\}/)
        if (key !== 'settings.table.actions') expect(rendered.length, `${lang}:${key}`).toBeGreaterThan(0)
      }
    }
  })

  it('produktionens applyStaticI18n fyller alla statiska element i båda språken', () => {
    const attrs = staticAttributes()
    for (const attr of STATIC_ATTRS) expect(attrs[attr].length, attr).toBeGreaterThan(0)

    for (const lang of ['sv', 'en'] as const) {
      const t = compileProductionT(lang)
      const apply = compileProductionApplyStaticI18n(t)
      const bySelector = new Map<string, FakeElement[]>()
      const make = (dataset: Record<string, string>): FakeElement => ({
        dataset,
        textContent: null,
        attributes: {},
        setAttribute(name, value) { this.attributes[name] = value },
      })
      bySelector.set('[data-i18n]', attrs['data-i18n'].map((key) => make({ i18n: key })))
      bySelector.set('[data-i18n-placeholder]', attrs['data-i18n-placeholder'].map((key) => make({ i18nPlaceholder: key })))
      bySelector.set('[data-i18n-title]', attrs['data-i18n-title'].map((key) => make({ i18nTitle: key })))
      bySelector.set('[data-i18n-aria-label]', attrs['data-i18n-aria-label'].map((key) => make({ i18nAriaLabel: key })))

      apply({ querySelectorAll: (selector) => bySelector.get(selector) ?? [] })

      for (const [key, el] of attrs['data-i18n'].map((k, i) => [k, bySelector.get('[data-i18n]')![i]!] as const)) {
        expect(el.textContent, `${lang}:${key}`).toBe(t(key))
        expect(el.textContent, `${lang}:${key}`).not.toBe(key)
      }
      for (const [key, el] of attrs['data-i18n-placeholder'].map((k, i) => [k, bySelector.get('[data-i18n-placeholder]')![i]!] as const)) {
        expect(el.attributes.placeholder, `${lang}:${key}`).toBe(t(key))
      }
      for (const [key, el] of attrs['data-i18n-title'].map((k, i) => [k, bySelector.get('[data-i18n-title]')![i]!] as const)) {
        expect(el.attributes.title, `${lang}:${key}`).toBe(t(key))
      }
      for (const [key, el] of attrs['data-i18n-aria-label'].map((k, i) => [k, bySelector.get('[data-i18n-aria-label]')![i]!] as const)) {
        expect(el.attributes['aria-label'], `${lang}:${key}`).toBe(t(key))
      }
    }
  })

  it('varje API-meddelandekod finns i båda ordböckerna och i HTML:ns api-nycklar', () => {
    expect(ALL_API_MESSAGE_CODES.length).toBe(Object.keys(API_MESSAGE_CODES).length)
    const dictApiKeys = Object.keys(sv).filter((key) => key.startsWith('api.')).sort()
    expect(dictApiKeys).toEqual([...ALL_API_MESSAGE_CODES].sort())
    for (const code of ALL_API_MESSAGE_CODES) {
      expect(sv[code], `sv saknar ${code}`).toBeTypeOf('string')
      expect(en[code], `en saknar ${code}`).toBeTypeOf('string')
    }
  })
})

const BASE_CFG = { password: 'hemligt', sessionSecret: 'test-session-secret' }
const STORE_ID = '11111111-1111-4111-8111-111111111111'
const MISSING_ID = '22222222-2222-4222-8222-222222222222'

async function login(app: ReturnType<typeof buildPanelServer>) {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: BASE_CFG.password } })
  const cookie = r.cookies.find((c) => c.name === 'ob_session')
  return { cookieHeader: `ob_session=${cookie?.value}`, csrf: r.json().csrfToken as string }
}

async function mkLoggedIn(overrides: Partial<Parameters<typeof buildPanelServer>[1]> = {}) {
  const repo = new MemoryRepo()
  const app = buildPanelServer(repo, { ...BASE_CFG, ...overrides })
  const h = await login(app)
  return { repo, app, h }
}

function storeSettings(overrides: Partial<StoreSettingsView> = {}): StoreSettingsView {
  return {
    id: STORE_ID,
    key: 'default_se',
    name: 'Test Store',
    test_mode: false,
    customer_type_mode: 'b2c_only',
    order_cutoff: null,
    order_window_end: null,
    payout_cutoff: null,
    payout_window_end: null,
    currency: 'SEK',
    paid_state_ids: [2, 3],
    stripe_key_env: 'OB_STRIPE_KEY_DEFAULT_SE',
    ps_key_env: 'OB_PS_KEY_DEFAULT_SE',
    stripe_key_status: 'missing',
    ps_key_status: 'missing',
    ps_url: 'https://shop.example',
    stripe_key_pattern: 'OB_STRIPE_KEY_DEFAULT_SE',
    ps_key_pattern: 'OB_PS_KEY_DEFAULT_SE',
    ...overrides,
  }
}

function bookableTransfer(id: string, overrides: Partial<TransferView> = {}): Partial<TransferView> & { id: string } {
  return {
    id,
    storeKey: 'default_se',
    storeName: 'Test Store',
    psOrderId: 9001,
    state: 'classified',
    blockedReason: 'awaiting_approval',
    manual: false,
    discrepancies: [],
    ...overrides,
  }
}

function payout(id: string, overrides: Partial<PayoutView> = {}): PayoutView {
  return {
    id,
    stripe_txn_id: 'txn_p1',
    payout_date: '2026-12-20',
    amount_net: 100,
    amount_fees: 5,
    amount_gross: 105,
    state: 'new',
    blocked_reason: null,
    journal_entry_id: null,
    bank_transaction_id: null,
    document_id: null,
    store_key: 'default_se',
    store_name: 'Test Store',
    ...overrides,
  }
}

describe('panel: språkval (settings/ui)', () => {
  it('MemoryRepo defaultar till svenska', async () => {
    expect(await new MemoryRepo().getUiLanguage()).toBe('sv')
  })

  it('GET/POST kräver session och CSRF', async () => {
    const app = buildPanelServer(new MemoryRepo(), BASE_CFG)
    expect((await app.inject({ method: 'GET', url: '/api/settings/ui' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/api/settings/ui', payload: { language: 'en' } })).statusCode).toBe(403)

    const h = await login(app)
    const noCsrf = await app.inject({
      method: 'POST', url: '/api/settings/ui',
      headers: { cookie: h.cookieHeader }, payload: { language: 'en' },
    })
    expect(noCsrf.statusCode).toBe(403)
  })

  it('sparar och läser tillbaka språk, samt stödjer aliaset lang', async () => {
    const { repo, app, h } = await mkLoggedIn()
    const get = () => app.inject({ method: 'GET', url: '/api/settings/ui', headers: { cookie: h.cookieHeader } })
    const post = (payload: unknown) => app.inject({
      method: 'POST', url: '/api/settings/ui',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: payload as Record<string, unknown>,
    })

    expect((await get()).json()).toEqual({ language: 'sv' })
    expect((await post({ language: 'en' })).json()).toEqual({ ok: true, language: 'en' })
    expect((await get()).json()).toEqual({ language: 'en' })
    expect(await repo.getUiLanguage()).toBe('en')
    expect((await post({ lang: 'sv' })).json()).toEqual({ ok: true, language: 'sv' })
    expect((await get()).json()).toEqual({ language: 'sv' })
  })

  it('avvisar ogiltiga språkvärden med stabil meddelandekod och behåller språket', async () => {
    const { app, h } = await mkLoggedIn()
    for (const bad of [{ language: 'de' }, { language: 'SV' }, { language: '' }, { language: null }, {}]) {
      const r = await app.inject({
        method: 'POST', url: '/api/settings/ui',
        headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: bad,
      })
      expect(r.statusCode, JSON.stringify(bad)).toBe(400)
      expect(r.json()).toMatchObject({
        ok: false,
        reason: 'language must be sv or en',
        message_code: API_MESSAGE_CODES.uiInvalidLanguage,
      })
    }
    const get = await app.inject({ method: 'GET', url: '/api/settings/ui', headers: { cookie: h.cookieHeader } })
    expect(get.json()).toEqual({ language: 'sv' })
  })
})

describe('panel: PostgresRepo panelspråk (befintlig settings-tabell, ingen migration)', () => {
  function repoReturning(rows: unknown[]): PostgresRepo {
    const pool = {
      query: async () => ({ rows, rowCount: rows.length }),
    } as unknown as PoolType
    return new PostgresRepo(pool)
  }

  it('saknad eller ogiltig rad ger sv; giltig en ger en', async () => {
    expect(await repoReturning([]).getUiLanguage()).toBe('sv')
    expect(await repoReturning([{ value: null }]).getUiLanguage()).toBe('sv')
    expect(await repoReturning([{ value: { language: 'de' } }]).getUiLanguage()).toBe('sv')
    expect(await repoReturning([{ value: { language: 'en' } }]).getUiLanguage()).toBe('en')
  })

  it('skriver ui_language som JSONB med upsert i orderbridge.settings', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = []
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params })
        return { rows: [], rowCount: 1 }
      },
    } as unknown as PoolType
    const repo = new PostgresRepo(pool)
    await repo.setUiLanguage('en', 'panel')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.sql).toContain('INSERT INTO orderbridge.settings')
    expect(calls[0]!.sql).toContain("'ui_language'")
    expect(calls[0]!.sql).toContain('ON CONFLICT (key) DO UPDATE')
    expect(JSON.parse(String(calls[0]!.params?.[0]))).toEqual({ language: 'en' })
  })
})

describe('i18n: API-meddelandekoder (repo-reasons)', () => {
  const cases: Array<[string, string, Record<string, string | number>?]> = [
    ['store not found', API_MESSAGE_CODES.commonStoreNotFound],
    ['butiken finns inte', API_MESSAGE_CODES.commonStoreNotFound],
    ['ogiltigt butiks-id "x" (förväntade UUID)', API_MESSAGE_CODES.commonInvalidStoreId, { id: 'x' }],
    ['ogiltig butiksyckel "X" (a-z, siffror, - och _, minst 2 tecken)', API_MESSAGE_CODES.storeKeyInvalid, { key: 'X' }],
    ['name required', API_MESSAGE_CODES.storeNameRequired],
    ['ps_url: invalid URL "ftp://x"', API_MESSAGE_CODES.storeUrlInvalid],
    ['test_mode must be true or false', API_MESSAGE_CODES.storeTestModeInvalid],
    ['customer_type_mode must be b2c_only or b2c_b2b', API_MESSAGE_CODES.storeCustomerTypeInvalid],
    ['order_cutoff: invalid date "2026-13-01"', API_MESSAGE_CODES.storeDateInvalid, { field: 'order_cutoff', value: '2026-13-01' }],
    ['stripe_key_env: invalid env name "BAD"', API_MESSAGE_CODES.storeEnvNameInvalid, { field: 'stripe_key_env' }],
    ['ps_key_env: sensitive env name "OB_ACC_KEY" is not allowed', API_MESSAGE_CODES.storeEnvNameInvalid, { field: 'ps_key_env' }],
    ['order_window_end: window end (2026-01-01) is before start (2026-02-01)', API_MESSAGE_CODES.storeWindowOrderInvalid, { field: 'order_window_end', end: '2026-01-01', start: '2026-02-01' }],
    ['butiken "shop_se" finns redan', API_MESSAGE_CODES.storeDuplicate, { key: 'shop_se' }],
    ['DB-fel: boom', API_MESSAGE_CODES.storeDbError, { detail: 'boom' }],
    ['OB_ACC_URL: required', API_MESSAGE_CODES.accountedUrlRequired],
    ['OB_ACC_URL: invalid URL (expected http:// or https://)', API_MESSAGE_CODES.accountedUrlInvalid],
    ['OB_ACC_CID: invalid UUID "x"', API_MESSAGE_CODES.accountedCidInvalid],
    ['OB_ACC_KEY: masked placeholder cannot be saved', API_MESSAGE_CODES.accountedKeyMasked],
    ['OB_ACC_KEY: invalid value', API_MESSAGE_CODES.accountedKeyInvalid],
    ['invalid key name "NOPE" — must be the store\'s env name/pattern (or global fallback)', API_MESSAGE_CODES.envKeyInvalidName, { name: 'NOPE' }],
    ['invalid name — invalid env name "BAD" (expected OB_PS_KEY_<STOREKEY>)', API_MESSAGE_CODES.envKeyInvalidName, { name: 'BAD' }],
    ['invalid name — sensitive env name "OB_ACC_KEY" is not allowed', API_MESSAGE_CODES.envKeySensitive, { name: 'OB_ACC_KEY' }],
    ['invalid name — only API keys (OB_STRIPE_KEY_*/OB_PS_KEY_*/STRIPE_API_KEY) may be written', API_MESSAGE_CODES.envKeyNotAllowed],
    ['invalid value (at least 8 characters)', API_MESSAGE_CODES.envKeyValueTooShort],
    ['invalid value (whitespace is not allowed)', API_MESSAGE_CODES.envKeyValueInvalid],
    ['invalid value (shell metacharacters are not allowed)', API_MESSAGE_CODES.envKeyValueInvalid],
    ['.env-skrivning misslyckades: EACCES', API_MESSAGE_CODES.envFileWriteFailed, { detail: 'EACCES' }],
    ['invalid IANA timezone (e.g. Europe/Stockholm)', API_MESSAGE_CODES.timezoneInvalid],
    ['transfer not found', API_MESSAGE_CODES.transferNotFound],
    ['not blocked', API_MESSAGE_CODES.transferNotBlocked],
    ['2 unresolved red discrepancies — resolve them first', API_MESSAGE_CODES.transferUnresolvedRed, { count: 2 }],
    ['already marked manual', API_MESSAGE_CODES.transferAlreadyManual],
    ['not manual', API_MESSAGE_CODES.transferNotManual],
    ['manual_from_state synced cannot be restored', API_MESSAGE_CODES.transferManualStateUnrestorable, { state: 'synced' }],
    ['manual state unknown (legacy row)', API_MESSAGE_CODES.transferManualStateUnknown],
    ['no rows selected', API_MESSAGE_CODES.transferNoPaymentsSelected],
    ['duplicate payment id p1 (2 rows)', API_MESSAGE_CODES.transferDuplicatePayment, { id: 'p1' }],
    ['1/2 selected rows belong to this transfer', API_MESSAGE_CODES.transferPaymentScopeMismatch, { selected: 1, requested: 2 }],
    ['selected rows sum to 100 öre ≠ order total 200 öre', API_MESSAGE_CODES.transferPaymentSumMismatch, { sum: 100, total: 200 }],
    ['payment p1 currency USD does not match order/store currency SEK/SEK', API_MESSAGE_CODES.transferPaymentCurrencyMismatch, { id: 'p1' }],
    ['payment p1 amount 0 öre must be a positive integer', API_MESSAGE_CODES.transferPaymentAmountInvalid, { id: 'p1' }],
    ['payment p1 amount 300 öre exceeds order total 200 öre', API_MESSAGE_CODES.transferPaymentExceedsTotal, { id: 'p1', amount: 300, total: 200 }],
    ['selected payment p1 is not part of this transfer', API_MESSAGE_CODES.transferPaymentNotFound, { id: 'p1' }],
    ['order total missing', API_MESSAGE_CODES.transferPaymentSumMismatch],
    ['no VAT snapshot (order not classified)', API_MESSAGE_CODES.transferNoVatSnapshot],
    ['manual booking — export refused', API_MESSAGE_CODES.transferManualCannotBook],
    ['transfer is not awaiting approval (state=classified)', API_MESSAGE_CODES.transferNotAwaitingApproval, { state: 'classified' }],
    ['transfer is not awaiting approval (state=blocked, blocked_reason=payment_mismatch)', API_MESSAGE_CODES.transferNotAwaitingApproval, { state: 'blocked' }],
    ['3 open discrepancies/warnings — resolve them first', API_MESSAGE_CODES.transferOpenDiscrepancies, { count: 3 }],
    ['store test_mode: transfer booking blocked (K3)', API_MESSAGE_CODES.transferTestModeBlocked],
    ['dry-run mode: transfer booking blocked (K3)', API_MESSAGE_CODES.transferDryRunBlocked],
    ['dry-run/test_mode: transfer booking blocked (K3)', API_MESSAGE_CODES.transferDryRunBlocked],
    ['dry-run: no invoice booked', API_MESSAGE_CODES.transferDryRunBlocked],
    ['already booked', API_MESSAGE_CODES.transferAlreadyBooked],
    ['open classification warning: vat unclear', API_MESSAGE_CODES.transferWarningOpen, { warning: 'vat unclear' }],
    ['The invoice is already in Accounted (abcdef12…) — nothing new is created.', API_MESSAGE_CODES.transferInvoiceExists, { id: 'abcdef12…' }],
    ['Export failed: boom', API_MESSAGE_CODES.transferExportFailed, { output: 'boom' }],
    ['export returned no invoice id', API_MESSAGE_CODES.transferExportNoInvoiceId],
    ['invoice not found in Accounted', API_MESSAGE_CODES.transferInvoiceNotFound],
    ['transfer state changed during booking — retry', API_MESSAGE_CODES.transferStateChanged],
    ['retransfer not needed/allowed in state synced', API_MESSAGE_CODES.transferRetransferInvalidState, { state: 'synced' }],
    ['payout not found', API_MESSAGE_CODES.payoutNotFound],
    ['payout is not pending (state=booked)', API_MESSAGE_CODES.payoutNotPending, { state: 'booked' }],
    ['store test_mode: payout booking blocked (K3)', API_MESSAGE_CODES.payoutTestModeBlocked],
    ['dry-run/test_mode: payout booking blocked (K3)', API_MESSAGE_CODES.payoutDryRunBlocked],
    ['no matching unbooked bank transaction found (1930) for payout txn_p1', API_MESSAGE_CODES.payoutBankMatchMissing],
    ['ambiguous bank match for payout txn_p1: multiple bank transactions match the same payout reference', API_MESSAGE_CODES.payoutBankMatchMissing],
    ['invalid credit note (rows.0.amountInclOre): Required', API_MESSAGE_CODES.creditInvalidInput],
    ['rows sum to 100 öre ≠ total_credited_ore 200 öre', API_MESSAGE_CODES.creditRowsSumMismatch, { sum: 100, total: 200 }],
    ['cap: previous 100 + new 200 öre > invoice 250 öre', API_MESSAGE_CODES.creditCapExceeded, { previous: 100, requested: 200, invoice: 250 }],
    ['cap: credited amount exceeds the invoice (DB trigger)', API_MESSAGE_CODES.creditCapExceededGeneric],
    ['unknown line: Testprodukt', API_MESSAGE_CODES.creditUnknownLine, { description: 'Testprodukt' }],
    ['line-cap: Testprodukt — credited amount exceeds the line amount', API_MESSAGE_CODES.creditLineCapExceeded, { description: 'Testprodukt' }],
    ["VAT rate 1200 ≠ the line's 2500 — credit with the correct rate", API_MESSAGE_CODES.creditVatRateMismatch, { actual: 1200, expected: 2500 }],
  ]

  it('matchar samtliga kända repo-reasons utan att ändra legacy-reason', () => {
    for (const [reason, code, params] of cases) {
      const message = repoFailureMessage(reason)
      expect(message?.message_code, reason).toBe(code)
      expect(message?.message_params, reason).toEqual(params)
      const wrapped = withRepoMessage({ ok: false, reason })
      expect(wrapped.reason).toBe(reason)
      expect(wrapped.message_code).toBe(code)
    }
  })

  it('lämnar okänd diagnostik oförändrad (ingen falsk översättning)', () => {
    expect(repoFailureMessage('Accounted svarade 502 Bad Gateway')).toBeNull()
    expect(withRepoMessage({ ok: false, reason: 'Accounted svarade 502 Bad Gateway' })).toEqual({
      ok: false,
      reason: 'Accounted svarade 502 Bad Gateway',
    })
  })
})

describe('panel: användarriktade svar får message_code + message_params', () => {
  it('sync busy/unsupported/start_failed behåller legacy error', async () => {
    const busy = await mkLoggedIn({ runSyncNow: async () => ({ ok: false, busy: true, error: 'sync pågår redan' }) })
    const rBusy = await busy.app.inject({
      method: 'POST', url: '/api/sync/run',
      headers: { cookie: busy.h.cookieHeader, 'x-csrf-token': busy.h.csrf },
    })
    expect(rBusy.statusCode).toBe(409)
    expect(rBusy.json()).toMatchObject({
      ok: false,
      error: 'sync pågår redan',
      message_code: API_MESSAGE_CODES.syncBusy,
    })

    const unsupported = await mkLoggedIn()
    const rUnsupported = await unsupported.app.inject({
      method: 'POST', url: '/api/sync/run',
      headers: { cookie: unsupported.h.cookieHeader, 'x-csrf-token': unsupported.h.csrf },
    })
    expect(rUnsupported.statusCode).toBe(503)
    expect(rUnsupported.json()).toMatchObject({
      ok: false,
      error: 'sync not supported in this mode',
      message_code: API_MESSAGE_CODES.syncUnsupported,
    })

    const failed = await mkLoggedIn({ runSyncNow: async () => ({ ok: false, error: 'boom' }) })
    const rFailed = await failed.app.inject({
      method: 'POST', url: '/api/sync/run',
      headers: { cookie: failed.h.cookieHeader, 'x-csrf-token': failed.h.csrf },
    })
    expect(rFailed.statusCode).toBe(503)
    expect(rFailed.json()).toMatchObject({
      ok: false,
      error: 'boom',
      message_code: API_MESSAGE_CODES.syncStartFailed,
    })
  })

  it('timezone, booking mode och bridge mode ger stabila koder med params', async () => {
    const { app, h } = await mkLoggedIn()
    const post = (url: string, payload: unknown) => app.inject({
      method: 'POST', url,
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: payload as Record<string, unknown>,
    })

    const tz = await post('/api/timezone', { tz: 'Mars/Olympus_Mons' })
    expect(tz.statusCode).toBe(400)
    expect(tz.json()).toMatchObject({
      ok: false,
      reason: 'invalid IANA timezone (e.g. Europe/Stockholm)',
      message_code: API_MESSAGE_CODES.timezoneInvalid,
      message_params: { example: 'Europe/Stockholm' },
    })

    const booking = await post('/api/settings/booking-mode', { mode: 'live' })
    expect(booking.statusCode).toBe(400)
    expect(booking.json()).toMatchObject({
      ok: false,
      reason: 'mode must be auto or approve',
      message_code: API_MESSAGE_CODES.bookingModeInvalid,
    })

    const bridge = await post('/api/bridge-mode', { mode: 'auto' })
    expect(bridge.statusCode).toBe(400)
    expect(bridge.json()).toMatchObject({
      ok: false,
      reason: 'mode must be live or paused',
      message_code: API_MESSAGE_CODES.bridgeModeInvalid,
    })
  })

  it('butiksvalidering (datum, env-namn, fönster, okända fält) ger koder med params', async () => {
    const { repo, app, h } = await mkLoggedIn()
    repo.seedStoreSettings(storeSettings())
    const post = (body: unknown) => app.inject({
      method: 'POST', url: `/api/settings/stores/${STORE_ID}`,
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf }, payload: body as Record<string, unknown>,
    })

    const noFields = await post({})
    expect(noFields.statusCode).toBe(400)
    expect(noFields.json()).toMatchObject({
      ok: false,
      reason: 'no known fields in body',
      message_code: API_MESSAGE_CODES.commonNoFields,
    })

    const badDate = await post({ order_cutoff: '2026-13-01' })
    expect(badDate.statusCode).toBe(400)
    expect(badDate.json()).toMatchObject({
      message_code: API_MESSAGE_CODES.storeDateInvalid,
      message_params: { field: 'order_cutoff', value: '2026-13-01' },
    })

    const badEnv = await post({ stripe_key_env: 'BAD' })
    expect(badEnv.statusCode).toBe(400)
    expect(badEnv.json()).toMatchObject({
      message_code: API_MESSAGE_CODES.storeEnvNameInvalid,
      message_params: { field: 'stripe_key_env' },
    })

    const badWindow = await post({ order_cutoff: '2026-02-01', order_window_end: '2026-01-01' })
    expect(badWindow.statusCode).toBe(400)
    expect(badWindow.json()).toMatchObject({
      message_code: API_MESSAGE_CODES.storeWindowOrderInvalid,
      message_params: { field: 'order_window_end', end: '2026-01-01', start: '2026-02-01' },
    })
  })

  it('env-key-validering mappar prefixade namn-, känsliga- och värdefel', async () => {
    const { repo, app, h } = await mkLoggedIn()
    repo.seedStoreSettings(storeSettings({
      stripe_key_env: 'OB_STRIPE_KEY_bad-name',
      ps_key_env: 'OB_ACC_KEY',
      stripe_key_pattern: 'FOO',
    }))
    const post = (name: string, value: string) => app.inject({
      method: 'POST', url: `/api/settings/stores/${STORE_ID}/env-key`,
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
      payload: { name, value },
    })

    const invalidName = await post('OB_STRIPE_KEY_bad-name', '12345678')
    expect(invalidName.statusCode).toBe(400)
    expect(invalidName.json()).toMatchObject({
      ok: false,
      message_code: API_MESSAGE_CODES.envKeyInvalidName,
      message_params: { name: 'OB_STRIPE_KEY_bad-name' },
    })
    expect(invalidName.json().reason).toContain('invalid name — invalid env name')

    const sensitive = await post('OB_ACC_KEY', '12345678')
    expect(sensitive.statusCode).toBe(400)
    expect(sensitive.json()).toMatchObject({
      message_code: API_MESSAGE_CODES.envKeySensitive,
      message_params: { name: 'OB_ACC_KEY' },
    })

    const notAllowed = await post('FOO', '12345678')
    expect(notAllowed.statusCode).toBe(400)
    expect(notAllowed.json()).toMatchObject({
      message_code: API_MESSAGE_CODES.envKeyNotAllowed,
    })

    const unknownName = await post('NOPE', '12345678')
    expect(unknownName.statusCode).toBe(400)
    expect(unknownName.json()).toMatchObject({
      message_code: API_MESSAGE_CODES.envKeyInvalidName,
      message_params: { name: 'NOPE' },
    })

    const short = await post('STRIPE_API_KEY', 'short')
    expect(short.statusCode).toBe(400)
    expect(short.json()).toMatchObject({ message_code: API_MESSAGE_CODES.envKeyValueTooShort })

    const invalidValue = await post('STRIPE_API_KEY', 'has space')
    expect(invalidValue.statusCode).toBe(400)
    expect(invalidValue.json()).toMatchObject({ message_code: API_MESSAGE_CODES.envKeyValueInvalid })

    const ok = await post('STRIPE_API_KEY', 'test_key_value_123456')
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ ok: true, name: 'STRIPE_API_KEY', length: 21 })
    expect(ok.body).not.toContain('test_key_value_123456')
  })

  it('transfer- och payout-gates ger koder; legacy reason finns kvar', async () => {
    const { repo, app, h } = await mkLoggedIn({
      bookTransfer: async () => ({ ok: false, reason: 'transfer state changed during booking — retry' }),
      bookPayout: async () => ({ ok: false, reason: 'ambiguous bank match for payout txn_p1: multiple rows' }),
    })
    repo.seedStoreSettings(storeSettings())
    repo.seed(bookableTransfer('t-manual', { manual: true }))
    repo.seed(bookableTransfer('t-state', { state: 'synced', blockedReason: null }))
    repo.seed(bookableTransfer('t-open', {
      discrepancies: [{ type: 'payment_mismatch', severity: 'red', details: {}, resolvedAt: null }],
    }))
    repo.seed(bookableTransfer('t-ok'))
    repo.seedPayout(payout('p-ok'))
    repo.seedPayout(payout('p-booked', { state: 'booked' }))

    const post = (url: string) => app.inject({
      method: 'POST', url,
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })

    const missingTransfer = await app.inject({
      method: 'GET', url: '/api/transfers/nope',
      headers: { cookie: h.cookieHeader },
    })
    expect(missingTransfer.statusCode).toBe(404)
    expect(missingTransfer.json()).toMatchObject({ message_code: API_MESSAGE_CODES.transferNotFound })

    const manual = await post('/api/transfer/t-manual/book')
    expect(manual.statusCode).toBe(409)
    expect(manual.json()).toMatchObject({
      ok: false,
      reason: 'manual booking — cannot book in OrderBridge',
      message_code: API_MESSAGE_CODES.transferManualCannotBook,
    })

    const wrongState = await post('/api/transfer/t-state/book')
    expect(wrongState.statusCode).toBe(409)
    expect(wrongState.json()).toMatchObject({
      message_code: API_MESSAGE_CODES.transferNotAwaitingApproval,
      message_params: { state: 'synced' },
    })

    const open = await post('/api/transfer/t-open/book')
    expect(open.statusCode).toBe(409)
    expect(open.json()).toMatchObject({
      message_code: API_MESSAGE_CODES.transferOpenDiscrepancies,
      message_params: { count: 1 },
    })

    const callbackFailure = await post('/api/transfer/t-ok/book')
    expect(callbackFailure.statusCode).toBe(409)
    expect(callbackFailure.json()).toMatchObject({
      ok: false,
      reason: 'transfer state changed during booking — retry',
      message_code: API_MESSAGE_CODES.transferStateChanged,
    })

    const selectEmpty = await post('/api/transfers/t-open/select-payments')
    expect(selectEmpty.statusCode).toBe(400)
    expect(selectEmpty.json()).toMatchObject({
      ok: false,
      reason: 'paymentIds (non-empty list) required',
      message_code: API_MESSAGE_CODES.transferNoPaymentsSelected,
    })

    const missingDiscrepancy = await post('/api/transfers/nope/discrepancies/x/resolve')
    expect(missingDiscrepancy.statusCode).toBe(404)
    expect(missingDiscrepancy.json()).toMatchObject({ message_code: API_MESSAGE_CODES.transferDiscrepancyNotFound })

    const payoutMissing = await post('/api/payouts/nope/book')
    expect(payoutMissing.statusCode).toBe(404)
    expect(payoutMissing.json()).toMatchObject({ message_code: API_MESSAGE_CODES.payoutNotFound })

    const payoutState = await post('/api/payouts/p-booked/book')
    expect(payoutState.statusCode).toBe(409)
    expect(payoutState.json()).toMatchObject({
      message_code: API_MESSAGE_CODES.payoutNotPending,
      message_params: { state: 'booked' },
    })

    const payoutCallback = await post('/api/payouts/p-ok/book')
    expect(payoutCallback.statusCode).toBe(409)
    expect(payoutCallback.json()).toMatchObject({
      message_code: API_MESSAGE_CODES.payoutBankMatchMissing,
    })
  })

  it('test_mode/dry-run respekteras fortfarande med koder', async () => {
    const testMode = await mkLoggedIn()
    testMode.repo.seedStoreSettings(storeSettings({ test_mode: true }))
    testMode.repo.seed(bookableTransfer('t1'))
    testMode.repo.seedPayout(payout('p1'))

    const transferTest = await testMode.app.inject({
      method: 'POST', url: '/api/transfer/t1/book',
      headers: { cookie: testMode.h.cookieHeader, 'x-csrf-token': testMode.h.csrf },
    })
    expect(transferTest.statusCode).toBe(409)
    expect(transferTest.json()).toMatchObject({ message_code: API_MESSAGE_CODES.transferTestModeBlocked })

    const payoutTest = await testMode.app.inject({
      method: 'POST', url: '/api/payouts/p1/book',
      headers: { cookie: testMode.h.cookieHeader, 'x-csrf-token': testMode.h.csrf },
    })
    expect(payoutTest.statusCode).toBe(409)
    expect(payoutTest.json()).toMatchObject({ message_code: API_MESSAGE_CODES.payoutTestModeBlocked })

    const dryRun = await mkLoggedIn()
    dryRun.repo.seedStoreSettings(storeSettings())
    dryRun.repo.seed(bookableTransfer('t1'))
    dryRun.repo.seedPayout(payout('p1'))
    dryRun.repo.dryRunMode = true

    const transferDry = await dryRun.app.inject({
      method: 'POST', url: '/api/transfer/t1/book',
      headers: { cookie: dryRun.h.cookieHeader, 'x-csrf-token': dryRun.h.csrf },
    })
    expect(transferDry.statusCode).toBe(409)
    expect(transferDry.json()).toMatchObject({ message_code: API_MESSAGE_CODES.transferDryRunBlocked })

    const payoutDry = await dryRun.app.inject({
      method: 'POST', url: '/api/payouts/p1/book',
      headers: { cookie: dryRun.h.cookieHeader, 'x-csrf-token': dryRun.h.csrf },
    })
    expect(payoutDry.statusCode).toBe(409)
    expect(payoutDry.json()).toMatchObject({ message_code: API_MESSAGE_CODES.payoutDryRunBlocked })
  })

  it('Accounted-note och anslutningstest ger note_code/message_code med legacy-fält kvar', async () => {
    let testResult: AccountedConnectionTestResult = { ok: true, status: 'ok', httpStatus: 200 }
    const { repo, app, h } = await mkLoggedIn({
      testAccountedConnection: async () => testResult,
    })

    const notConfigured = await app.inject({
      method: 'POST', url: '/api/settings/accounted/test',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(notConfigured.statusCode).toBe(400)
    expect(notConfigured.json()).toMatchObject({
      ok: false,
      status: 'not_configured',
      message_code: API_MESSAGE_CODES.accountedTestNotConfigured,
    })
    expect(notConfigured.json().message).toContain('OB_ACC_URL')
    expect(notConfigured.json().reason).toContain('OB_ACC_URL')

    const seeded = await repo.updateAccountedSettings({
      url: 'http://accounted.example/api/v1',
      cid: STORE_ID,
      key: 'test_accounted_key_123456',
    }, 'test')
    expect(seeded.ok).toBe(true)

    const get = await app.inject({
      method: 'GET', url: '/api/settings/accounted',
      headers: { cookie: h.cookieHeader },
    })
    expect(get.json()).toMatchObject({
      ok: true,
      note_code: API_MESSAGE_CODES.accountedActivationNote,
    })
    expect(get.json().note).toContain('nästa sync-start')
    expect(get.body).not.toContain('test_accounted_key_123456')

    const ok = await app.inject({
      method: 'POST', url: '/api/settings/accounted/test',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({
      ok: true,
      status: 'ok',
      message_code: API_MESSAGE_CODES.accountedTestOk,
    })
    expect(ok.json().message).toBe('Anslutning OK — Accounted nåddes.')

    testResult = { ok: false, status: 'unauthorized', httpStatus: 401 }
    const unauthorized = await app.inject({
      method: 'POST', url: '/api/settings/accounted/test',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(unauthorized.statusCode).toBe(200)
    expect(unauthorized.json()).toMatchObject({
      ok: false,
      status: 'unauthorized',
      message_code: API_MESSAGE_CODES.accountedTestUnauthorized,
      message_params: { status: 401 },
    })
    expect(unauthorized.json().message).toContain('401')
  })

  it('butiksradering: ogiltigt id och saknad butik ger koder', async () => {
    const { app, h } = await mkLoggedIn()
    const bad = await app.inject({
      method: 'POST', url: '/api/settings/stores/not-a-uuid/delete',
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toMatchObject({
      ok: false,
      message_code: API_MESSAGE_CODES.commonInvalidStoreId,
      message_params: { id: 'not-a-uuid' },
    })
    expect(bad.json().reason).toContain('UUID')

    const missing = await app.inject({
      method: 'POST', url: `/api/settings/stores/${MISSING_ID}/delete`,
      headers: { cookie: h.cookieHeader, 'x-csrf-token': h.csrf },
    })
    expect(missing.statusCode).toBe(404)
    expect(missing.json()).toMatchObject({
      ok: false,
      message_code: API_MESSAGE_CODES.commonStoreNotFound,
    })
  })
})
