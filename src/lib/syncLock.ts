/**
 * syncLock.ts — globalt PostgreSQL advisory-lås för hela sync-kommandot.
 *
 * Nyckel: 0x4F425359 ("OBSY") = 1329746777. Samma fasta nyckel används av
 * systemd-timern, compose-loopen, panelens barnprocesser och knappen.
 *
 * Låset tas på en DEDIKERAD anslutning (egen pg.Client) och hålls tills
 * processen avslutas. Session-låset släpps automatiskt av PostgreSQL om
 * processen kraschar eller anslutningen dör; release() låser även upp och
 * stänger anslutningen explicit.
 */
import { SyncAbortedError } from './mutationGate.js'

export const SYNC_ADVISORY_LOCK_KEY = 1329746777 // 0x4F425359 = "OBSY"

// Låset används av varje sync-process. Utan dessa gränser kan en TCP-anslutning
// som accepteras men aldrig svarar (eller en låst query) hänga hela syncen tyst.
export const SYNC_LOCK_CONNECTION_TIMEOUT_MS = 5_000
export const SYNC_LOCK_QUERY_TIMEOUT_MS = 5_000
export const SYNC_LOCK_ACQUIRE_TIMEOUT_MS = 10_000
const SYNC_LOCK_END_TIMEOUT_MS = 1_000
const SYNC_LOCK_HEARTBEAT_INTERVAL_MS = 15_000
const SYNC_LOCK_KEEPALIVE_INITIAL_DELAY_MS = 10_000

export class SyncLockLostError extends SyncAbortedError {
  constructor(message = 'sync-låset tappades — syncen avbryts') {
    super(message)
  }
}

export interface SyncLockConnection {
  connect(): Promise<void>
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>
  end(): Promise<void>
  on(event: 'error', listener: (error: Error) => void): unknown
}

export interface SyncLockHandle {
  acquired: boolean
  /** true när den dedikerade låsanslutningen har tappats under körning. */
  readonly lost?: boolean
  /** Prenumerera på tappat lås; returnerar avregistrering. */
  onLost?(listener: () => void): () => void
  release(): Promise<void>
}

export interface SyncLockTimingOptions {
  connectionTimeoutMillis?: number
  queryTimeoutMillis?: number
  acquireTimeoutMillis?: number
  endTimeoutMillis?: number
  heartbeatIntervalMillis?: number
  applicationName?: string
}

export type SyncLockConnectionFactory = (
  dbUrl: string,
  options?: SyncLockTimingOptions,
) => SyncLockConnection | Promise<SyncLockConnection>

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function defaultSyncLockConnection(
  dbUrl: string,
  options: SyncLockTimingOptions = {},
): Promise<SyncLockConnection> {
  const { Client } = await import('pg')
  // pg.Client auto-connectar inte (till skillnad från Pool). connect() sker i
  // acquireSyncLock så att error-lyssnaren garanterat är registrerad före
  // anslutningen och att klienten alltid stängs om connect/query fallerar.
  const client = new Client({
    connectionString: dbUrl,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? SYNC_LOCK_CONNECTION_TIMEOUT_MS,
    query_timeout: options.queryTimeoutMillis ?? SYNC_LOCK_QUERY_TIMEOUT_MS,
    // Keepalive fångar tysta TCP-dödsfall; heartbeat-queryn nedan fångar även
    // en backend som slutat svara innan operativsystemet hunnit stänga socketen.
    keepAlive: true,
    keepAliveInitialDelayMillis: SYNC_LOCK_KEEPALIVE_INITIAL_DELAY_MS,
    application_name: options.applicationName ?? 'orderbridge-sync-lock',
  })
  return client as unknown as SyncLockConnection
}

