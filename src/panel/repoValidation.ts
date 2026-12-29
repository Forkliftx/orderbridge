/**
 * repoValidation.ts — delade valideringsregler för panelens repokontrakt.
 *
 * PostgresRepo är normen: den körs mot produktionsdatabasen och avgör därför
 * vilka värden som får nå SQL. MemoryRepo är test-/protokollagret och får
 * aldrig acceptera indata som PostgresRepo nekar, eller normalisera annorlunda.
 *
 * Här samlas därför reglerna som båda reporna måste dela:
 * - updateStoreSettings: test_mode (boolean), customer_type_mode, ps_url
 *   (http/https, hostname, inga credentials; /api och trailing slash strippas),
 *   kalenderdatum 2000-2100, datumfönster (slut >= start) samt
 *   stripe_key_env/ps_key_env (butiksspecifika OB_*_KEY_<STOREKEY>-namn).
 *   Tomma värden normaliseras till null på samma sätt som SQL-lagret.
 * - createStore: butiksnyckel, namn och ps_url (samma URL-normalisering).
 * - getStoreDeleteStats/deleteStore: UUID innan något kan nå SQL.
 * - writeEnvKey: gemensam namn- och värdevalidering innan env-skrivning.
 */
import type { StoreSettingsView } from './repo.js'
import { isCustomerTypeMode } from '../domain/customerType.js'
import { isValidCalendarDate } from '../lib/seTime.js'
import {
  validateEnvValue,
  validatePanelEnvKeyName,
  validatePanelUrl,
  validateStoreKeyEnvName,
  type ValidationResult,
} from '../lib/securityValidation.js'

export type StoreSettingsPatch = Partial<Pick<
  StoreSettingsView,
  'test_mode' | 'ps_url' | 'order_cutoff' | 'order_window_end' |
  'payout_cutoff' | 'payout_window_end' | 'stripe_key_env' | 'ps_key_env' |
  'customer_type_mode'
>>

type StoreWindowValues = Pick<
  StoreSettingsView,
  'order_cutoff' | 'order_window_end' | 'payout_cutoff' | 'payout_window_end'
>

const STORE_DATE_KEYS = [
  'order_cutoff', 'order_window_end', 'payout_cutoff', 'payout_window_end',
] as const
const STORE_KEY_ENV_FIELDS = ['stripe_key_env', 'ps_key_env'] as const
const STORE_SETTING_KEYS = new Set<string>([
  'test_mode', 'customer_type_mode', 'ps_url', ...STORE_DATE_KEYS, ...STORE_KEY_ENV_FIELDS,
])
const STORE_KEY_RE = /^[a-z0-9][a-z0-9_-]{1,60}$/
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Validera butiks-id innan SQL. PostgresRepo och MemoryRepo delar regeln. */
export function validateStoreId(storeId: string): ValidationResult<string> {
  if (typeof storeId !== 'string' || !UUID_RE.test(storeId)) {
    return { ok: false, reason: `ogiltigt butiks-id "${String(storeId)}" (förväntade UUID)` }
  }
  return { ok: true, value: storeId }
}

function isStoreDateKey(key: string): key is typeof STORE_DATE_KEYS[number] {
  return (STORE_DATE_KEYS as readonly string[]).includes(key)
}

function isStoreKeyEnvField(key: string): key is typeof STORE_KEY_ENV_FIELDS[number] {
  return (STORE_KEY_ENV_FIELDS as readonly string[]).includes(key)
}

/**
 * Validera och normalisera ett updateStoreSettings-patch innan lagring/SQL.
 * Samma felordning och reason-texter som PostgresRepo historiskt använt.
 */
