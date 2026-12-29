/**
 * envFile.ts — direkt .env-hantering för panelen.
 *
 * Panelen (användaren accounted, bakom lösenord + CSRF + LAN-only) äger filen
 * och kan skriva API-nycklar direkt. chown accounted:accounted + chmod 600 görs
 * vid deployen.
 *
 * Används av PostgresRepo för:
 *  - writeEnvKey(): upsert av EN rad (atomärt: tmp + rename i samma katalog,
 *    så worker/collect/timers aldrig ser en halvskriven fil — systemd läser
 *    EnvironmentFile vid varje service-start, nya rader gäller automatiskt
 *    nästa rundor)
 *  - keyStatus(): badge-status. OBS: panelens EGEN process.env frystes vid
 *    start — nyss skrivna rader syns bara om statusen läser FILen, inte env.
 *    Fil-läsning först, process.env som fallback (t.ex. OB_ENV_FILE osatt).
 *
 * Init-CLI:t (src/pipeline/init.ts) använder completeEnvFile() för att
 * komplettera saknade OB_PANEL_PASSWORD/OB_SESSION_SECRET. Det är en separat,
 * snävt allowlistad väg: panelens upsertEnvKey() får fortfarande aldrig skriva
 * panelhemligheter. Init läser befintliga värden endast för att kunna vägra
 * skriva över dem; värden exponeras aldrig mot panelens API.
 *
 * Säkerhet: panelens API returnerar ALDRIG värdet till klienten — bara status
 * (per_store/global/missing). Env: OB_ENV_FILE (default /opt/orderbridge/.env).
 * Fil saknas (dev/test) → process.env-only-läge, inga krascher.
 */
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { validateEnvValue, validatePanelEnvKeyName } from '../lib/securityValidation.js'
import { parseEnv } from '../lib/envParse.js'

export { validateEnvValue } from '../lib/securityValidation.js'

/**
 * Sökvägen läses vid varje anrop i stället för en gång vid import. Därmed
 * fungerar samma modul i panelen, init-CLI:t och tester som pekar OB_ENV_FILE
 * mot en temporär fil utan att behöva ladda om modulen.
 */
export function getEnvFilePath(): string {
  return process.env.OB_ENV_FILE ?? '/opt/orderbridge/.env'
}

/** Enda hemligheter som init får komplettera; panelens flöde får aldrig skriva dem. */
const INIT_ENV_KEYS = new Set(['OB_PANEL_PASSWORD', 'OB_SESSION_SECRET'])

function envValueFromLine(line: string, key: string): string | undefined {
  return parseEnv(line).get(key)
}

/**
 * Atomär skrivning i samma katalog (tmp + rename). 0600 sätts på tmp-filen;
 * rename bevarar rättigheterna och worker/panel ser aldrig en halvskriven fil.
 *
 * Singelfils-bind-mounts (`./.env:/app/data/.env`) är en mountpunkt, så rename
 * av tmp-filen över målet ger EBUSY (eller EXDEV på vissa filsystem). Endast då
 * faller vi tillbaka till in-place-skrivning; prodens lokala .env och compose-
 * katalogen ./data:/app/data använder alltid atomisk rename. Under den korta
 * fallback-skrivningen kan en läsare se tom/partiell fil — därför läser
 * envOverlay fail-closed och avbryter den sync-rundan (fynd 8).
 */
