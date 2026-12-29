/**
 * accountedSettings.ts — validering och masking för panelens Accounted-anslutning.
 *
 * Värdena lagras i .env (källan för nya worker-processer) och visas via
 * panel-API:t. OB_ACC_KEY lämnar ALDRIG servern i klartext: API och UI får
 * endast veta om nyckeln är konfigurerad samt en fast mask.
 */
import type {
  AccountedConnectionConfig,
  AccountedSettingsPatch,
  AccountedSettingsView,
} from './repo.js'
import { UUID_RE } from './repoValidation.js'
import { validateEnvValue, type ValidationResult } from '../lib/securityValidation.js'

export const ACCOUNTED_KEY_MASK = '••••••••'

export interface RawAccountedSettings {
  url: string | null
  cid: string | null
  key: string | null
}

/** http(s):// med hostname, utan credentials/query/hash. Path (t.ex. /api/v1) bevaras. */
export function validateAccountedUrl(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string') return { ok: false, reason: 'OB_ACC_URL: invalid URL' }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, reason: 'OB_ACC_URL: required' }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'OB_ACC_URL: invalid URL (expected http:// or https://)' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `OB_ACC_URL: invalid protocol "${parsed.protocol}" (only http/https allowed)` }
  }
  if (!parsed.hostname) return { ok: false, reason: 'OB_ACC_URL: hostname required' }
  if (parsed.username || parsed.password) return { ok: false, reason: 'OB_ACC_URL: URL credentials are not allowed' }
  if (parsed.search || parsed.hash) return { ok: false, reason: 'OB_ACC_URL: query/hash is not allowed in the base URL' }

  const pathname = parsed.pathname.replace(/\/+$/, '')
  const value = `${parsed.protocol}//${parsed.host}${pathname}`
  const checked = validateEnvValue(value)
  if (!checked.ok) return { ok: false, reason: `OB_ACC_URL: ${checked.reason}` }
  return { ok: true, value }
}

/** Accounted company id måste vara UUID (samma format som worker/API förväntar). */
export function validateAccountedCid(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string' || !UUID_RE.test(raw.trim())) {
    return { ok: false, reason: `OB_ACC_CID: invalid UUID "${String(raw ?? '')}"` }
  }
  return { ok: true, value: raw.trim() }
}

export function validateAccountedKey(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string') return { ok: false, reason: 'OB_ACC_KEY: invalid value' }
  const value = raw.trim()
  if (value === ACCOUNTED_KEY_MASK) {
    return { ok: false, reason: 'OB_ACC_KEY: masked placeholder cannot be saved' }
  }
  const checked = validateEnvValue(value)
  if (!checked.ok) return { ok: false, reason: `OB_ACC_KEY: ${checked.reason}` }
  return { ok: true, value: checked.value }
}

export interface AccountedSettingsInput {
  url?: unknown
  cid?: unknown
  key?: unknown
}

/**
 * Validera ett patch innan .env-skrivning. Utelämnade fält behålls; en tom
 * nyckel betyder "behåll befintlig" (samma UX som panelens övriga nyckelfält).
 */
export function validateAccountedSettingsPatch(
  input: AccountedSettingsInput,
): ValidationResult<AccountedSettingsPatch> {
  const out: AccountedSettingsPatch = {}
  let changed = 0

  if (input.url !== undefined) {
    if (typeof input.url !== 'string' || input.url.trim() === '') {
      return { ok: false, reason: 'OB_ACC_URL: required' }
    }
    const checked = validateAccountedUrl(input.url)
    if (!checked.ok) return checked
    out.url = checked.value
    changed++
  }
  if (input.cid !== undefined) {
    if (typeof input.cid !== 'string' || input.cid.trim() === '') {
      return { ok: false, reason: 'OB_ACC_CID: required' }
    }
    const checked = validateAccountedCid(input.cid)
    if (!checked.ok) return checked
    out.cid = checked.value
    changed++
  }
  if (input.key !== undefined) {
    if (typeof input.key !== 'string') return { ok: false, reason: 'OB_ACC_KEY: invalid value' }
    if (input.key.trim() !== '') {
      const checked = validateAccountedKey(input.key)
      if (!checked.ok) return checked
      out.key = checked.value
      changed++
    }
  }
  if (changed === 0) return { ok: false, reason: 'no fields to update' }
  return { ok: true, value: out }
}

export function toAccountedSettingsView(raw: RawAccountedSettings): AccountedSettingsView {
  const url = raw.url && raw.url.trim() !== '' ? raw.url : null
  const cid = raw.cid && raw.cid.trim() !== '' ? raw.cid : null
  const keyConfigured = Boolean(raw.key && raw.key.trim() !== '')
  return {
    url,
    cid,
    key_configured: keyConfigured,
    key_masked: keyConfigured ? ACCOUNTED_KEY_MASK : null,
    complete: Boolean(url && cid && keyConfigured),
  }
}

export function toAccountedConnectionConfig(raw: RawAccountedSettings): AccountedConnectionConfig | null {
  if (!raw.url || !raw.cid || !raw.key) return null
  if (raw.url.trim() === '' || raw.cid.trim() === '' || raw.key.trim() === '') return null
  return { url: raw.url, cid: raw.cid, key: raw.key }
}

const PLACEHOLDER_UUID = '00000000-0000-0000-0000-000000000000'

/**
 * Exempelvärdena i .env.example/.env.docker.example ska inte räknas som att en
 * användare redan har konfigurerat anslutningen. Då kan onboarding-guiden visas
 * även efter `cp .env.docker.example .env`.
 */
export function isPlaceholderConfigValue(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return true
  const trimmed = value.trim()
  if (!trimmed) return true
  if (/^CHANGE_ME/i.test(trimmed) || /^REPLACE_ME/i.test(trimmed)) return true
  if (trimmed === PLACEHOLDER_UUID) return true
  if (/^https?:\/\/ACCOUNTED_HOST(?::\d+)?(?:\/|$)/i.test(trimmed)) return true
  return false
}

/** Finns några verkliga Accounted-/butiksnycklar i env-snapshoten? */
export function hasConfiguredEnvKeys(env: Map<string, string>): boolean {
  const exact = new Set(['OB_ACC_URL', 'OB_ACC_CID', 'OB_ACC_KEY', 'OB_PS_KEY', 'STRIPE_API_KEY'])
  for (const [key, value] of env) {
    if (isPlaceholderConfigValue(value)) continue
    if (exact.has(key) || key.startsWith('OB_PS_KEY_') || key.startsWith('OB_STRIPE_KEY_')) return true
  }
  return false
}