export function validateStoreSettingsPatch(patch: StoreSettingsPatch): ValidationResult<StoreSettingsPatch> {
  const normalized: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(patch)) {
    if (key === 'test_mode') continue
    if (key === 'customer_type_mode') {
      if (!isCustomerTypeMode(raw)) {
        return { ok: false, reason: 'customer_type_mode must be b2c_only or b2c_b2b' }
      }
      normalized[key] = raw
      continue
    }
    if (key === 'ps_url') {
      if (raw !== null && raw !== '') {
        const checked = validatePanelUrl(raw, 'ps_url')
        if (!checked.ok) return checked
        normalized[key] = checked.value
      } else {
        normalized[key] = null
      }
      continue
    }
    if (!STORE_SETTING_KEYS.has(key)) continue
    if (raw === null || raw === '') {
      normalized[key] = null
      continue
    }
    if (isStoreDateKey(key)) {
      if (!isValidCalendarDate(raw)) {
        return { ok: false, reason: `${key}: invalid date "${String(raw)}" (expected valid YYYY-MM-DD, 2000-2100)` }
      }
      normalized[key] = raw
      continue
    }
    if (isStoreKeyEnvField(key)) {
      const checked = validateStoreKeyEnvName(key === 'stripe_key_env' ? 'stripe' : 'ps', raw)
      if (!checked.ok) return { ok: false, reason: `${key}: ${checked.reason}` }
      normalized[key] = checked.value
    }
  }
  if ('test_mode' in patch) {
    if (typeof patch.test_mode !== 'boolean') {
      return { ok: false, reason: 'test_mode must be true or false' }
    }
    normalized.test_mode = patch.test_mode
  }
  return { ok: true, value: normalized as StoreSettingsPatch }
}

/** Slå ihop patch med befintliga fönster före fönsterkontrollen (båda reporna). */
export function mergeStoreWindows(patch: StoreSettingsPatch, current: StoreWindowValues): StoreWindowValues {
  return {
    order_cutoff: 'order_cutoff' in patch ? (patch.order_cutoff || null) : (current.order_cutoff || null),
    order_window_end: 'order_window_end' in patch ? (patch.order_window_end || null) : (current.order_window_end || null),
    payout_cutoff: 'payout_cutoff' in patch ? (patch.payout_cutoff || null) : (current.payout_cutoff || null),
    payout_window_end: 'payout_window_end' in patch ? (patch.payout_window_end || null) : (current.payout_window_end || null),
  }
}

/** Fönsterregel: slut >= start när båda är satta; tomt fönster är tillåtet. */
export function validateStoreWindowOrder(merged: StoreWindowValues): ValidationResult<undefined> {
  const winCheck = (start: string | null, end: string | null, endName: string) =>
    (start && end && String(end) < String(start)) ? `${endName}: window end (${end}) is before start (${start})` : null
  const orderError = winCheck(merged.order_cutoff, merged.order_window_end, 'order_window_end')
  if (orderError) return { ok: false, reason: orderError }
  const payoutError = winCheck(merged.payout_cutoff, merged.payout_window_end, 'payout_window_end')
  if (payoutError) return { ok: false, reason: payoutError }
  return { ok: true, value: undefined }
}

export type CreateStoreInput = { key: string; name: string; ps_url: string }
export type NormalizedCreateStoreInput = { key: string; name: string; ps_url: string }

/** Samma butiksnyckel-, namn- och URL-kontrakt i MemoryRepo och PostgresRepo. */
export function validateCreateStoreInput(input: CreateStoreInput): ValidationResult<NormalizedCreateStoreInput> {
  const key = input.key.trim().toLowerCase()
  if (!STORE_KEY_RE.test(key)) {
    return { ok: false, reason: `ogiltig butiksyckel "${input.key}" (a-z, siffror, - och _, minst 2 tecken)` }
  }
  const name = input.name.trim()
  if (!name) return { ok: false, reason: 'name required' }
  const checkedUrl = validatePanelUrl(input.ps_url, 'ps_url')
  if (!checkedUrl.ok) return { ok: false, reason: checkedUrl.reason }
  return { ok: true, value: { key, name, ps_url: checkedUrl.value } }
}

/** Gemensam namn- och värdevalidering för writeEnvKey (PostgresRepo = norm). */
export function validateEnvKeyWrite(name: string, value: string): ValidationResult<{ name: string; value: string }> {
  const checkedName = validatePanelEnvKeyName(name)
  if (!checkedName.ok) {
    return {
      ok: false,
      reason: checkedName.reason.startsWith('invalid name') ? checkedName.reason : `invalid name — ${checkedName.reason}`,
    }
  }
  const checkedValue = validateEnvValue(value)
  if (!checkedValue.ok) return checkedValue
  return { ok: true, value: { name: checkedName.value, value: checkedValue.value } }
}
