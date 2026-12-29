/**
 * securityValidation.ts — delade säkerhetskontroller för panelens URL- och
 * env-fält.
 *
 * Kontrollerna är rena och används av både PostgresRepo och MemoryRepo så att
 * produktionslagret och testmocken har samma kontrakt.
 */

export type ValidationResult<T = undefined> =
  | { ok: true; value: T }
  | { ok: false; reason: string }

const SENSITIVE_ENV_NAMES = new Set([
  'OB_DB_URL',
  'OB_MIGRATE_DB_URL',
  'OB_ACC_KEY',
  'OB_ACC_URL',
  'OB_ACC_CID',
  'OB_PANEL_PASSWORD',
  'OB_SESSION_SECRET',
  'OB_PANEL_SESSION_SECRET',
  'OB_PS_URL',
  'OB_ENV_FILE',
  'OB_TEST_DB_URL',
  'DATABASE_URL',
  'PGPASSWORD',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
])

const ENV_KEY_SUFFIX_RE = /^[A-Z0-9_]+$/
const ENV_VALUE_SHELL_META_RE = /[\0-\x1f\x7f;&|<>`$()'"\\]/

export function isSensitiveEnvName(name: string): boolean {
  return SENSITIVE_ENV_NAMES.has(name)
}

/** Butiksspecifika env-namn: OB_PS_KEY_<...> och OB_STRIPE_KEY_<...>. */
export function validateStoreKeyEnvName(kind: 'ps' | 'stripe', raw: unknown): ValidationResult<string> {
  const name = typeof raw === 'string' ? raw.trim() : ''
  const prefix = kind === 'ps' ? 'OB_PS_KEY_' : 'OB_STRIPE_KEY_'
  if (isSensitiveEnvName(name)) {
    return { ok: false, reason: `sensitive env name "${name}" is not allowed` }
  }
  if (!name.startsWith(prefix) || !ENV_KEY_SUFFIX_RE.test(name.slice(prefix.length))) {
    return { ok: false, reason: `invalid env name "${raw ?? ''}" (expected ${prefix}<STOREKEY>)` }
  }
  return { ok: true, value: name }
}

export function isAllowedStoreKeyEnvName(kind: 'ps' | 'stripe', raw: unknown): boolean {
  return validateStoreKeyEnvName(kind, raw).ok
}

/** Env-namn som panelens nyckelflöde får skriva (inkl. befintliga globala fallback). */
export function validatePanelEnvKeyName(raw: unknown): ValidationResult<string> {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (name === 'STRIPE_API_KEY' || name === 'OB_PS_KEY') return { ok: true, value: name }
  if (isSensitiveEnvName(name)) return { ok: false, reason: `sensitive env name "${name}" is not allowed` }
  const kind = name.startsWith('OB_PS_KEY_') ? 'ps' : name.startsWith('OB_STRIPE_KEY_') ? 'stripe' : null
  if (!kind) {
    return { ok: false, reason: 'invalid name — only API keys (OB_STRIPE_KEY_*/OB_PS_KEY_*/STRIPE_API_KEY) may be written' }
  }
  const checked = validateStoreKeyEnvName(kind, name)
  if (!checked.ok) return checked
  return { ok: true, value: checked.value }
}

/** Strikt värdekontroll innan en nyckel skrivs till .env via panelen. */
export function validateEnvValue(raw: unknown): ValidationResult<string> {
  const value = typeof raw === 'string' ? raw : ''
  if (!value || value.length < 8) {
    return { ok: false, reason: 'invalid value (at least 8 characters)' }
  }
  if (/\s/.test(value)) {
    return { ok: false, reason: 'invalid value (whitespace is not allowed)' }
  }
  if (ENV_VALUE_SHELL_META_RE.test(value)) {
    return { ok: false, reason: 'invalid value (shell metacharacters are not allowed)' }
  }
  return { ok: true, value }
}

/** Validera och normalisera en panel-URL: endast http(s), hostname krävs, inga credentials. */
export function validatePanelUrl(raw: unknown, field = 'url'): ValidationResult<string> {
  if (typeof raw !== 'string') return { ok: false, reason: `${field}: invalid URL` }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, reason: `${field}: invalid URL "${raw}"` }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: `${field}: invalid URL "${raw}" (expected https://domain.se)` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `${field}: invalid URL protocol "${parsed.protocol}" (only http/https allowed)` }
  }
  if (!parsed.hostname) {
    return { ok: false, reason: `${field}: invalid URL "${raw}" (hostname required)` }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: `${field}: URL credentials are not allowed` }
  }

  // Normalisera URL: ta bort trailing / och avslutande /api.
  let path = parsed.pathname.replace(/\/+$/, '')
  if (path.toLowerCase().endsWith('/api')) path = path.slice(0, -4).replace(/\/+$/, '')
  return { ok: true, value: `${parsed.protocol}//${parsed.host}${path}${parsed.search}${parsed.hash}` }
}
