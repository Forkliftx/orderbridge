/**
 * manualSync.ts — startar panelens "Kör sync nu" som en avkopplad barnprocess.
 *
 * Panelen svarar 202 direkt med run_id. Barnet får en minimal miljö (inga
 * panelhemligheter) och läser .env via opt-in-overlayen. Låset provas först
 * så att en pågående sync ger 409 innan en barnprocess startas. Barnets
 * stdout/stderr dräneras men pipas aldrig genom panelens console/tee.
 *
 * TOCTOU-kontrakt (fynd 5): probe-låset släpps före spawn, så två samtidiga
 * anrop kan båda passera och få 202. 202 betyder alltså "försök registrerat",
 * inte "låset vunnits". Barnet tar det globala advisory-låset och den som
 * förlorar finaliserar sin rad som skipped; data är alltid skyddad. Panelen
 * visar busy tills alla oavslutade rader är klara och renderar skipped korrekt.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { Pool } from 'pg'
import { getEnvFilePath } from '../panel/envFile.js'
import { acquireSyncLock, type SyncLockHandle } from '../lib/syncLock.js'

export const MANUAL_SYNC_BUSY_ERROR = 'sync pågår redan'
export const SYNC_TRIGGER_ENV = 'OB_SYNC_TRIGGER'
export const SYNC_RUN_ID_ENV = 'OB_SYNC_RUN_ID'
export const SYNC_ENV_OVERLAY_ENV = 'OB_ENV_FILE_OVERLAY'
const SPAWN_SETTLE_TIMEOUT_MS = 250

const INHERITED_SYSTEM_ENV = [
  'PATH',
  'HOME',
  'TZ',
  'LANG',
  'LC_ALL',
  'NODE_ENV',
  // TLS/CA-konfiguration får följa med så att sync-barnet når samma API:er
  // som systemd-processen även när installationen använder egen CA.
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'OB_DEBUG_DIR',
] as const

export interface SyncChildEnvOptions {
  env?: NodeJS.ProcessEnv
  envFile?: string
  dbUrl?: string
  runId?: string
  trigger?: 'manual'
}

export interface ManualSyncChildEnvOptions extends SyncChildEnvOptions {
  runId: string
}

/**
 * Gemensam, explicit allowlistad miljö för ALLA sync-barn (knappen, rescan
 * och omföring). Ärv aldrig process.env: OB_PANEL_PASSWORD, OB_SESSION_SECRET,
 * POSTGRES_PASSWORD och OB_MIGRATE_DB_URL får aldrig följa med. API-nycklar
 * läses i stället av barnet från OB_ENV_FILE via overlayen.
 */
export function buildSyncChildEnv(options: SyncChildEnvOptions = {}): NodeJS.ProcessEnv {
  const source = options.env ?? process.env
  const child: NodeJS.ProcessEnv = {}
  for (const key of INHERITED_SYSTEM_ENV) {
    const value = source[key]
    if (value !== undefined) child[key] = value
  }
  const dbUrl = options.dbUrl ?? source.OB_DB_URL
  if (dbUrl !== undefined) child.OB_DB_URL = dbUrl
  child.OB_ENV_FILE = options.envFile ?? (source.OB_ENV_FILE || getEnvFilePath())
  child[SYNC_ENV_OVERLAY_ENV] = '1'
  if (options.trigger !== undefined) child[SYNC_TRIGGER_ENV] = options.trigger
  if (options.runId !== undefined) child[SYNC_RUN_ID_ENV] = options.runId
  return child
}

export function buildManualSyncChildEnv(options: ManualSyncChildEnvOptions): NodeJS.ProcessEnv {
  return buildSyncChildEnv({ ...options, trigger: 'manual' })
}

export interface ManualSyncPool {
  query(sql: string, params?: unknown[]): Promise<unknown>
}

export interface StartManualSyncOptions {
  pool: ManualSyncPool | Pool
  dbUrl: string
  env?: NodeJS.ProcessEnv
  cwd?: string
  workerPath?: string
  envFile?: string
  spawnProcess?: typeof spawn
  acquireLock?: (dbUrl: string) => Promise<SyncLockHandle>
  createRunId?: () => string
  /** Kort väntan på spawn/error innan 202 returneras (default 250 ms). */
  spawnSettleTimeoutMs?: number
}

export type StartManualSyncResult =
  | { ok: true; run_id: string }
  | { ok: false; busy?: boolean; error: string }

export const STALE_MANUAL_SYNC_ERROR = 'manuell sync avbröts: processen saknas (städad vid panelstart)'

export async function finalizeManualSyncRunError(
  pool: ManualSyncPool | Pool,
  runId: string,
  message: string,
): Promise<void> {
  try {
    await pool.query(
      `UPDATE orderbridge.sync_runs
          SET finished_at = now(), error = COALESCE(error, $2::jsonb)
        WHERE id = $1::uuid AND finished_at IS NULL`,
      [runId, JSON.stringify({ error: message })],
    )
  } catch { /* städning får aldrig krascha panelen */ }
}

