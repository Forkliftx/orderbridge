/**
 * repo.ts — panelens datakontrakt. Produktion: PostgresRepo. Tester/utveckling: MemoryRepo.
 * Panelen berör ALDRIG Accounted eller PS direkt — omföringens verify-steg går via deps.
 */
import type { VatSnapshot } from '../domain/classify.js'
import type { CustomerTypeMode } from '../domain/customerType.js'
import type { AccountMapping, AccountMappingPatch } from '../domain/accountMapping.js'
import type { CreditNoteInput } from './creditNoteValidation.js'

export interface TransferView {
  id: string
  storeKey: string
  /** Butikens visningsnamn (stores.name) för panelvyer. */
  storeName: string | null
  psOrderId: number
  psReference: string | null
  state: 'imported' | 'validated' | 'classified' | 'accounted_created' | 'synced' | 'blocked' | 'failed' | 'manual'
  /** Manuell-flagga: ordern bokförs manuellt utanför OB — workern hoppar över den helt. */
  manual: boolean
  /** Valfri anteckning till manuell-flaggan. */
  manualNote: string | null
  blockedReason: string | null
  idempotencyKey: string
  idempotencyVersion: number
  accountedInvoiceId: string | null
  dryRunExported: boolean
  attemptCount: number
  totalPaidInclOre: number | null
  customerName: string | null
  customerEmail: string | null
  deliveryAddress: { address1: string; address2: string | null; postcode: string | null; city: string | null; country: string | null; phone: string | null; company: string | null; vat_number: string | null } | null
  snapshot: VatSnapshot | null
  discrepancies: Array<{ id: string; type: string; severity: 'yellow' | 'red'; details: Record<string, unknown>; resolvedAt: string | null }>
  payments: Array<{ id: string; method: string; transactionId: string | null; amountOre: number; date: string }>
  events: Array<{ actor: string; action: string; details: Record<string, unknown>; at: string }>
  attempts: Array<{ step: string; ok: boolean; httpStatus: number | null; error: string | null; at: string }>
}

export interface CreditNoteView {
  id: string
  transferId: string
  status: 'review_case' | 'exported' | 'rejected'
  reason: string
  rows: Array<{ description: string; quantity: number; amountInclOre: number; vatBps: number }>
  totalCreditedOre: number
  createdAt: string
}

/** Vy-rad för Stripe-payouts (belopp i KRONOR till skillnad från transfers öre). */
export interface PayoutView {
  /** Intern rad-id (stripe_payouts.id) — används av manuella bokföringsknappen. */
  id: string
  stripe_txn_id: string
  payout_date: string
  amount_net: number
  amount_fees: number
  amount_gross: number
  state: string
  blocked_reason: string | null
  journal_entry_id: string | null
  bank_transaction_id: string | null
  document_id: string | null
  /** Enhetlig layout: butikskolumn som i transfers-vyn. */
  store_key: string | null
  store_name: string | null
}

export interface SyncStoreErrorView {
  storeId: string | null
  storeKey: string | null
  error: unknown
  at: string | null
}

export interface DashboardSyncRun {
  at: string
  imported: number
  exported: number
  failed: number
  id?: string
  finishedAt?: string | null
  trigger?: string
  skipped?: boolean
  error?: unknown
  storeErrors?: SyncStoreErrorView[]
}

export interface DashboardData {
  countsByState: Record<string, number>
  openDiscrepancies: number
  lastSync: DashboardSyncRun | null
  /** true medan någon global sync_runs-rad saknar finished_at (pågående/running). */
  running?: boolean
  dryRunMode: boolean
}

export type EventActor = 'panel' | 'worker' | 'system'

/** Bokföringsläge för automatiska ordrar/payouts.
 *  Saknas inställning = 'auto' (befintligt beteende). 'approve' kräver manuell
 *  bokföring per order och per Stripe-payout via panelen. */
export type BookingMode = 'auto' | 'approve'

/** UI-språk för hela panelen. Saknas settings-rad = svenska (befintligt UI). */
export type UiLanguage = 'sv' | 'en'

/** Accounted-anslutning: värdena lagras i .env, nyckeln visas alltid maskerad. */
export interface AccountedSettingsView {
  url: string | null
  cid: string | null
  key_configured: boolean
  /** Fast mask (••••••••) när nyckeln finns, annars null. Aldrig nyckelvärdet. */
  key_masked: string | null
  complete: boolean
}

export interface AccountedSettingsPatch {
  url?: string
  cid?: string
  key?: string
}

/** Endast för server-side anslutningstest — returneras aldrig från API:t. */
export interface AccountedConnectionConfig {
  url: string
  cid: string
  key: string
}

/** Räkneverk som visas i raderingsdialogen innan en butik raderas. */
export interface StoreDeleteCounts {
  transfers: number
  transfersSynced: number
  psOrders: number
  stripePayouts: number
}

export interface StoreDeleteStats extends StoreDeleteCounts {
  storeName: string
}

