/**
 * worker.ts — OrderBridge worker CLI.
 * Kommandon:
 *   ob sync [--since=ISO] [--store=ID] [--order=ID] [--dry-run]   import→validering→klassificering→export
 *   ob serve                                          adminpanelen (LAN)
 *   ob migrate                                        kör alla migrationer i namnordning
 *   ob init                                           skapar saknade panelhemligheter i .env
 * Env: se config.ts.
 */
import { Pool } from 'pg'
import { installConsoleTee } from '../lib/debugLog.js'
import { Ps16Client, type Ps16Config } from '../ps/Ps16Client.js'
import { AccountedClient, type AccountedInvoiceFull } from '../accounted/AccountedClient.js'
import { PostgresRepo } from '../panel/PostgresRepo.js'
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startPanel } from '../panel/server.js'
import { validateOrder, type Discrepancy } from '../domain/validation.js'
import { classifyOrder, buildInvoicePreview, classificationWarningDiscrepancies, type VatSnapshot } from '../domain/classify.js'
import { deriveCustomerType } from '../domain/customerType.js'
import { buildIdempotencyKey, buildNotes, buildOrderLabel, exportOne } from './export.js'
import { buildStripePaidLines } from '../domain/stripePaid.js'
import { loadAccountMapping } from '../accounting/accountMappingStore.js'
// kalenderdagar i installationens tidszon (default Europe/Stockholm)
// för alla datum härledda ur tidsstämplar
import { dateKeyIn, todayIn, startOfDayIn, endOfDayIn, seDatePlusDays, dateKey, isValidTimeZone, isValidIsoDate, SE_TZ } from '../lib/seTime.js'
import { buildUnderlagPdf } from '../domain/underlagPdf.js'
import { buildOrderUnderlagData } from '../domain/orderUnderlag.js'
import { runPayoutBooking as defaultRunPayoutBooking, bookPayoutNow } from '../stripe/payoutRunner.js'
import { loadConfig, loadMigrateConfig, getStorePsKey, type ObConfig } from './config.js'
import { initEnvFile } from './init.js'
import type { NormalizedOrder, NormalizedPayment } from '../ps/normalize.js'
import type { FetchOrdersQuery, FetchOrdersResult, OrderNormalizationFailure } from '../ps/PrestaShopClient.js'
import type { BookingMode } from '../panel/repo.js'
import type { ExportSink } from './export.js'
import { saveOrder, savedDeliveryAddress } from './saveOrder.js'
import { lastSyncDate } from './watermark.js'
import {
  isNormalizationErrorTransfer, recordNormalizationFailure, recoverNormalizationError,
} from './normalizationErrors.js'
import { reconcileDiscrepancies } from './discrepancies.js'
import {
  transitionTransfer,
  logStateTransitionEvent,
  isTransferState,
  type TransferState,
} from '../lib/transferState.js'
import { decideTransferAction } from './transferDispatch.js'
import { ManualTransferExportError } from './export.js'
import { runMigrations } from '../lib/migrationRunner.js'
import {
  isExternalMutationBlocked,
  isSyncAbortedError,
  SyncAbortedError,
  type ExternalMutationGate,
} from '../lib/mutationGate.js'
import { applyEnvFileOverlay } from '../lib/envOverlay.js'
import { acquireSyncLock, SyncLockLostError, type SyncLockHandle } from '../lib/syncLock.js'
import {
  buildSyncChildEnv,
  cleanupStaleManualSyncRuns,
  finalizeManualSyncRunError,
  startManualSync,
  SYNC_RUN_ID_ENV,
  SYNC_TRIGGER_ENV,
} from './manualSync.js'
import { getEnvFilePath } from '../panel/envFile.js'

interface SyncSummary { fetched: number; imported: number; validated: number; skipped: number; blocked: number; classified: number; exported: number; failed: number }

class SyncSignalAbortError extends SyncAbortedError {
  constructor(signal: NodeJS.Signals) {
    super(`sync avbröts av ${signal}`)
  }
}

const MUTATING_ACCOUNTED_METHODS = new Set([
  'createCustomer',
  'createDraftInvoice',
  'createJournalEntry',
  'commitJournalEntry',
  'linkTransactionToJournalEntry',
  'uploadDocument',
  'linkDocument',
  'markSent',
  'markPaid',
])

/**
 * Skyddar syncens externa skrivningar: varje Accounted-mutation kontrollerar
 * att advisory-låset fortfarande hålls och att processen inte fått SIGTERM.
 * Därmed kan en tappad låsanslutning inte följas av fler bokföringar även om
 * felet upptäcks mitt emellan två API-anrop.
 */
export function guardAccountedClientForSync(
  client: AccountedClient,
  assertSyncActive: () => void,
): AccountedClient {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      if (typeof prop === 'string' && MUTATING_ACCOUNTED_METHODS.has(prop)) {
        return async (...args: unknown[]) => {
          assertSyncActive()
          return await (value as (...a: unknown[]) => unknown).apply(target, args)
        }
      }
      return value.bind(target)
    },
  }) as AccountedClient
}

interface SyncCliFlags {
  dryRun: boolean
  orderFlag?: string
  storeFlag?: string
  sinceFlag?: string
  limitFlag?: string
}

const CLI_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SYNC_VALUE_FLAGS = new Set(['--order', '--store', '--since', '--limit'])

function failCli(message: string): never {
  console.error(message)
  return process.exit(2)
}

/**
 * CLI-validering före konfiguration/DB/PS: ogiltiga flaggvärden får aldrig bli
 * NaN, Invalid Date eller tysta tomma resultat. Samma felutskriftsmönster som
 * övriga worker-CLI: tydligt stderr-meddelande + exit 2.
 */
function parseSyncCliFlags(flags: string[]): SyncCliFlags {
  const parsed: SyncCliFlags = { dryRun: false }
  for (const flag of flags) {
    if (flag === '--dry-run') {
      parsed.dryRun = true
      continue
    }

    const separator = flag.indexOf('=')
    const name = separator >= 0 ? flag.slice(0, separator) : flag
    if (!SYNC_VALUE_FLAGS.has(name)) failCli(`okänd flagga: ${name}`)
    if (separator < 0) failCli(`ogiltigt värde för ${name}: saknas (förväntade ${name}=<värde>)`)
    const value = flag.slice(separator + 1)

    switch (name) {
      case '--order': {
        // --order är PS-order-ID:t (numeriskt) som skickas vidare till PS-klienten.
        const orderId = Number(value)
        if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(orderId)) {
          failCli(`ogiltigt värde för --order: "${value}" (förväntade positivt heltal, PS-order-ID)`)
        }
        parsed.orderFlag = value
        break
      }
      case '--store':
        if (!CLI_UUID_RE.test(value)) failCli(`ogiltigt värde för --store: "${value}" (förväntade UUID)`)
        parsed.storeFlag = value
        break
      case '--since':
        if (!isValidIsoDate(value)) {
          failCli(`ogiltigt värde för --since: "${value}" (förväntade giltigt datum/ISO, årtal 2000-2100)`)
        }
        parsed.sinceFlag = value
        break
      case '--limit': {
        // --limit = PS-hämtardjup (default 100 senaste räcker för löpande sync;
        // "Skanna om perioden" kör med 1000 för att nå en hel periods ordrar).
        const limit = Number(value)
        if (!/^\d+$/.test(value) || !Number.isInteger(limit) || limit < 1 || limit > 10000) {
          failCli(`ogiltigt värde för --limit: "${value}" (förväntade heltal 1-10000)`)
        }
        parsed.limitFlag = value
        break
      }
    }
  }
  return parsed
}


/**
 * BFL 5-7 kap: generera underlags-PDF for en weborders mark-paid-verifikat.
 * PS 1.6 har ingen PDF-resurs i webservicen, sa underlaget byggs ur den frysta
 * orderdatan i ps_orders.raw -> WORM-arkivet -> lankas till verifikatet.
 * Backfill anvander samma funktion med stabila idempotensnycklar
 * (ob-underlag:... / ob-underlag-link:...), sa en retry ateranvander samma
 * WORM-dokument och lank i Accounted. document_id sparas forst nar bada lyckats.
 */
export async function attachUnderlag(
  acc: AccountedClient,
  pool: Pool,
  storeId: string,
  psOrderId: number,
  inv: AccountedInvoiceFull,
  journalEntryId: string,
  tz: string,
  gate: boolean | ExternalMutationGate = false,
): Promise<void> {
  const dryRun = isExternalMutationBlocked(gate)
  if (dryRun) return
  const o = (await pool.query(
    'SELECT customer_name, reference, date_add, raw FROM orderbridge.ps_orders WHERE store_id = $1::uuid AND id = $2',
    [storeId, psOrderId])).rows[0]
  if (!o) return
  const data = buildOrderUnderlagData({
    psOrderId,
    customerName: o.customer_name as string | null,
    reference: o.reference as string | null,
    dateAdd: o.date_add as Date,
    raw: o.raw as Parameters<typeof buildOrderUnderlagData>[0]['raw'],
    invoiceNumber: inv.invoice_number ?? null,
    invoiceTotal: inv.total,
  }, tz) // Orderdatum som lokal kalenderdag (dateKeyIn) i installationens tz
  const pdf = buildUnderlagPdf(data)
  const doc = await acc.uploadDocument(`underlag-ps-${psOrderId}.pdf`, pdf, `ob-underlag:${storeId}:${psOrderId}`, dryRun)
  await acc.linkDocument(doc.id, journalEntryId, `ob-underlag-link:${storeId}:${psOrderId}`, dryRun)
  await pool.query(
    `UPDATE orderbridge.transfers
        SET document_id = $1, updated_at = now()
      WHERE store_id = $2::uuid AND ps_order_id = $3 AND document_id IS NULL`,
    [doc.id, storeId, psOrderId],
  )
  console.log(`underlag: PS-order ${psOrderId} -> dokument ${doc.id} -> verifikat ${journalEntryId}`)
}

export interface OrderUnderlagBackfillContext {
  storeId: string
  tz: string
  gate?: boolean | ExternalMutationGate
  assertSyncActive?: () => void
}

/**
 * Backfill av orderunderlag: bokförda/synced ordrar som har ett sparat
 * journal_entry_id men saknar document_id. Endast dokumentsteget körs om —
 * mark-paid anropas aldrig igen, så dubbelbokföring kan inte uppstå.
 */
export async function backfillOrderUnderlag(
  pool: Pool,
  acc: AccountedClient,
  ctx: OrderUnderlagBackfillContext,
): Promise<number> {
  const gate = ctx.gate ?? false
  if (isExternalMutationBlocked(gate)) return 0
  ctx.assertSyncActive?.()
  const rows = (await pool.query(
    `SELECT ps_order_id, accounted_invoice_id, journal_entry_id
       FROM orderbridge.transfers
      WHERE store_id = $1::uuid AND state = 'synced'
        AND journal_entry_id IS NOT NULL AND document_id IS NULL
        AND accounted_invoice_id IS NOT NULL`,
    [ctx.storeId])).rows
  let backfilled = 0
  for (const row of rows) {
    ctx.assertSyncActive?.()
    try {
      const inv = await acc.getInvoice(row.accounted_invoice_id as string)
      if (!inv) continue
      await attachUnderlag(
        acc, pool, ctx.storeId, Number(row.ps_order_id), inv,
        String(row.journal_entry_id), ctx.tz, gate,
      )
      backfilled++
    } catch (e) {
      if (isSyncAbortedError(e)) throw e
      console.error(`underlag backfill ${row.ps_order_id}:`, e instanceof Error ? e.message : e)
    }
  }
  return backfilled
}

