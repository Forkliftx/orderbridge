/**
 * transferState.ts — gemensam väg för att sätta transfers.state.
 *
 * state_transition-eventet får ALDRIG härledas ur en
 * parallellberäknad variabel. Eventet skrivs i samma SQL-sats som UPDATE:en
 * och bär det värde som UPDATE faktiskt satte (RETURNING state). Ingen
 * state_transition skrivs när raden inte bytte state.
 *
 * Används av både worker (pipeline) och PostgresRepo (panel) så att alla
 * övergångar loggas likadant.
 *
 * Raden låses med FOR UPDATE och UPDATE:en kräver både att raden har
 * samma state som den låsta raden (t.state = old.state) och att övergången
 * är tillåten enligt state-maskinen nedan. Anropare som gör externa I/O
 * mellan läsning och skrivning kan skicka expectedState så att en stale
 * operation nekas i stället för att appliceras på en nyare rad.
 *
 * failed_from_state spårar vilket state raden hade innan den blev
 * 'failed'. Sätts/rensas i samma UPDATE som state-övergången, så retry()
 * aldrig behöver läsa event_log.
 */
import type { QueryResult, QueryResultRow } from 'pg'

/** Både Pool och PoolClient uppfyller denna (query mot samma DB-anslutning). */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<QueryResult<R>>
}

export type TransferKey = { id: string } | { storeId: string; psOrderId: number }

export const TRANSFER_STATES = [
  'imported', 'validated', 'classified', 'accounted_created', 'synced', 'blocked', 'failed', 'manual',
] as const

export type TransferState = (typeof TRANSFER_STATES)[number]

/**
 * State-maskinens tillåtna övergångar för manual, retry, omföring och
 * status-verify.
 * Samma state → samma state är alltid en no-op (extra SET-fält uppdateras,
 * men inget state_transition-event skrivs).
 */
export const TRANSFER_TRANSITIONS: Readonly<Record<TransferState, readonly TransferState[]>> = {
  imported: ['validated', 'blocked', 'failed', 'manual'],
  validated: ['classified', 'blocked', 'failed', 'manual'],
  classified: ['accounted_created', 'blocked', 'failed', 'manual'],
  accounted_created: ['synced', 'classified', 'failed', 'manual'],
  synced: ['classified', 'manual'],
  blocked: ['classified', 'validated', 'manual'],
  failed: ['imported', 'validated', 'classified', 'accounted_created', 'blocked', 'manual'],
  // clearManual återställer exakt källstate (manual_from_state) — samtliga
  // icke-manuella states är legitima mål. Skyddas av FOR UPDATE-radlås och
  // RESTORABLE_MANUAL_STATES-gate i PostgresRepo/MemoryRepo (legacy-rader utan
  // sparad källa nekas), så matrisen kan vara tillåtande här.
  manual: ['imported', 'validated', 'classified', 'accounted_created', 'synced', 'blocked', 'failed'],
}

export function isTransferState(value: unknown): value is TransferState {
  return typeof value === 'string' && (TRANSFER_STATES as readonly string[]).includes(value)
}

export function isAllowedTransferTransition(from: TransferState, to: TransferState): boolean {
  return from === to || TRANSFER_TRANSITIONS[from].includes(to)
}

export class InvalidTransferTransitionError extends Error {
  constructor(readonly from: string, readonly to: TransferState) {
    super(`transitionTransfer: otillåten övergång ${from} → ${to}`)
    this.name = 'InvalidTransferTransitionError'
  }
}

export interface TransitionOptions {
  actor: 'worker' | 'system' | 'panel'
  /**
   * Valfritt optimistiskt villkor: raden måste ha detta state när låset tas,
   * annars returneras null utan UPDATE eller event. Obligatoriskt för anrop
   * som gör externa anrop mellan läsning och skrivning och därför kan race:a.
   */
  expectedState?: TransferState
  /** Extra SET-utdrag EFTER "state = $N", t.ex. "vat_snapshot = $3::jsonb". */
  setSql?: string
  /** Parametrar för setSql; numreringen fortsätter efter where- och state-parametrarna. */
  params?: unknown[]
  dryRun?: boolean
  details?: Record<string, unknown>
}

export interface TransitionResult {
  changed: boolean
  state: string
}

/**
 * Sätt transfers.state + logga state_transition i EN SQL-sats (CTE).
 * Raden läses med FOR UPDATE i samma sats; UPDATE:en kräver att radens state
 * fortfarande är old.state och att old.state → to är tillåten.
 * Returnerar null om ingen rad matchade nyckeln/expectedState. Kastar
 * InvalidTransferTransitionError om raden finns men övergången är otillåten
 * (varken UPDATE eller event skrivs). changed=false betyder att raden redan
 * hade samma state (extra SET-fält uppdateras ändå, men inget
 * state_transition-event skrivs).
 */