export interface StoreDeleteResult {
  ok: boolean
  reason?: string
  notFound?: boolean
  storeName?: string
  counts?: StoreDeleteCounts
}

export interface PanelRepo {
  dashboard(): Promise<DashboardData>
  listPayouts(filter?: { state?: string }): Promise<PayoutView[]>
  /** Sparat panel-lösenord (scrypt-hash i settings) — null = env-lösenord gäller (migrering). */
  getPanelPasswordHash(): Promise<unknown>
  setPanelPasswordHash(hash: unknown): Promise<void>
  listTransfers(filter: { state?: string; q?: string }): Promise<TransferView[]>
  getTransfer(id: string): Promise<TransferView | null>
  /** retry failed → föregående state (repot bestämmer villkorat: bara state=failed). */
  retry(id: string, actor: EventActor): Promise<{ ok: boolean; newState?: string }>
  /** Manuell-flagga: manual=true + manual_note + state='manual' i EN
   *  state-övergång (state_transition-event med details {note}). Workern hoppar
   *  över manual=true helt (ingen validering/export/mark-paid). */
  markManual(id: string, note: string | null, actor: EventActor): Promise<{ ok: boolean; reason?: string; state?: string }>
  /** Manuell-flagga: manual=false + manual_note=NULL + state='validated'
   *  (workern plockar upp raden igen via continueTransfer — 'imported' är en
   *  återvändsgränd för befintliga rader i workerns dispatch). */
  clearManual(id: string, actor: EventActor): Promise<{ ok: boolean; reason?: string; newState?: string }>
  /** unblock blocked → classified (kräver att inga RÖDA avvikelser är olösta). */
  unblock(id: string, actor: EventActor): Promise<{ ok: boolean; reason?: string }>
  resolveDiscrepancy(transferId: string, discrepancyId: string, actor: EventActor): Promise<boolean>
  /** Betalningsval för blockerad order (PS 8.x Stripe dubbelregistrering):
   *  användaren väljer vilka ps_order_payments-rader som utgör betalningen.
   *  Krav: valda rader summerar EXAKT till ordertotalen. Spara val på transfer-raden
   *  (selected_payment_ids), kvitta betalningsavvikelser, state -> validated.
   *  Worker filtrerar payments mot valet vid vidarebearbetning. PS-spegeln röras aldrig. */
  selectPayments(transferId: string, paymentIds: string[], actor: EventActor): Promise<{ ok: boolean; reason?: string }>
  /** Retur: skapa granskningsärende (krediteringen exporteras inte automatiskt). Hård cap: krediterat ≤ faktura. */
  createCreditNote(transferId: string, input: CreditNoteInput, actor: EventActor): Promise<{ ok: boolean; credit?: CreditNoteView; reason?: string }>
  listCreditNotes(transferId: string): Promise<CreditNoteView[]>
  /** Omföring: bumpa version, spara ny nyckel; exporten sköts av anroparen efter verify. */
  prepareRetransfer(id: string, actor: EventActor): Promise<{ ok: boolean; newKey?: string; reason?: string }>
  markInvoiceCreated(id: string, invoiceId: string, expectedState?: TransferView['state']): Promise<void>
  logEvent(transferId: string, actor: EventActor, action: string, details: Record<string, unknown>): Promise<void>