export interface AutoMarkPaidContext {
  storeId: string
  storeKey: string
  storeName: string
  tz: string
  orderCutoff: string | Date | null
  orderWindowEnd: string | Date | null
  dryRun: boolean
  testMode: boolean
  /** 'approve' stänger av automatisk mark-paid (manuell bokning sker via panelen). */
  bookingMode?: BookingMode
  assertSyncActive?: () => void
}

/**
 * Auto mark-paid: utfärdade OrderBridge-fakturor bokförs betalda mot Fordran Stripe.
 * I dry-run eller butikens test_mode avbryts steget före alla Accounted-anrop
 * och före underlagsuppladdning.
 */
export async function autoMarkPaid(
  pool: Pool,
  acc: AccountedClient,
  ctx: AutoMarkPaidContext,
): Promise<void> {
  const { storeId, storeKey, storeName, tz, orderCutoff, orderWindowEnd, dryRun, testMode, bookingMode = 'auto' } = ctx
  const mutationBlocked = isExternalMutationBlocked({ dryRun, testMode })
  // approve-läget blockerar ALLA automatiska bokföringar. Gaten för
  // dry-run/test_mode behålls oförändrad och kontrolleras först.
  if (mutationBlocked || bookingMode === 'approve') return
  ctx.assertSyncActive?.()

  // Backfill innan nya mark-paid. En rad som blev synced förra rundan
  // men misslyckades med underlaget får ett nytt försök utan ny bokföring.
  await backfillOrderUnderlag(pool, acc, {
    storeId,
    tz,
    gate: mutationBlocked,
    ...(ctx.assertSyncActive ? { assertSyncActive: ctx.assertSyncActive } : {}),
  })

  // Transfers utanför aktivt fönster parkeras — mark-paid försöker ALDRIG
  // bokföra dem (så äldre ordrar inte ger "Ingen öppen räkenskapsperiod"-brus;
  // pipelinen rör bara det användaren valt som aktiv period).
  const createdRows = (await pool.query(
    `SELECT t.ps_order_id, t.accounted_invoice_id, t.idempotency_key, o.date_paid, o.reference
     FROM orderbridge.transfers t JOIN orderbridge.ps_orders o ON o.store_id = t.store_id AND o.id = t.ps_order_id
     WHERE t.store_id = $1::uuid AND t.state = 'accounted_created' AND t.accounted_invoice_id IS NOT NULL
       AND t.dry_run_exported = false AND t.manual = false
       -- 015k: datumdelen i installationens tidszon (DB-servern kör UTC —
       -- AT TIME ZONE $4 ger den lokala kalenderdagen av timestamptzen)
       AND ($2::date IS NULL OR (o.date_add AT TIME ZONE $4)::date >= $2::date)
       AND ($3::date IS NULL OR (o.date_add AT TIME ZONE $4)::date < ($3::date + INTERVAL '1 day'))`,
    [storeId, orderCutoff, orderWindowEnd, tz])).rows
  for (const row of createdRows) {
    ctx.assertSyncActive?.()
    try {
      const inv = await acc.getInvoice(row.accounted_invoice_id as string)
      if (!inv) continue
      ctx.assertSyncActive?.()
      // Alternativ A: kunden får fakturakopian från PrestaShop, aldrig från
      // Accounted. Utkast utfärdas därför automatiskt via mark-sent (ingen
      // mejlning, F-nummer allokeras) innan betalningen bokförs.
      if (inv.status === 'draft') {
        await acc.markSent(inv.id, `${row.idempotency_key}:marksent`, mutationBlocked)
        console.log(`mark-sent ${storeKey}: PS-order ${row.ps_order_id} utfärdad (ingen mejl, PS skickar kundkopian)`)
      }
      if (inv.status === 'paid' || inv.status === 'partially_paid') {
        await transitionTransfer(pool, { storeId, psOrderId: row.ps_order_id as number }, 'synced',
          { actor: 'system', expectedState: 'accounted_created' })
        continue
      }
      // Butiksnamn i mark-paid-label (fakturarader)
      // Färsk läsning per verifikat: paneler/workers kan ändra mappningen utan
      // omstart, men alla rader i denna bokning använder samma snapshot.
      const accounts = await loadAccountMapping(pool)
      const label = `${buildOrderLabel(storeName, row.ps_order_id as number)}${inv.invoice_number ? ` faktura ${inv.invoice_number}` : ''}`
      const lines = buildStripePaidLines(inv, label, accounts)
      const dp = row.date_paid as (string | Date | null)
      const payDate = dp == null
        ? todayIn(tz) // dagens kalenderdag i installationens zon
        : dateKeyIn(tz, dp instanceof Date ? dp : new Date(String(dp)))
      const payResp = await acc.markPaid(
        inv.id,
        { payment_date: payDate, lines },
        `${row.idempotency_key}:markpaid`,
        mutationBlocked,
      ) as { journal_entry_id?: string | null }
      const journalEntryId = payResp.journal_entry_id ?? null
      // Spara journal-id för underlag-backfill SAMT vänta accounted_created (race-vakt).
      const moved = await transitionTransfer(pool, { storeId, psOrderId: row.ps_order_id as number }, 'synced',
        {
          actor: 'system',
          expectedState: 'accounted_created',
          setSql: 'attempt_count = 0, journal_entry_id = $4, document_id = NULL',
          params: [journalEntryId],
        })
      if (!moved) continue
      await pool.query(
        `INSERT INTO orderbridge.event_log (transfer_id, actor, action, details)
         SELECT id, 'system', 'stripe_paid_booked', $3::jsonb FROM orderbridge.transfers
         WHERE store_id = $1::uuid AND ps_order_id = $2`,
        [storeId, row.ps_order_id, JSON.stringify({ invoiceId: inv.id, journalAccount: accounts.ar_stripe, paymentDate: payDate })])
      console.log(`mark-paid ${storeKey}: PS-order ${row.ps_order_id} bokförd betald (Dr ${accounts.ar_stripe}, ${payDate})`)

      // BFL 5-7 kap: underlag på verifikatet. PS 1.6 saknar PDF-resurs i
      // webservicen, så OrderBridge genererar underlaget ur orderdatan. Fel
      // lämnar document_id NULL; backfillOrderUnderlag tar över nästa sync.
      try {
        if (journalEntryId) await attachUnderlag(acc, pool, storeId, row.ps_order_id as number, inv, journalEntryId, tz, mutationBlocked)
      } catch (e) {
        if (isSyncAbortedError(e)) throw e
        console.error(`underlag ${row.ps_order_id}:`, e instanceof Error ? e.message : e)
      }
    } catch (e) {
      if (isSyncAbortedError(e)) throw e
      // Retry-fel syns nu: räkna försök per transfer; efter 3 misslyckade
      // försök → state='failed' + blocked_reason → panelens Fel-filter +
      // retry-knapp. Framgångsrik mark-paid nollställer räknaren (ovan).
      const msg = String(e instanceof Error ? e.message : e).slice(0, 400)
      console.error(`mark-paid ${row.ps_order_id}:`, msg)
      try {
        // state-övergången till failed loggas i samma sats som UPDATE:en
        // (bara när raden FAKTISKT blir failed — attempt_count 1-2 lämnar state orört).
        await pool.query(
          `WITH old AS (
             SELECT id, state FROM orderbridge.transfers
              WHERE store_id = $1::uuid AND ps_order_id = $3 AND state = 'accounted_created'
           ), upd AS (
             UPDATE orderbridge.transfers t
                SET attempt_count = t.attempt_count + 1, last_attempt_at = now(),
                    state = CASE WHEN t.attempt_count + 1 >= 3 THEN 'failed' ELSE t.state END,
                    blocked_reason = CASE WHEN t.attempt_count + 1 >= 3 THEN $2 ELSE t.blocked_reason END,
                    failed_from_state = CASE WHEN t.attempt_count + 1 >= 3 THEN old.state ELSE t.failed_from_state END,
                    updated_at = now()
               FROM old WHERE t.id = old.id
              RETURNING t.id, t.state, old.state AS old_state
           ), ev AS (
             INSERT INTO orderbridge.event_log (transfer_id, actor, action, details)
             SELECT id, 'system', 'state_transition', jsonb_build_object('to', state)
               FROM upd WHERE old_state IS DISTINCT FROM state
             RETURNING 1
           )
           SELECT 1 FROM upd`,
          [storeId, `mark-paid failed 3+ times: ${msg}`, row.ps_order_id])
      } catch (e2) { console.error('attempt_count-uppdatering misslyckades:', e2 instanceof Error ? e2.message : e2) }
    }
  }
}

export interface MainDeps {
  pool?: Pool
  acc?: AccountedClient
  cfg?: ObConfig
  createPsClient?: (cfg: Ps16Config) => Ps16Client
  runPayoutBooking?: typeof defaultRunPayoutBooking
  /** Test-/bibliotekshook: annars dedikerad pg.Client mot cfg.dbUrl. */
  acquireSyncLock?: (dbUrl: string) => Promise<SyncLockHandle>
}

async function recordSkippedSyncRun(pool: Pool, trigger: string, manualRunId?: string): Promise<void> {
  const error = JSON.stringify({ skipped: 'skipped: sync pågår' })
  try {
    if (manualRunId) {
      await pool.query(
        `UPDATE orderbridge.sync_runs
            SET finished_at = now(), error = $2::jsonb
          WHERE id = $1::uuid AND finished_at IS NULL`,
        [manualRunId, error])
    } else {
      await pool.query(
        `INSERT INTO orderbridge.sync_runs (store_id, trigger, failed_n, finished_at, error)
         VALUES (NULL, $1, 0, now(), $2::jsonb)`,
        [trigger, error])
    }
  } catch (e) {
    console.error('sync_runs-loggning misslyckades:', e instanceof Error ? e.message : e)
  }
}

async function finishManualSyncRun(pool: Pool, runId: string, summary: SyncSummary): Promise<void> {
  const res = await pool.query(
    `UPDATE orderbridge.sync_runs
        SET imported_n = $2, validated_n = $3, classified_n = $4, exported_n = $5,
            failed_n = $6, finished_at = now(), error = NULL
      WHERE id = $1::uuid`,
    [runId, summary.imported, summary.validated, summary.classified, summary.exported, summary.failed],
  ) as { rowCount?: number | null }
  if (res && res.rowCount === 0) {
    await pool.query(
      `INSERT INTO orderbridge.sync_runs
         (id, store_id, trigger, imported_n, validated_n, classified_n, exported_n, failed_n, finished_at)
       VALUES ($1::uuid, NULL, 'manual', $2, $3, $4, $5, $6, now())`,
      [runId, summary.imported, summary.validated, summary.classified, summary.exported, summary.failed])
  }
}

async function fetchOrdersDetailed(ps: Ps16Client, query: FetchOrdersQuery): Promise<FetchOrdersResult> {
  if (typeof ps.fetchOrdersWithFailures === 'function') return ps.fetchOrdersWithFailures(query)
  return { orders: await ps.fetchOrders(query), normalizationErrors: [] }
}

