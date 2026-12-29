/**
 * MemoryRepo — in-memory-implementering av panelens datakontrakt för tester och utveckling.
 * All affärslogik (villkorade övergångar, credit-cap, omföringsversionering) bor här
 * med samma regler som PostgresRepo — testerna garanterar beteendet.
 */
import { randomUUID } from 'node:crypto'
import type {
  PanelRepo, TransferView, CreditNoteView, DashboardData, EventActor,
  StoreSettingsView, BookingMode, UiLanguage, PayoutView, AccountedSettingsPatch, AccountedSettingsView,
  AccountedConnectionConfig,
  StoreDeleteCounts, StoreDeleteResult, StoreDeleteStats,
} from './repo.js'
import { normalizeCustomerTypeMode } from '../domain/customerType.js'
import {
  DEFAULT_ACCOUNT_MAPPING,
  mergeAccountMapping,
  parseAccountMappingPatch,
  type AccountMapping,
  type AccountMappingKey,
  type AccountMappingPatch,
} from '../domain/accountMapping.js'
import { todayIn, isValidTimeZone, SE_TZ } from '../lib/seTime.js' // konfigurerbar tidszon
import {
  mergeStoreWindows,
  validateCreateStoreInput,
  validateEnvKeyWrite,
  validateStoreId,
  validateStoreSettingsPatch,
  validateStoreWindowOrder,
} from './repoValidation.js'
import { duplicatePaymentId, validatePaymentSelection } from '../domain/validation.js'
import { parseCreditNoteInput, type CreditNoteInput } from './creditNoteValidation.js'
import {
  hasConfiguredEnvKeys,
  toAccountedConnectionConfig,
  toAccountedSettingsView,
  validateAccountedSettingsPatch,
  type RawAccountedSettings,
} from './accountedSettings.js'

type MemoryPayment = TransferView['payments'][number] & { currency?: string }

interface Transfer extends Omit<TransferView, 'payments'> {
  priorState: TransferView['state'] // för retry failed → föregående (seed-fallback)
  /** State före failed, satt i samma övergång (speglar transfers.failed_from_state). */
  failedFromState?: TransferView['state'] | null
  /** State före manual, återställs av clearManual (speglar transfers.manual_from_state). */
  manualFromState?: TransferView['state'] | null
  /** Betalningsval (PS 8.x dubbelregistrering): ids på ps_order_payments-rader som utgör betalningen. */
  selectedPaymentIds?: string[] | null
  payments: MemoryPayment[]
  /** Order-/butiksvaluta för selectPayments-validering (seed; default SEK). */
  orderCurrency?: string
  storeCurrency?: string
}

// clearManual får bara återställa en känd, icke-manuell källstate.
const RESTORABLE_MANUAL_STATES: ReadonlySet<TransferView['state']> = new Set([
  'imported', 'validated', 'classified', 'accounted_created', 'synced', 'blocked', 'failed',
])

export class MemoryRepo implements PanelRepo {
  transfers = new Map<string, Transfer>()
  psOrders = new Map<string, { storeKey: string; id: number }>()
  creditNotes = new Map<string, CreditNoteView>()
  lastSync: DashboardData['lastSync'] = null
  dryRunMode = false

  // ── läs ──────────────────────────────────────────────────────────────
  private pwHash: unknown = null
  async getPanelPasswordHash(): Promise<unknown> { return this.pwHash }
  async setPanelPasswordHash(hash: unknown): Promise<void> { this.pwHash = hash }

  // Stripe-payouts: testrepo har inga payouts — tom lista räcker för typen.
  payouts = new Map<string, PayoutView>()
  seedPayout(p: PayoutView): PayoutView {
    this.payouts.set(p.id, p)
    return p
  }
  eventLog: Array<{
    storeId: string | null
    transferId: string | null
    actor: EventActor
    action: string
    details: Record<string, unknown>
  }> = []
  async listPayouts(filter: { state?: string } = {}): Promise<PayoutView[]> {
    return [...this.payouts.values()]
      .filter((p) => !filter.state || p.state === filter.state)
      .sort((a, b) => b.payout_date.localeCompare(a.payout_date))
  }

