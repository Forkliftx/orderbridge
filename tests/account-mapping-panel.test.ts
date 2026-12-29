import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ACCOUNT_MAPPING_GROUPS, ACCOUNT_MAPPING_KEYS, DEFAULT_ACCOUNT_MAPPING } from '../src/domain/accountMapping.js'
import { API_MESSAGE_CODES, repoFailureMessage } from '../src/panel/apiMessages.js'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { buildPanelServer } from '../src/panel/server.js'

const BASE_CFG = { password: 'hemligt', sessionSecret: 'test-session-secret' }
const HTML = readFileSync(resolve(process.cwd(), 'src/panel/public/index.html'), 'utf8')

function dictionary(id: 'i18n-sv' | 'i18n-en'): Record<string, string> {
  const match = HTML.match(new RegExp(`<script id="${id}" type="application/json">([\\s\\S]*?)</script>`))
  if (!match?.[1]) throw new Error(`Missing dictionary ${id}`)
  return JSON.parse(match[1]) as Record<string, string>
}

async function loggedInPanel() {
  const repo = new MemoryRepo()
  const app = buildPanelServer(repo, BASE_CFG)
  const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: BASE_CFG.password } })
  const cookie = login.cookies.find((c) => c.name === 'ob_session')
  return {
    repo,
    app,
    cookieHeader: `ob_session=${cookie?.value}`,
    csrf: login.json().csrfToken as string,
  }
}