interface NormalizationFailureSink {
  pool: Pool
  storeId: string
  storeKey: string
  storeCurrency: string
  summary: SyncSummary
  done: Set<number>
}

async function handleNormalizationFailures(
  failures: OrderNormalizationFailure[],
  sink: NormalizationFailureSink,
): Promise<void> {
  for (const failure of failures) {
    sink.summary.failed++
    if (failure.psOrderId !== null) sink.done.add(failure.psOrderId)
    if (failure.psOrderId === null) {
      console.error(`PS-order utan giltigt id kunde ej normaliseras: ${failure.error}`)
      continue
    }
    try {
      const recorded = await recordNormalizationFailure(
        sink.pool, sink.storeId, sink.storeKey, sink.storeCurrency, failure)
      console.error(`PS-order ${failure.psOrderId} kunde ej normaliseras ${recorded ? '(normalization_error sparad)' : '(befintlig transfer orörd)'}: ${failure.error}`)
    } catch (e) {
      console.error(`normalization_error för PS-order ${failure.psOrderId} kunde ej sparas:`, e instanceof Error ? e.message : e)
    }
  }
}

async function processRecoveredOrder(pool: Pool, repo: PostgresRepo, ctx: OrderCtx): Promise<void> {
  const { storeId, storeKey, storeCurrency, order, payments } = ctx
  const recovered = await recoverNormalizationError(pool, storeId, order, payments)
  if (!recovered) throw new Error(`normalization_error kunde ej återställas för order ${order.psOrderId}`)
  try {
    await processOrder(pool, repo, ctx)
  } catch (e) {
    try {
      await recordNormalizationFailure(pool, storeId, storeKey, storeCurrency, {
        psOrderId: order.psOrderId,
        raw: order.raw as Record<string, unknown>,
        error: `återupptagning misslyckades: ${e instanceof Error ? e.message : String(e)}`,
      })
    } catch (e2) {
      console.error(`kunde ej återkarantänsätta PS-order ${order.psOrderId}:`, e2 instanceof Error ? e2.message : e2)
    }
    throw e
  }
}

export interface PanelSyncChildOptions {
  dbUrl: string
  env?: NodeJS.ProcessEnv
  envFile?: string
  cwd?: string
  workerPath?: string
  spawnProcess?: typeof spawn
}

function spawnPanelSyncChild(
  args: string[],
  options: PanelSyncChildOptions,
): Promise<{ ok: boolean; output: string }> {
  const source = options.env ?? process.env
  const env = buildSyncChildEnv({
    env: source,
    envFile: options.envFile ?? (source.OB_ENV_FILE || getEnvFilePath()),
    dbUrl: options.dbUrl,
  })
  const self = options.workerPath ?? fileURLToPath(import.meta.url)
  const spawnProcess = options.spawnProcess ?? spawn
  return new Promise((resolve) => {
    const p = spawnProcess(process.execPath, [self, ...args], {
      cwd: options.cwd ?? process.cwd(),
      env,
      shell: false,
    })
    let out = ''
    p.stdout?.on('data', (d: Buffer) => { out += d.toString() })
    p.stderr?.on('data', (d: Buffer) => { out += d.toString() })
    p.on('error', (e) => resolve({ ok: false, output: String(e) }))
    p.on('close', (code) => resolve({ ok: code === 0, output: out.slice(-400) }))
  })
}

export function runSyncForOrderChild(
  psOrderId: number,
  options: PanelSyncChildOptions,
): Promise<{ ok: boolean; output: string }> {
  return spawnPanelSyncChild(['sync', `--order=${psOrderId}`], options)
}

export function rescanStoreChild(
  storeId: string,
  sinceIso: string,
  options: PanelSyncChildOptions,
): Promise<{ ok: boolean; output: string }> {
  return spawnPanelSyncChild(['sync', `--store=${storeId}`, `--since=${sinceIso}`, '--limit=1000'], options)
}