/**
 * Start-up-städning: en manuell rad utan finished_at kan ligga kvar efter
 * panel-/containerkrasch och då låsa UI:t som "Sync pågår" för alltid.
 * Städa ENDAST när det globala advisory-låset är ledigt — annars kan en
 * fortfarande levande sync-process äga raden. Sanerat fel, aldrig råoutput.
 */
export async function cleanupStaleManualSyncRuns(
  pool: ManualSyncPool | Pool,
  dbUrl: string,
  acquireLock: (dbUrl: string) => Promise<SyncLockHandle> = acquireSyncLock,
): Promise<number> {
  const probe = await acquireLock(dbUrl)
  if (!probe.acquired) return 0
  try {
    const result = await pool.query(
      `UPDATE orderbridge.sync_runs
          SET finished_at = now(), error = COALESCE(error, $1::jsonb)
        WHERE trigger = 'manual' AND finished_at IS NULL`,
      [JSON.stringify({ error: STALE_MANUAL_SYNC_ERROR })],
    ) as { rowCount?: number | null }
    return Number(result.rowCount ?? 0)
  } finally {
    await probe.release()
  }
}

function drainOutput(stream: ChildProcess['stdout'] | ChildProcess['stderr']): void {
  if (!stream) return
  if (typeof stream.on === 'function') stream.on('data', () => {})
  if (typeof stream.resume === 'function') stream.resume()
}

async function waitForSpawnSettlement(
  settled: Promise<'spawned' | 'error'>,
  timeoutMs: number,
): Promise<'spawned' | 'error' | 'timeout'> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      settled,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function startManualSync(options: StartManualSyncOptions): Promise<StartManualSyncResult> {
  const acquireLock = options.acquireLock ?? ((dbUrl: string) => acquireSyncLock(dbUrl))
  const probe = await acquireLock(options.dbUrl)
  if (!probe.acquired) {
    return { ok: false, busy: true, error: MANUAL_SYNC_BUSY_ERROR }
  }
  await probe.release()

  const runId = (options.createRunId ?? randomUUID)()
  try {
    await options.pool.query(
      `INSERT INTO orderbridge.sync_runs (id, store_id, trigger)
       VALUES ($1::uuid, NULL, 'manual')`,
      [runId],
    )
  } catch {
    return { ok: false, error: 'kunde inte registrera sync-körningen' }
  }

  const workerPath = options.workerPath ?? fileURLToPath(new URL('./worker.js', import.meta.url))
  const cwd = options.cwd ?? process.cwd()
  const env = buildManualSyncChildEnv({
    env: options.env,
    envFile: options.envFile,
    dbUrl: options.dbUrl,
    runId,
  })
  const spawnProcess = options.spawnProcess ?? spawn

  let child: ChildProcess
  try {
    child = spawnProcess(process.execPath, [workerPath, 'sync'], {
      cwd,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    await finalizeManualSyncRunError(options.pool, runId, 'kunde inte starta sync-barnprocess')
    return { ok: false, error: 'kunde inte starta sync' }
  }

  // Node emitterar ENOENT/EACCES asynkront via child.on('error'), inte från
  // spawn(). Vänta därför kort på 'spawn' eller 'error' innan 202 så att ett
  // uppenbart startfel blir 503 och raden hinner finaliseras. Om timeouten
  // passerar behålls lyssnarna och raden finaliseras ändå vid ett senare fel
  // (202 betyder "försök registrerat").
  let settleSpawn!: (result: 'spawned' | 'error') => void
  let spawnSettledDone = false
  const spawnSettled = new Promise<'spawned' | 'error'>((resolve) => { settleSpawn = resolve })
  const settleSpawnOnce = (result: 'spawned' | 'error') => {
    if (spawnSettledDone) return
    spawnSettledDone = true
    settleSpawn(result)
  }
  let errorFinalization: Promise<void> | undefined

  drainOutput(child.stdout)
  drainOutput(child.stderr)
  if (typeof child.on === 'function') {
    child.on('error', () => {
      errorFinalization = finalizeManualSyncRunError(
        options.pool,
        runId,
        'sync-barnprocessen kunde inte startas',
      )
      void errorFinalization.finally(() => settleSpawnOnce('error'))
    })
    child.once('spawn', () => settleSpawnOnce('spawned'))
    child.on('close', (code: number | null) => {
      void finalizeManualSyncRunError(
        options.pool,
        runId,
        code === 0
          ? 'sync-barnprocessen avslutades utan slutrad'
          : `sync-barnprocessen avslutades med fel (exit ${code ?? 'signal'})`,
      )
    })
  }

  if (typeof child.on === 'function') {
    const outcome = await waitForSpawnSettlement(
      spawnSettled,
      options.spawnSettleTimeoutMs ?? SPAWN_SETTLE_TIMEOUT_MS,
    )
    if (outcome === 'error') {
      await errorFinalization
      return { ok: false, error: 'kunde inte starta sync' }
    }
  }
  return { ok: true, run_id: runId }
}