  /** Per-butiks konfiguration (cutoffs + nyckel-env-namn).
   *  Fönster (start + slut per butik). Nyckelvärden lämnar ALDRIG
   *  servern — endast namn/status. */
  listStoreSettings(): Promise<StoreSettingsView[]>
  updateStoreSettings(storeId: string, patch: Partial<Pick<StoreSettingsView, 'test_mode' | 'ps_url' | 'order_cutoff' | 'order_window_end' | 'payout_cutoff' | 'payout_window_end' | 'stripe_key_env' | 'ps_key_env' | 'customer_type_mode'>>, actor: EventActor): Promise<{ ok: boolean; reason?: string }>
  /** Skriv ett nyckelVÄRDE direkt till .env (upsert, atomärt). Värdet
   *  returneras ALDRIG till klienten — bara status. Namnvalidering görs av
   *  server-rutten (endast butikens egna env-namn eller global fallback). */
  writeEnvKey(name: string, value: string): Promise<{ ok: boolean; reason?: string }>
  /** Skapa ny butik (+-knappen i Inställningar). Säkra defaults:
   *  test_mode=true (live = explicit val), order_cutoff=payout_cutoff=
   *  idag (en ny shop ska INTE importera sin hela orderhistorik — utan
   *  cutoff hämtar worker allt sedan lastSync=null). paid_state_ids={2,3}
   *  (PS-standard), ps_api_key_enc=platshållare (nycklar bor i .env). */
  createStore(input: { key: string; name: string; ps_url: string }, actor: EventActor): Promise<{ ok: boolean; reason?: string; id?: string }>
  /** Räkneverk för raderingsdialogen. Ogiltigt id når aldrig SQL (null). */
  getStoreDeleteStats(storeId: string): Promise<StoreDeleteStats | null>
  /** Totalradering: loggar store_deleted före DELETE och låter FK-cascades ta
   *  bort all OB-historik. sync_runs behålls (SET NULL) och event_log (inga
   *  FK:er) överlever raderingen. */
  deleteStore(storeId: string): Promise<StoreDeleteResult>
  /** Globalt live/pausat-läge (kill-switch). paused = inga sync-rundor,
   *  inga PS/Stripe/Accounted-anrop — panelen (vy + inställningar) fungerar kvar. */
  getBridgeMode(): Promise<'live' | 'paused'>
  setBridgeMode(mode: 'live' | 'paused', actor: EventActor): Promise<void>
  /** Bokföringsläge (settings-nyckel 'booking_mode': {"mode":"auto"|"approve"}).
   *  Saknas rad/ogiltigt värde = 'auto'. 'approve' blockerar automatisk export,
   *  automatisk mark-paid och automatisk payout-bokföring; manuella
   *  bokföringsknappar i panelen är fortsatt tillåtna. */
  getBookingMode(): Promise<BookingMode>
  setBookingMode(mode: BookingMode, actor: EventActor): Promise<void>
  /** Panelens språk (settings-nyckel 'ui_language': {"language":"sv"|"en"}).
   *  Saknas rad/ogiltigt värde = 'sv' så befintliga installationer är orörda. */
  getUiLanguage(): Promise<UiLanguage>
  setUiLanguage(language: UiLanguage, actor: EventActor): Promise<void>
  /** Installationens tidszon — kalenderdagszonen för ALLA bokföringsdatum
   *  (fakturadag, förfallodag, fönsterkanter, payout-dag). Installationsnivå,
   *  inte per butik: alla butiker bokar in i samma bolag med gemensam
   *  räkenskapskalender. Saknas rad = Europe/Stockholm. Bytt zon påverkar bara
   *  FRAMTIDA härledningar — bokförda verifikat skrivs aldrig om. */
  getTimezone(): Promise<string>
  setTimezone(tz: string, actor: EventActor): Promise<{ ok: boolean; reason?: string }>
  /** Global kontomappning (endast avvikelser lagras; saknad rad = default). */
  getAccountMappings(): Promise<AccountMapping>
  updateAccountMappings(
    patch: AccountMappingPatch,
    actor: EventActor,
  ): Promise<{ ok: boolean; reason?: string; mappings?: AccountMapping }>
  /** Accounted-anslutning läses från .env (fil före process.env) och visas maskerad. */
  getAccountedSettings(): Promise<AccountedSettingsView>
  /** Server-intern råkonfiguration för anslutningstestet. Får aldrig skickas till klienten. */
  getAccountedConnectionConfig(): Promise<AccountedConnectionConfig | null>
  /** Skriv validerade Accounted-fält atomärt till .env. OB_ACC_KEY returneras aldrig. */
  updateAccountedSettings(patch: AccountedSettingsPatch, actor: EventActor): Promise<{ ok: boolean; reason?: string }>
  /** Onboarding: avfärdad-guide sparas i settings (ingen migration behövs). */
  getOnboardingDismissed(): Promise<boolean>
  dismissOnboarding(actor: EventActor): Promise<void>
  /** Finns konfigurerade Accounted-/PS-/Stripe-env-nycklar? (wizardvillkor) */
  hasAnyEnvKeys(): Promise<boolean>
}

  /** Vy-rad för settings-sidan: per butik, konfigurerbara fält + nyckelSTATUS.
 *  keyStatus: 'per_store' = egen env hittad (explicit namn eller mönster) |
 *  'global' = enbart global fallback (OBS: i praktiken rätt nyckel bara for
 *  den butik som global nyckel faktiskt tillhor — daför visas den som varning) |
 *  'missing' = ingen env alls. */
export interface StoreSettingsView {
  id: string
  key: string
  name: string | null
  test_mode: boolean
  /** Per-butiks kundtypsläge. Saknat/okänt behandlas fail-closed som b2c_only. */
  customer_type_mode: CustomerTypeMode
  order_cutoff: string | null
  order_window_end: string | null
  payout_cutoff: string | null
  payout_window_end: string | null
  /** Butikens bokföringsvaluta och PS-statussar som räknas som betalda.
   *  Read-only i panelen (settings-tabellen har inga fält för detta). */
  currency: string
  paid_state_ids: number[]
  stripe_key_env: string | null
  ps_key_env: string | null
  stripe_key_status: 'per_store' | 'global' | 'missing'
  ps_key_status: 'per_store' | 'global' | 'missing'
  /** PS API-endpoint (bas-URL utan /api — Ps16Client lägger till /api/<resource>). */
  ps_url: string | null
  /** Mönsternamn härledda ur butiksnyckeln (OB_STRIPE_KEY_<KEY>).
   *  Förifylls i SPA och accepteras av env-key-rutten utan att namnet sparats
   *  i DB först (worker/collect löser mönstret med samma prioritering). */
  stripe_key_pattern: string
  ps_key_pattern: string
}
