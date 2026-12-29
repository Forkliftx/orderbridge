/**
 * debugLog.ts — alltid-på JSONL-debuglogg med rotation.
 *
 * En rad JSON skrivs per loggning och rotation sker vid 5 MB (debug.jsonl →
 * debug.jsonl.1; äldre .1-rader raderas). Det finns ingen panelvy för loggen.
 *
 * installConsoleTee() wrappar console.log/warn/error så att befintlig
 * konsolloggning samtidigt hamnar i filen utan att varje call-site ändras.
 * Originalet anropas först (stdout oförändrat — viktigt för collect|ingest-
 * pipningen), JSON-raden går bara till filen.
 *
 * Env: OB_DEBUG_DIR (default <cwd>/logs). Fel här får ALDRIG krascha
 * pipelinen — allt sväljs tyst.
 *
 * Tee:n tål cirkulära objekt, BigInt och kastande toJSON. Filen skapas och
 * chmoddas 0600 eftersom den kan innehålla kund- och orderdata. Loggningen får
 * inte skriva nyckelvärden; klientnycklar skickas bara i Authorization-huvuden.
 */
import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.env.OB_DEBUG_DIR ?? join(process.cwd(), 'logs')
const file = join(dir, 'debug.jsonl')
const oldFile = `${file}.1`
const MAX_BYTES = 5 * 1024 * 1024
const CIRCULAR_PLACEHOLDER = '[Unserializable: Circular]'
const BIGINT_PLACEHOLDER = '[Unserializable: BigInt]'

let installed = false

function errorTypeName(error: unknown): string {
  if (error instanceof Error && error.name) return error.name
  if (typeof error === 'object' && error !== null) {
    const ctorName = (error as { constructor?: { name?: unknown } }).constructor?.name
    if (typeof ctorName === 'string' && ctorName) return ctorName
  }
  return typeof error
}

/** JSON.stringify som aldrig kastar: tee får aldrig krascha konsollanropet. */
function safeStringify(value: unknown): string | undefined {
  if (typeof value === 'bigint') return BIGINT_PLACEHOLDER
  const seen = new WeakSet<object>()
  try {
    return JSON.stringify(value, (_key, nested: unknown) => {
      if (typeof nested === 'bigint') return BIGINT_PLACEHOLDER
      if (typeof nested === 'object' && nested !== null) {
        if (seen.has(nested)) return CIRCULAR_PLACEHOLDER
        seen.add(nested)
      }
      return nested
    })
  } catch (error) {
    return `[Unserializable: ${errorTypeName(error)}]`
  }
}

function append(entry: Record<string, unknown>) {
  try {
    const line = safeStringify(entry)
    if (line === undefined) return
    mkdirSync(dir, { recursive: true })
    if (existsSync(file) && statSync(file).size > MAX_BYTES) {
      try {
        if (existsSync(oldFile)) rmSync(oldFile)
        renameSync(file, oldFile)
      } catch { /* rotationsfel: fortsätt skriva, aldrig krascha */ }
    }
    // 0600: filen bär kund-/orderdata. mode gäller bara vid skapande; befintliga
    // filer chmoddas en gång vid install (även roterad .1).
    appendFileSync(file, line + '\n', { mode: 0o600 })
  } catch { /* debug får aldrig krascha pipelinen */ }
}

/** Installera konsoll-tee: console.log/warn/error speglas till debug.jsonl. */
export function installConsoleTee(component: string) {
  if (installed) return
  installed = true
  for (const path of [file, oldFile]) {
    try { chmodSync(path, 0o600) } catch { /* filen finns inte än */ }
  }
  const wrap = (orig: (...a: unknown[]) => void, level: string) => (...a: unknown[]) => {
    orig(...a) // stdout/stderr först, oförändrat (collect|ingest-pipningen kräver det)
    try {
      const msg = a.map((x) => (typeof x === 'string' ? x : safeStringify(x) ?? '')).join(' ').slice(0, 2000)
      append({ ts: new Date().toISOString(), component, level, msg })
    } catch { /* debug får aldrig krascha pipelinen */ }
  }
  console.log = wrap(console.log.bind(console), 'info')
  console.warn = wrap(console.warn.bind(console), 'warn')
  console.error = wrap(console.error.bind(console), 'error')
}