export async function main(deps: MainDeps = {}) {
  const [cmd, ...flags] = process.argv.slice(2)
  // alltid-på debuglogg (JSONL, rotation 5 MB) — se src/lib/debugLog.ts.
  // Tee: konsollutdata oförändrad, samma rader speglas till logs/debug.jsonl.
  // init undantas: panel-lösenordet får visas EN gång i stdout och ska aldrig
  // hamna i debugloggen (inga hemlighetsvärden i console-tee).
  if (deps.pool === undefined && cmd !== 'init') installConsoleTee('worker')
  const syncCli = cmd === 'sync' ? parseSyncCliFlags(flags) : undefined
  if (cmd !== 'sync' && flags.length > 0) failCli(`okänd flagga: ${flags[0] ?? ''}`)

  if (cmd === 'init') {
    const result = initEnvFile()
    console.log(`init: .env klar (${result.envFile})`)
    if (result.written.length > 0) console.log(`  skapade: ${result.written.join(', ')}`)
    if (result.preserved.length > 0) console.log(`  behöll befintliga: ${result.preserved.join(', ')}`)
    // Endast nyskapat lösenord returneras från initEnvFile och skrivs här —
    // exakt en gång till stdout, aldrig till debugloggen.
    if (result.panelPassword) console.log(`OB_PANEL_PASSWORD (visas endast nu): ${result.panelPassword}`)
    return
  }

  if (cmd === 'migrate') {
    // Opt-in overlay endast i kortlivade migrate/sync-processer. serve aktiverar aldrig.
    applyEnvFileOverlay()
    // OB_MIGRATE_DB_URL (admin/superuser) används när den finns; annars appens
    // OB_DB_URL. adminDsn styr endast
    // rollbootstrap; app-rollen får aldrig DDL.
    const migrateCfg = deps.cfg !== undefined
      ? { dbUrl: deps.cfg.dbUrl, adminDsn: false }
      : loadMigrateConfig()
    const pool = new Pool({ connectionString: migrateCfg.dbUrl, max: 1 })
    try {
      const result = await runMigrations(pool, {
        migrationsDir: join(process.cwd(), 'migrations'),
        adminDsn: migrateCfg.adminDsn,
        // Tom DB får den sammanslagna baslinjen; befintliga installationer kör
        // övriga migrationer i namnordning.
        freshBaselineFile: join(process.cwd(), 'migrations', 'baseline', '001_baseline.sql'),
      })
      console.log(
        `migrate: OK (${result.applied.length} körda, ${result.baselined.length} baslinjerade, ${result.skipped.length} redan körda)`,
      )
      if (result.applied.length > 0) console.log(`  körda: ${result.applied.join(', ')}`)
      if (result.baselined.length > 0) console.log(`  baslinjerade: ${result.baselined.join(', ')}`)
      if (result.freshBaseline) console.log(`  fresh-install-baslinje: ${result.freshBaseline}`)
    } finally {
      await pool.end()
    }
    return
  }

  // serve kräver panelnycklarna; sync klarar sig utan panelnycklar och global
  // OB_PS_KEY (per-butiksnycklar/default_se-fallbacken löses per butik).
  if (cmd === 'sync') applyEnvFileOverlay()
  const cfg = deps.cfg ?? loadConfig({ command: cmd === 'serve' ? 'serve' : 'sync' })
  const ownsPool = deps.pool === undefined
  const pool = deps.pool ?? new Pool({ connectionString: cfg.dbUrl, max: 4 })

  if (cmd === 'serve') {
    try {
      const cleaned = await cleanupStaleManualSyncRuns(pool, cfg.dbUrl)
      if (cleaned > 0) console.log(`panel: städade ${cleaned} avbruten manuell sync-rad vid start`)
    } catch (e) {
      // Städningen får inte förhindra att panelen startar; normal DB-drift
      // gör att nästa start kan städa igen.
      console.error('panel: kunde inte städa kvarvarande manuella sync-rader:', e instanceof Error ? e.message : e)
    }
    const repo = new PostgresRepo(pool)
    const acc = new AccountedClient({ baseUrl: cfg.accUrl, apiKey: cfg.accKey, companyId: cfg.accCompanyId })
    const panelChildOptions: PanelSyncChildOptions = {
      env: process.env,
      dbUrl: cfg.dbUrl,
      envFile: process.env.OB_ENV_FILE ?? getEnvFilePath(),
      cwd: process.cwd(),
    }
    await startPanel(repo, {
      password: cfg.panelPassword, sessionSecret: cfg.sessionSecret,
      host: cfg.panelHost, port: cfg.panelPort,
      // status-spegling: finns utkastet kvar i Accounted?
      verifyInvoice: async (invoiceId) => (await acc.getInvoice(invoiceId)) !== null,
      // omföring exporterar direkt: kör sync --order=N med samma minimala
      // allowlistade barnmiljö som övriga sync-vägar (aldrig process.env rått).
      runSyncForOrder: (psOrderId) => runSyncForOrderChild(psOrderId, panelChildOptions),
      // "Skanna om perioden" (panel) — sync med since = fönstrets start.
      // --store scopes hela rundan till den valda butiken (order, pending,
      // payout) — en rescan får aldrig trigga anrop mot andra butiker.
      // --limit=1000: PS-hämtarens default (100 senaste) är för grunt för
      // en hel periods backfill.
      rescanStore: (storeId, sinceIso) => rescanStoreChild(storeId, sinceIso, panelChildOptions),
      // manuella bokföringsknappar (approve-läget) kör samma bokföringskedja
      // som workern men för EN transfer / EN payout i taget — aldrig via auto-sync.
      bookTransfer: (transferId) => bookTransferNow(pool, acc, transferId),
      bookPayout: (payoutId) => bookPayoutNow(pool, acc, payoutId),
      // "Kör sync nu": 202 direkt efter att barnprocessen startats; lås/status
      // sköts av workern och sync_runs. Panelens console/tee ser aldrig barnets output.
      runSyncNow: () => startManualSync({ pool, dbUrl: cfg.dbUrl, cwd: process.cwd() }),
    })
    console.log(`panel: lyssnar på ${cfg.panelHost}:${cfg.panelPort}`)
    return
  }

  if (cmd === 'sync') {
    const { dryRun, orderFlag, storeFlag, sinceFlag, limitFlag } = syncCli!
    const syncTrigger = orderFlag ? 'single' : sinceFlag ? 'manual' : process.env[SYNC_TRIGGER_ENV] === 'manual' ? 'manual' : 'cron'
    const rawRunId = process.env[SYNC_RUN_ID_ENV]
    const manualRunId = rawRunId !== undefined && CLI_UUID_RE.test(rawRunId) ? rawRunId : undefined
    const acquireLock = deps.acquireSyncLock ?? acquireSyncLock
    let syncLock: SyncLockHandle | undefined
    let syncAbort: SyncAbortedError | undefined
    let unsubscribeLost: (() => void) | undefined
    const abortSync = (error: SyncAbortedError) => {
      if (syncAbort === undefined) syncAbort = error
    }
    const assertSyncActive = () => {
      if (syncAbort !== undefined) throw syncAbort
      if (syncLock?.lost === true) {
        const error = new SyncLockLostError()
        syncAbort = error
        throw error
      }
    }
    const onSigterm = () => abortSync(new SyncSignalAbortError('SIGTERM'))
    const onSigint = () => abortSync(new SyncSignalAbortError('SIGINT'))
    process.on('SIGTERM', onSigterm)
    process.on('SIGINT', onSigint)
    try {
      syncLock = await acquireLock(cfg.dbUrl)
      // Lyssna på tappad låsanslutning. Felet kan komma mitt i en pågående
      // PS-/Accounted-fetch; nästa kontrollpunkt avbryter innan fler mutationer.
      unsubscribeLost = syncLock.onLost?.(() => abortSync(new SyncLockLostError()))
      assertSyncActive()
      if (!syncLock.acquired) {
        console.log('sync: skipped: sync pågår')
        await recordSkippedSyncRun(pool, syncTrigger, manualRunId)
        return
      }
    // kill-switch — PAUSAT läge stoppar ALLT (cron, rescan, omföring,
    // payout-bokföring): inga PS/Stripe/Accounted-anrop görs alls. Läget styrs
    // i panelen (bridge_mode i settings); saknas rad = live (ofarlig default —
    // en borttappad rad ska aldrig låsa driften).
    const modeRow = await pool.query("SELECT value FROM orderbridge.settings WHERE key = 'bridge_mode'")
    assertSyncActive()
    if (((modeRow.rows[0]?.value as { mode?: string } | undefined)?.mode) === 'paused') {
      if (manualRunId) {
        try {
          await pool.query(
            `UPDATE orderbridge.sync_runs
                SET finished_at = now(), error = $2::jsonb
              WHERE id = $1::uuid AND finished_at IS NULL`,
            [manualRunId, JSON.stringify({ skipped: 'OrderBridge är PAUSAD (starta i panelen)' })])
        } catch (e) { console.error('sync_runs-loggning misslyckades:', e instanceof Error ? e.message : e) }
      }
      console.log('sync: SKIP — OrderBridge är PAUSAD (starta i panelen)')
      return
    }
    // installationens tidszon (settings-nyckel 'timezone'; saknas/ogiltig =
    // Europe/Stockholm — en borttappad rad ska aldrig låsa driften, samma
    // filosofi som bridge_mode). Styr ALLA kalenderdags-härledningar i rundan:
    // fönsterkanter, fakturadag, förfallodag, betaldatum.
    const tzRow = await pool.query("SELECT value FROM orderbridge.settings WHERE key = 'timezone'")
    const tzRaw = (tzRow.rows[0]?.value as { tz?: string } | undefined)?.tz
    const tz = tzRaw && isValidTimeZone(tzRaw) ? tzRaw : SE_TZ
    // bokföringsläge. settings-nyckel 'booking_mode'
    // = {"mode":"auto"|"approve"}; saknas/ogiltig rad = auto (ofarlig default).
    // approve = ingen automatisk export/mark-paid/payoutbokning i sync.
    const bookingRow = await pool.query("SELECT value FROM orderbridge.settings WHERE key = 'booking_mode'")
    assertSyncActive()
    const bookingModeRaw = (bookingRow.rows[0]?.value as { mode?: string } | undefined)?.mode
    const bookingMode: BookingMode = bookingModeRaw === 'approve' ? 'approve' : 'auto'
    // --store scopes hela rundan (order, pending, payout) till EN butik.
    // Rescan från panelen får aldrig röra andra butikers PS/Stripe/Accounted.

    // Per-butiks-klienten nedan används i stället för en global PS-klient;
    // valutan kommer från butiksraden i stället för hårdkodat SEK.
    const rawAcc = deps.acc ?? new AccountedClient({ baseUrl: cfg.accUrl, apiKey: cfg.accKey, companyId: cfg.accCompanyId })
    const acc = guardAccountedClientForSync(rawAcc, assertSyncActive)
    const repo = new PostgresRepo(pool)
    const makePs = deps.createPsClient ?? ((c: Ps16Config) => new Ps16Client(c))
    const runPayoutBooking = deps.runPayoutBooking ?? defaultRunPayoutBooking

    // Hämta även name (fakturareferens/logg) och ps_url/currency
    // (klient byggs per butik nedan — inte en global PS-klient).
    // order_cutoff/payout_cutoff/stripe_key_env/ps_key_env — konfigurerbara
    // via panelens settings-sida (per butik, portabelt för andra installationer).
    const storesSql = 'SELECT id, key, name, ps_url, currency, paid_state_ids, test_mode, customer_type_mode, order_cutoff, order_window_end, payout_cutoff, payout_window_end, stripe_key_env, ps_key_env FROM orderbridge.stores'
    const stores = storeFlag
      ? (await pool.query(`${storesSql} WHERE id = $1::uuid`, [storeFlag])).rows
      : (await pool.query(storesSql)).rows
    assertSyncActive()
    const summary: SyncSummary = { fetched: 0, imported: 0, validated: 0, skipped: 0, blocked: 0, classified: 0, exported: 0, failed: 0 }
    const startedAt = new Date()
    // sync_runs.trigger: --order = single; --since = manual (panelens rescanStore
    // skickar --since); OB_SYNC_TRIGGER=manual (knappen); annars cron.

    for (const store of stores) {
      assertSyncActive()
      const storeId = store.id as string
      const storeKey = store.key as string
      const storeName = (store.name as string) || storeKey
      // Per-butiks PS-klient: url + nyckel + valuta kommer från butiks-raden
      // (nyckel ur env, currency defaultar SEK).
      const currencyIso = (store.currency as string) || 'SEK'
      const mutationBlocked = isExternalMutationBlocked({ dryRun, testMode: store.test_mode === true })
      try {
      const ps = makePs({ url: store.ps_url as string, apiKey: getStorePsKey(storeKey, store.ps_key_env as string | null), currencyIso })
      // since-filtret är PER BUTIK — en global MAX(finished_at) skulle alltid
      // vara ~nu när en aktiv butik synkar ofta, och en ny butiks äldre ordrar
      // skulle filtreras bort.
      // order_cutoff per butik = GOLV för since-filtret. Oavsett vad
      // lastSyncDate/--since-flaggan säger hämtas aldrig ordrar före cutoff:
      // äldre räkenskapsperioder ska inte ens bli transfers i panelen.
      // fönstrets START = dagstart 00:00 lokal i installationens zon (UTC-midnatt felade
      // en timme vintertid: ordrar lagda den första svenska timmen på cutoff-dagen
      // exkluderades felaktigt — UTC-stämpeln låg föregående dag).
      const orderCutoff = store.order_cutoff ? startOfDayIn(tz, dateKey(store.order_cutoff)!) : null
      // fönstrets SLUT — ordrar med date_add EFTER detta datum importeras
      // aldrig (Ps16Client to-filter). Slutdagen är inkluderad till och med
      // 23:59:59.999 lokal tid i installationens zon (svenska kalenderdagar är
      // bokföringsdagarna).
      // NULL = öppet framåt. Vid årsskiftet: användaren flyttar fönstret
      // MEDVETET — OrderBridge kastar aldrig fel mot ett räkenskapsår som
      // ännu inte skapats i Accounted.
      const orderWindowEnd = store.order_window_end ? endOfDayIn(tz, dateKey(store.order_window_end)!) : null
      // --since som YYYY-MM-DD (rescan-knappen skickar rena datum)
      // tolkas som lokal dagstart i installationens tidszon
      // Vattenmärket är date_upd (se watermark.ts) — en sent betald /
      // efterregistrerad order med gammalt date_add fångas ändå. Fönstrets
      // regler är OFÖRÄNDRADE och gäller date_add: from = cutoff,
      // to = window_end nedan.
      const sinceRaw = sinceFlag
        ? (sinceFlag.length === 10 ? startOfDayIn(tz, sinceFlag) : new Date(sinceFlag))
        : await lastSyncDate(pool, storeId)
      const since = sinceRaw
      if (orderCutoff) {
        console.log(`cutoff ${storeKey}: order-import börjar vid ${dateKey(store.order_cutoff)} (date_upd-sedan=${sinceRaw ? dateKeyIn(tz, sinceRaw) : 'null'})`)
      }
      if (orderWindowEnd) {
        console.log(`fönster ${storeKey}: ordrar efter ${dateKey(store.order_window_end)} importeras inte (aktiv period slut, kalenderdag i ${tz})`)
      }
      // Enkel-order (--order) = explicit operatörsval: fönstret gäller ej där.
      // from=orderCutoff och to=orderWindowEnd filtrerar date_add (fönstret),
      // since filtrerar date_upd (inkrementellt). PS saknar serverfilter → filtrering
      // sker i Ps16Client efter sort=[id_DESC] + limit.
      const fetched = await fetchOrdersDetailed(ps, {
        paidStateIds: store.paid_state_ids as number[],
        ...(limitFlag ? { limit: Number(limitFlag) } : {}),
        ...(orderFlag
          ? { orderId: Number(orderFlag) }
          : {
              ...(since ? { since } : {}),
              ...(orderCutoff ? { from: orderCutoff } : {}),
              ...(orderWindowEnd ? { to: orderWindowEnd } : {}),
            }),
      })
      assertSyncActive()
      const orders = fetched.orders
      summary.fetched += orders.length + fetched.normalizationErrors.length
      const done = new Set<number>()
      await handleNormalizationFailures(fetched.normalizationErrors, {
        pool, storeId, storeKey, storeCurrency: currencyIso, summary, done,
      })
      for (const order of orders) {
        assertSyncActive()
        done.add(order.psOrderId)
        try {
          const existing = await transferState(pool, storeId, order.psOrderId)
          const existingNormalizationError = existing !== null
            && existing.manual !== true
            && ['failed', 'validated', 'classified'].includes(existing.state)
            && await isNormalizationErrorTransfer(pool, storeId, order.psOrderId)
          // Manuell-flagga: manual=true/state='manual' ⇒ workern hoppar
          // över ordern HELT (ingen validering, ingen export, ingen mark-paid).
          const action = existingNormalizationError ? 'recover' : decideTransferAction(existing)
          if (action === 'recover') {
            summary.imported++
            const payments = order.reference ? await ps.fetchPayments(order.reference) : []
            assertSyncActive()
            await processRecoveredOrder(pool, repo, { storeId, storeKey, storeName, customerTypeMode: (store.customer_type_mode as string | null | undefined) ?? null, storeCurrency: currencyIso, order, payments, ps, acc, dryRun: mutationBlocked, bookingMode, cfg, summary, tz, assertSyncActive })
          } else if (action === 'process') {
            summary.imported++
            const payments = order.reference ? await ps.fetchPayments(order.reference) : []
            assertSyncActive()
            await processOrder(pool, repo, { storeId, storeKey, storeName, customerTypeMode: (store.customer_type_mode as string | null | undefined) ?? null, storeCurrency: currencyIso, order, payments, ps, acc, dryRun: mutationBlocked, bookingMode, cfg, summary, tz, assertSyncActive })
          } else if (action === 'continue') {
            // Omföringsfallet: ordern redan importerad, transfer väntar på export — kör vidare
            const payments = order.reference ? await ps.fetchPayments(order.reference) : []
            assertSyncActive()
            summary.imported++
            await continueTransfer(pool, repo, { storeId, storeKey, storeName, customerTypeMode: (store.customer_type_mode as string | null | undefined) ?? null, storeCurrency: currencyIso, order, payments, ps, acc, dryRun: mutationBlocked, bookingMode, cfg, summary, tz, assertSyncActive })
          } else {
            summary.skipped++
          }
        } catch (e) {
          if (isSyncAbortedError(e)) throw e
          // Ett orderfel får inte stoppa resten av butikens ordrar eller hela rundan.
          summary.failed++
          console.error(`order ${order.psOrderId} misslyckades:`, e instanceof Error ? e.message : e)
        }
      }

      // ── Auto mark-paid: utfärdade OrderBridge-fakturor bokförs betalda mot Fordran Stripe.
      // Kontantmetoden känner igen intäkten HÄR; pengarna sitter hos Stripe tills
      // payout-klumpen kvittas Fordran Stripe -> bankkonto. paid_at = PS:ns betaldatum.
      // Transfers utanför aktivt fönster parkeras — mark-paid försöker ALDRIG
      // bokföra dem (så äldre ordrar inte ger "Ingen öppen räkenskapsperiod"-brus;
      // pipelinen rör bara det användaren valt som aktiv period).
      await autoMarkPaid(pool, acc, {
        storeId, storeKey, storeName, tz, dryRun, testMode: store.test_mode === true, bookingMode,
        orderCutoff: (store.order_cutoff as string | Date | null | undefined) ?? null,
        orderWindowEnd: (store.order_window_end as string | Date | null | undefined) ?? null,
        assertSyncActive,
      })
      assertSyncActive()

      // Status-verify: state=accounted_created men utkastet BORTA i Accounted (raderat av
      // användaren) → omför automatiskt. Statusen ska spegla verkligheten, inte exportens minne.
      const created = (await pool.query(
        `SELECT ps_order_id, accounted_invoice_id, idempotency_version FROM orderbridge.transfers
         WHERE store_id = $1::uuid AND state = 'accounted_created'
           AND accounted_invoice_id IS NOT NULL AND dry_run_exported = false AND manual = false`, [storeId])).rows
      for (const row of created) {
        assertSyncActive()
        try {
          if ((await acc.getInvoice(row.accounted_invoice_id as string)) === null) {
            const v = (row.idempotency_version as number) + 1
            const moved = await transitionTransfer(pool, { storeId, psOrderId: row.ps_order_id as number }, 'classified',
              {
                actor: 'system',
                expectedState: 'accounted_created',
                setSql: 'idempotency_version = $4, idempotency_key = $5, accounted_invoice_id = NULL',
                params: [v, `orderbridge:${storeKey}:${row.ps_order_id}:v${v}`],
              })
            if (!moved) continue
            await pool.query(
              `INSERT INTO orderbridge.event_log (transfer_id, actor, action, details)
               SELECT id, 'system', 'auto_retransfer_invoice_missing', $3::jsonb
               FROM orderbridge.transfers WHERE store_id = $1::uuid AND ps_order_id = $2`,
              [storeId, row.ps_order_id, JSON.stringify({ invoiceId: row.accounted_invoice_id })])
            console.log(`status-verify: utkast ${String(row.accounted_invoice_id).slice(0, 8)} borta i Accounted — omför order ${row.ps_order_id} (v${v})`)
          }
        } catch (e) {
          if (isSyncAbortedError(e)) throw e
          console.error(`status-verify ${row.ps_order_id}:`, e instanceof Error ? e.message : e)
        }
      }

      // Väntande transfers (omförda/blocked-unblocked) som INTE hämtades från PS den här rundan:
      // hämta respektive order en enskild och kör vidare, annars står de för evigt i classified.
      const pending = (await pool.query(
        `SELECT ps_order_id FROM orderbridge.transfers
         WHERE store_id = $1::uuid
           AND (state IN ('classified','validated') AND manual = false
                OR (state = 'failed' AND manual = false AND EXISTS (
                  SELECT 1 FROM orderbridge.order_discrepancies d
                  WHERE d.transfer_id = orderbridge.transfers.id AND d.type = 'normalization_error'
                )))`,
        [storeId])).rows
      for (const row of pending) {
        assertSyncActive()
        const psOrderId = Number(row.ps_order_id)
        if (done.has(psOrderId)) continue
        try {
          const fetchedPending = await fetchOrdersDetailed(ps, { paidStateIds: store.paid_state_ids as number[], orderId: psOrderId })
          if (fetchedPending.normalizationErrors.length > 0) {
            await handleNormalizationFailures(fetchedPending.normalizationErrors, {
              pool, storeId, storeKey, storeCurrency: currencyIso, summary, done,
            })
            continue
          }
          const order = fetchedPending.orders.find((o) => o.psOrderId === psOrderId) ?? fetchedPending.orders[0]
          if (!order) continue // ordern uppfyller inte längre betalt-filter — lämna i state
          const payments = order.reference ? await ps.fetchPayments(order.reference) : []
          assertSyncActive()
          if (await isNormalizationErrorTransfer(pool, storeId, psOrderId)) {
            summary.imported++
            await processRecoveredOrder(pool, repo, { storeId, storeKey, storeName, customerTypeMode: (store.customer_type_mode as string | null | undefined) ?? null, storeCurrency: currencyIso, order, payments, ps, acc, dryRun: mutationBlocked, bookingMode, cfg, summary, tz, assertSyncActive })
          } else {
            await continueTransfer(pool, repo, { storeId, storeKey, storeName, customerTypeMode: (store.customer_type_mode as string | null | undefined) ?? null, storeCurrency: currencyIso, order, payments, ps, acc, dryRun: mutationBlocked, bookingMode, cfg, summary, tz, assertSyncActive })
          }
        } catch (e) {
          if (isSyncAbortedError(e)) throw e
          console.error(`pending transfer ${psOrderId}:`, e instanceof Error ? e.message : e)
        }
      }

      // Stripe-payouts: boka väntande utbetalningar (bank/avgifter/moms/Fordran Stripe) varje
      // runda. Insamlingen sker gateway-side (collect.js — nyckeln lämnar
      // aldrig hemmaservern) och pipas hit via ingest.js; steget nedan bokför
      // bara rader som redan ligger i orderbridge.stripe_payouts (state=new).
      // I approve-läget anropas runPayoutBooking INTE alls från sync — payouts
      // stannar i sin pending-kedja (state=new) tills panelens Bokför-knapp bokar
      // dem en i taget. Insamlingen fortsätter oberoende (lokal data).
      if (bookingMode === 'auto') {
        try {
          const payout = await runPayoutBooking(pool, acc, storeId, { dryRun, testMode: store.test_mode === true, bookingMode })
          if (payout.booked > 0 || payout.waiting_bank > 0 || payout.errors.length > 0) {
            console.log(`payout-steg: ${JSON.stringify(payout)}`)
          }
        } catch (e) {
          if (isSyncAbortedError(e)) throw e
          console.error('payout-steg misslyckades:', e instanceof Error ? e.message : e)
        }
      }
      } catch (e) {
        if (isSyncAbortedError(e)) throw e
        // En trasig butik (fel nyckel, nere, API-fel) får INTE
        // stoppa övriga butiker. Felet loggas som en sync_runs-rad för just denna
        // butik (store_id satt, felorsak i error-fältet) + konsollinlogg.
        console.error(`store ${storeKey} misslyckades:`, e instanceof Error ? e.message : e)
        summary.failed++ // per-butiksfel ingår i den globala sammanfattningsraden
        try {
          await pool.query(
            `INSERT INTO orderbridge.sync_runs (store_id, trigger, failed_n, finished_at, error)
             VALUES ($1::uuid, $2, 1, now(), $3::jsonb)`,
            [storeId, syncTrigger,
             JSON.stringify({
               error: String(e instanceof Error ? e.message : e).slice(0, 500),
               ...(manualRunId ? { run_id: manualRunId } : {}),
             })])
        } catch (e2) { console.error('sync_runs-loggning misslyckades:', e2 instanceof Error ? e2.message : e2) }
      }
    }
    assertSyncActive()
    // Kolumnkällor för granskning: trigger från CLI-läget ovan; imported_n från
    // main-loopens faktiska process/recover/continue-dispatch; validated_n från
    // processOrder när ensureTransfer skapar en ny rad i state='validated';
    // classified_n/exported_n från respektive pipeline-steg; failed_n från
    // normaliserings-, order-, export- och butiksnivåfel.
    if (manualRunId) {
      await finishManualSyncRun(pool, manualRunId, summary)
    } else {
      await pool.query(
        `INSERT INTO orderbridge.sync_runs (store_id, trigger, imported_n, validated_n, classified_n, exported_n, failed_n, finished_at)
         VALUES (NULL, $1, $2, $3, $4, $5, $6, now())`,
        [syncTrigger,
          summary.imported, summary.validated, summary.classified, summary.exported, summary.failed])
    }
    console.log('sync klar:', JSON.stringify(summary))
    return
    } catch (e) {
      if (isSyncAbortedError(e)) {
        console.error(e.message)
        if (manualRunId) await finalizeManualSyncRunError(pool, manualRunId, e.message)
        // Sätt exitkod endast i riktig CLI-körning; tester som anropar main()
        // med injicerad pool ska inte påverka Vitest-processens exitcode.
        if (deps.pool === undefined) process.exitCode = 1
        return
      }
      throw e
    } finally {
      unsubscribeLost?.()
      process.removeListener('SIGTERM', onSigterm)
      process.removeListener('SIGINT', onSigint)
      await syncLock?.release()
      if (ownsPool) await pool.end()
    }
  }

  console.error('användning: ob sync [--since=ISO|--store=ID|--order=ID|--limit=N|--dry-run] | ob serve | ob migrate | ob init')
  process.exit(2)
}

