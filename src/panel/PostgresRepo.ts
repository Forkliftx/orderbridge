/**
 * PostgresRepo — panelens datakontrakt mot schema `orderbridge` i PostgreSQL.
 * Affärslogiken är identisk med MemoryRepo (samma regler, testerna verifierar kontraktet).
 * SQL-konverteringar: pengar/bps är redan int; snapshot JSONB; events append-only.
 */
import { Pool } from 'pg'
import type {
  PanelRepo, TransferView, CreditNoteView, DashboardData, EventActor, PayoutView,
  StoreSettingsView, BookingMode, UiLanguage, StoreDeleteCounts, StoreDeleteResult, StoreDeleteStats,
  AccountedSettingsView, AccountedSettingsPatch, AccountedConnectionConfig, SyncStoreErrorView } from './repo.js'
import type { VatSnapshot } from '../domain/classify.js'
import { normalizeCustomerTypeMode } from '../domain/customerType.js'
import {
  parseAccountMappingPatch,
  type AccountMapping,
  type AccountMappingPatch,
} from '../domain/accountMapping.js'
import { loadAccountMapping, saveAccountMappingPatch } from '../accounting/accountMappingStore.js'
// .env-skrivning/läsning för nyckelinput i panelen (se envFile.ts)
import { upsertEnvKey, envHasValue, getEnvValue, envSnapshot, upsertAccountedEnv } from './envFile.js'
import {
  hasConfiguredEnvKeys,
  toAccountedConnectionConfig,
  toAccountedSettingsView,
  validateAccountedSettingsPatch,
} from './accountedSettings.js'
import { isAllowedStoreKeyEnvName } from '../lib/securityValidation.js'
import { todayIn, isValidTimeZone, SE_TZ } from '../lib/seTime.js' // konfigurerbar tidszon
import {
  UUID_RE,
  mergeStoreWindows,
  validateCreateStoreInput,
  validateEnvKeyWrite,
  validateStoreId,
  validateStoreSettingsPatch,
  validateStoreWindowOrder,
} from './repoValidation.js'
// Alla state-övergångar + state_transition-event sker i samma sats
import { transitionTransfer, type Queryable } from '../lib/transferState.js'
import { duplicatePaymentId, validatePaymentSelection } from '../domain/validation.js'
import { parseCreditNoteInput, type CreditNoteInput } from './creditNoteValidation.js'

interface Row { [k: string]: unknown }
const str = (v: unknown): string => v as string
// node-pg returnerar bigint (int8) som STRING — en ren TS-cast ljuger
// därför konverterar num() på riktigt. Annars blir psOrderId m.m. '9101' (string)
// i TransferView trots typen number — det syns bara mot riktig Postgres.
const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v))
// nullableNum: som nullable men med num()-konvertering (bigint-kolumner som kan vara NULL)
const nullableNum = (v: unknown): number | null => (v === null ? null : num(v))
const nullable = <T>(v: unknown): T | null => (v === null ? null : (v as T))
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString())
// clearManual får bara återställa en känd, icke-manuell källstate.
const RESTORABLE_MANUAL_STATES = new Set<string>([
  'imported', 'validated', 'classified', 'accounted_created', 'synced', 'blocked', 'failed',
])
const STORE_DELETE_COUNTS_SQL = `
  SELECT
    (SELECT COUNT(*)::int FROM orderbridge.transfers WHERE store_id = $1::uuid) AS transfers,
    (SELECT COUNT(*)::int FROM orderbridge.transfers WHERE store_id = $1::uuid AND state = 'synced') AS transfers_synced,
    (SELECT COUNT(*)::int FROM orderbridge.ps_orders WHERE store_id = $1::uuid) AS ps_orders,
    (SELECT COUNT(*)::int FROM orderbridge.stripe_payouts WHERE store_id = $1::uuid) AS stripe_payouts`

function toStoreDeleteCounts(r: Row): StoreDeleteCounts {
  return {
    transfers: num(r.transfers),
    transfersSynced: num(r.transfers_synced),
    psOrders: num(r.ps_orders),
    stripePayouts: num(r.stripe_payouts),
  }
}

function toPaidStateIds(v: unknown): number[] {
  if (Array.isArray(v)) {
    return v.map((x) => Number(x)).filter((x) => Number.isInteger(x))
  }
  if (typeof v === 'string') {
    const parts = v.replace(/[{}]/g, '').split(',').map((x) => x.trim()).filter((x) => x !== '')
    return parts.map((x) => Number(x)).filter((x) => Number.isInteger(x))
  }
  return []
}

function syncRunSkipped(error: unknown): boolean {
  let parsed: unknown = error
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed) } catch { return String(parsed).includes('skipped: sync pågår') }
  }
  return typeof parsed === 'object' && parsed !== null && 'skipped' in parsed
}

export class PostgresRepo implements PanelRepo {
  constructor(private pool: Pool) {}

