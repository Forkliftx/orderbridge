/**
 * accountMapping.ts — globala kontoöverrides för OrderBridge.
 *
 * Saknad rad betyder alltid "använd dagens standardkonto". Endast avvikelser
 * ska lagras (overrides), så en ny installation behöver ingen seedning och en
 * borttagen rad återställer standardbokföringen.
 *
 * Konton är text, aldrig tal: fyrsiffriga BAS-konton kan börja på noll och
 * ledande nollor får aldrig försvinna genom JSON-/SQL-numrifiering.
 */

export const ACCOUNT_MAPPING_KEYS = [
  'revenue_se_25',
  'revenue_se_12',
  'revenue_se_6',
  'revenue_export_goods',
  'revenue_eu_goods',
  'revenue_services_export',
  'revenue_services_eu',
  'vat_25',
  'vat_12',
  'vat_6',
  'ar_stripe',
  'bank',
  'stripe_fees',
] as const

export type AccountMappingKey = typeof ACCOUNT_MAPPING_KEYS[number]
export type AccountMapping = Record<AccountMappingKey, string>
export type AccountMappingPatch = Partial<Record<AccountMappingKey, string | null>>
export type AccountMappingGroup = 'sales' | 'vat' | 'balance'

/** Standardvärden = exakt den bokföring OrderBridge använde innan mappningen. */
export const DEFAULT_ACCOUNT_MAPPING: AccountMapping = Object.freeze({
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

/** Stabil gruppindelning för panelens ordnade lista. */
export const ACCOUNT_MAPPING_GROUPS: Record<AccountMappingKey, AccountMappingGroup> = Object.freeze({
  revenue_se_25: 'sales',
  revenue_se_12: 'sales',
  revenue_se_6: 'sales',
  revenue_export_goods: 'sales',
  revenue_eu_goods: 'sales',
  revenue_services_export: 'sales',
  revenue_services_eu: 'sales',
  vat_25: 'vat',
  vat_12: 'vat',
  vat_6: 'vat',
  ar_stripe: 'balance',
  bank: 'balance',
  stripe_fees: 'balance',
})

const KNOWN_KEYS = new Set<string>(ACCOUNT_MAPPING_KEYS)
const ACCOUNT_NUMBER_RE = /^[0-9]{4}$/

export function isAccountMappingKey(value: string): value is AccountMappingKey {
  return KNOWN_KEYS.has(value)
}

/** Exakt fyra siffror efter trim. Tomt värde är inte ett giltigt kontonummer. */
export function isValidAccountNumber(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_NUMBER_RE.test(value.trim())
}

/**
 * Fail-closed-fel vid en korrupt icke-tom rad i DB. Vi får aldrig tystna och
 * falla tillbaka till default här: då skulle ett verifikat bokföras mot ett
 * konto som varken är användarens override eller uttryckligen vald standard.
 */
export class AccountMappingError extends Error {
  readonly key: AccountMappingKey
  readonly accountNumber: string

  constructor(key: AccountMappingKey, value: unknown) {
    const accountNumber = value === null || value === undefined ? '' : String(value)
    super(`ogiltig kontomappning för ${key}: "${accountNumber}" (förväntade exakt fyra siffror)`)
    this.name = 'AccountMappingError'
    this.key = key
    this.accountNumber = accountNumber
  }
}

export interface AccountMappingRow {
  key: string
  account_number?: unknown
}

type AccountMappingMergeInput =
  | ReadonlyArray<AccountMappingRow>
  | Readonly<Record<string, unknown>>

/**
 * Blanda DB-rader/overrides med standardvärden.
 *
 * - Saknad rad, null eller tom sträng = standard för just den nyckeln.
 * - Okända nycklar ignoreras vid läsning (framtida versioner kan ha skrivit
 *   dem utan att äldre kod ska krascha).
 * - En känd nyckel med icke-tomt ogiltigt värde kastar AccountMappingError.
 */
export function mergeAccountMapping(rows: AccountMappingMergeInput): AccountMapping {
  const merged: AccountMapping = { ...DEFAULT_ACCOUNT_MAPPING }
  const apply = (key: string, raw: unknown): void => {
    if (!isAccountMappingKey(key)) return
    if (raw === null || raw === undefined) {
      merged[key] = DEFAULT_ACCOUNT_MAPPING[key]
      return
    }
    if (typeof raw !== 'string') throw new AccountMappingError(key, raw)
    const trimmed = raw.trim()
    if (trimmed === '') {
      merged[key] = DEFAULT_ACCOUNT_MAPPING[key]
      return
    }
    if (!ACCOUNT_NUMBER_RE.test(trimmed)) throw new AccountMappingError(key, raw)
    merged[key] = trimmed
  }

  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (row && typeof row === 'object' && typeof row.key === 'string') {
        apply(row.key, row.account_number)
      }
    }
  } else if (rows && typeof rows === 'object') {
    for (const [key, value] of Object.entries(rows)) apply(key, value)
  }
  return merged
}

export type AccountMappingPatchErrorCode = 'empty' | 'unknown_key' | 'invalid_account'

export interface AccountMappingPatchError {
  key: string
  code: Exclude<AccountMappingPatchErrorCode, 'empty'>
  account?: string
}

export type ParseAccountMappingPatchResult =
  | { ok: true; patch: AccountMappingPatch }
  | {
      ok: false
      code: AccountMappingPatchErrorCode
      reason: string
      errors: AccountMappingPatchError[]
    }

function patchErrorReason(error: AccountMappingPatchError): string {
  if (error.code === 'unknown_key') return `unknown account mapping key "${error.key}"`
  return `${error.key}: account must be exactly 4 digits (got "${error.account ?? ''}")`
}

/**
 * Validera en partial patch innan någon skrivning sker.
 *
 * null eller tom sträng normaliseras till null = återställ till standard.
 * Okända nycklar avvisas (till skillnad från läsning, där de ignoreras).
 */
export function parseAccountMappingPatch(input: unknown): ParseAccountMappingPatchResult {
  if (input === null || input === undefined || typeof input !== 'object' || Array.isArray(input)) {
    return {
      ok: false,
      code: 'empty',
      reason: 'no account mappings in patch',
      errors: [],
    }
  }
  const entries = Object.entries(input as Record<string, unknown>)
  if (entries.length === 0) {
    return {
      ok: false,
      code: 'empty',
      reason: 'no account mappings in patch',
      errors: [],
    }
  }

  const patch: AccountMappingPatch = {}
  const errors: AccountMappingPatchError[] = []
  for (const [key, raw] of entries) {
    if (!isAccountMappingKey(key)) {
      errors.push({ key, code: 'unknown_key' })
      continue
    }
    if (raw === null || raw === undefined) {
      patch[key] = null
      continue
    }
    if (typeof raw !== 'string') {
      errors.push({ key, code: 'invalid_account', account: String(raw) })
      continue
    }
    const trimmed = raw.trim()
    if (trimmed === '') {
      patch[key] = null
      continue
    }
    if (!ACCOUNT_NUMBER_RE.test(trimmed)) {
      errors.push({ key, code: 'invalid_account', account: raw })
      continue
    }
    patch[key] = trimmed
  }

  if (errors.length > 0) {
    return {
      ok: false,
      code: errors[0]!.code,
      reason: errors.map(patchErrorReason).join('; '),
      errors,
    }
  }
  return { ok: true, patch }
}