export async function acquireSyncLock(
  dbUrl: string,
  createConnection: SyncLockConnectionFactory = defaultSyncLockConnection,
  options: SyncLockTimingOptions = {},
): Promise<SyncLockHandle> {
  const acquireTimeoutMs = options.acquireTimeoutMillis ?? SYNC_LOCK_ACQUIRE_TIMEOUT_MS
  const endTimeoutMs = options.endTimeoutMillis ?? SYNC_LOCK_END_TIMEOUT_MS
  const queryTimeoutMs = options.queryTimeoutMillis ?? SYNC_LOCK_QUERY_TIMEOUT_MS
  const heartbeatIntervalMs = options.heartbeatIntervalMillis ?? SYNC_LOCK_HEARTBEAT_INTERVAL_MS
  let client: SyncLockConnection | undefined
  let ended = false
  let cancelled = false
  let acquired = false
  let lost = false
  let released = false
  let heartbeatInFlight = false
  let heartbeatTimer: NodeJS.Timeout | undefined
  const lostListeners = new Set<() => void>()

  const stopHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }
  const markLost = () => {
    if (lost) return
    lost = true
    stopHeartbeat()
    if (released) return
    for (const listener of [...lostListeners]) {
      try { listener() } catch { /* en lyssnare får aldrig krascha låsanslutningen */ }
    }
  }
  const endClient = async () => {
    if (ended || client === undefined) return
    ended = true
    try {
      // En död socket får aldrig blockera release/cleanup.
      await withTimeout(client.end(), endTimeoutMs, 'sync-låset: client.end timeout')
    } catch { /* anslutningen kan redan vara död */ }
  }

  try {
    const res = await withTimeout((async () => {
      const created = await createConnection(dbUrl, options)
      client = created
      if (cancelled) {
        await endClient()
        throw new Error('sync-låset: anskaffning avbröts')
      }
      // Registreras FÖRE connect(): pg.Client emitterar annars ett ohanterat
      // 'error'-event (t.ex. 57P01) om backend-sessionen dör och processen kraschar.
      created.on('error', () => markLost())
      await created.connect()
      if (lost) throw new SyncLockLostError('sync-låset tappades under anslutning')
      return created.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [SYNC_ADVISORY_LOCK_KEY])
    })(), acquireTimeoutMs, 'sync-låset: kunde inte förvärvas inom tidsgränsen')
    const row = res.rows[0]
    acquired = row?.acquired === true || row?.pg_try_advisory_lock === true
  } catch (e) {
    cancelled = true
    await endClient()
    throw e
  }

  if (!acquired) {
    await endClient()
    return { acquired: false, release: async () => undefined }
  }
  if (lost) {
    await endClient()
    throw new SyncLockLostError('sync-låset tappades under anskaffning')
  }

  const heartbeat = () => {
    if (lost || released || ended || heartbeatInFlight || client === undefined) return
    heartbeatInFlight = true
    void withTimeout(
      client.query('SELECT 1'),
      queryTimeoutMs,
      'sync-låset: heartbeat-timeout',
    ).catch(() => markLost()).finally(() => { heartbeatInFlight = false })
  }
  heartbeatTimer = setInterval(heartbeat, heartbeatIntervalMs)
  heartbeatTimer.unref?.()

  const handle: SyncLockHandle = {
    acquired: true,
    get lost() { return lost },
    onLost(listener: () => void) {
      if (lost) {
        queueMicrotask(listener)
        return () => undefined
      }
      lostListeners.add(listener)
      return () => { lostListeners.delete(listener) }
    },
    async release() {
      if (released) return
      released = true
      stopHeartbeat()
      if (!lost && !ended && client !== undefined) {
        try {
          await withTimeout(
            client.query('SELECT pg_advisory_unlock($1::bigint)', [SYNC_ADVISORY_LOCK_KEY]),
            endTimeoutMs,
            'sync-låset: unlock timeout',
          )
        } catch { /* död anslutning: PostgreSQL har redan släppt session-låset */ }
      }
      await endClient()
    },
  }
  return handle
}
