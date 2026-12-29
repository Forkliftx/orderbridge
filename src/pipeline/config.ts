/**
 * config.ts — miljökonfiguration (env-split: hemligheter via env, parametrar via DB/settings).
 */
import { isAllowedStoreKeyEnvName, validateStoreKeyEnvName } from '../lib/securityValidation.js'

export interface ObConfig {
  dbUrl: string
  psUrl: string
  psKey: string
  accUrl: string
  accKey: string
  accCompanyId: string
  panelPassword: string
  sessionSecret: string
  panelHost: string
  panelPort: number
}

export interface DbConfig {
  dbUrl: string
}

export interface MigrateConfig extends DbConfig {
  /** true när OB_MIGRATE_DB_URL används (databasadministratör får skapa roll/DDL). */
  adminDsn: boolean
}

export type ConfigCommand = 'full' | 'serve' | 'sync'

export interface LoadConfigOptions {
  /**
   * Vilket kommando konfigurationen gäller. Default 'full' kräver alla
   * variabler för biblioteksanropare och tester.
   * worker.ts väljer 'serve' respektive 'sync' utifrån CLI-kommandot.
   */
  command?: ConfigCommand
  /**
   * Opt-in startvalidering för init/compose. Default false: befintliga
   * .env-filer ska inte blockeras av valideringen.
   */
  strict?: boolean
}

export const TEMPLATE_PANEL_PASSWORD = 'byttmig'
export const TEMPLATE_SESSION_SECRET = 'slumpad-lång-sträng'

const req = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`saknar env: ${name}`)
  return v
}

/**
 * STRICT-läge (endast opt-in från init/compose, aldrig default): stoppa start
 * med mallvärden eller tom sessionshemlighet. Standardanropet loadConfig utan
 * strict påverkas inte.
 */
export function assertStrictStartupSecrets(
  panelPassword: string | undefined,
  sessionSecret: string | undefined,
): void {
  if (!sessionSecret || sessionSecret.trim() === '') {
    throw new Error('strict: OB_SESSION_SECRET saknas eller är tom')
  }
  if (sessionSecret.trim() === TEMPLATE_SESSION_SECRET) {
    throw new Error(`strict: OB_SESSION_SECRET får inte vara mallvärdet "${TEMPLATE_SESSION_SECRET}"`)
  }
  if (!panelPassword || panelPassword.trim() === '') {
    throw new Error('strict: OB_PANEL_PASSWORD saknas eller är tom')
  }
  if (panelPassword.trim() === TEMPLATE_PANEL_PASSWORD) {
    throw new Error(`strict: OB_PANEL_PASSWORD får inte vara mallvärdet "${TEMPLATE_PANEL_PASSWORD}"`)
  }
}

// PS-nycklar per store via env OB_PS_KEY_<STOREKEY> (store.key med
// versaler/bindestreck → understreck). Globala OB_PS_KEY gäller som fallback för
// default_se; övriga butiker kräver egen per-store-env-nyckel.
/**
 * PS-nyckel för en butik: per-store-env först, global fallback enbart för default_se.
 * Felmeddelandet talar om exakt vilken env-variabel som saknas (driftvänligt).
 *
 * Kastar Error i stället för process.exit: anropet sker inuti worker.ts per-store try/catch,
 * så en saknad nyckel loggas bara som misslyckad sync_runs-rad för DEN butiken —
 * process.exit här skulle döda hela worker-processen, inkl. övriga butikers sync.
 */
export function getStorePsKey(storeKey: string, psKeyEnv?: string | null): string {
  // Explicit env-namn från stores.ps_key_env (settings-sidan) vinner över mönstret.
  // Mönstret behålls som default: portabelt utan konfiguration.
  if (psKeyEnv) {
    // Läs aldrig godtyckliga env-namn (t.ex. OB_DB_URL/OB_SESSION_SECRET).
    const checked = validateStoreKeyEnvName('ps', psKeyEnv)
    if (!checked.ok) throw new Error(`ogiltigt ps_key_env: ${checked.reason}`)
    const named = process.env[checked.value]
    if (named) return named
    throw new Error(`saknar env: ${checked.value} (ps_key_env for store ${storeKey})`)
  }
  const envName = 'OB_PS_KEY_' + storeKey.toUpperCase().replace(/-/g, '_')
  if (!isAllowedStoreKeyEnvName('ps', envName)) throw new Error(`ogiltig storeKey for ps_key_env: ${storeKey}`)
  const per = process.env[envName]
  if (per) return per
  // default_se använder globala OB_PS_KEY som fallback.
  if (storeKey === 'default_se') {
    if (process.env.OB_PS_KEY) return process.env.OB_PS_KEY
    throw new Error(`saknar env: OB_PS_KEY (eller ${envName}) for store ${storeKey}`)
  }
  throw new Error(`saknar env: ${envName} for store ${storeKey}`)
}