describe('panel-API: kontomappning', () => {
  it('GET kräver session och POST kräver giltig session + CSRF', async () => {
    const repo = new MemoryRepo()
    const app = buildPanelServer(repo, BASE_CFG)
    expect((await app.inject({ method: 'GET', url: '/api/settings/account-mappings' })).statusCode).toBe(401)

    const { app: loggedApp, cookieHeader } = await loggedInPanel()
    const noCsrf = await loggedApp.inject({
      method: 'POST',
      url: '/api/settings/account-mappings',
      headers: { cookie: cookieHeader },
      payload: { mappings: { revenue_se_25: '3999' } },
    })
    expect(noCsrf.statusCode).toBe(403)
  })

  it('GET returnerar alla 13 rader i stabil ordning med standardvärden och grupper', async () => {
    const { app, cookieHeader } = await loggedInPanel()
    const res = await app.inject({
      method: 'GET',
      url: '/api/settings/account-mappings',
      headers: { cookie: cookieHeader },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      mappings: ACCOUNT_MAPPING_KEYS.map((key) => ({
        key,
        account_number: DEFAULT_ACCOUNT_MAPPING[key],
        default_account_number: DEFAULT_ACCOUNT_MAPPING[key],
        customized: false,
        group: ACCOUNT_MAPPING_GROUPS[key],
      })),
    })
  })

  it('POST sparar endast angivna överrides och GET visar customized; null/tom sträng återställer', async () => {
    const { app, cookieHeader, csrf } = await loggedInPanel()
    const headers = { cookie: cookieHeader, 'x-csrf-token': csrf }
    const saved = await app.inject({
      method: 'POST',
      url: '/api/settings/account-mappings',
      headers,
      payload: { mappings: { revenue_se_25: ' 3999 ', vat_25: '0099' } },
    })
    expect(saved.statusCode).toBe(200)
    expect(saved.json().ok).toBe(true)
    expect(saved.json().mappings.find((m: { key: string }) => m.key === 'revenue_se_25')).toMatchObject({
      account_number: '3999',
      customized: true,
      group: 'sales',
    })
    expect(saved.json().mappings.find((m: { key: string }) => m.key === 'vat_25')).toMatchObject({
      account_number: '0099',
      customized: true,
      group: 'vat',
    })
    expect(saved.json().mappings.find((m: { key: string }) => m.key === 'revenue_se_12')).toMatchObject({
      account_number: '3052',
      customized: false,
    })

    const partial = await app.inject({
      method: 'POST',
      url: '/api/settings/account-mappings',
      headers,
      payload: { mappings: { vat_25: null } },
    })
    expect(partial.statusCode).toBe(200)
    expect(partial.json().mappings.find((m: { key: string }) => m.key === 'revenue_se_25')?.account_number).toBe('3999')
    expect(partial.json().mappings.find((m: { key: string }) => m.key === 'vat_25')).toMatchObject({
      account_number: '2611',
      customized: false,
    })

    const cleared = await app.inject({
      method: 'POST',
      url: '/api/settings/account-mappings',
      headers,
      payload: { mappings: { revenue_se_25: '   ' } },
    })
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json().mappings.find((m: { key: string }) => m.key === 'revenue_se_25')).toMatchObject({
      account_number: '3051',
      customized: false,
    })

    const get = await app.inject({
      method: 'GET',
      url: '/api/settings/account-mappings',
      headers: { cookie: cookieHeader },
    })
    expect(get.json().mappings.every((m: { customized: boolean }) => m.customized === false)).toBe(true)
  })

  it('okänd nyckel ger 400 med stabil kod och field_errors utan delvis skrivning', async () => {
    const { app, repo, cookieHeader, csrf } = await loggedInPanel()
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/account-mappings',
      headers: { cookie: cookieHeader, 'x-csrf-token': csrf },
      payload: { mappings: { revenue_se_25: '3999', made_up_key: '1234' } },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({
      ok: false,
      message_code: API_MESSAGE_CODES.accountMappingUnknownKey,
      message_params: { key: 'made_up_key' },
      field_errors: [{
        key: 'made_up_key',
        message_code: API_MESSAGE_CODES.accountMappingUnknownKey,
        message_params: { key: 'made_up_key' },
      }],
    })
    expect((await repo.getAccountMappings()).revenue_se_25).toBe('3051')
  })

  it('ogiltigt konto ger 400 med field_errors och ingen delvis skrivning', async () => {
    const { app, repo, cookieHeader, csrf } = await loggedInPanel()
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/account-mappings',
      headers: { cookie: cookieHeader, 'x-csrf-token': csrf },
      payload: { mappings: { revenue_se_12: '3998', vat_25: '30A1' } },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({
      ok: false,
      message_code: API_MESSAGE_CODES.accountMappingInvalidAccount,
      message_params: { key: 'vat_25', account: '30A1' },
      field_errors: [{
        key: 'vat_25',
        message_code: API_MESSAGE_CODES.accountMappingInvalidAccount,
        message_params: { account: '30A1' },
      }],
    })
    expect((await repo.getAccountMappings()).revenue_se_12).toBe('3052')
  })

  it('tom patch ger 400 empty med tom field_errors-lista', async () => {
    const { app, cookieHeader, csrf } = await loggedInPanel()
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/account-mappings',
      headers: { cookie: cookieHeader, 'x-csrf-token': csrf },
      payload: { mappings: {} },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({
      ok: false,
      message_code: API_MESSAGE_CODES.accountMappingEmpty,
      field_errors: [],
    })
  })

  it('alla 13 värden kan sparas och läsas tillbaka med ledande nollor bevarade', async () => {
    const { app, cookieHeader, csrf } = await loggedInPanel()
    const values = Object.fromEntries(ACCOUNT_MAPPING_KEYS.map((key, index) => [key, String(1000 + index)]))
    const saved = await app.inject({
      method: 'POST',
      url: '/api/settings/account-mappings',
      headers: { cookie: cookieHeader, 'x-csrf-token': csrf },
      payload: { mappings: values },
    })
    expect(saved.statusCode).toBe(200)
    for (const row of saved.json().mappings as Array<{ key: string; account_number: string; customized: boolean }>) {
      expect(row.account_number).toBe(values[row.key as keyof typeof values])
      expect(row.customized).toBe(true)
    }
  })

  it('DB-/repo-fel ger 500 med save_failed-kod och teknisk reason', async () => {
    const { app, repo, cookieHeader, csrf } = await loggedInPanel()
    vi.spyOn(repo, 'updateAccountMappings').mockRejectedValueOnce(new Error('db offline'))
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/account-mappings',
      headers: { cookie: cookieHeader, 'x-csrf-token': csrf },
      payload: { mappings: { revenue_se_25: '3999' } },
    })
    expect(res.statusCode).toBe(500)
    expect(res.json()).toMatchObject({
      ok: false,
      reason: 'db offline',
      message_code: API_MESSAGE_CODES.accountMappingSaveFailed,
    })
  })

  it('repo-reasons för kontomappning mappas till stabila koder', () => {
    expect(repoFailureMessage('no account mappings in patch')?.message_code).toBe(API_MESSAGE_CODES.accountMappingEmpty)
    expect(repoFailureMessage('unknown account mapping key "foo"')).toMatchObject({
      message_code: API_MESSAGE_CODES.accountMappingUnknownKey,
      message_params: { key: 'foo' },
    })
    expect(repoFailureMessage('revenue_se_25: account must be exactly 4 digits (got "30A1")')).toMatchObject({
      message_code: API_MESSAGE_CODES.accountMappingInvalidAccount,
      message_params: { key: 'revenue_se_25', account: '30A1' },
    })
  })
})