// ── ordernivå ────────────────────────────────────────────────────────────
export interface OrderCtx {
  tz: string // installationens tidszon (kalenderdagszonen)
  storeId: string; storeKey: string; storeName: string
  /** Butikens kundtypsläge (stores.customer_type_mode). Saknat/okänt = b2c_only. */
  customerTypeMode?: string | null
  /** Butikens konfigurerade valuta (stores.currency) — jämförelsen i validateOrder. */
  storeCurrency: string
  order: NormalizedOrder; payments: NormalizedPayment[]
  ps: Ps16Client; acc: AccountedClient
  dryRun: boolean; cfg: ObConfig
  /** 'approve' stoppar automatisk export; transfer stannar i classified med
   *  blocked_reason='awaiting_approval' tills panelens Bokför-knapp används. */
  bookingMode?: BookingMode
  summary: SyncSummary
  /** Kasta SyncAbortedError om låset tappats/SIGTERM kommit före nästa mutation. */
  assertSyncActive?: () => void
}

type CustomerFetchOutcome =
  | { customer: { name: string; email: string | null }; discrepancy: null }
  | { customer: null; discrepancy: Discrepancy }

/**
 * Hämta kunduppgifter fail-closed. En tyst fallback till tomt namn skulle dölja
 * att kunddata aldrig hämtades: en ogiltig kund kan sparas/skapas eller exporten
 * blockeras felaktigt utan synlig orsak på transfern. Varje anrops-/parsningsfel
 * blir därför en röd customer_fetch_failed-avvikelse (som
 * ensureTransfer/transitionTransfer sätter state=blocked för) + tydlig logg.
 *
 * Ett lyckat svar där PS-källan saknar namn är INTE ett hämtningsfel — det är
 * giltig data och får passera som idag. Därför triggar endast undantag från
 * fetchCustomer felvägen; name inspekteras aldrig för att avgöra fel.
 */