  async dashboard(): Promise<DashboardData> {
    const counts: Record<string, number> = {}
    let openDisc = 0
    for (const t of this.transfers.values()) {
      counts[t.state] = (counts[t.state] ?? 0) + 1
      openDisc += t.discrepancies.filter((d) => d.severity === 'red' && !d.resolvedAt).length
      openDisc += t.discrepancies.filter((d) => d.severity === 'yellow' && !d.resolvedAt).length
    }
    return {
      countsByState: counts, openDiscrepancies: openDisc, lastSync: this.lastSync,
      running: this.lastSync?.finishedAt === null,
      dryRunMode: this.dryRunMode,
    }
  }

  async listTransfers(filter: { state?: string; q?: string }): Promise<TransferView[]> {
    const q = filter.q?.toLowerCase()
    return [...this.transfers.values()]
      .filter((t) => !filter.state || t.state === filter.state)
      .filter((t) => !q
        || String(t.psOrderId).includes(q)
        || (t.psReference ?? '').toLowerCase().includes(q)
        || t.payments.some((p) => (p.transactionId ?? '').toLowerCase().includes(q)))
      .sort((a, b) => b.psOrderId - a.psOrderId)
  }

  async getTransfer(id: string): Promise<TransferView | null> {
    return this.transfers.get(id) ?? null
  }

  // ── åtgärder ─────────────────────────────────────────────────────────
  /**
   * Speglar lib/transferState.ts: state-övergången loggar state_transition
   * BARA när raden faktiskt byter state, och failedFromState spåras på raden
   * så retry slipper läsa event_log.
   */
  private setState(t: Transfer, to: TransferView['state'], actor: EventActor, extra: Record<string, unknown> = {}): void {
    const from = t.state
    if (to === 'failed' && from !== 'failed') t.failedFromState = from
    else if (from === 'failed' && to !== 'failed') t.failedFromState = null
    t.state = to
    if (from !== to) this.transfers.get(t.id)?.events.push({
      actor, action: 'state_transition', details: { ...extra, to }, at: new Date().toISOString(),
    })
  }

  // ── manuell-flagga ───────────────────────────────────────────────────
  async markManual(id: string, note: string | null, actor: EventActor): Promise<{ ok: boolean; reason?: string; state?: string }> {
    const t = this.transfers.get(id)
    if (!t) return { ok: false, reason: 'transfer not found' }
    if (t.manual || t.state === 'manual') return { ok: false, reason: 'already marked manual' }
    const fromState = t.state
    const failedFrom = t.failedFromState ?? null
    t.manual = true
    t.manualNote = note
    t.manualFromState = fromState
    this.setState(t, 'manual', actor, note ? { note } : {})
    if (fromState === 'failed') t.failedFromState = failedFrom
    return { ok: true, state: 'manual' }
  }

  async clearManual(id: string, actor: EventActor): Promise<{ ok: boolean; reason?: string; newState?: string }> {
    const t = this.transfers.get(id)
    if (!t) return { ok: false, reason: 'transfer not found' }
    if (!t.manual && t.state !== 'manual') return { ok: false, reason: 'not manual' }
    // Återställ exakt källstate. Aldrig default till validated — synced/
    // blocked/accounted_created/failed får inte bli exporterbara igen.
    const target = t.manualFromState ?? null
    if (!target || !RESTORABLE_MANUAL_STATES.has(target)) {
      return { ok: false, reason: target ? `manual_from_state ${target} cannot be restored` : 'manual state unknown (legacy row)' }
    }
    const failedFrom = t.failedFromState ?? null
    t.manual = false
    t.manualNote = null
    t.manualFromState = null
    this.setState(t, target, actor)
    t.failedFromState = target === 'failed' ? failedFrom : null
    return { ok: true, newState: target }
  }

  async retry(id: string, actor: EventActor): Promise<{ ok: boolean; newState?: string }> {
    const t = this.transfers.get(id)
    if (!t) return { ok: false }
    if (t.manual) return { ok: false }
    if (t.state !== 'failed') return { ok: false }
    const to = t.failedFromState ?? t.priorState
    this.setState(t, to, actor)
    await this.logEvent(id, actor, 'retry', { to })
    return { ok: true, newState: to }
  }