describe('panel-UI: kontomappning', () => {
  it('har gemensam flikrad, accountMappingsView och rätt endpoint', () => {
    expect(HTML).toContain('role="tablist"')
    expect(HTML).toContain('id="settingsTabGeneral"')
    expect(HTML).toContain('id="settingsTabAccountMapping"')
    expect(HTML).toContain('settingsTab === \'account_mapping\'')
    expect(HTML).toContain('async function accountMappingsView()')
    expect(HTML).toContain("api('GET', '/api/settings/account-mappings')")
    expect(HTML).toContain("api('POST', '/api/settings/account-mappings'")
    expect(HTML).toContain("['sales', 'vat', 'balance']")
  })

  it('renderar konton med inputattribut, standardvärde, badge, återställning och spara', () => {
    expect(HTML).toContain('inputmode="numeric"')
    expect(HTML).toContain('maxlength="4"')
    expect(HTML).toContain('pattern="[0-9]{4}"')
    expect(HTML).toContain('aria-describedby="${escapeAttr(errorId)}"')
    expect(HTML).toContain('f-custom-badge')
    expect(HTML).toContain("t('settings.account_mapping.customized')")
    expect(HTML).toContain("t('settings.account_mapping.default', { account: m.default_account_number })")
    expect(HTML).toContain('class="f-reset-row"')
    expect(HTML).toContain('id="accountMappingResetAll"')
    expect(HTML).toContain('id="accountMappingSave"')
    expect(HTML).toContain("confirm(t('settings.account_mapping.reset_all_confirm'))")
  })

  it('klientvaliderar fyra siffror och visar serverfel per rad med aria-invalid', () => {
    expect(HTML).toContain('/^[0-9]{4}$/.test(value)')
    expect(HTML).toContain("setRowError(row, t('settings.account_mapping.invalid_account'))")
    expect(HTML).toContain("input.setAttribute('aria-invalid', 'true')")
    expect(HTML).toContain("input.removeAttribute('aria-invalid')")
    expect(HTML).toContain('e?.body?.field_errors')
    expect(HTML).toContain('t(fieldError.message_code')
    expect(HTML).toContain('const apiError = (message, body, status) => Object.assign(new Error(message), { body, status })')
    expect(HTML).toContain('throw apiError(msg, rj, retry.status)')
    expect(HTML).toContain('throw apiError(msg, json, res.status)')
  })

  it('har alla 13 etiketter, grupprubriker och båda informationsrutorna i sv och en', () => {
    for (const id of ['i18n-sv', 'i18n-en'] as const) {
      const dict = dictionary(id)
      for (const key of ACCOUNT_MAPPING_KEYS) expect(dict[`settings.account_mapping.${key}`], `${id}:${key}`).toBeTruthy()
      expect(dict['settings.account_mapping.group.sales']).toBeTruthy()
      expect(dict['settings.account_mapping.group.vat']).toBeTruthy()
      expect(dict['settings.account_mapping.group.balance']).toBeTruthy()
      expect(dict['settings.account_mapping.scope_note']).toMatch(/butiker|stores/)
      expect(dict['settings.account_mapping.scope_note']).toMatch(/framtida verifikat|future journal entries/)
      expect(dict['settings.account_mapping.accounted_2645']).toContain('2645 / 2614')
      expect(dict['settings.account_mapping.accounted_2645']).toContain('vat_code')
      expect(dict['settings.account_mapping.accounted_2645']).toContain('eu_services')
      expect(dict['settings.account_mapping.accounted_2645']).toContain('0.25')
      expect(dict['settings.account_mapping.accounted_2645']).toMatch(/netto noll|net zero/)
      expect(dict['settings.account_mapping.accounted_underlag']).toMatch(/ruta 21|box 21/)
      expect(dict['settings.account_mapping.accounted_underlag']).toMatch(/automatiskt|automatically/)
      expect(dict['settings.account_mapping.accounted_draft']).toContain('mark-paid')
      expect(dict['settings.account_mapping.accounted_draft']).toMatch(/utkast|draft/)
      expect(dict['settings.account_mapping.accounted_draft']).toContain('Accounted')
    }
  })

  it('payout- och bokföringstexter innehåller inte hårdkodade standardkonton', () => {
    expect(HTML).not.toMatch(/\b(1930|6065|1962)\b/)
    expect(dictionary('i18n-sv')['payouts.table.net']).toBe('Netto')
    expect(dictionary('i18n-sv')['payouts.table.fees']).toBe('Avgifter')
    expect(dictionary('i18n-sv')['payouts.table.gross']).toBe('Brutto')
    expect(dictionary('i18n-en')['payouts.table.net']).toBe('Net')
    expect(dictionary('i18n-en')['payouts.table.fees']).toBe('Fees')
    expect(dictionary('i18n-en')['payouts.table.gross']).toBe('Gross')
  })
})