function writeEnvFileAtomically(filePath: string, lines: string[]): void {
  const content = lines.length > 0 ? lines.join('\n') + '\n' : ''
  const tmp = join(dirname(filePath), `.${basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' })
  try {
    chmodSync(tmp, 0o600)
    try {
      renameSync(tmp, filePath)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code !== 'EBUSY' && code !== 'EXDEV') throw e
      writeFileSync(filePath, content, { mode: 0o600 })
      chmodSync(filePath, 0o600)
    }
  } finally {
    try { rmSync(tmp, { force: true }) } catch { /* städfel ska inte dölja originalfelet */ }
  }
}

/** Parsa .env till Map (endast KEY=value-rader; # är kommentar). */
export function parseEnvFile(filePath = getEnvFilePath()): Map<string, string> {
  if (!existsSync(filePath)) return new Map()
  return parseEnv(readFileSync(filePath, 'utf8'))
}

/** Finns KEY satt i .env-filen (nyss skriven)? Fallback: process.env. */
export function envHasValue(key: string, filePath = getEnvFilePath()): boolean {
  const fromFile = parseEnvFile(filePath).get(key)
  if (fromFile !== undefined) return fromFile.length > 0
  return Boolean(process.env[key])
}

/**
 * Läs ett env-värde för visning/anslutningstest: .env-filen vinner över
 * panelens frysta process.env (samma prioritering som envHasValue). Saknas
 * raden helt faller vi tillbaka på process.env, vilket gör utveckling utan
 * .env-fil möjlig.
 */
export function getEnvValue(key: string, filePath = getEnvFilePath()): string | undefined {
  const fromFile = parseEnvFile(filePath).get(key)
  if (fromFile !== undefined) return fromFile
  return process.env[key]
}

/** Alla kända env-värden (process.env + .env, där filen vinner). Används för onboardingvillkor. */
export function envSnapshot(filePath = getEnvFilePath()): Map<string, string> {
  const out = new Map<string, string>()
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) out.set(key, value)
  }
  for (const [key, value] of parseEnvFile(filePath)) out.set(key, value)
  return out
}

/** Upsert av EN KEY=value-rad, atomärt (tmp+rename). Valideras även här (defense in depth). */
export function upsertEnvKey(key: string, value: string, filePath = getEnvFilePath()): void {
  const checkedKey = validatePanelEnvKeyName(key)
  if (!checkedKey.ok) throw new Error(checkedKey.reason)
  const checked = validateEnvValue(value)
  if (!checked.ok) throw new Error(checked.reason)
  const lines: string[] = existsSync(filePath) ? readFileSync(filePath, 'utf8').split('\n') : []
  const filtered = lines.filter((l) => !l.startsWith(`${checkedKey.value}=`) && l.trim() !== '')
  filtered.push(`${checkedKey.value}=${checked.value}`)
  writeEnvFileAtomically(filePath, filtered)
}

export type AccountedEnvKey = 'OB_ACC_URL' | 'OB_ACC_CID' | 'OB_ACC_KEY'

const ACCOUNTED_ENV_KEYS = new Set<AccountedEnvKey>(['OB_ACC_URL', 'OB_ACC_CID', 'OB_ACC_KEY'])

/**
 * Dedikerad skrivväg för Accounted-anslutningen. Hålls åtskild från
 * upsertEnvKey() så att det generella nyckelflödet fortfarande aldrig kan
 * skriva känsliga namn. Alla ändrade fält skrivs i EN atomär operation och
 * kommentarer/övriga rader bevaras.
 */
export function upsertAccountedEnv(
  entries: Partial<Record<AccountedEnvKey, string>>,
  filePath = getEnvFilePath(),
): void {
  const pairs: Array<[AccountedEnvKey, string]> = []
  for (const key of ['OB_ACC_URL', 'OB_ACC_CID', 'OB_ACC_KEY'] as const) {
    const value = entries[key]
    if (value === undefined) continue
    if (!ACCOUNTED_ENV_KEYS.has(key)) throw new Error(`env-nyckeln ${key} får inte skrivas här`)
    const checked = validateEnvValue(value)
    if (!checked.ok) throw new Error(`${key}: ${checked.reason}`)
    pairs.push([key, checked.value])
  }
  if (pairs.length === 0) return

  const raw = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
  const normalized = raw.replace(/\r\n/g, '\n')
  const lines = normalized === '' ? [] : normalized.replace(/\n$/, '').split('\n')
  for (const [key, value] of pairs) {
    const matches: number[] = []
    for (let i = 0; i < lines.length; i++) {
      if ((lines[i] ?? '').startsWith(`${key}=`)) matches.push(i)
    }
    if (matches.length > 0) {
      lines[matches[0]!] = `${key}=${value}`
      for (const index of matches.slice(1).reverse()) lines.splice(index, 1)
    } else {
      lines.push(`${key}=${value}`)
    }
  }
  writeEnvFileAtomically(filePath, lines)
}

export interface EnvCompletionResult {
  envFile: string
  written: string[]
  preserved: string[]
}

/**
 * Init: komplettera saknade/tomma hemligheter utan att röra existerande
 * icke-tomma värden. Hålls separat från upsertEnvKey medvetet: panelens flöde
 * får bara skriva API-nycklar, aldrig OB_PANEL_PASSWORD/OB_SESSION_SECRET.
 * Kommentarer och övriga rader bevaras; skrivningen är atomär och 0600.
 */
export function completeEnvFile(
  entries: Record<string, string>,
  filePath = getEnvFilePath(),
): EnvCompletionResult {
  for (const [key, value] of Object.entries(entries)) {
    if (!INIT_ENV_KEYS.has(key)) throw new Error(`init: env-nyckeln ${key} får inte skrivas`)
    const checked = validateEnvValue(value)
    if (!checked.ok) throw new Error(`${key}: ${checked.reason}`)
  }

  const raw = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
  const normalized = raw.replace(/\r\n/g, '\n')
  const lines = normalized === '' ? [] : normalized.replace(/\n$/, '').split('\n')
  const written: string[] = []
  const preserved: string[] = []

  for (const [key, value] of Object.entries(entries)) {
    const matches: number[] = []
    for (let i = 0; i < lines.length; i++) {
      if (envValueFromLine(lines[i] ?? '', key) !== undefined) matches.push(i)
    }
    const hasNonEmpty = matches.some((i) => (envValueFromLine(lines[i] ?? '', key) ?? '').length > 0)
    if (hasNonEmpty) {
      preserved.push(key)
      continue
    }

    if (matches.length > 0) {
      const first = matches[0]!
      lines[first] = `${key}=${value}`
      for (const index of matches.slice(1).reverse()) lines.splice(index, 1)
    } else {
      lines.push(`${key}=${value}`)
    }
    written.push(key)
  }

  if (written.length > 0) writeEnvFileAtomically(filePath, lines)
  return { envFile: filePath, written, preserved }
}