async function fetchCustomerForOrder(
  ps: Ps16Client,
  storeKey: string,
  psOrderId: number,
  customerId: number,
): Promise<CustomerFetchOutcome> {
  try {
    return { customer: await ps.fetchCustomer(customerId), discrepancy: null }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    console.error(`kundhämtningsfel ${storeKey} ${psOrderId}: ${error}`)
    return {
      customer: null,
      discrepancy: {
        type: 'customer_fetch_failed',
        severity: 'red',
        details: { customerId, error: error.slice(0, 500) },
      },
    }
  }
}

/** Gör ett kundhämtningsfel synligt och blockerar en redan klassificerad transfer. */
async function blockTransferOnCustomerFetchFailure(pool: Pool, transferId: string, discrepancy: Discrepancy): Promise<void> {
  await pool.query(
    'INSERT INTO orderbridge.order_discrepancies (transfer_id, type, severity, details) VALUES ($1::uuid, $2, $3, $4::jsonb)',
    [transferId, discrepancy.type, discrepancy.severity, JSON.stringify(discrepancy.details)])
  await transitionTransfer(pool, { id: transferId }, 'blocked', {
    actor: 'worker',
    expectedState: 'classified',
    setSql: 'blocked_reason = $3',
    params: [discrepancy.type],
  })
}

/**
 * Behandla EN ny order end-to-end: validera -> klassificera -> spara ->
 * (ev.) exportera. Rod avvikelse = blocked (aldrig tyst justering); gul =
 * panelen. Import-delen (saveOrder/ensureTransfer) sker fore blockering sa
 * att baksparningen (panelens detaljvy) alltid finns.
 */
export async function processOrder(pool: Pool, repo: PostgresRepo, ctx: OrderCtx) {
  const { tz, storeId, storeKey, storeName, customerTypeMode, storeCurrency, order, payments, ps, acc, summary, dryRun, bookingMode = 'auto' } = ctx
  ctx.assertSyncActive?.()

  const v = validateOrder(order, payments, storeCurrency)
  const country = await deliveryCountry(ps, order)
  const c = v.ok ? classifyOrder(order, country) : null
  const classificationDiscrepancies = c ? classificationWarningDiscrepancies(c.snapshot.warnings) : []
  const discrepancies = [...v.discrepancies, ...classificationDiscrepancies]

  // kunduppgifter + leveransadress sparas persistent vid import (panelens bakspårning).
  // Leveransadressen är valfri dokumentation (API-fel ⇒ null), men kundnamnet är
  // obligatoriskt för kundskapande/faktura: kundhämtningsfel är en röd avvikelse.
  const customerFetch = await fetchCustomerForOrder(ps, storeKey, order.psOrderId, order.customerId)
  if (customerFetch.discrepancy) discrepancies.push(customerFetch.discrepancy)
  const customer = customerFetch.customer
  const addressId = Number((order.raw as Record<string, unknown>).id_address_delivery ?? 0)
  const deliveryAddress = addressId ? await ps.fetchDeliveryAddress(addressId).catch(() => null) : null
  await saveOrder(pool, storeId, order, payments, customer, deliveryAddress)
  const ensured = await ensureTransfer(pool, storeId, storeKey, order, discrepancies, ctx)
  const transferId = ensured.id
  // Manuell-flagga: en redan manuellt märkt rad får ALDRIG bearbetas
  // igen (t.ex. om flaggan sattes mellan uppslag och ensureTransfer).
  if (ensured.manual) return
  // state_transition loggas med det state som ensureTransfer FAKTISKT satte
  // (RETURNING), aldrig med en parallellberäknad `blocked`-variabel.
  // Bara en ny rad är en övergång; ON CONFLICT (befintlig rad) lämnar state orört.
  if (ensured.inserted) {
    // sync_runs.validated_n: räkna endast den faktiska nya övergången till
    // validated (ensureTransfer skapade raden i det tillståndet). continue/skip
    // skapar ingen ny validated-rad; recover går via processOrder och räknas här.
    if (ensured.state === 'validated') summary.validated = (summary.validated ?? 0) + 1
    await logStateTransitionEvent(pool, transferId, 'worker', ensured.state, dryRun ? { dryRun } : {})
  }

  // Röd validerings- eller kundhämtningsavvikelse ⇒ ensureTransfer satte state=blocked.
  if (!v.ok || customerFetch.discrepancy !== null) { summary.blocked++; return }

  const snapshot = c!.snapshot
  summary.classified++
  // sätt awaiting_approval ENDAST när ordern annars vore exportklar (inga
  // öppna avvikelser/varningar). Vid avvikelser lämnas blocked_reason NULL så
  // den befintliga felhanteringen gäller. I auto-läget rensas eventuell
  // gammal awaiting_approval här (nästa lyckade export bekräftar).
  const awaitingApproval = discrepancies.length === 0 && bookingMode === 'approve'
  const moved = await transitionTransfer(pool, { id: transferId }, 'classified',
    {
      actor: 'worker',
      expectedState: 'validated',
      setSql: 'vat_snapshot = $3::jsonb, blocked_reason = $4',
      params: [JSON.stringify(snapshot), awaitingApproval ? 'awaiting_approval' : null],
    })
  if (!moved) return

  // Klassificeringsvarningar persisteras som gula avvikelser ovan och
  // blockerar exporten i processOrder tills panelen kvitterat dem (eller
  // varningen inte längre genereras). Snapshotet sparas alltid så panelen ser
  // den frysta bedömningen även när exporten väntar.
  if (discrepancies.length > 0) {
    if (!c!.ok) summary.blocked++
    return
  }

  // approve-läge: ingen exportOne. Transfern står kvar i classified med
  // blocked_reason='awaiting_approval' tills operatören bokför den manuellt.
  // Vid byte tillbaka till auto rensar nästa sync blocked_reason och exporterar.
  if (awaitingApproval) return

  // Export endast när helt rent (inga avvikelser alls) — gula kräver panelkvitto
  const exportCustomerFetch = await fetchCustomerForOrder(ps, storeKey, order.psOrderId, order.customerId)
  if (!exportCustomerFetch.customer) {
    await blockTransferOnCustomerFetchFailure(pool, transferId, exportCustomerFetch.discrepancy)
    summary.blocked++
    return
  }
  const exportCustomer = exportCustomerFetch.customer
  const preview = buildInvoicePreview(order, snapshot,
    buildNotes(order.reference, order.psOrderId, payments[0]?.transactionId ?? null, payments[0]?.paymentMethod ?? null, storeName))
  const row = (await pool.query('SELECT idempotency_key, idempotency_version, accounted_invoice_id FROM orderbridge.transfers WHERE id = $1::uuid', [transferId])).rows[0]
  const exportDeliveryAddress = await savedDeliveryAddress(pool, storeId, order.psOrderId)
  const sink = pgExportSink(pool, storeId)
  try {
    ctx.assertSyncActive?.()
    const r = await exportOne(acc, {
      storeKey, psOrderId: order.psOrderId, psReference: order.reference,
      accountedInvoiceId: (row?.accounted_invoice_id as string) ?? null,
      idempotencyKey: (row?.idempotency_key as string) ?? buildIdempotencyKey(storeKey, order.psOrderId, 1),
      idempotencyVersion: (row?.idempotency_version as number) ?? 1,
      manual: false,
    }, {
      customerId: order.customerId, customerName: exportCustomer.name, customerEmail: exportCustomer.email,
      // per-butiks kundtypsläge + STRICT vat_number på leveransadressen.
      // Påverkar aldrig moms/belopp; befintliga Accounted-kunder ändras inte.
      customerType: deriveCustomerType(customerTypeMode, exportDeliveryAddress),
      invoiceDate: dateKeyIn(tz, order.dateAdd), // kalenderdag i installationens zon
      dueDate: seDatePlusDays(dateKeyIn(tz, order.dateAdd), 14),
      transactionId: payments[0]?.transactionId ?? null,
      paymentMethod: payments[0]?.paymentMethod ?? null,
    deliveryAddress: exportDeliveryAddress,
    }, preview, sink, dryRun)
    if (r.outcome === 'dry_run') {
      await pool.query('UPDATE orderbridge.transfers SET dry_run_exported = true, updated_at = now() WHERE id = $1::uuid', [transferId])
    } else {
      summary.exported++
      await repo.markInvoiceCreated(transferId, r.invoiceId ?? '',
        r.outcome === 'already_created' ? 'classified' : 'accounted_created')
    }
  } catch (e) {
    if (isSyncAbortedError(e)) throw e
    if (e instanceof ManualTransferExportError) { summary.skipped++; return }
    summary.failed++
    await transitionTransfer(pool, { id: transferId }, 'failed',
      { actor: 'worker', setSql: 'blocked_reason = $3', params: [String(e).slice(0, 500)] })
  }
}

// ── DB-hjälpare ──────────────────────────────────────────────────────────────────
/** Transferens aktuella state+manual, eller null om ordern ar ny (inte sedd tidigare). */
async function transferState(pool: Pool, storeId: string, psOrderId: number): Promise<{ state: string; manual: boolean } | null> {
  const r = await pool.query(
    'SELECT state, manual FROM orderbridge.transfers WHERE store_id = $1::uuid AND ps_order_id = $2',
    [storeId, psOrderId])
  const row = r.rows[0]
  return row ? { state: String(row.state), manual: row.manual === true } : null
}

