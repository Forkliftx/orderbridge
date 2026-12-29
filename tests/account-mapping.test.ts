import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_MAPPING_GROUPS,
  ACCOUNT_MAPPING_KEYS,
  AccountMappingError,
  DEFAULT_ACCOUNT_MAPPING,
  isAccountMappingKey,
  isValidAccountNumber,
  mergeAccountMapping,
  parseAccountMappingPatch,
  type AccountMapping,
} from '../src/domain/accountMapping.js'

describe('accountMapping: nycklar och standardvärden', () => {
  it('har exakt de 13 konfigurerbara nycklarna och dagens konton som standard', () => {
    expect(ACCOUNT_MAPPING_KEYS).toEqual([
      'revenue_se_25', 'revenue_se_12', 'revenue_se_6',
      'revenue_export_goods', 'revenue_eu_goods',
      'revenue_services_export', 'revenue_services_eu',
      'vat_25', 'vat_12', 'vat_6',
      'ar_stripe', 'bank', 'stripe_fees',
    ])
    expect(DEFAULT_ACCOUNT_MAPPING).toEqual({
      revenue_se_25: '3051',
      revenue_se_12: '3052',
      revenue_se_6: '3053',
      revenue_export_goods: '3105',
      revenue_eu_goods: '3108',
      revenue_services_export: '3305',
      revenue_services_eu: '3308',
      vat_25: '2611',
      vat_12: '2621',
      vat_6: '2631',
      ar_stripe: '1962',
      bank: '1930',
      stripe_fees: '6065',
    })
    expect(Object.keys(DEFAULT_ACCOUNT_MAPPING).sort()).toEqual([...ACCOUNT_MAPPING_KEYS].sort())
  })

  it('grupperar intäkter, moms och balans stabilt', () => {
    const groups = Object.values(ACCOUNT_MAPPING_GROUPS)
    expect(groups.filter((g) => g === 'sales')).toHaveLength(7)
    expect(groups.filter((g) => g === 'vat')).toHaveLength(3)
    expect(groups.filter((g) => g === 'balance')).toHaveLength(3)
  })
})

describe('accountMapping: kontovalidering', () => {
  it('accepterar exakt fyra siffror, inklusive ledande nollor och trim', () => {
    expect(isValidAccountNumber('3051')).toBe(true)
    expect(isValidAccountNumber('0123')).toBe(true)
    expect(isValidAccountNumber(' 0123 ')).toBe(true)
  })

  it.each([null, undefined, '', ' ', '123', '12345', '30A1', '30 51', 3051, true, {}])(
    'avvisar ogiltigt kontonummer %o',
    (value) => {
      expect(isValidAccountNumber(value)).toBe(false)
    },
  )

  it('känner igen kända nycklar och avvisar okända', () => {
    expect(isAccountMappingKey('revenue_se_25')).toBe(true)
    expect(isAccountMappingKey('frakt')).toBe(false)
  })
})

describe('accountMapping: merge med standardvärden', () => {
  it('saknad rad ger exakt standardmappningen', () => {
    expect(mergeAccountMapping([])).toEqual(DEFAULT_ACCOUNT_MAPPING)
    expect(mergeAccountMapping({})).toEqual(DEFAULT_ACCOUNT_MAPPING)
  })

  it('partiell mappning behåller standard för övriga nycklar', () => {
    const merged = mergeAccountMapping([
      { key: 'revenue_se_25', account_number: '3001' },
      { key: 'bank', account_number: '0123' },
    ])
    expect(merged.revenue_se_25).toBe('3001')
    expect(merged.bank).toBe('0123')
    expect(merged.vat_25).toBe('2611')
  })

  it('null, tomt värde och saknat värde ger standard per nyckel', () => {
    const merged = mergeAccountMapping([
      { key: 'revenue_se_25', account_number: null },
      { key: 'revenue_se_12', account_number: '' },
      { key: 'revenue_se_6' },
      { key: 'vat_25', account_number: '   ' },
    ])
    expect(merged).toEqual(DEFAULT_ACCOUNT_MAPPING)
  })

  it('okända nycklar ignoreras vid läsning', () => {
    const merged = mergeAccountMapping([
      { key: 'future_mapping', account_number: '9999' },
      { key: 'bank', account_number: '1940' },
    ])
    expect(merged.bank).toBe('1940')
    expect('future_mapping' in merged).toBe(false)
  })

  it('ogiltigt icke-tomt värde i DB kastar fail-closed AccountMappingError', () => {
    expect(() => mergeAccountMapping([{ key: 'bank', account_number: '19A0' }])).toThrow(AccountMappingError)
    expect(() => mergeAccountMapping({ revenue_se_25: '12345' })).toThrow(/revenue_se_25/)
  })
})

describe('accountMapping: parse partial patch', () => {
  it('trimmar giltiga konton och normaliserar tomt/null till återställning', () => {
    const result = parseAccountMappingPatch({
      revenue_se_25: ' 3001 ',
      revenue_se_12: '',
      vat_25: null,
      bank: '0123',
    })
    expect(result).toEqual({
      ok: true,
      patch: {
        revenue_se_25: '3001',
        revenue_se_12: null,
        vat_25: null,
        bank: '0123',
      },
    })
  })

  it('tomt eller icke-objekt avvisas som empty', () => {
    for (const input of [{}, null, undefined, [], '3051']) {
      const result = parseAccountMappingPatch(input)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.code).toBe('empty')
        expect(result.reason).toBe('no account mappings in patch')
      }
    }
  })

  it('okänd nyckel avvisas med stabil felkod och key', () => {
    const result = parseAccountMappingPatch({ frakt: '3051', bank: '1940' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('unknown_key')
      expect(result.errors).toContainEqual({ key: 'frakt', code: 'unknown_key' })
      expect(result.reason).toContain('unknown account mapping key "frakt"')
    }
  })

  it('ogiltigt konto avvisas utan att returnera någon delvis patch', () => {
    const result = parseAccountMappingPatch({ revenue_se_25: '3001', vat_25: '30A1' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('invalid_account')
      expect(result.errors).toEqual([
        { key: 'vat_25', code: 'invalid_account', account: '30A1' },
      ])
      expect(result.reason).toContain('vat_25: account must be exactly 4 digits')
    }
  })

  it('varje nyckel kan sättas till ett giltigt värde', () => {
    const patch = Object.fromEntries(
      ACCOUNT_MAPPING_KEYS.map((key, index) => [key, String(1000 + index).padStart(4, '0')]),
    ) as unknown as AccountMapping
    const result = parseAccountMappingPatch(patch)
    expect(result.ok).toBe(true)
    if (result.ok) expect(Object.keys(result.patch)).toEqual([...ACCOUNT_MAPPING_KEYS])
  })
})