/**
 * Stripe-nyckel för en butik — samma mönster som PS-nycklarna.
 * Prioritet: stores.stripe_key_env (explicit namn, settings-sidan) > monster
 * OB_STRIPE_KEY_<STOREKEY> > global STRIPE_API_KEY för default_se.
 * Kastar Error: anroparen (collect/panel-status) hanterar per butik.
 */
export function getStoreStripeKey(storeKey: string, stripeKeyEnv?: string | null): string {
  if (stripeKeyEnv) {
    // Endast butiksspecifika nyckelnamn, aldrig kända känsliga variabler.
    const checked = validateStoreKeyEnvName('stripe', stripeKeyEnv)
    if (!checked.ok) throw new Error(`ogiltigt stripe_key_env: ${checked.reason}`)
    const named = process.env[checked.value]
    if (named) return named
    throw new Error(`saknar env: ${checked.value} (stripe_key_env for store ${storeKey})`)
  }
  const envName = 'OB_STRIPE_KEY_' + storeKey.toUpperCase().replace(/-/g, '_')
  if (!isAllowedStoreKeyEnvName('stripe', envName)) throw new Error(`ogiltig storeKey for stripe_key_env: ${storeKey}`)
  const per = process.env[envName]
  if (per) return per
  if (process.env.STRIPE_API_KEY) return process.env.STRIPE_API_KEY
  throw new Error(`saknar env: ${envName} (eller STRIPE_API_KEY) for store ${storeKey}`)
}

/** Kommandospecifik konfiguration för kommandon som bara behöver databasen (migrate/ingest). */
export function loadDbConfig(): DbConfig {
  return { dbUrl: req('OB_DB_URL') }
}

/**
 * Migrate-konfiguration: OB_MIGRATE_DB_URL (databasadministratör) vinner när den
 * är satt, annars används appens OB_DB_URL. App-DSN:et behålls
 * DDL-fritt; endast den explicita migrate-DSN:en får roll-/schema-DDL.
 */
export function loadMigrateConfig(): MigrateConfig {
  const migrateUrl = process.env.OB_MIGRATE_DB_URL
  if (migrateUrl) return { dbUrl: migrateUrl, adminDsn: true }
  return { dbUrl: req('OB_DB_URL'), adminDsn: false }
}

/**
 * Kommandospecifik worker-konfiguration.
 *
 *  - full (default): alla variabler krävs.
 *  - serve: DB + Accounted + panelens lösenord/sessionshemlighet. PS-nyckeln
 *    krävs inte globalt (butikerna bär egna nycklar/ps_url i DB).
 *  - sync: DB + Accounted. Varken panelnycklar eller global OB_PS_KEY krävs;
 *    getStorePsKey() löser per-butiksnyckel eller default_se-fallbacken
 *    först vid körning. En saknad nyckel felar isolerat per butik.
 *
 * Icke-krävda fält fylls med env-värdet om det finns (annars ''), så en
 * komplett .env ger samma ObConfig-värden oavsett kommando.
 */
export function loadConfig(options: LoadConfigOptions | ConfigCommand = {}): ObConfig {
  const opts = typeof options === 'string' ? { command: options } : options
  const command = opts.command ?? 'full'
  const strict = opts.strict === true

  const dbUrl = req('OB_DB_URL')
  const psUrl = command === 'full' ? req('OB_PS_URL') : (process.env.OB_PS_URL ?? '')
  const psKey = command === 'full' ? req('OB_PS_KEY') : (process.env.OB_PS_KEY ?? '')
  const accUrl = req('OB_ACC_URL')
  const accKey = req('OB_ACC_KEY')
  const accCompanyId = req('OB_ACC_CID')
  const requiresPanel = command === 'full' || command === 'serve'
  const rawPanelPassword = process.env.OB_PANEL_PASSWORD
  const rawSessionSecret = process.env.OB_SESSION_SECRET
  // I strict-läge låter vi assertStrictStartupSecrets ge det tydliga
  // strict-felet även för tomt värde; default-läget behåller req()/saknar env.
  const panelPassword = requiresPanel
    ? (strict ? (rawPanelPassword ?? '') : req('OB_PANEL_PASSWORD'))
    : (rawPanelPassword ?? '')
  const sessionSecret = requiresPanel
    ? (strict ? (rawSessionSecret ?? '') : req('OB_SESSION_SECRET'))
    : (rawSessionSecret ?? '')
  if (strict) assertStrictStartupSecrets(panelPassword, sessionSecret)

  return {
    dbUrl,
    psUrl,
    psKey,
    accUrl,
    accKey,
    accCompanyId,
    panelPassword,
    sessionSecret,
    panelHost: process.env.OB_PANEL_HOST ?? '127.0.0.1',
    panelPort: Number(process.env.OB_PANEL_PORT ?? 3001),
  }
}