/** Omföringsfall: ordern redan importerad, transfer i validated/classified — exportera vidare. */
export async function continueTransfer(pool: Pool, repo: PostgresRepo, ctx: OrderCtx) {
  const { tz, storeId, storeKey, storeName, customerTypeMode, storeCurrency, order, ps, acc, summary, dryRun, bookingMode = 'auto' } = ctx
  ctx.assertSyncActive?.()
  let payments = ctx.payments
  const tid = (await pool.query('SELECT id, idempotency_key, idempotency_version, accounted_invoice_id, selected_payment_ids, manual, state FROM orderbridge.transfers WHERE store_id = $1::uuid AND ps_order_id = $2', [storeId, order.psOrderId])).rows[0]
  if (!tid) return
  // Manuell-flagga: aldrig validera/exportera en manuellt bokförd order.
  if (tid.manual === true) return
  const transferId = String(tid.id)
  const initialState: TransferState | undefined = isTransferState(tid.state) ? tid.state : undefined

  // PS 8.x dubbelregistrering (panelens "välj betalningsrader"): om användaren pekat
  // ut vilka payment-rader som utgör betalningen (selected_payment_ids satt vid unblock)
  // ska valet valideras (unika ID:n, alla finns) och därefter filtrera PS-hämtningen
  // — annars re-blockeras ordern av dubbletten som fortfarande finns kvar i PS
  // order_payments. Filtret är persisterat, inte transient: samma val gäller varje
  // sync tills transfers-raden rensas.
  const selectedIds = (tid.selected_payment_ids as string[] | null) ?? null

  const v = validateOrder(order, payments, storeCurrency, selectedIds)
  // workern räknar om avvikelser från PS varje sync. Panelens resolveDiscrepancy
  // sätter resolved_at — en kvitterad avvikelse (gul som röd) får inte blockera igen.
  // Matcha omräknade avvikelser mot DB-raderna på (type, severity, details) en-till-en:
  // en gammal kvittering täcker bara en IDENTISK omräknad avvikelse, aldrig en ny med
  // annat innehåll. Nya avvikelser (ingen DB-rad) läggs till så panelen kan visa dem.
  const existingRows = (await pool.query(
    'SELECT type, severity, details, resolved_at IS NOT NULL AS resolved FROM orderbridge.order_discrepancies WHERE transfer_id = $1::uuid',
    [transferId])).rows as Array<{ type: string; severity: string; details: unknown; resolved: boolean }>
  // använd fryst snapshot om den finns (omföring ska INTE ombedöma moms),
  // annars klassificera nu. Klassificeringsvarningarna i snapshotet räknas in
  // i avvikelsematchningen så de blockerar exporten tills de är kvitterade.
  const snapRow = (await pool.query('SELECT vat_snapshot FROM orderbridge.transfers WHERE id = $1::uuid', [transferId])).rows[0]
  let snapshot = (snapRow?.vat_snapshot as ReturnType<typeof classifyOrder>['snapshot'] | null) ?? null
  if (v.ok && !snapshot) {
    snapshot = classifyOrder(order, await deliveryCountry(ps, order)).snapshot
  }
  const computedDiscrepancies = [
    ...v.discrepancies,
    ...classificationWarningDiscrepancies(snapshot?.warnings ?? []),
  ]
  const rec = reconcileDiscrepancies(computedDiscrepancies, existingRows)
  for (const d of rec.toInsert) {
    await pool.query(
      'INSERT INTO orderbridge.order_discrepancies (transfer_id, type, severity, details) VALUES ($1::uuid, $2, $3, $4::jsonb)',
      [transferId, d.type, d.severity, JSON.stringify(d.details)])
  }
  const openRed = rec.open.find((d) => d.severity === 'red')
  if (openRed) {
    summary.blocked++
    await transitionTransfer(pool, { id: transferId }, 'blocked',
      { actor: 'worker', expectedState: initialState, setSql: 'blocked_reason = $3', params: [openRed.type] })
    return
  }
  if (selectedIds) {
    payments = payments.filter((p) => selectedIds.includes(p.psPaymentId))
  }
  // continueTransfer sparar snapshoten tillsammans med state — annars kan en
  // order som går den här vägen (t.ex. efter selectPayments-upplåsning)
  // exporteras korrekt men visa tom produktlista i panelen.
  // I approve-läget sätts awaiting_approval bara när inga öppna avvikelser
  // finns; annars lämnas blocked_reason NULL (befintlig varning/block-hantering).
  const awaitingApproval = rec.open.length === 0 && !!snapshot && bookingMode === 'approve'
  if (snapshot) {
    const moved = await transitionTransfer(pool, { id: transferId }, 'classified',
      {
        actor: 'worker',
        expectedState: initialState,
        setSql: 'vat_snapshot = $3::jsonb, blocked_reason = $4',
        params: [JSON.stringify(snapshot), awaitingApproval ? 'awaiting_approval' : null],
      })
    if (!moved) return
    summary.classified++
  }

  if (rec.open.length > 0) return // gula/olösta (ej kvitterade), inkl. klassificeringsvarningar → panelen
  if (!snapshot) return
  if (awaitingApproval) return // approve: ingen exportOne förrän manuell bokning

  const customerFetch = await fetchCustomerForOrder(ps, storeKey, order.psOrderId, order.customerId)
  if (!customerFetch.customer) {
    await blockTransferOnCustomerFetchFailure(pool, transferId, customerFetch.discrepancy)
    summary.blocked++
    return
  }
  const customer = customerFetch.customer
  const preview = buildInvoicePreview(order, snapshot,
    buildNotes(order.reference, order.psOrderId, payments[0]?.transactionId ?? null, payments[0]?.paymentMethod ?? null, storeName))
  const deliveryAddress = await savedDeliveryAddress(pool, storeId, order.psOrderId)
  const sink = pgExportSink(pool, storeId)
  try {
    ctx.assertSyncActive?.()
    const r = await exportOne(acc, {
      storeKey, psOrderId: order.psOrderId, psReference: order.reference,
      accountedInvoiceId: (tid.accounted_invoice_id as string) ?? null,
      idempotencyKey: (tid.idempotency_key as string) ?? buildIdempotencyKey(storeKey, order.psOrderId, 1),
      idempotencyVersion: (tid.idempotency_version as number) ?? 1,
      manual: tid.manual === true,
    }, {
      customerId: order.customerId, customerName: customer.name, customerEmail: customer.email,
      // per-butiks kundtypsläge + STRICT vat_number på leveransadressen.
      // Påverkar aldrig moms/belopp; befintliga Accounted-kunder ändras inte.
      customerType: deriveCustomerType(customerTypeMode, deliveryAddress),
      invoiceDate: dateKeyIn(tz, order.dateAdd), // kalenderdag i installationens zon
      dueDate: seDatePlusDays(dateKeyIn(tz, order.dateAdd), 14),
      transactionId: payments[0]?.transactionId ?? null,
      paymentMethod: payments[0]?.paymentMethod ?? null,
    deliveryAddress,
    }, preview, sink, dryRun)
    if (r.outcome === 'dry_run') {
      await pool.query('UPDATE orderbridge.transfers SET dry_run_exported = true, updated_at = now() WHERE id = $1::uuid', [transferId])
    } else {
      summary.exported++
      await repo.markInvoiceCreated(transferId, r.invoiceId ?? '',
        r.outcome === 'already_created' ? 'classified' : 'accounted_created')
    }
  } catch (e) {
    if (isSyncAbortedError(e)) throw e
    if (e instanceof ManualTransferExportError) { summary.skipped++; return }
    summary.failed++
    await transitionTransfer(pool, { id: transferId }, 'failed',
      { actor: 'worker', setSql: 'blocked_reason = $3', params: [String(e).slice(0, 500)] })
  }
}

export interface BookTransferOptions {
  dryRun?: boolean
  testMode?: boolean
}

export interface BookTransferNowResult {
  ok: boolean
  reason?: string
  state?: string
  accountedInvoiceId?: string | null
  journalEntryId?: string | null
  notFound?: boolean
}

/**
 * Manuell bokning av EN transfer (panelens "Bokför"-knapp).
 *
 * Kör samma exportkedja som workern men för exakt denna rad:
 *   exportOne (idempotent nyckel/version) → markSent (om draft) →
 *   buildStripePaidLines → markPaid → synced + blocked_reason=NULL.
 *
 * Grindar (fail-closed):
 *  - endast state=classified + blocked_reason='awaiting_approval' (eller
 *    accounted_created + awaiting_approval för återupptagning efter delvis
 *    lyckad mark-paid; då hoppas exportOne över).
 *  - öppna avvikelser/varningar (röd/gul, inkl. klassificeringsvarningar) blockerar.
 *  - store.test_mode eller dry_run_mode blockerar före Accounted-anrop.
 *  - buildStripePaidLines vägrar inkonsistent fakturaunderlag.
 *  - Efter lyckad bokning är state=synced → ett andra anrop nekas utan nya
 *    Accounted-anrop; idempotensnycklarna skyddar även samtidiga dubbelklick.
 */