export async function transitionTransfer(
  db: Queryable,
  key: TransferKey,
  to: string,
  opts: TransitionOptions,
): Promise<TransitionResult | null> {
  if (!isTransferState(to)) {
    throw new Error(`transitionTransfer: okänt tillstånd "${to}"`)
  }
  if (opts.expectedState !== undefined && !isTransferState(opts.expectedState)) {
    throw new Error(`transitionTransfer: okänt expectedState "${String(opts.expectedState)}"`)
  }
  const allowedFrom = TRANSFER_STATES.filter((from) => isAllowedTransferTransition(from, to))
  const allowedSql = allowedFrom.map((state) => `'${state}'`).join(', ')
  const isId = 'id' in key
  const whereSql = isId ? 'id = $1::uuid' : 'store_id = $1::uuid AND ps_order_id = $2'
  const whereParams: unknown[] = isId ? [key.id] : [key.storeId, key.psOrderId]
  const toIdx = whereParams.length + 1
  // setSql FÅR INTE referera $1..$toIdx — de binds av
  // where- och state-parametrarna. En referens dit binder samma $N till två
  // olika värden/typer och Postgres svarar med "inconsistent types deduced for
  // parameter $N". Första fria index för setSql är alltid $(toIdx+1).
  for (const m of opts.setSql?.matchAll(/\$(\d+)/g) ?? []) {
    const n = Number(m[1])
    if (n <= toIdx) {
      throw new Error(
        `transitionTransfer: setSql refererar $${n}, som redan binds av where/state-parametrarna ` +
        `(första fria index är $${toIdx + 1}) — samma buggklass som orderbridge-order 2569`)
    }
  }
  const extraParams = opts.params ?? []
  const actorIdx = toIdx + 1 + extraParams.length
  const detailsIdx = actorIdx + 1
  const expectedIdx = detailsIdx + 1
  const expectedSql = opts.expectedState ? `\n         AND state = $${expectedIdx}::text` : ''
  const setExtra = opts.setSql ? `, ${opts.setSql}` : ''
  // Eventet bär alltid det faktiska nya värdet (upd.state), plus ev. dryRun/extra.
  const detailsJson = JSON.stringify({
    ...(opts.dryRun ? { dryRun: true } : {}),
    ...(opts.details ?? {}),
  })
  const sql = `
    WITH old AS (
      SELECT id, state
        FROM orderbridge.transfers
       WHERE ${whereSql}${expectedSql}
       FOR UPDATE
    ), upd AS (
      UPDATE orderbridge.transfers t
         SET state = $${toIdx}${setExtra}, updated_at = now(),
             failed_from_state = CASE
               WHEN $${toIdx}::text = 'failed' AND old.state <> 'failed' THEN old.state
               WHEN old.state = 'failed' AND $${toIdx}::text <> 'failed' THEN NULL
               ELSE t.failed_from_state
             END
        FROM old
       WHERE t.id = old.id
         AND t.state = old.state
         AND old.state IN (${allowedSql})
      RETURNING t.id, t.state, old.state AS old_state
    ), ev AS (
      INSERT INTO orderbridge.event_log (transfer_id, actor, action, details)
      SELECT id, $${actorIdx}, 'state_transition',
             jsonb_build_object('to', state) || $${detailsIdx}::jsonb
        FROM upd
       WHERE old_state IS DISTINCT FROM state
      RETURNING 1
    )
    SELECT o.id,
           COALESCE(u.state, o.state) AS state,
           (o.state IN (${allowedSql})) AS allowed,
           COALESCE(u.old_state IS DISTINCT FROM u.state, false) AS changed
      FROM old o
      LEFT JOIN upd u ON u.id = o.id`
  const params: unknown[] = [...whereParams, to, ...extraParams, opts.actor, detailsJson]
  if (opts.expectedState) params.push(opts.expectedState)
  const res = await db.query<{ id: string; state: string; allowed?: boolean; changed?: boolean }>(sql, params)
  const row = res.rows[0]
  if (row && row.allowed === false) {
    throw new InvalidTransferTransitionError(row.state, to)
  }
  return row ? { changed: row.changed === true, state: row.state } : null
}

/**
 * Logga en state_transition när raden redan skrevs av en annan sats (t.ex.
 * INSERT i ensureTransfer). Anroparen MÅSTE skicka det faktiska state som
 * raden har (RETURNING), aldrig en parallellberäknad variabel.
 */
export async function logStateTransitionEvent(
  db: Queryable,
  transferId: string,
  actor: 'worker' | 'system' | 'panel',
  to: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  await db.query(
    `INSERT INTO orderbridge.event_log (transfer_id, actor, action, details)
     VALUES ($1::uuid, $2, 'state_transition', $3::jsonb)`,
    [transferId, actor, JSON.stringify({ to, ...details })])
}