  async unblock(id: string, actor: EventActor): Promise<{ ok: boolean; reason?: string }> {
    const t = this.transfers.get(id)
    if (!t) return { ok: false, reason: 'transfer not found' }
    if (t.state !== 'blocked') return { ok: false, reason: 'not blocked' }
    const openRed = t.discrepancies.filter((d) => d.severity === 'red' && !d.resolvedAt)
    if (openRed.length > 0) return { ok: false, reason: `${openRed.length} unresolved red discrepancies — resolve them first` }
    this.setState(t, t.snapshot ? 'classified' : 'validated', actor) // redo för nästa steg
    t.blockedReason = null
    await this.logEvent(id, actor, 'unblock', { to: t.state })
    return { ok: true }
  }

  async resolveDiscrepancy(transferId: string, discrepancyId: string, actor: EventActor): Promise<boolean> {
    const t = this.transfers.get(transferId)
    const d = t?.discrepancies.find((x) => x.id === discrepancyId)
    if (!t || !d) return false
    d.resolvedAt = new Date().toISOString()
    await this.logEvent(transferId, actor, 'discrepancy_resolved', {
      discrepancyId: d.id, type: d.type, severity: d.severity,
    })
    return true
  }

  async selectPayments(transferId: string, paymentIds: string[], actor: EventActor): Promise<{ ok: boolean; reason?: string }> {
    // Spegel av PostgresRepo.selectPayments (PS 8.x Stripe dubbelregistrering):
    // krav state=blocked, valda ids finns hos transferen, unika, rätt valuta,
    // positiva heltalsbelopp och summa == totalPaidInclOre EXAKT.
    // Effekt: val sparas + kvittar betalningsavvikelser + state -> validated.
    const t = this.transfers.get(transferId)
    if (!t) return { ok: false, reason: 'transfer not found' }
    if (t.state !== 'blocked') return { ok: false, reason: 'not blocked' }
    if (paymentIds.length === 0) return { ok: false, reason: 'no rows selected' }
    const duplicateId = duplicatePaymentId(paymentIds)
    if (duplicateId !== null) return { ok: false, reason: `duplicate payment id ${duplicateId}` }
    const sel = t.payments.filter((p) => paymentIds.includes(p.id))
    if (sel.length !== paymentIds.length) {
      return { ok: false, reason: `${sel.length}/${paymentIds.length} selected rows belong to this transfer` }
    }
    if (t.totalPaidInclOre === null) return { ok: false, reason: 'order total missing' }
    const orderCurrency = t.orderCurrency ?? t.storeCurrency ?? 'SEK'
    const storeCurrency = t.storeCurrency ?? t.orderCurrency ?? 'SEK'
    const validated = validatePaymentSelection(
      paymentIds,
      sel.map((p) => ({ id: p.id, amountOre: p.amountOre, currency: p.currency ?? orderCurrency })),
      t.totalPaidInclOre,
      orderCurrency,
      storeCurrency,
    )
    if (!validated.ok) return { ok: false, reason: validated.reason }
    const sum = validated.sumOre
    t.selectedPaymentIds = paymentIds
    t.payments = sel // spegeln filtreras i minnet (PG-motsvarighet: worker filtrerar mot selected_payment_ids)
    for (const d of t.discrepancies) {
      if ((d.type === 'payment_mismatch' || d.type === 'missing_txn_id') && !d.resolvedAt) {
        d.resolvedAt = new Date().toISOString()
      }
    }
    this.setState(t, 'validated', actor)
    t.blockedReason = null
    await this.logEvent(transferId, actor, 'payments_selected', { paymentIds, sumOre: sum })
    return { ok: true }
  }