export async function bookTransferNow(
  pool: Pool,
  acc: AccountedClient,
  transferId: string,
  opts: BookTransferOptions = {},
): Promise<BookTransferNowResult> {
  if (opts.dryRun === true || opts.testMode === true) {
    return { ok: false, reason: 'dry-run/test_mode: transfer booking blocked (K3)' }
  }

  const trRes = await pool.query(
    `SELECT t.id, t.store_id, t.ps_order_id, t.state, t.blocked_reason, t.manual,
            t.idempotency_key, t.idempotency_version, t.accounted_invoice_id,
            t.dry_run_exported, t.vat_snapshot, t.selected_payment_ids,
            t.journal_entry_id, t.document_id,
            s.key AS store_key, s.name AS store_name, s.currency AS store_currency, s.test_mode,
            s.customer_type_mode,
            o.reference AS ps_reference, o.date_add, o.date_paid,
            o.customer_id, o.customer_name, o.customer_email, o.delivery_address,
            (SELECT value FROM orderbridge.settings WHERE key = 'timezone') AS tz_setting,
            (SELECT value FROM orderbridge.settings WHERE key = 'dry_run_mode') AS dry_run_setting
       FROM orderbridge.transfers t
       JOIN orderbridge.stores s ON s.id = t.store_id
       JOIN orderbridge.ps_orders o ON o.store_id = t.store_id AND o.id = t.ps_order_id
      WHERE t.id = $1::uuid`,
    [transferId],
  )
  const tr = trRes.rows[0] as Record<string, unknown> | undefined
  if (!tr) return { ok: false, reason: 'transfer not found', notFound: true }
  if (tr.manual === true || String(tr.state) === 'manual') {
    return { ok: false, reason: 'manual booking — export refused' }
  }
  const state = String(tr.state)
  if (state === 'synced') return { ok: false, reason: 'already booked' }
  const blockedReason = (tr.blocked_reason as string | null) ?? null
  const awaitingApproval = blockedReason === 'awaiting_approval'
  const canExport = state === 'classified' && awaitingApproval
  const canFinish = state === 'accounted_created' && awaitingApproval
    && tr.dry_run_exported !== true && !!tr.accounted_invoice_id
  if (!canExport && !canFinish) {
    return { ok: false, reason: `transfer is not awaiting approval (state=${state}${blockedReason ? `, blocked_reason=${blockedReason}` : ''})` }
  }
  if (tr.test_mode === true) {
    return { ok: false, reason: 'store test_mode: transfer booking blocked (K3)' }
  }
  if ((tr.dry_run_setting as { enabled?: boolean } | null | undefined)?.enabled === true) {
    return { ok: false, reason: 'dry-run mode: transfer booking blocked (K3)' }
  }
  const snapshot = (tr.vat_snapshot as VatSnapshot | null) ?? null
  if (!snapshot) return { ok: false, reason: 'no VAT snapshot — cannot book' }

  // Öppna avvikelser (röda/gula) och klassificeringsvarningar blockerar.
  // En kvitterad (resolved) avvikelse är inte öppen — samma princip som
  // reconcileDiscrepancies i continueTransfer.
  const discRes = await pool.query(
    `SELECT type, severity, details, resolved_at IS NOT NULL AS resolved
       FROM orderbridge.order_discrepancies
      WHERE transfer_id = $1::uuid`,
    [transferId],
  )
  const discrepancies = discRes.rows as Array<{ type: string; severity: string; details: unknown; resolved: boolean }>
  const open = discrepancies.filter((d) => d.resolved !== true)
  if (open.length > 0) {
    return { ok: false, reason: `${open.length} open discrepancies/warnings — resolve them first` }
  }
  for (const warning of snapshot.warnings ?? []) {
    const resolved = discrepancies.some((d) =>
      d.type === 'classification_warning' && d.resolved === true
      && (d.details as { warning?: string } | null | undefined)?.warning === warning)
    if (!resolved) return { ok: false, reason: `open classification warning: ${warning}` }
  }

  const storeId = String(tr.store_id)
  const storeKey = String(tr.store_key)
  const storeName = (tr.store_name as string | null) || storeKey
  const psOrderId = Number(tr.ps_order_id)
  const tzRaw = (tr.tz_setting as { tz?: string } | null | undefined)?.tz
  const tz = tzRaw && isValidTimeZone(tzRaw) ? tzRaw : SE_TZ

  try {
    const payRes = await pool.query(
      `SELECT id, payment_method, transaction_id, amount_ore, payment_date
         FROM orderbridge.ps_order_payments
        WHERE store_id = $1::uuid AND order_id = $2
        ORDER BY payment_date NULLS LAST, id`,
      [storeId, psOrderId],
    )
    let payments = payRes.rows as Array<Record<string, unknown>>
    const selected = (tr.selected_payment_ids as string[] | null) ?? null
    if (selected && selected.length > 0) {
      payments = payments.filter((p) => selected.includes(String(p.id)))
    }
    const firstPayment = payments[0]
    const transactionId = (firstPayment?.transaction_id as string | null) ?? null
    const paymentMethod = (firstPayment?.payment_method as string | null) ?? null

    const dateAddRaw = tr.date_add
    const dateAdd = dateAddRaw instanceof Date ? dateAddRaw : new Date(String(dateAddRaw))
    const invoiceDate = dateKeyIn(tz, dateAdd)
    const dueDate = seDatePlusDays(invoiceDate, 14)
    const psReference = (tr.ps_reference as string | null) ?? null
    const deliveryAddress = (tr.delivery_address as {
      address1: string; address2: string | null; postcode: string | null; city: string | null;
      country: string | null; phone: string | null; company: string | null; vat_number: string | null
    } | null) ?? null
    const orderLike = { psOrderId, currency: String(tr.store_currency ?? 'SEK') } as NormalizedOrder
    const preview = buildInvoicePreview(orderLike, snapshot, buildNotes(
      psReference, psOrderId, transactionId, paymentMethod, storeName))

    let invoiceId = canFinish ? (tr.accounted_invoice_id as string) : null
    if (canExport) {
      const r = await exportOne(acc, {
        storeKey,
        storeName,
        psOrderId,
        psReference,
        accountedInvoiceId: (tr.accounted_invoice_id as string | null) ?? null,
        idempotencyKey: String(tr.idempotency_key),
        idempotencyVersion: Number(tr.idempotency_version ?? 1),
        manual: false,
      }, {
        customerId: Number(tr.customer_id),
        customerName: String(tr.customer_name ?? ''),
        customerEmail: (tr.customer_email as string | null) ?? null,
        // per-butiks kundtypsläge + STRICT vat_number på leveransadressen.
        // Påverkar aldrig moms/belopp; befintliga Accounted-kunder ändras inte.
        customerType: deriveCustomerType(tr.customer_type_mode, deliveryAddress),
        invoiceDate,
        dueDate,
        transactionId,
        paymentMethod,
        deliveryAddress,
      }, preview, pgExportSink(pool, storeId), false)
      if (r.outcome === 'dry_run') return { ok: false, reason: 'dry-run: no invoice booked' }
      invoiceId = r.invoiceId
    }
    if (!invoiceId) return { ok: false, reason: 'export returned no invoice id' }

    const inv = await acc.getInvoice(invoiceId)
    if (!inv) return { ok: false, reason: 'invoice not found in Accounted' }
    if (inv.status === 'paid' || inv.status === 'partially_paid') {
      const journalEntryId = (tr.journal_entry_id as string | null) ?? null
      // Vänta accounted_created före övergången; efterföljande journal-id
      // backfillas för underlag när dokumentet saknas.
      const moved = await transitionTransfer(pool, { id: transferId }, 'synced',
        { actor: 'panel', expectedState: 'accounted_created', setSql: 'attempt_count = 0, blocked_reason = NULL' })
      if (!moved) return { ok: false, reason: 'transfer state changed during booking — retry' }
      if (journalEntryId && tr.document_id == null) {
        try {
          await attachUnderlag(acc, pool, storeId, psOrderId, inv, journalEntryId, tz, false)
        } catch (e) {
          console.error(`underlag ${psOrderId}:`, e instanceof Error ? e.message : e)
        }
      }
      return { ok: true, state: 'synced', accountedInvoiceId: invoiceId, journalEntryId }
    }
    if (inv.status === 'draft') {
      await acc.markSent(inv.id, `${String(tr.idempotency_key)}:marksent`, false)
    }

    // Samma princip som autoMarkPaid: ett färskt snapshot per verifikat.
    const accounts = await loadAccountMapping(pool)
    const label = `${buildOrderLabel(storeName, psOrderId)}${inv.invoice_number ? ` faktura ${inv.invoice_number}` : ''}`
    const lines = buildStripePaidLines(inv, label, accounts) // fail-closed
    const dp = tr.date_paid as string | Date | null | undefined
    const payDate = dp == null
      ? todayIn(tz)
      : dateKeyIn(tz, dp instanceof Date ? dp : new Date(String(dp)))
    const payResp = await acc.markPaid(
      inv.id,
      { payment_date: payDate, lines },
      `${String(tr.idempotency_key)}:markpaid`,
      false,
    ) as { journal_entry_id?: string | null }
    const journalEntryId = payResp.journal_entry_id ?? null

    // journal-id sparas (underlag-backfill) + accounted_created väntas (race-vakt).
    const moved = await transitionTransfer(pool, { id: transferId }, 'synced',
      {
        actor: 'panel',
        expectedState: 'accounted_created',
        setSql: 'attempt_count = 0, blocked_reason = NULL, journal_entry_id = $3, document_id = NULL',
        params: [journalEntryId],
      })
    if (!moved) return { ok: false, reason: 'transfer state changed during booking — retry' }
    await pool.query(
      `INSERT INTO orderbridge.event_log (transfer_id, actor, action, details)
       SELECT id, 'panel', 'stripe_paid_booked', $2::jsonb
         FROM orderbridge.transfers WHERE id = $1::uuid`,
      [transferId, JSON.stringify({ invoiceId: inv.id, journalAccount: accounts.ar_stripe, paymentDate: payDate })])
    console.log(`mark-paid (manuell) ${storeKey}: PS-order ${psOrderId} bokförd betald (Dr ${accounts.ar_stripe}, ${payDate})`)

    try {
      if (journalEntryId) await attachUnderlag(acc, pool, storeId, psOrderId, inv, journalEntryId, tz, false)
    } catch (e) {
      console.error(`underlag ${psOrderId}:`, e instanceof Error ? e.message : e)
    }
    return { ok: true, state: 'synced', accountedInvoiceId: invoiceId, journalEntryId }
  } catch (e) {
    return { ok: false, reason: String(e instanceof Error ? e.message : e).slice(0, 500) }
  }
}

/**
 * Skapa eller uppdatera orderns transfer-rad: state direkt efter validering
 * (validated/blocked), idempotensnyckel och avvikelserna som rader.
 * ON CONFLICT DO UPDATE låter omföringar återanvända samma rad.
 */
async function ensureTransfer(pool: Pool, storeId: string, storeKey: string, order: NormalizedOrder,
  discrepancies: Array<{ type: string; severity: 'red' | 'yellow'; details: Record<string, unknown> }>,
  ctx: OrderCtx): Promise<{ id: string; state: string; inserted: boolean; manual: boolean }> {
  const state = discrepancies.some((d) => d.severity === 'red') ? 'blocked' : 'validated'
  // RETURNING ger det state som raden FAKTISKT har (vid konflikt är det den
  // befintliga radens state, inte den nyberäknade variabeln). xmax = 0 ⇒ ny rad.
  const r = await pool.query(
    `INSERT INTO orderbridge.transfers (store_id, ps_order_id, state, blocked_reason, idempotency_key, idempotency_version)
     VALUES ($1::uuid, $2, $3, $4, $5, 1)
     ON CONFLICT (store_id, ps_order_id) DO UPDATE SET updated_at = now()
     RETURNING id, state, (xmax = 0) AS inserted, manual`,
    [storeId, order.psOrderId, state,
      discrepancies.find((d) => d.severity === 'red')?.type ?? null,
      buildIdempotencyKey(storeKey, order.psOrderId, 1)])
  const id = String(r.rows[0].id)
  for (const d of discrepancies) {
    await pool.query(
      'INSERT INTO orderbridge.order_discrepancies (transfer_id, type, severity, details) VALUES ($1::uuid, $2, $3, $4::jsonb)',
      [id, d.type, d.severity, JSON.stringify(d.details)])
  }
  return { id, state: String(r.rows[0].state), inserted: r.rows[0].inserted === true, manual: r.rows[0].manual === true }
}

/**
 * ExportSink mot Postgres: kundmappningar (med per-sync-cache),
 * utkast-id, attempts-logg. Implementerar granssnittet i export.ts sa att
 * exportsteget forblir databasokoppelat (MemoryRepo i tester).
 */
function pgExportSink(pool: Pool, storeId: string): ExportSink {
  const cache = new Map<string, string>()
  return {
    async getCustomerMapping(_storeKey, psCustomerId) {
      const m = cache.get(String(psCustomerId))
      if (m) return m
      const r = await pool.query(
        'SELECT accounted_customer_id FROM orderbridge.customer_mappings WHERE store_id = $1::uuid AND ps_customer_id = $2',
        [storeId, psCustomerId])
      const v = (r.rows[0]?.accounted_customer_id as string) ?? null
      if (v) cache.set(String(psCustomerId), v)
      return v
    },
    async saveCustomerMapping(_storeKey, psCustomerId, accountedCustomerId, matchedBy) {
      cache.set(String(psCustomerId), accountedCustomerId)
      await pool.query(
        `INSERT INTO orderbridge.customer_mappings (store_id, ps_customer_id, accounted_customer_id, matched_by)
         VALUES ($1::uuid, $2, $3, $4) ON CONFLICT (store_id, ps_customer_id) DO NOTHING`,
        [storeId, psCustomerId, accountedCustomerId, matchedBy])
    },
    async saveInvoiceCreated(_storeKey, psOrderId, invoiceId) {
      // classified → accounted_created med state_transition i samma sats.
      // Tvåparams-nyckeln {storeId, psOrderId} binder state på $3, så första
      // fria index för setSql-parametrar är $4. Guarden i transitionTransfer
      // nekar setSql-referenser som pekar på state-indexet.
      await transitionTransfer(pool, { storeId, psOrderId }, 'accounted_created',
        { actor: 'worker', expectedState: 'classified', setSql: 'accounted_invoice_id = $4', params: [invoiceId] })
    },
    async logAttempt(_storeKey, psOrderId, step, ok, httpStatus, error) {
      const r = await pool.query('SELECT id FROM orderbridge.transfers WHERE store_id = $1::uuid AND ps_order_id = $2', [storeId, psOrderId])
      const tid = r.rows[0]?.id
      if (!tid) return
      const n = (await pool.query('SELECT COALESCE(MAX(attempt_no),0)+1 AS n FROM orderbridge.transfer_attempts WHERE transfer_id = $1::uuid', [tid])).rows[0].n
      await pool.query(
        `INSERT INTO orderbridge.transfer_attempts (transfer_id, step, attempt_no, http_status, ok, error)
         VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb)`,
        [tid, step, n, httpStatus, ok, JSON.stringify(error === null ? null : String(error).slice(0, 1000))])
    },
  }
}

/** Leveransland via orderns id_address_delivery (behovs for export/EU-moms). */
async function deliveryCountry(ps: Ps16Client, order: NormalizedOrder): Promise<string | null> {
  const raw = order.raw as Record<string, unknown>
  const addrId = Number(raw.id_address_delivery ?? 0)
  if (!addrId) return null
  return ps.fetchDeliveryCountry(addrId)
}

function invokedDirectly(): boolean {
  if (!process.argv[1]) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (invokedDirectly() && process.env.VITEST === undefined) {
  main().catch((e) => { console.error(e); process.exit(1) })
}
