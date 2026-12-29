/**
 * envOverlay.ts — opt-in .env-overlay för kortlivade sync/migrate-processer.
 *
 * Endast processer som explicit satt OB_ENV_FILE_OVERLAY=1 och OB_ENV_FILE
 * läser filen till process.env. Panelens långlivade serve-process aktiverar
 * aldrig overlayen. Allowlist: endast panelhanterade API-uppgifter (filen
 * vinner). Övriga processvariabler, inkl. OB_ENV_FILE, rörs aldrig.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { parseEnv } from './envParse.js'

export const ENV_FILE_OVERLAY_FLAG = 'OB_ENV_FILE_OVERLAY'

export class EnvOverlayError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EnvOverlayError'
  }
}

const MANAGED_EXACT = new Set([
  'OB_ACC_URL',
  'OB_ACC_CID',
  'OB_ACC_KEY',
  'OB_PS_KEY',
  'STRIPE_API_KEY',
])

/** Endast panelhanterade nycklar får komma från .env-overlayen. */
export function isManagedEnvOverlayKey(key: string): boolean {
  if (MANAGED_EXACT.has(key)) return true
  if (key.startsWith('OB_PS_KEY_') && key.length > 'OB_PS_KEY_'.length) return true
  if (key.startsWith('OB_STRIPE_KEY_') && key.length > 'OB_STRIPE_KEY_'.length) return true
  return false
}

export interface ApplyEnvOverlayOptions {
  /** Målprocessens env (default process.env). */
  env?: NodeJS.ProcessEnv
  /** Explicit filväg; annars env.OB_ENV_FILE. */
  filePath?: string
  /** Explicit opt-in; annars env.OB_ENV_FILE_OVERLAY === '1'. */
  optIn?: boolean
}

export interface EnvOverlayResult {
  active: boolean
  applied: string[]
  removed: string[]
}

/**
 * Läs overlayfilen fail-closed. Single-file Docker-bind-mounts kan under en
 * pågående in-place-skrivning tillfälligt visa 0 byte eller ett prefix; en
 * sync-runda ska då avbrytas hellre än att rensa/Applicera halva nycklar.
 * Panelen skriver alltid med avslutande radbrytning, vilket gör en trunkerad
 * sista rad till en tydlig partial-markör. fstat före/efter fångar dessutom
 * en samtidig storleks-/innehållsändring under själva läsningen.
 */
function readOverlayFileStrict(filePath: string): string {
  let fd: number
  try {
    fd = openSync(filePath, 'r')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new EnvOverlayError(`env-overlay: konfigurerad fil saknas: ${filePath}`)
    }
    throw e
  }
  try {
    const before = fstatSync(fd)
    if (before.size === 0) {
      throw new EnvOverlayError('env-overlay: filen är tom eller ofullständig — avbryter rundan')
    }
    const buffer = Buffer.alloc(before.size)
    let offset = 0
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset)
      if (read === 0) break
      offset += read
    }
    const after = fstatSync(fd)
    if (
      offset !== before.size
      || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs
    ) {
      throw new EnvOverlayError('env-overlay: filen ändrades under läsning — avbryter rundan')
    }
    const raw = buffer.subarray(0, offset).toString('utf8')
    if (!raw.endsWith('\n')) {
      throw new EnvOverlayError('env-overlay: filen är partiell (saknar avslutande radbrytning) — avbryter rundan')
    }
    return raw
  } finally {
    closeSync(fd)
  }
}

/**
 * Applicera .env-overlayen. Hanterade nycklar rensas ur ärvd miljö först —
 * en nyckel som tagits bort ur filen försvinner även ur process.env. Filen
 * kan aldrig sätta OB_ENV_FILE (ingen allowlist) eller övriga variabler.
 */
export function applyEnvFileOverlay(options: ApplyEnvOverlayOptions = {}): EnvOverlayResult {
  const env = options.env ?? process.env
  const optIn = options.optIn ?? env[ENV_FILE_OVERLAY_FLAG] === '1'
  const filePath = options.filePath ?? env.OB_ENV_FILE
  if (!optIn || !filePath) return { active: false, applied: [], removed: [] }
  // Opt-in + konfigurerad sökväg är ett kontrakt: filen ska finnas och vara
  // läsbar. Att tyst lämna ärvda nycklar kvar vore fail-open efter felmontering
  // eller borttagen fil (t.ex. kvarvarande/återkallad API-nyckel i process.env).
  const parsed = parseEnv(readOverlayFileStrict(filePath))
  const removed: string[] = []
  for (const key of Object.keys(env)) {
    if (isManagedEnvOverlayKey(key)) {
      delete env[key]
      removed.push(key)
    }
  }

  const applied: string[] = []
  for (const [key, value] of parsed) {
    if (!isManagedEnvOverlayKey(key)) continue
    env[key] = value
    applied.push(key)
  }
  return { active: true, applied, removed }
}