  private async q<T extends Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.pool.query(sql, params)
    return res.rows as T[]
  }

  // ── läs ─────────────────────────────────────────────────────────────
  async getPanelPasswordHash(): Promise<unknown> {
    const rows = await this.q<{ value: unknown }>("SELECT value FROM orderbridge.settings WHERE key = 'panel_password_hash'")
    return rows[0]?.value ?? null
  }

  async setPanelPasswordHash(hash: unknown): Promise<void> {
    await this.q(
      `INSERT INTO orderbridge.settings (key, value) VALUES ('panel_password_hash', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(hash)])
  }

  /** Stripe-payouts för panelen (senaste först). state filteras som transfers. */
  async listPayouts(filter: { state?: string } = {}): Promise<PayoutView[]> {
    const params: unknown[] = []
    let where = 'TRUE'
    if (filter.state) { params.push(filter.state); where = `state = $${params.length}` }
    const rows = await this.q(
      `SELECT p.id, p.stripe_txn_id, p.payout_date::text AS payout_date, p.amount_net, p.amount_fees, p.amount_gross,
              p.state, p.blocked_reason, p.journal_entry_id, p.bank_transaction_id, p.document_id,
              s.key AS store_key, s.name AS store_name
       FROM orderbridge.stripe_payouts p
       JOIN orderbridge.stores s ON s.id = p.store_id
       WHERE ${where}
       ORDER BY p.payout_date DESC
       LIMIT 200`, params)
    return rows.map((r) => ({
      id: r.id as string,
      stripe_txn_id: r.stripe_txn_id as string,
      payout_date: r.payout_date as string,
      amount_net: Number(r.amount_net), amount_fees: Number(r.amount_fees), amount_gross: Number(r.amount_gross),
      state: r.state as string, blocked_reason: (r.blocked_reason as string | null) ?? null,
      journal_entry_id: (r.journal_entry_id as string | null) ?? null,
      bank_transaction_id: (r.bank_transaction_id as string | null) ?? null,
      document_id: (r.document_id as string | null) ?? null,
      store_key: (r.store_key as string | null) ?? null,
      store_name: (r.store_name as string | null) ?? null,
    }))
  }

  async dashboard(): Promise<DashboardData> {
    const countsRows = await this.q<{ state: string; n: string }>(
      'SELECT state, count(*)::text AS n FROM orderbridge.transfers GROUP BY state')
    const countsByState: Record<string, number> = {}
    for (const r of countsRows) countsByState[r.state] = Number(r.n)
    const disc = await this.q<{ n: string }>(
      'SELECT count(*)::text AS n FROM orderbridge.order_discrepancies WHERE resolved_at IS NULL')
    const sync = await this.q<{
      id: unknown; trigger: unknown; started_at: unknown; finished_at: unknown
      imported_n: unknown; exported_n: unknown; failed_n: unknown; error: unknown
    }>(
      `SELECT id, trigger, started_at, finished_at, imported_n, exported_n, failed_n, error
         FROM orderbridge.sync_runs
        WHERE store_id IS NULL
        ORDER BY COALESCE(finished_at, started_at) DESC, started_at DESC
        LIMIT 1`)
    let storeErrors: SyncStoreErrorView[] = []
    const latest = sync[0]
    if (latest && num(latest.failed_n) > 0) {
      type StoreErrorRow = { store_id: unknown; store_key: unknown; error: unknown; finished_at: unknown }
      const runId = latest.trigger === 'manual' && latest.id != null ? String(latest.id) : null
      let rows: StoreErrorRow[] = []
      if (runId) {
        rows = await this.q<StoreErrorRow>(
          `SELECT r.store_id, s.key AS store_key, r.error, r.finished_at
             FROM orderbridge.sync_runs r
             LEFT JOIN orderbridge.stores s ON s.id = r.store_id
            WHERE r.store_id IS NOT NULL
              AND r.finished_at IS NOT NULL
              AND r.error->>'run_id' = $1
            ORDER BY r.finished_at DESC
            LIMIT 50`,
          [runId])
      }
      if (rows.length === 0) {
        rows = await this.q<StoreErrorRow>(
          `SELECT r.store_id, s.key AS store_key, r.error, r.finished_at
             FROM orderbridge.sync_runs r
             LEFT JOIN orderbridge.stores s ON s.id = r.store_id
            WHERE r.store_id IS NOT NULL
              AND r.finished_at IS NOT NULL
              AND r.finished_at >= $1::timestamptz - INTERVAL '15 minutes'
              AND r.finished_at <= COALESCE($2::timestamptz, now()) + INTERVAL '5 seconds'
            ORDER BY r.finished_at DESC
            LIMIT 50`,
          [latest.started_at, latest.finished_at ?? null])
      }
      storeErrors = rows.map((r) => ({
        storeId: nullable(r.store_id) as string | null,
        storeKey: nullable(r.store_key) as string | null,
        error: r.error,
        at: r.finished_at == null ? null : iso(r.finished_at),
      }))
    }
    const dry = await this.q<{ value: unknown }>(
      "SELECT value FROM orderbridge.settings WHERE key = 'dry_run_mode'")
    // TOCTOU-val (fynd 5): panelen behåller 202 som "försök registrerat".
    // Två samtidiga anrop kan därför båda hinna skapa en rad; barnets globala
    // advisory-lås skyddar data och den som förlorar finaliserar sin rad som
    // skipped. Busy-statusen måste därför se ALLA oavslutade globala rader,
    // inte bara den senaste raden — annars kan en snabb skipped-rad släcka
    // "Sync pågår" medan den vinnande körningen fortfarande arbetar.
    const activeRows = await this.q<{ running: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM orderbridge.sync_runs
          WHERE store_id IS NULL AND finished_at IS NULL
       ) AS running`)
    const skipped = syncRunSkipped(latest?.error)
    return {
      countsByState,
      openDiscrepancies: Number(disc[0]?.n ?? 0),
      lastSync: latest ? {
        at: iso(latest.started_at), imported: num(latest.imported_n),
        exported: num(latest.exported_n), failed: num(latest.failed_n),
        id: str(latest.id),
        finishedAt: latest.finished_at == null ? null : iso(latest.finished_at),
        trigger: str(latest.trigger),
        skipped,
        error: latest.error ?? null,
        storeErrors,
      } : null,
      running: activeRows[0]?.running === true || (latest ? latest.finished_at == null : false),
      dryRunMode: (dry[0]?.value as { enabled?: boolean } | undefined)?.enabled === true,
    }
  }

  private rowToTransfer(t: Row, discrepancies: Row[], payments: Row[], events: Row[], attempts: Row[]): TransferView {
    return {
      id: str(t.id), storeKey: str(t.store_key), psOrderId: num(t.ps_order_id),
      // butiksnamn från JOIN (visas i panelens listor/detaljer)
      storeName: (nullable(t.store_name) as string | null) || null,
      psReference: nullable(t.reference) as string | null,
      state: str(t.state) as TransferView['state'],
      manual: t.manual === true,
      manualNote: (nullable(t.manual_note) as string | null) || null,
      blockedReason: nullable(t.blocked_reason) as string | null,
      idempotencyKey: str(t.idempotency_key),
      idempotencyVersion: num(t.idempotency_version),
      accountedInvoiceId: nullable(t.accounted_invoice_id) as string | null,
      dryRunExported: t.dry_run_exported === true,
      attemptCount: num(t.attempt_count),
      totalPaidInclOre: nullableNum(t.total_paid_incl_ore),
      customerName: (nullable(t.customer_name) as string | null) || null,
      customerEmail: (nullable(t.customer_email) as string | null) || null,
      deliveryAddress: (nullable(t.delivery_address) as TransferView['deliveryAddress']) || null,
      snapshot: nullable(t.vat_snapshot) as VatSnapshot | null,
      discrepancies: discrepancies.map((d) => ({
        id: str(d.id), type: str(d.type), severity: str(d.severity) as 'red' | 'yellow',
        details: (d.details ?? {}) as Record<string, unknown>,
        resolvedAt: nullable(d.resolved_at) ? iso(d.resolved_at) : null,
      })),
      payments: payments.map((p) => ({
        id: str(p.id), method: str(p.payment_method), transactionId: nullable(p.transaction_id) as string | null,
        amountOre: num(p.amount_ore), date: iso(p.payment_date),
      })),
      events: events.map((e) => ({
        actor: str(e.actor), action: str(e.action),
        details: (e.details ?? {}) as Record<string, unknown>, at: iso(e.created_at),
      })),
      attempts: attempts.map((a) => ({
        step: str(a.step), ok: a.ok === true,
        httpStatus: nullableNum(a.http_status),
        error: nullable(a.error) ? JSON.stringify(a.error) : null, at: iso(a.started_at),
      })),
    }
  }

  private async hydrate(rows: Row[]): Promise<TransferView[]> {
    if (rows.length === 0) return []
    const ids = rows.map((r) => str(r.id))
    const [disc, pays, evs, atts] = await Promise.all([
      this.q('SELECT id, transfer_id, type, severity, details, resolved_at FROM orderbridge.order_discrepancies WHERE transfer_id = ANY($1) ORDER BY created_at, id', [ids]),
      this.q('SELECT id, store_id, order_id, payment_method, transaction_id, amount_ore, payment_date FROM orderbridge.ps_order_payments WHERE (store_id, order_id) IN (SELECT store_id, ps_order_id FROM orderbridge.transfers WHERE id = ANY($1))', [ids]),
      this.q('SELECT transfer_id, actor, action, details, created_at FROM orderbridge.event_log WHERE transfer_id = ANY($1) ORDER BY created_at', [ids]),
      this.q('SELECT transfer_id, step, ok, http_status, error, started_at FROM orderbridge.transfer_attempts WHERE transfer_id = ANY($1) ORDER BY started_at', [ids]),
    ])
    const payMap = new Map<string, Row[]>()
    for (const p of pays) {
      // koppla betalningar via (store_key, ps_order_id) saknas — vi matchar via transfers rad direkt
      payMap.set(`${str(p.store_id)}:${str(p.order_id)}`, [...(payMap.get(`${str(p.store_id)}:${str(p.order_id)}`) ?? []), p])
    }
    return rows.map((t) => {
      const key = `${str(t.store_id)}:${str(t.ps_order_id)}`
      const tId = str(t.id)
      return this.rowToTransfer(t,
        disc.filter((d) => str(d.transfer_id) === tId),
        payMap.get(key) ?? [],
        evs.filter((e) => str(e.transfer_id) === tId),
        atts.filter((a) => str(a.transfer_id) === tId))
    })
  }

  async listTransfers(filter: { state?: string; q?: string }): Promise<TransferView[]> {
    const rows = await this.q(
      `SELECT t.*, o.total_paid_ore AS total_paid_incl_ore, o.customer_name, o.customer_email, o.delivery_address, s.key AS store_key, s.name AS store_name
       FROM orderbridge.transfers t
       JOIN orderbridge.stores s ON s.id = t.store_id
       JOIN orderbridge.ps_orders o ON (o.store_id, o.id) = (t.store_id, t.ps_order_id)
       WHERE ($1::text IS NULL OR t.state = $1)
         AND ($2::text IS NULL OR CAST(t.ps_order_id AS TEXT) LIKE '%' || $2 || '%'
             OR o.reference ILIKE '%' || $2 || '%'
             OR EXISTS (SELECT 1 FROM orderbridge.ps_order_payments p
                        WHERE p.store_id = t.store_id AND p.order_id = t.ps_order_id
                          AND p.transaction_id ILIKE '%' || $2 || '%'))
       ORDER BY t.ps_order_id DESC LIMIT 200`,
      [filter.state ?? null, filter.q ?? null])
    return this.hydrate(rows)
  }

  async getTransfer(id: string): Promise<TransferView | null> {
    const rows = await this.q(
      `SELECT t.*, o.total_paid_ore AS total_paid_incl_ore, o.customer_name, o.customer_email, o.delivery_address, s.key AS store_key, s.name AS store_name
       FROM orderbridge.transfers t
       JOIN orderbridge.stores s ON s.id = t.store_id
       JOIN orderbridge.ps_orders o ON (o.store_id, o.id) = (t.store_id, t.ps_order_id)
       WHERE t.id = $1::uuid`, [id])
    const hydrated = await this.hydrate(rows)
    return hydrated[0] ?? null
  }

  // ── åtgärder (transaktions-villkorade) ────────────────────────────────
  async retry(id: string, actor: EventActor): Promise<{ ok: boolean; newState?: string }> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      // failed → prior state läses från transfers.failed_from_state (satt av
      // samma UPDATE som gjorde raden failed), ALDRIG ur event_log. Kolumnen kan
      // saknas på äldre rader — då faller vi tillbaka på 'imported'.
      const cur = await client.query(
        "SELECT state, failed_from_state, manual FROM orderbridge.transfers WHERE id = $1::uuid FOR UPDATE", [id])
      if (cur.rowCount === 0) { await client.query('ROLLBACK'); return { ok: false } }
      if (cur.rows[0].manual === true) { await client.query('ROLLBACK'); return { ok: false } }
      if (cur.rows[0].state !== 'failed') { await client.query('ROLLBACK'); return { ok: false } }
      const to = (cur.rows[0].failed_from_state as string | null) ?? 'imported'
      await transitionTransfer(client as unknown as Queryable, { id }, to, { actor })
      await client.query(
        'INSERT INTO orderbridge.event_log (transfer_id, actor, action, details) VALUES ($1::uuid, $2, $3, $4)',
        [id, actor, 'retry', JSON.stringify({ to })])
      await client.query('COMMIT')
      return { ok: true, newState: to }
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e }
    finally { client.release() }
  }

  async unblock(id: string, actor: EventActor): Promise<{ ok: boolean; reason?: string }> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const cur = await client.query('SELECT state, vat_snapshot IS NOT NULL AS has_snap FROM orderbridge.transfers WHERE id = $1::uuid FOR UPDATE', [id])
      if (cur.rowCount === 0) { await client.query('ROLLBACK'); return { ok: false, reason: 'transfer not found' } }
      if (cur.rows[0].state !== 'blocked') { await client.query('ROLLBACK'); return { ok: false, reason: 'not blocked' } }
      const openRed = await client.query(
        'SELECT count(*)::int AS n FROM orderbridge.order_discrepancies WHERE transfer_id = $1::uuid AND severity = $2 AND resolved_at IS NULL', [id, 'red'])
      if (openRed.rows[0].n > 0) {
        await client.query('ROLLBACK')
        return { ok: false, reason: `${openRed.rows[0].n} unresolved red discrepancies — resolve them first` }
      }
      const to = cur.rows[0].has_snap ? 'classified' : 'validated'
      await transitionTransfer(client as unknown as Queryable, { id }, to, { actor, setSql: 'blocked_reason = NULL' })
      await client.query(
        'INSERT INTO orderbridge.event_log (transfer_id, actor, action, details) VALUES ($1::uuid, $2, $3, $4)',
        [id, actor, 'unblock', JSON.stringify({ to })])
      await client.query('COMMIT')
      return { ok: true }
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e }
    finally { client.release() }
  }

  // ── manuell-flagga ─────────────────────────────────────────────────────
  async markManual(id: string, note: string | null, actor: EventActor): Promise<{ ok: boolean; reason?: string; state?: string }> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const cur = await client.query(
        'SELECT state, manual, failed_from_state FROM orderbridge.transfers WHERE id = $1::uuid FOR UPDATE', [id])
      if (cur.rowCount === 0) { await client.query('ROLLBACK'); return { ok: false, reason: 'transfer not found' } }
      if (cur.rows[0].manual === true || cur.rows[0].state === 'manual') {
        await client.query('ROLLBACK'); return { ok: false, reason: 'already marked manual' }
      }
      // manual + manual_note + manual_from_state + state='manual' i EN sats
      // (transitionTransfer) — state_transition-eventet bär {to:'manual', note}.
      const fromState = cur.rows[0].state as string
      const failedFrom = (cur.rows[0].failed_from_state as string | null) ?? null
      await transitionTransfer(client as unknown as Queryable, { id }, 'manual', {
        actor,
        setSql: 'manual = true, manual_note = $3, manual_from_state = $4',
        params: [note, fromState],
        details: note ? { note } : {},
      })
      // transitionTransfer rensar failed_from_state när raden lämnar failed.
      // Behåll ursprunget så att clearManual → failed kan återställa det.
      if (fromState === 'failed') {
        await client.query(
          'UPDATE orderbridge.transfers SET failed_from_state = $2 WHERE id = $1::uuid', [id, failedFrom])
      }
      await client.query('COMMIT')
      return { ok: true, state: 'manual' }
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e }
    finally { client.release() }
  }

  async clearManual(id: string, actor: EventActor): Promise<{ ok: boolean; reason?: string; newState?: string }> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const cur = await client.query(
        'SELECT state, manual, manual_from_state, failed_from_state FROM orderbridge.transfers WHERE id = $1::uuid FOR UPDATE', [id])
      if (cur.rowCount === 0) { await client.query('ROLLBACK'); return { ok: false, reason: 'transfer not found' } }
      if (cur.rows[0].manual !== true && cur.rows[0].state !== 'manual') {
        await client.query('ROLLBACK'); return { ok: false, reason: 'not manual' }
      }
      // Återställ exakt källstate. Aldrig default till validated — synced/
      // blocked/accounted_created/failed får inte bli exporterbara igen.
      const target = (cur.rows[0].manual_from_state as string | null) ?? null
      if (!target || !RESTORABLE_MANUAL_STATES.has(target)) {
        await client.query('ROLLBACK')
        return { ok: false, reason: target ? `manual_from_state ${target} cannot be restored` : 'manual state unknown (legacy row)' }
      }
      const failedFrom = (cur.rows[0].failed_from_state as string | null) ?? null
      await transitionTransfer(client as unknown as Queryable, { id }, target, {
        actor,
        setSql: 'manual = false, manual_note = NULL, manual_from_state = NULL',
      })
      await client.query(
        'UPDATE orderbridge.transfers SET failed_from_state = $2 WHERE id = $1::uuid',
        [id, target === 'failed' ? failedFrom : null])
      await client.query('COMMIT')
      return { ok: true, newState: target }
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e }
    finally { client.release() }
  }

  async resolveDiscrepancy(transferId: string, discrepancyId: string, actor: EventActor): Promise<boolean> {
    if (!UUID_RE.test(transferId) || !UUID_RE.test(discrepancyId)) return false
    const rows = await this.q<{ id: string; type: string; severity: string }>(
      `UPDATE orderbridge.order_discrepancies
       SET resolved_at = now(), resolved_by = $2
       WHERE id = $1::uuid AND transfer_id = $3::uuid
       RETURNING id, type, severity`,
      [discrepancyId, actor, transferId])
    const target = rows[0]
    if (!target) return false
    await this.logEvent(transferId, actor, 'discrepancy_resolved', {
      discrepancyId: target.id, type: target.type, severity: target.severity,
    })
    return true
  }

  async selectPayments(transferId: string, paymentIds: string[], actor: EventActor): Promise<{ ok: boolean; reason?: string }> {
    // PS 8.x Stripe-modulen registrerar dubbla betalningsrader (en med txn-id, en utan)
    // i PS order_payments — ordern är korrekt betald EN gång i Stripe. Panelen låter
    // användaren peka ut vilka rader som utgör betalningen; detta är DET valet på DB-nivå.
    // Krav: state=blocked, valda id:n existerar hos THIS transfer, är unika, har
    // rätt valuta och positiva heltalsbelopp, och summan == ordertotal EXAKT.
    // Effekt: selected_payment_ids sparas på transfer-raden (worker filtrerar payments mot
    // listan vid nästa sync), betalnings-avvikelser kvittas med resolved_by=actor,
    // state -> validated (worker klassificerar + exporterar vidare). PS-spegeln (ps_order_payments)
    // röras ALDRIG — WOM-arkivet i PS behålls intakt.
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const t = await client.query(
        `SELECT state, o.total_paid_ore, o.currency AS order_currency, s.currency AS store_currency
         FROM orderbridge.transfers t
         JOIN orderbridge.ps_orders o ON (o.store_id, o.id) = (t.store_id, t.ps_order_id)
         JOIN orderbridge.stores s ON s.id = t.store_id
         WHERE t.id = $1::uuid FOR UPDATE OF t`, [transferId])
      if (t.rowCount === 0) { await client.query('ROLLBACK'); return { ok: false, reason: 'transfer not found' } }
      if (t.rows[0].state !== 'blocked') { await client.query('ROLLBACK'); return { ok: false, reason: 'not blocked' } }
      const totalOre = Number(t.rows[0].total_paid_ore)
      if (paymentIds.length === 0) { await client.query('ROLLBACK'); return { ok: false, reason: 'no rows selected' } }
      const duplicateId = duplicatePaymentId(paymentIds)
      if (duplicateId !== null) {
        await client.query('ROLLBACK')
        return { ok: false, reason: `duplicate payment id ${duplicateId}` }
      }

      // Hämta valda rader och verifiera att alla tillhör just denna transfer + summerar exakt
      const sel = await client.query(
        `SELECT p.id, p.amount_ore, p.currency FROM orderbridge.ps_order_payments p
         JOIN orderbridge.transfers t ON (t.store_id, t.ps_order_id) = (p.store_id, p.order_id)
         WHERE t.id = $1::uuid AND p.id = ANY($2::text[])`,
        [transferId, paymentIds])
      if (sel.rowCount !== paymentIds.length) {
        await client.query('ROLLBACK')
        return { ok: false, reason: `${sel.rowCount}/${paymentIds.length} selected rows belong to this transfer` }
      }
      const selected = (sel.rows as Array<{ id: string; amount_ore: string | number; currency: string }>).map((r) => ({
        id: String(r.id),
        amountOre: Number(r.amount_ore),
        currency: String(r.currency ?? ''),
      }))
      const validated = validatePaymentSelection(
        paymentIds,
        selected,
        totalOre,
        String(t.rows[0].order_currency ?? ''),
        String(t.rows[0].store_currency ?? 'SEK'),
      )
      if (!validated.ok) {
        await client.query('ROLLBACK')
        return { ok: false, reason: validated.reason }
      }
      const sum = validated.sumOre

      // Spara valet + kvitta betalningsavvikelser + lås upp till validated (worker kör vidare)
      await transitionTransfer(client as unknown as Queryable, { id: transferId }, 'validated', {
        actor,
        setSql: 'selected_payment_ids = $3::text[], blocked_reason = NULL',
        params: [paymentIds],
      })
      await client.query(
        `UPDATE orderbridge.order_discrepancies SET resolved_at = now(), resolved_by = $2
         WHERE transfer_id = $1::uuid AND type IN ('payment_mismatch','missing_txn_id') AND resolved_at IS NULL`,
        [transferId, actor])
      await client.query(
        'INSERT INTO orderbridge.event_log (transfer_id, actor, action, details) VALUES ($1::uuid, $2, $3, $4)',
        [transferId, actor, 'payments_selected', { paymentIds, sumOre: sum }])
      await client.query('COMMIT')
      return { ok: true }
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e }
    finally { client.release() }
  }

  async createCreditNote(transferId: string, rawInput: CreditNoteInput, actor: EventActor): Promise<{ ok: boolean; credit?: CreditNoteView; reason?: string }> {
    const parsed = parseCreditNoteInput(rawInput)
    if (!parsed.ok) return { ok: false, reason: parsed.reason }
    const { reason, rows, totalCreditedOre } = parsed.input
    const requested = rows.reduce((a, r) => a + r.amountInclOre, 0)
    if (requested !== totalCreditedOre) {
      return { ok: false, reason: `rows sum to ${requested} öre ≠ total_credited_ore ${totalCreditedOre} öre` }
    }
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const t = await client.query(
        'SELECT vat_snapshot, ps_order_id FROM orderbridge.transfers WHERE id = $1::uuid FOR UPDATE', [transferId])
      if (t.rowCount === 0) { await client.query('ROLLBACK'); return { ok: false, reason: 'transfer not found' } }
      const snap = t.rows[0].vat_snapshot as VatSnapshot | null
      if (!snap) { await client.query('ROLLBACK'); return { ok: false, reason: 'no VAT snapshot (order not classified)' } }
      const invoiced = snap.totalInclOre
      const prev = await client.query(
        "SELECT COALESCE(SUM(total_credited_ore),0)::bigint AS s FROM orderbridge.credit_notes WHERE transfer_id = $1::uuid AND status <> 'rejected'", [transferId])
      if (Number(prev.rows[0].s) + requested > invoiced) {
        await client.query('ROLLBACK')
        return { ok: false, reason: `cap: previous ${prev.rows[0].s} + new ${requested} öre > invoice ${invoiced} öre` }
      }
      // rad-kontroller (cap per rad + sats)
      const prevRows = await client.query(
        "SELECT rows FROM orderbridge.credit_notes WHERE transfer_id = $1::uuid AND status <> 'rejected'", [transferId])
      const prevByDesc = new Map<string, number>()
      for (const r of prevRows.rows) {
        for (const row of r.rows as Array<{ description: string; amountInclOre: number }>) {
          prevByDesc.set(row.description, (prevByDesc.get(row.description) ?? 0) + row.amountInclOre)
        }
      }
      for (const r of rows) {
        const orig = snap.lines.find((l) => l.description === r.description)
        if (!orig) { await client.query('ROLLBACK'); return { ok: false, reason: `unknown line: ${r.description}` } }
        if ((prevByDesc.get(r.description) ?? 0) + r.amountInclOre > orig.lineTotalInclOre) {
          await client.query('ROLLBACK')
          return { ok: false, reason: `line-cap: ${r.description} — credited amount exceeds the line amount` }
        }
        if (r.vatBps !== orig.rateBps) {
          await client.query('ROLLBACK')
          return { ok: false, reason: `VAT rate ${r.vatBps} ≠ the line's ${orig.rateBps} — credit with the correct rate` }
        }
      }
      const ins = await client.query(
        `INSERT INTO orderbridge.credit_notes (transfer_id, status, reason, rows, total_credited_ore, created_by)
         VALUES ($1::uuid, 'review_case', $2, $3::jsonb, $4, $5) RETURNING id, created_at`,
        [transferId, reason, JSON.stringify(rows), requested, actor])
      await client.query(
        'INSERT INTO orderbridge.event_log (transfer_id, actor, action, details) VALUES ($1::uuid, $2, $3, $4)',
        [transferId, actor, 'credit_requested', JSON.stringify({ creditId: ins.rows[0].id, total_ore: requested })])
      await client.query('COMMIT')
      return {
        ok: true,
        credit: {
          id: String(ins.rows[0].id), transferId, status: 'review_case', reason,
          rows, totalCreditedOre: requested, createdAt: iso(ins.rows[0].created_at),
        },
      }
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      if (e instanceof Error && e.message.includes('credit_cap_exceeded')) {
        return { ok: false, reason: 'cap: credited amount exceeds the invoice (DB trigger)' }
      }
      throw e
    } finally { client.release() }
  }

  async listCreditNotes(transferId: string): Promise<CreditNoteView[]> {
    const rows = await this.q(
      'SELECT id, transfer_id, status, reason, rows, total_credited_ore, created_at FROM orderbridge.credit_notes WHERE transfer_id = $1::uuid ORDER BY created_at', [transferId])
    return rows.map((c) => ({
      id: str(c.id), transferId: str(c.transfer_id), status: str(c.status) as CreditNoteView['status'],
      reason: str(c.reason), rows: c.rows as CreditNoteView['rows'],
      totalCreditedOre: num(c.total_credited_ore), createdAt: iso(c.created_at),
    }))
  }

  async prepareRetransfer(id: string, actor: EventActor): Promise<{ ok: boolean; newKey?: string; reason?: string }> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const raw = await client.query(
        `SELECT s.key AS store_key, t.ps_order_id, t.state, t.idempotency_version
         FROM orderbridge.transfers t JOIN orderbridge.stores s ON s.id = t.store_id
         WHERE t.id = $1::uuid FOR UPDATE OF t`, [id])
      if (raw.rowCount === 0) { await client.query('ROLLBACK'); return { ok: false, reason: 'transfer not found' } }
      const r = raw.rows[0]
      if (!['accounted_created', 'synced', 'failed'].includes(r.state)) {
        await client.query('ROLLBACK')
        return { ok: false, reason: `retransfer not needed/allowed in state ${r.state}` }
      }
      const v = r.idempotency_version + 1
      const key = `orderbridge:${r.store_key}:${r.ps_order_id}:v${v}`
      await transitionTransfer(client as unknown as Queryable, { id }, 'classified', {
        actor,
        setSql: 'idempotency_version = $3, idempotency_key = $4, accounted_invoice_id = NULL',
        params: [v, key],
      })
      await client.query(
        'INSERT INTO orderbridge.event_log (transfer_id, actor, action, details) VALUES ($1::uuid, $2, $3, $4)',
        [id, actor, 'retransfer_prepared', JSON.stringify({ version: v, key })])
      await client.query('COMMIT')
      return { ok: true, newKey: key }
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e }
    finally { client.release() }
  }

  async markInvoiceCreated(id: string, invoiceId: string, expectedState?: TransferView['state']): Promise<void> {
    // state_transition (classified → accounted_created) loggas i samma sats
    await transitionTransfer(this.pool, { id }, 'accounted_created', {
      actor: 'worker',
      expectedState,
      // När en transfer som väntat på godkännande exporteras i auto-läget
      // rensas awaiting_approval först när exporten faktiskt har lyckats.
      setSql: 'accounted_invoice_id = $3, dry_run_exported = false, blocked_reason = NULL',
      params: [invoiceId],
    })
  }

  async logEvent(transferId: string, actor: EventActor, action: string, details: Record<string, unknown>): Promise<void> {
    await this.q(
      'INSERT INTO orderbridge.event_log (transfer_id, actor, action, details) VALUES ($1::uuid, $2, $3, $4::jsonb)',
      [transferId, actor, action, JSON.stringify(details)])
  }

  // ── per-butiks settings ────────────────────────────────────────────────
  // Nyckelvärden lämnar ALDRIG servern: listStoreSettings rapporterar endast
  // om env-variabeln FINNS i panel-processens miljö (ok/missing). Collect körs
  // i samma .env-miljö på burken, så 'ok' här = collect hittar nyckeln.
  async listStoreSettings(): Promise<StoreSettingsView[]> {
    const rows = await this.q<Row>(
      'SELECT id, key, name, test_mode, customer_type_mode, ps_url, currency, paid_state_ids, order_cutoff, order_window_end, payout_cutoff, payout_window_end, stripe_key_env, ps_key_env FROM orderbridge.stores ORDER BY key')
    return rows.map((r) => {
      const psPattern = 'OB_PS_KEY_' + str(r.key).toUpperCase().replace(/-/g, '_')
      const stripePattern = 'OB_STRIPE_KEY_' + str(r.key).toUpperCase().replace(/-/g, '_')
      // Status skiljer EGEN nyckel (explicit namn eller mönster) från global
      // fallback: en global nyckel tillhör i praktiken bara EN butik (t.ex.
      // default_se), och 'global' för övriga butiker är en VARNING — utan
      // egen nyckel skulle collect hämta felkontos payouts.
      // Status läser .env-FILen (via envFile) före process.env — panelens
      // egen env frystes vid start, så nyss skrivna nycklar syns annars inte i
      // badgen förrän omstart.
      const status = (kind: 'ps' | 'stripe', envName: string | null, pattern: string, globalName: string): 'per_store' | 'global' | 'missing' =>
        ((envName !== null && isAllowedStoreKeyEnvName(kind, envName) && envHasValue(envName))
          || (isAllowedStoreKeyEnvName(kind, pattern) && envHasValue(pattern))) ? 'per_store'
          : envHasValue(globalName) ? 'global'
          : 'missing'
      return {
        id: str(r.id),
        key: str(r.key),
        name: nullable<string>(r.name),
        test_mode: r.test_mode === true,
        customer_type_mode: normalizeCustomerTypeMode(r.customer_type_mode),
        // Mönsternamnen skickas med till SPA (förifyllning) och används
        // av env-key-rutten (🔑 utan Spara-först). Samma härledning som
        // worker/collect: <butik>.toUpperCase() med - → _
        stripe_key_pattern: stripePattern,
        ps_key_pattern: psPattern,
        order_cutoff: r.order_cutoff ? iso(r.order_cutoff).slice(0, 10) : null,
        order_window_end: r.order_window_end ? iso(r.order_window_end).slice(0, 10) : null,
        payout_cutoff: r.payout_cutoff ? iso(r.payout_cutoff).slice(0, 10) : null,
        payout_window_end: r.payout_window_end ? iso(r.payout_window_end).slice(0, 10) : null,
        currency: r.currency ? str(r.currency) : 'SEK',
        paid_state_ids: toPaidStateIds(r.paid_state_ids),
        stripe_key_env: nullable<string>(r.stripe_key_env),
        ps_key_env: nullable<string>(r.ps_key_env),
        ps_url: nullable<string>(r.ps_url),
        stripe_key_status: status('stripe', nullable<string>(r.stripe_key_env), stripePattern, 'STRIPE_API_KEY'),
        ps_key_status: status('ps', nullable<string>(r.ps_key_env), psPattern, 'OB_PS_KEY'),
      }
    })
  }

  async updateStoreSettings(storeId: string, patch: Partial<Pick<StoreSettingsView, 'test_mode' | 'ps_url' | 'order_cutoff' | 'order_window_end' | 'payout_cutoff' | 'payout_window_end' | 'stripe_key_env' | 'ps_key_env' | 'customer_type_mode'>>, _actor: EventActor): Promise<{ ok: boolean; reason?: string }> {
    // Valideringsreglerna delas med MemoryRepo via repoValidation.ts.
    // PostgresRepo är normen: den kör mot produktionsdatabasen och avgör därför
    // vilka värden som får nå SQL.
    const checkedPatch = validateStoreSettingsPatch(patch)
    if (!checkedPatch.ok) return { ok: false, reason: checkedPatch.reason }
    const normalized = checkedPatch.value
    const sets: string[] = []
    const params: unknown[] = [storeId]
    const add = (col: string, v: unknown) => {
      params.push(v === '' ? null : v)
      sets.push(`${col} = $${params.length}`)
    }
    if ('test_mode' in normalized) add('test_mode', normalized.test_mode)
    if ('customer_type_mode' in normalized) add('customer_type_mode', normalized.customer_type_mode)
    if ('ps_url' in normalized) add('ps_url', normalized.ps_url)
    if ('order_cutoff' in normalized) add('order_cutoff', normalized.order_cutoff)
    if ('order_window_end' in normalized) add('order_window_end', normalized.order_window_end)
    if ('payout_cutoff' in normalized) add('payout_cutoff', normalized.payout_cutoff)
    if ('payout_window_end' in normalized) add('payout_window_end', normalized.payout_window_end)
    if ('stripe_key_env' in normalized) add('stripe_key_env', normalized.stripe_key_env)
    if ('ps_key_env' in normalized) add('ps_key_env', normalized.ps_key_env)
    if (sets.length === 0) return { ok: false, reason: 'inget att uppdatera' }
    // Fönsterkoll mot DB-värden (patchet kan innehålla bara ena sidan).
    const cur = await this.q<Row>('SELECT order_cutoff, order_window_end, payout_cutoff, payout_window_end FROM orderbridge.stores WHERE id = $1::uuid', [storeId])
    const c = cur[0]
    if (!c) return { ok: false, reason: 'butiken finns inte' }
    const currentWindows = {
      order_cutoff: c.order_cutoff ? iso(c.order_cutoff).slice(0, 10) : null,
      order_window_end: c.order_window_end ? iso(c.order_window_end).slice(0, 10) : null,
      payout_cutoff: c.payout_cutoff ? iso(c.payout_cutoff).slice(0, 10) : null,
      payout_window_end: c.payout_window_end ? iso(c.payout_window_end).slice(0, 10) : null,
    }
    const windowCheck = validateStoreWindowOrder(mergeStoreWindows(normalized, currentWindows))
    if (!windowCheck.ok) return { ok: false, reason: windowCheck.reason }
    const res = await this.pool.query(
      `UPDATE orderbridge.stores SET ${sets.join(', ')} WHERE id = $1::uuid`, params)
    if (res.rowCount === 0) return { ok: false, reason: 'butiken finns inte' }
    return { ok: true }
  }

  // ── globalt live/pausat-läge (kill-switch) ─────────────────────────────
  // settings-nyckel bridge_mode: {"mode":"live"|"paused"}. Saknas rad = live
  // (dagens beteende; en borttappad rad ska inte låsa driften).
  async getBridgeMode(): Promise<'live' | 'paused'> {
    const rows = await this.q<Row>(
      "SELECT value FROM orderbridge.settings WHERE key = 'bridge_mode'")
    const m = (rows[0]?.value as { mode?: string } | null | undefined)?.mode
    return m === 'paused' ? 'paused' : 'live'
  }
  async setBridgeMode(mode: 'live' | 'paused', _actor: EventActor): Promise<void> {
    await this.pool.query(
      `INSERT INTO orderbridge.settings (key, value) VALUES ('bridge_mode', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ mode })])
  }

  // ── bokföringsläge auto/approve ───────────────────────────────────────
  // settings-nyckel booking_mode: {"mode":"auto"|"approve"}. Saknas rad/ogiltigt
  // värde = auto (befintligt beteende; en borttappad rad ska aldrig låsa driften).
  async getBookingMode(): Promise<BookingMode> {
    const rows = await this.q<Row>(
      "SELECT value FROM orderbridge.settings WHERE key = 'booking_mode'")
    const m = (rows[0]?.value as { mode?: string } | null | undefined)?.mode
    return m === 'approve' ? 'approve' : 'auto'
  }
  async setBookingMode(mode: BookingMode, _actor: EventActor): Promise<void> {
    await this.pool.query(
      `INSERT INTO orderbridge.settings (key, value) VALUES ('booking_mode', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ mode })])
  }

  // ── panelspråk (settings-nyckel ui_language) ─────────────────────────────
  // Ingen migration: settings-tabellen finns redan. Saknad/ogiltig rad = sv,
  // så befintliga prod-installationer behåller nuvarande språk utan åtgärd.
  async getUiLanguage(): Promise<UiLanguage> {
    const rows = await this.q<Row>(
      "SELECT value FROM orderbridge.settings WHERE key = 'ui_language'")
    const language = (rows[0]?.value as { language?: string } | null | undefined)?.language
    return language === 'en' ? 'en' : 'sv'
  }

  async setUiLanguage(language: UiLanguage, _actor: EventActor): Promise<void> {
    await this.pool.query(
      `INSERT INTO orderbridge.settings (key, value) VALUES ('ui_language', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ language })])
  }

  // ── installationens tidszon (kalenderdagszonen) ─────────────────────────
  // settings-nyckel timezone: {"tz":"Europe/Stockholm"}. Saknas rad/ogiltigt
  // värde = SE_TZ (borttappad rad ska inte låsa driften — som bridge_mode).
  async getTimezone(): Promise<string> {
    const rows = await this.q<Row>("SELECT value FROM orderbridge.settings WHERE key = 'timezone'")
    const t = (rows[0]?.value as { tz?: string } | null | undefined)?.tz
    return t && isValidTimeZone(t) ? t : SE_TZ
  }
  async setTimezone(tz: string, _actor: EventActor): Promise<{ ok: boolean; reason?: string }> {
    if (!isValidTimeZone(tz)) return { ok: false, reason: 'invalid IANA timezone (e.g. Europe/Stockholm)' }
    await this.pool.query(
      `INSERT INTO orderbridge.settings (key, value) VALUES ('timezone', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ tz })])
    return { ok: true }
  }

  // ── kontomappning: delegerar till färska DB-resolvern ─────────────────────
  async getAccountMappings(): Promise<AccountMapping> {
    return loadAccountMapping(this.pool)
  }
  async updateAccountMappings(
    patch: AccountMappingPatch,
    _actor: EventActor,
  ): Promise<{ ok: boolean; reason?: string; mappings?: AccountMapping }> {
    const parsed = parseAccountMappingPatch(patch)
    if (!parsed.ok) return { ok: false, reason: parsed.reason }
    const mappings = await saveAccountMappingPatch(this.pool, parsed.patch)
    return { ok: true, mappings }
  }

  // ── Accounted-anslutning (läses/skrivs i .env) ──────────────────────────
  // .env är källan för nya worker-processer. Panelen läser filen vid varje
  // anrop (inte den frysta process.env) så både visning och anslutningstest
  // speglar det som just sparats. Prod med befintliga värden får samma värden.
  async getAccountedSettings(): Promise<AccountedSettingsView> {
    return toAccountedSettingsView({
      url: getEnvValue('OB_ACC_URL') ?? null,
      cid: getEnvValue('OB_ACC_CID') ?? null,
      key: getEnvValue('OB_ACC_KEY') ?? null,
    })
  }

  async getAccountedConnectionConfig(): Promise<AccountedConnectionConfig | null> {
    return toAccountedConnectionConfig({
      url: getEnvValue('OB_ACC_URL') ?? null,
      cid: getEnvValue('OB_ACC_CID') ?? null,
      key: getEnvValue('OB_ACC_KEY') ?? null,
    })
  }

  async updateAccountedSettings(patch: AccountedSettingsPatch, _actor: EventActor): Promise<{ ok: boolean; reason?: string }> {
    const checked = validateAccountedSettingsPatch(patch)
    if (!checked.ok) return { ok: false, reason: checked.reason }
    try {
      upsertAccountedEnv({
        ...(checked.value.url !== undefined ? { OB_ACC_URL: checked.value.url } : {}),
        ...(checked.value.cid !== undefined ? { OB_ACC_CID: checked.value.cid } : {}),
        ...(checked.value.key !== undefined ? { OB_ACC_KEY: checked.value.key } : {}),
      })
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: `.env-skrivning misslyckades: ${e instanceof Error ? e.message : String(e)}` }
    }
  }

  // ── onboarding (settings-nyckel, ingen migration) ───────────────────────
  async getOnboardingDismissed(): Promise<boolean> {
    const rows = await this.q<Row>("SELECT value FROM orderbridge.settings WHERE key = 'onboarding_dismissed'")
    return (rows[0]?.value as { dismissed?: boolean } | null | undefined)?.dismissed === true
  }

  async dismissOnboarding(_actor: EventActor): Promise<void> {
    await this.pool.query(
      `INSERT INTO orderbridge.settings (key, value) VALUES ('onboarding_dismissed', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ dismissed: true })])
  }

  async hasAnyEnvKeys(): Promise<boolean> {
    return hasConfiguredEnvKeys(envSnapshot())
  }

  // ── nyckelVÄRDE direkt i .env ───────────────────────────────────────────
  // Filen ägs av accounted (chown vid deploy) — ingen sudo behövs. Uppserten
  // är atomär (tmp+rename, se envFile.ts); worker/collect läser .env vid varje
  // service-start så nya nycklar gäller automatiskt nästa timer-runda.
  async writeEnvKey(name: string, value: string): Promise<{ ok: boolean; reason?: string }> {
    // Repo-lagret tillåter endast API-nycklar (OB_STRIPE_KEY_*, OB_PS_KEY*,
    // STRIPE_API_KEY) — panel-lösenord, session-secret och DB-URL får aldrig
    // kunna skrivas via panelens nyckelflöde ens om en framtida rutt glömmer
    // sin allowlist; rutt-skydd ensamt räcker inte.
    // Namn- och värdevalideringen delas med MemoryRepo via repoValidation.ts;
    // PostgresRepo är normen eftersom den skriver produktions-.env.
    const checked = validateEnvKeyWrite(name, value)
    if (!checked.ok) return { ok: false, reason: checked.reason }
    try {
      upsertEnvKey(checked.value.name, checked.value.value)
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: `.env-skrivning misslyckades: ${e instanceof Error ? e.message : String(e)}` }
    }
  }

  // ── skapa ny butik (+-knappen) ──────────────────────────────────────────
  // Säkra defaults: test_mode=true (live = explicit val),
  // order/payout-cutoff = IDAG (en ny shop ska inte importera hela sin
  // orderhistorik — utan cutoff hämtar worker allt sedan lastSync=null),
  // paid_state_ids={2,3} (PS-standard), ps_api_key_enc=platshållare (riktiga
  // nycklar bor i .env, aldrig i DB).
  async createStore(input: { key: string; name: string; ps_url: string }, _actor: EventActor): Promise<{ ok: boolean; reason?: string; id?: string }> {
    // Samma nyckel-, namn- och URL-normalisering som MemoryRepo via
    // repoValidation.ts; PostgresRepo är normen.
    const checked = validateCreateStoreInput(input)
    if (!checked.ok) return { ok: false, reason: checked.reason }
    const { key, name, ps_url: u } = checked.value
    const today = todayIn(await this.getTimezone()) // kalenderdag i installationens zon
    try {
      const rows = await this.q<Row>(
        `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc, paid_state_ids, currency, test_mode, order_cutoff, payout_cutoff)
         VALUES ($1, $2, $3, '\\x00'::bytea, '{2,3}', 'SEK', true, $4, $4)
         ON CONFLICT (key) DO NOTHING
         RETURNING id`,
        [key, name, u, today])
      if (rows.length === 0) return { ok: false, reason: `butiken "${key}" finns redan` }
      return { ok: true, id: str(rows[0]!.id) }
    } catch (e) {
      return { ok: false, reason: `DB-fel: ${e instanceof Error ? e.message : String(e)}` }
    }
  }

  // ── radera butik (totalradering via FK-cascade) ────────────────────────
  async getStoreDeleteStats(storeId: string): Promise<StoreDeleteStats | null> {
    const checked = validateStoreId(storeId)
    if (!checked.ok) return null
    const rows = await this.q<Row>(
      `SELECT s.name,
              (SELECT COUNT(*)::int FROM orderbridge.transfers t WHERE t.store_id = s.id) AS transfers,
              (SELECT COUNT(*)::int FROM orderbridge.transfers t WHERE t.store_id = s.id AND t.state = 'synced') AS transfers_synced,
              (SELECT COUNT(*)::int FROM orderbridge.ps_orders o WHERE o.store_id = s.id) AS ps_orders,
              (SELECT COUNT(*)::int FROM orderbridge.stripe_payouts p WHERE p.store_id = s.id) AS stripe_payouts
       FROM orderbridge.stores s
       WHERE s.id = $1::uuid`, [checked.value])
    const r = rows[0]
    if (!r) return null
    return { storeName: str(r.name), ...toStoreDeleteCounts(r) }
  }

  async deleteStore(storeId: string): Promise<StoreDeleteResult> {
    const checked = validateStoreId(storeId)
    if (!checked.ok) return { ok: false, reason: checked.reason }
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      // Lås butiksraden så namn, räkneverk och DELETE avser samma ögonblick.
      const cur = await client.query(
        'SELECT name FROM orderbridge.stores WHERE id = $1::uuid FOR UPDATE', [checked.value])
      if ((cur.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK')
        return { ok: false, reason: 'butiken finns inte', notFound: true }
      }
      const countsRes = await client.query(STORE_DELETE_COUNTS_SQL, [checked.value])
      const counts = toStoreDeleteCounts((countsRes.rows[0] ?? {}) as Row)
      const storeName = str(cur.rows[0]!.name)
      const details = { storeName, ...counts }
      // event_log skrivs FÖRE raderingen och har inga FK:er (store_id är bara
      // en uuid-kolumn), så raden överlever cascade-raderingen av stores.
      await client.query(
        `INSERT INTO orderbridge.event_log (store_id, transfer_id, actor, action, details)
         VALUES ($1::uuid, NULL, 'panel', 'store_deleted', $2::jsonb)`,
        [checked.value, JSON.stringify(details)])
      // DELETE på stores räcker: ps_orders/transfers/transfer_attempts/
      // order_discrepancies/credit_notes och stripe_payouts cascadar;
      // sync_runs.store_id sätts till NULL och raden behålls.
      await client.query('DELETE FROM orderbridge.stores WHERE id = $1::uuid', [checked.value])
      await client.query('COMMIT')
      return { ok: true, storeName, counts }
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }
}