  async createCreditNote(transferId: string, rawInput: CreditNoteInput, actor: EventActor): Promise<{ ok: boolean; credit?: CreditNoteView; reason?: string }> {
    const parsed = parseCreditNoteInput(rawInput)
    if (!parsed.ok) return { ok: false, reason: parsed.reason }
    const { reason, rows, totalCreditedOre } = parsed.input
    const requested = rows.reduce((a, r) => a + r.amountInclOre, 0)
    if (requested !== totalCreditedOre) {
      return { ok: false, reason: `rows sum to ${requested} öre ≠ total_credited_ore ${totalCreditedOre} öre` }
    }
    const t = this.transfers.get(transferId)
    if (!t) return { ok: false, reason: 'transfer not found' }
    if (!t.snapshot) return { ok: false, reason: 'no VAT snapshot (order not classified)' }
    // HÅRD CAP: summa krediterat ≤ ursprunglig faktura (rad + totalt)
    const invoiced = t.snapshot.totalInclOre
    const prev = [...this.creditNotes.values()]
      .filter((c) => c.transferId === transferId && c.status !== 'rejected')
      .reduce((a, c) => a + c.totalCreditedOre, 0)
    if (prev + requested > invoiced) {
      return { ok: false, reason: `cap: previous ${prev} + new ${requested} öre > invoice ${invoiced} öre` }
    }
    // Rad-cap: krediterat belopp per produkt-rad får inte överstiga radens fakturerade inkl-belopp
    for (const r of rows) {
      const orig = t.snapshot.lines.find((l) => l.description === r.description)
      if (!orig) return { ok: false, reason: `unknown line: ${r.description}` }
      const prevRow = [...this.creditNotes.values()]
        .filter((c) => c.transferId === transferId && c.status !== 'rejected')
        .flatMap((c) => c.rows)
        .filter((rr) => rr.description === r.description)
        .reduce((a, rr) => a + rr.amountInclOre, 0)
      if (prevRow + r.amountInclOre > orig.lineTotalInclOre) {
        return { ok: false, reason: `line-cap: ${r.description} — credited amount exceeds the line amount` }
      }
      // satsen måste vara radens egen (en 12 %-rad krediteras aldrig 25 %)
      if (r.vatBps !== orig.rateBps) {
        return { ok: false, reason: `VAT rate ${r.vatBps} ≠ the line's ${orig.rateBps} — credit with the correct rate` }
      }
    }
    const credit: CreditNoteView = {
      id: `cn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      transferId, status: 'review_case', reason, rows,
      totalCreditedOre: requested,
      createdAt: new Date().toISOString(),
    }
    this.creditNotes.set(credit.id, credit)
    await this.logEvent(transferId, actor, 'credit_requested', { creditId: credit.id, total_ore: requested })
    return { ok: true, credit } // review_case — krediteringen exporteras inte automatiskt
  }

  async listCreditNotes(transferId: string): Promise<CreditNoteView[]> {
    return [...this.creditNotes.values()].filter((c) => c.transferId === transferId)
  }

  async prepareRetransfer(id: string, actor: EventActor): Promise<{ ok: boolean; newKey?: string; reason?: string }> {
    const t = this.transfers.get(id)
    if (!t) return { ok: false, reason: 'transfer not found' }
    if (!['accounted_created', 'synced', 'failed'].includes(t.state)) {
      return { ok: false, reason: `retransfer not needed/allowed in state ${t.state}` }
    }
    const newVersion = t.idempotencyVersion + 1
    t.idempotencyVersion = newVersion
    t.idempotencyKey = `orderbridge:${t.storeKey}:${t.psOrderId}:v${newVersion}`
    t.accountedInvoiceId = null
    this.setState(t, 'classified', actor)
    await this.logEvent(id, actor, 'retransfer_prepared', { version: newVersion, key: t.idempotencyKey })
    return { ok: true, newKey: t.idempotencyKey }
  }

  async markInvoiceCreated(id: string, invoiceId: string, expectedState?: TransferView['state']): Promise<void> {
    const t = this.transfers.get(id)
    if (!t) return
    if (expectedState && t.state !== expectedState) return
    t.accountedInvoiceId = invoiceId
    // Lyckad export rensar ev. awaiting_approval (t.ex. auto-läget efter lägesbyte).
    t.blockedReason = null
    this.setState(t, 'accounted_created', 'worker')
  }

  async logEvent(transferId: string, actor: EventActor, action: string, details: Record<string, unknown>): Promise<void> {
    this.transfers.get(transferId)?.events.push({
      actor, action, details, at: new Date().toISOString(),
    })
  }

  // ── test-hjälp ───────────────────────────────────────────────────────
  seedPsOrder(storeKey: string, psOrderId: number): void {
    this.psOrders.set(`${storeKey}:${psOrderId}`, { storeKey, id: psOrderId })
  }

  seed(t: Omit<Partial<Transfer>, 'discrepancies'> & {
    id: string
    discrepancies?: Array<Omit<TransferView['discrepancies'][number], 'id'> & { id?: string }>
  }): Transfer {
    const { discrepancies: rawDiscrepancies, ...rest } = t
    const full: Transfer = {
      storeKey: 'default_se', storeName: 'Default Shop', psOrderId: 0, psReference: null,
      state: 'validated', blockedReason: null, idempotencyKey: 'orderbridge:s:1',
      manual: false, manualNote: null, manualFromState: null,
      idempotencyVersion: 1, accountedInvoiceId: null, dryRunExported: false,
      attemptCount: 0, totalPaidInclOre: 0, customerName: null, customerEmail: null, deliveryAddress: null, snapshot: null,
      payments: [], events: [], attempts: [],
      priorState: 'imported',
      ...rest,
      discrepancies: (rawDiscrepancies ?? []).map((d) => ({ ...d, id: d.id ?? randomUUID() })),
    }
    this.transfers.set(full.id, full)
    this.seedPsOrder(full.storeKey, full.psOrderId)
    return full
  }

  // ── per-butiks settings (in-memory; tester räcker med tomma listor) ──
  private storeSettings = new Map<string, StoreSettingsView>()
  /** Seed av butiks-settings för tester/utveckling (produktion fyller via SELECT). */
  seedStoreSettings(s: StoreSettingsView): void { this.storeSettings.set(s.id, s) }
  async listStoreSettings(): Promise<StoreSettingsView[]> {
    return [...this.storeSettings.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((s) => ({
        ...s,
        customer_type_mode: normalizeCustomerTypeMode(s.customer_type_mode),
        currency: s.currency || 'SEK',
        paid_state_ids: Array.isArray(s.paid_state_ids) ? [...s.paid_state_ids] : [2, 3],
      }))
  }
  // Mönster härleds ur butiksnyckeln (samma härledning som worker/collect)
  // så 🔑-dialogen kan förifylla även när stripe_key_env/ps_key_env är NULL.
  private patternOf(key: string): string { return 'OB_' + key.toUpperCase().replace(/-/g, '_') }
  async updateStoreSettings(storeId: string, patch: Partial<Pick<StoreSettingsView, 'test_mode' | 'ps_url' | 'order_cutoff' | 'order_window_end' | 'payout_cutoff' | 'payout_window_end' | 'stripe_key_env' | 'ps_key_env' | 'customer_type_mode'>>, _actor: EventActor): Promise<{ ok: boolean; reason?: string }> {
    // Samma valideringsregler och normalisering som PostgresRepo (normen)
    // via repoValidation.ts — mocken får aldrig acceptera vad produktionen nekar.
    const checkedPatch = validateStoreSettingsPatch(patch)
    if (!checkedPatch.ok) return { ok: false, reason: checkedPatch.reason }
    const normalized = checkedPatch.value
    if (Object.keys(normalized).length === 0) return { ok: false, reason: 'inget att uppdatera' }
    const s = this.storeSettings.get(storeId)
    if (!s) return { ok: false, reason: 'butiken finns inte' }
    const windowCheck = validateStoreWindowOrder(mergeStoreWindows(normalized, s))
    if (!windowCheck.ok) return { ok: false, reason: windowCheck.reason }
    Object.assign(s, normalized)
    return { ok: true }
  }

  // In-memory env-store för tester (riktiga repos skriver .env-filen)
  private envStore = new Map<string, string>()
  // Skapa ny butik (i-mock: bara inmatning i mappen, defaults satta av rutt/repos gemensamt)
  async createStore(input: { key: string; name: string; ps_url: string }, _actor: EventActor): Promise<{ ok: boolean; reason?: string; id?: string }> {
    // Samma nyckel-, namn- och URL-validering/normalisering som PostgresRepo
    // (normen) via repoValidation.ts. ps_url lagras alltid normaliserad.
    const checked = validateCreateStoreInput(input)
    if (!checked.ok) return { ok: false, reason: checked.reason }
    const { key, name, ps_url: u } = checked.value
    if ([...this.storeSettings.values()].some(s => s.key === key)) return { ok: false, reason: `butiken "${key}" finns redan` }
    const today = todayIn(this.timezone) // kalenderdag i installationens zon
    const id = 's-' + Math.random().toString(36).slice(2, 10)
    const upper = key.toUpperCase().replace(/-/g, '_')
    this.storeSettings.set(id, {
      id, key, name, test_mode: true, // live = explicit val
      customer_type_mode: 'b2c_only',
      // cutoff = idag: en ny shop ska INTE importera hela sin orderhistorik
      order_cutoff: today, order_window_end: null, payout_cutoff: today, payout_window_end: null,
      currency: 'SEK', paid_state_ids: [2, 3],
      stripe_key_env: null, ps_key_env: null,
      stripe_key_pattern: 'OB_STRIPE_KEY_' + upper,
      ps_key_pattern: 'OB_PS_KEY_' + upper,
      stripe_key_status: 'missing', ps_key_status: 'missing', ps_url: u,
    } as StoreSettingsView)
    return { ok: true, id }
  }
  async writeEnvKey(name: string, value: string): Promise<{ ok: boolean; reason?: string }> {
    // Samma namn- och värdevalidering som PostgresRepo (normen) via
    // repoValidation.ts — shell-metatecken, whitespace och känsliga namn nekas
    // innan något kan hamna i env-lagret.
    const checked = validateEnvKeyWrite(name, value)
    if (!checked.ok) return { ok: false, reason: checked.reason }
    this.envStore.set(checked.value.name, checked.value.value)
    return { ok: true }
  }

  // ── radera butik (totalradering via simulerad FK-cascade) ──────────────
  private deleteCountsForStore(store: StoreSettingsView): StoreDeleteCounts {
    const storeTransfers = [...this.transfers.values()].filter((t) => t.storeKey === store.key)
    return {
      transfers: storeTransfers.length,
      transfersSynced: storeTransfers.filter((t) => t.state === 'synced').length,
      psOrders: [...this.psOrders.values()].filter((o) => o.storeKey === store.key).length,
      stripePayouts: [...this.payouts.values()].filter((p) => p.store_key === store.key).length,
    }
  }

  async getStoreDeleteStats(storeId: string): Promise<StoreDeleteStats | null> {
    const checked = validateStoreId(storeId)
    if (!checked.ok) return null
    const store = this.storeSettings.get(checked.value)
    if (!store) return null
    return { storeName: store.name ?? store.key, ...this.deleteCountsForStore(store) }
  }

  async deleteStore(storeId: string): Promise<StoreDeleteResult> {
    const checked = validateStoreId(storeId)
    if (!checked.ok) return { ok: false, reason: checked.reason }
    const store = this.storeSettings.get(checked.value)
    if (!store) return { ok: false, reason: 'butiken finns inte', notFound: true }
    const counts = this.deleteCountsForStore(store)
    const storeName = store.name ?? store.key
    const details = { storeName, ...counts }
    // Spegel av event_log: raden skrivs före raderingen och ligger kvar efter
    // att butiken och dess transfers tagits bort (event_log har inga FK:er).
    this.eventLog.push({
      storeId: store.id, transferId: null, actor: 'panel', action: 'store_deleted', details,
    })
    // Simulera FK-kedjan: stores -> transfers/ps_orders/payouts, och
    // transfer-relaterade rader (t.ex. creditNotes) försvinner med transfern.
    const removedTransferIds = new Set<string>()
    for (const [id, transfer] of this.transfers) {
      if (transfer.storeKey !== store.key) continue
      removedTransferIds.add(id)
      this.transfers.delete(id)
    }
    for (const [id, credit] of this.creditNotes) {
      if (removedTransferIds.has(credit.transferId)) this.creditNotes.delete(id)
    }
    for (const [key, order] of this.psOrders) {
      if (order.storeKey === store.key) this.psOrders.delete(key)
    }
    for (const [id, payout] of this.payouts) {
      if (payout.store_key === store.key) this.payouts.delete(id)
    }
    this.storeSettings.delete(store.id)
    return { ok: true, storeName, counts }
  }

  // ── globalt live/pausat-läge (kill-switch) — in-memory för testerna ──
  private bridgeMode: 'live' | 'paused' = 'live'
  async getBridgeMode(): Promise<'live' | 'paused'> { return this.bridgeMode }
  async setBridgeMode(mode: 'live' | 'paused'): Promise<void> { this.bridgeMode = mode }

  // ── bokföringsläge auto/approve — in-memory för testerna ─────────────
  private bookingMode: BookingMode = 'auto'
  async getBookingMode(): Promise<BookingMode> { return this.bookingMode }
  async setBookingMode(mode: BookingMode): Promise<void> { this.bookingMode = mode }

  // ── panelspråk (settings-nyckel ui_language) — in-memory för testerna ────
  private uiLanguage: UiLanguage = 'sv'
  async getUiLanguage(): Promise<UiLanguage> { return this.uiLanguage }
  async setUiLanguage(language: UiLanguage): Promise<void> { this.uiLanguage = language }

  // ── installationens tidszon (kalenderdagszonen) — in-memory för testerna ──
  private timezone: string = SE_TZ
  async getTimezone(): Promise<string> { return this.timezone }
  async setTimezone(tz: string): Promise<{ ok: boolean; reason?: string }> {
    if (!isValidTimeZone(tz)) return { ok: false, reason: 'invalid IANA timezone (e.g. Europe/Stockholm)' }
    this.timezone = tz
    return { ok: true }
  }

  // ── kontomappning (globala overrides; saknad rad = default) ──────────────
  private accountMappingOverrides = new Map<AccountMappingKey, string>()
  async getAccountMappings(): Promise<AccountMapping> {
    return mergeAccountMapping(
      [...this.accountMappingOverrides.entries()].map(([key, account_number]) => ({ key, account_number })),
    )
  }
  async updateAccountMappings(
    patch: AccountMappingPatch,
    _actor: EventActor,
  ): Promise<{ ok: boolean; reason?: string; mappings?: AccountMapping }> {
    const parsed = parseAccountMappingPatch(patch)
    if (!parsed.ok) return { ok: false, reason: parsed.reason }
    for (const key of Object.keys(parsed.patch) as AccountMappingKey[]) {
      const value = parsed.patch[key]
      if (value === null || value === undefined || value === DEFAULT_ACCOUNT_MAPPING[key]) {
        this.accountMappingOverrides.delete(key)
      } else {
        this.accountMappingOverrides.set(key, value)
      }
    }
    return { ok: true, mappings: await this.getAccountMappings() }
  }

  // ── Accounted-anslutning + onboarding (in-memory för panel-API-tester) ──
  private accountedConfig: RawAccountedSettings = { url: null, cid: null, key: null }
  private onboardingDismissed = false

  async getAccountedSettings(): Promise<AccountedSettingsView> {
    return toAccountedSettingsView(this.accountedConfig)
  }

  async getAccountedConnectionConfig(): Promise<AccountedConnectionConfig | null> {
    return toAccountedConnectionConfig(this.accountedConfig)
  }

  async updateAccountedSettings(patch: AccountedSettingsPatch, _actor: EventActor): Promise<{ ok: boolean; reason?: string }> {
    const checked = validateAccountedSettingsPatch(patch)
    if (!checked.ok) return { ok: false, reason: checked.reason }
    if (checked.value.url !== undefined) this.accountedConfig.url = checked.value.url
    if (checked.value.cid !== undefined) this.accountedConfig.cid = checked.value.cid
    if (checked.value.key !== undefined) this.accountedConfig.key = checked.value.key
    return { ok: true }
  }

  async getOnboardingDismissed(): Promise<boolean> { return this.onboardingDismissed }
  async dismissOnboarding(_actor: EventActor): Promise<void> { this.onboardingDismissed = true }

  async hasAnyEnvKeys(): Promise<boolean> {
    const env = new Map<string, string>()
    for (const [key, value] of this.envStore) env.set(key, value)
    if (this.accountedConfig.url) env.set('OB_ACC_URL', this.accountedConfig.url)
    if (this.accountedConfig.cid) env.set('OB_ACC_CID', this.accountedConfig.cid)
    if (this.accountedConfig.key) env.set('OB_ACC_KEY', this.accountedConfig.key)
    return hasConfiguredEnvKeys(env)
  }
}
