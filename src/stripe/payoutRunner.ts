/**
 * payoutRunner.ts — steget som sync-timern kör per runda.
 *
 * Ordning per payout (state=new):
 *  1. Hitta obokad bankrad som matchar netto + ankomstdatum
 *     (Stripe betalar ut exakt netto; banken registrerar belopp och datum).
 *     Hittas ingen rad — boka ändå? NEJ: payouten lämnas new tills bankraden
 *     finns (pengarna har inte landat ännu = inget att bokföra mot bankkontot).
 *     Men FAKTISKT landar raden samma dag som payout.created (Skatteverket:
 *     bokföring när affärshändelsen är klar — utbetalningen ÄR klar). Vi
 *     väntar alltså på bankimporten, bokför när raden syns.
 *  2. Läs en färsk kontomappning och boka verifikatet (payoutBooking.bookPayout
 *     — bank/avgifter/moms/Fordran Stripe).
 *  3. Länka bankraden till verifikatet (transactions.link-journal-entry —
 *     raden försvinner ur att-bokföra-listan).
 *  4. Underlags-PDF → WORM → länkas till verifikatet.
 *  5. state=booked.
 *
 * Fel i steg 3/4 blockerar INTE bokföringen (verifikatet är postat) — de
 * loggas och görs om nästa runda via payout_document_backfill (state=booked
 * men document_id/bank_transaction_id null).
 */

import { Pool } from 'pg'
import type { AccountedClient } from '../accounted/AccountedClient.js'
import { loadAccountMapping } from '../accounting/accountMappingStore.js'
import { oreToString, toOre } from '../domain/money.js'
import {
  isExternalMutationBlocked,
  isSyncAbortedError,
  type ExternalMutationGate,
} from '../lib/mutationGate.js'
import { bookPayout } from './payoutBooking.js'
import { buildPayoutUnderlagPdf } from './payoutUnderlag.js'
import { pendingPayouts, toIsoDate, toPayoutBookingRow } from './payoutSync.js'
import type { PayoutBookingRow, PayoutRow } from './payoutTypes.js'

export interface RunResult {
  booked: number
  waiting_bank: number
  backfilled: number
  errors: string[]
}

export type PayoutRunGate = boolean | (ExternalMutationGate & { bookingMode?: 'auto' | 'approve' })

type BankTransaction = Awaited<ReturnType<AccountedClient['listTransactions']>>[number]
type ScopedBankTransaction = BankTransaction & {
  store_id?: string | null
  reference?: string | null
}

interface UnresolvedPayout {
  id: string
  store_id: string
  stripe_txn_id: string
  amount_net_ore: number
  payout_date: string
}

type BankMatch =
  | { status: 'matched'; transaction: BankTransaction }
  | { status: 'none' }
  | { status: 'ambiguous'; reason: string }

const optionalString = (v: unknown): string | null => {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s.length > 0 ? s : null
}

const containsReference = (description: string | null | undefined, reference: string): boolean => {
  if (!description || !reference) return false
  const text = description.toLowerCase()
  const needle = reference.toLowerCase()
  let pos = text.indexOf(needle)
  while (pos !== -1) {
    const before = text[pos - 1] ?? ''
    const after = text[pos + needle.length] ?? ''
    if (!/[a-z0-9_]/.test(before) && !/[a-z0-9_]/.test(after)) return true
    pos = text.indexOf(needle, pos + 1)
  }
  return false
}

const daysApart = (a: string, b: string): number => {
  const at = Date.parse(`${a}T00:00:00Z`)
  const bt = Date.parse(`${b}T00:00:00Z`)
  if (Number.isNaN(at) || Number.isNaN(bt)) return Number.POSITIVE_INFINITY
  return Math.abs(at - bt) / 86_400_000
}

/** Alla andra oavslutade payouts som kan konkurrera om samma bankrad.
 *  Symmetriskt ±10 runt payout-datumet: med det asymmetriska sökfönstret
 *  -3/+7 kan en syslon vars eget fönster [-3,+7] överlappar current's
 *  söklemma ligga så långt bort som 10 dagar (current-3-7=D-10 resp.
 *  current+7+3=D+10). Det gamla ±6-varvet var kalibrerat för ±3-fönstret. */
async function unresolvedPayoutSiblings(pool: Pool, row: PayoutBookingRow): Promise<UnresolvedPayout[]> {
  const res = await pool.query(
    `SELECT p.*
     FROM orderbridge.stripe_payouts p
     WHERE p.state <> 'skipped'
       AND p.payout_date BETWEEN $1::date AND $2::date`,
    [shiftDay(row.payout_date, -10), shiftDay(row.payout_date, 10)],
  )
  const out: UnresolvedPayout[] = []
  for (const raw of res.rows as Array<Record<string, unknown>>) {
    if (String(raw.id) === row.id || raw.bank_transaction_id != null) continue
    const payoutDate = toIsoDate(raw.payout_date)
    if (!payoutDate) continue
    out.push({
      id: String(raw.id),
      store_id: String(raw.store_id),
      stripe_txn_id: String(raw.stripe_txn_id),
      amount_net_ore: toOre(raw.amount_net as string | number),
      payout_date: payoutDate,
    })
  }
  return out
}

/**
 * Matcha exakt en obokad bankrad för en payout.
 *
 * Accounted-transaktionen exponerar bara id/date/amount/description/
 * journal_entry_id (inga egna merchant-/konto-/store-fält). Därför används
 * belopp + datum + eventuell unik payout-referens i beskrivningen. Alla andra
 * oavslutade payouts (oavsett butik) konkurrerar om samma bankrad; ett
 * valfritt store_id på bankraden måste dessutom matcha payoutens store_id.
 * Tvetydiga matchningar avvisas utan att bankraden konsumeras.
 */
async function findBankRow(pool: Pool, acc: AccountedClient, row: PayoutBookingRow): Promise<BankMatch> {
  // Matchfönster: -3/+7 dagar kring payout-datumet. +3 räckte inte över
  // julhelgen 2026: bankraden landade dag 4 och payouten fastnade permanent i
  // waiting_bank (fönstret är förankrat på payout-datumet, inte faktisk
  // bankdag, så den träffade aldrig). Helger/bankdagar gör att Stripe-
  // utbetalningar regelbundet drar ut på tiden; +7 täcker normal drift.
  // Säkerheten mot fel matchning ligger i guardarna nedan (referensskydd +
  // ambiguous-vägran, fail-closed) — sibling-queryn och competing-checken
  // är kalibrerade för -3/+7-fönstret (±10 respektive sibling-window-check),
  // så ett bredare fönster kan bara ge fler parkerade ambiguous-fall för
  // manuellt granskande, aldrig fel auto-bokföring.
  const transactions = await acc.listTransactions({
    status: 'unbooked',
    date_from: shiftDay(row.payout_date, -3),
    date_to: shiftDay(row.payout_date, 7),
    search: 'stripe',
    limit: 100,
  })

  // listTransactions returnerar arrayen direkt (request() unwrappar {data:...})
  const amountCandidates = transactions.filter((t) => {
    if (t.journal_entry_id) return false
    if (toOre(t.amount) !== row.amount_net_ore) return false
    const bankStoreId = optionalString((t as ScopedBankTransaction).store_id)
    return !bankStoreId || bankStoreId === row.store_id
  })
  if (amountCandidates.length === 0) return { status: 'none' }

  const siblings = await unresolvedPayoutSiblings(pool, row)
  const currentRefs = row.stripe_txn_id ? [row.stripe_txn_id] : []
  const siblingsForTransaction = (transaction: BankTransaction): UnresolvedPayout[] => {
    const bankStoreId = optionalString((transaction as ScopedBankTransaction).store_id)
    return bankStoreId ? siblings.filter((p) => p.store_id === bankStoreId) : siblings
  }

  const candidates: Array<{ transaction: BankTransaction; referenced: boolean }> = []
  for (const transaction of amountCandidates) {
    const bankRef = optionalString((transaction as ScopedBankTransaction).reference)
    const siblingRefs = siblingsForTransaction(transaction).map((p) => p.stripe_txn_id)
    let hasCurrentRef = currentRefs.some((ref) => containsReference(transaction.description, ref))
    let hasSiblingRef = siblingRefs.some((ref) => containsReference(transaction.description, ref))
    if (bankRef) {
      const normalized = bankRef.toLowerCase()
      if (currentRefs.some((ref) => ref.toLowerCase() === normalized)) hasCurrentRef = true
      else if (siblingRefs.some((ref) => ref.toLowerCase() === normalized)) hasSiblingRef = true
    }
    if (hasSiblingRef) continue
    candidates.push({ transaction, referenced: hasCurrentRef })
  }
  if (candidates.length === 0) return { status: 'none' }

  const referenced = candidates.filter((c) => c.referenced)
  if (referenced.length > 1) {
    return { status: 'ambiguous', reason: 'multiple bank transactions match the same payout reference' }
  }
  if (referenced.length === 1) {
    return { status: 'matched', transaction: referenced[0]!.transaction }
  }
  if (candidates.length > 1) {
    return { status: 'ambiguous', reason: 'multiple unbooked bank transactions match amount/date' }
  }

  const candidate = candidates[0]!.transaction
  const candidateDate = toIsoDate(candidate.date) ?? row.payout_date
  // En syslon konkurrerar om kandidaten om kandidatens bankdatum faller
  // inom syslonens eget sökfönster [-3,+7] kring dess payout-datum.
  // Det gamla daysApart<=3 gällde för ±3-fönstret; med -3/+7 måste vi
  // kontrollera om siblingDate-3 <= candidateDate <= siblingDate+7.
  const competingPayouts = siblingsForTransaction(candidate).filter((p) =>
    p.amount_net_ore === row.amount_net_ore &&
    candidateDate >= shiftDay(p.payout_date, -3) &&
    candidateDate <= shiftDay(p.payout_date, 7),
  )
  if (competingPayouts.length > 0) {
    return { status: 'ambiguous', reason: 'amount/date matches multiple payouts' }
  }
  return { status: 'matched', transaction: candidate }
}

const shiftDay = (iso: string, days: number) => {
  const d = new Date(iso + 'T12:00:00Z')
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** Hitta räkenskapsperioden för ett datum (v1: /fiscal-periods). */
async function periodForDate(acc: AccountedClient, iso: string): Promise<string> {
  const periods = await acc.listFiscalPeriods()
  const p = periods.find((p) => iso >= p.period_start && iso <= p.period_end)
  if (!p) throw new Error(`ingen räkenskapsperiod täcker ${iso}`)
  return p.id
}

/**
 * Boka EN payout-rad (state=new). Delas av den automatiska körningen och
 * panelens manuella "Bokför"-knapp så att bankmatchning, räkenskapsperiod,
 * bookPayout (K10 fail-closed: net+fees==gross), banklänk och underlag är
 * exakt samma kedja i båda fallen.
 */
async function bookPayoutRow(
  pool: Pool,
  acc: AccountedClient,
  row: PayoutBookingRow,
  gate: boolean | ExternalMutationGate = false,
): Promise<{ status: 'booked' | 'waiting_bank' | 'error'; journalEntryId?: string; reason?: string; errors: string[] }> {
  const errors: string[] = []
  try {
    const match = await findBankRow(pool, acc, row)
    if (match.status !== 'matched') {
      return {
        status: 'waiting_bank',
        errors,
        ...(match.status === 'ambiguous' ? { reason: `ambiguous bank match for payout ${row.stripe_txn_id}: ${match.reason}` } : {}),
      }
    }
    const bank = match.transaction
    const entryDate = toIsoDate(bank.date) ?? row.payout_date
    // Läs färskt per verifikat: en sparad ändring ska slå igenom nästa payout
    // utan omstart, men alla rader i detta verifikat måste dela samma snapshot.
    const period = await periodForDate(acc, entryDate)
    const accounts = await loadAccountMapping(pool)
    const { journal_entry_id } = await bookPayout(acc, row, period, gate, accounts, entryDate)
    // Bankraden konsumeras (pekar på verifikatet; ingen ny bokföring).
    // F12: bank_transaction_id skrivs BARA när länkningen faktiskt lyckades.
    // Misslyckas den lämnas kolumnen NULL så backfill-steget försöker igen
    // nästa runda (tidigare skrevs bank.id ändå → raden såg "länkad" ut och
    // bankraden blev aldrig konsumerad i Accounted).
    let bankLinked = false
    if (bank.id) {
      try {
        await acc.linkTransactionToJournalEntry(bank.id, journal_entry_id, `ob-payout-link:${row.stripe_txn_id}`)
        bankLinked = true
      } catch (e) {
        if (isSyncAbortedError(e)) throw e
        errors.push(`payout ${row.stripe_txn_id}: bankradslänk misslyckades: ${e instanceof Error ? e.message : e}`)
      }
    }
    await attachPayoutUnderlag(pool, acc, row, journal_entry_id, gate)
    await pool.query(
      `UPDATE orderbridge.stripe_payouts
       SET state = 'booked', journal_entry_id = $1, bank_transaction_id = $2, document_id = $3, updated_at = now()
       WHERE id = $4`,
      [journal_entry_id, bankLinked ? bank.id : null, row.document_id ?? null, row.id],
    )
    console.log(`payout ${row.stripe_txn_id}: bokford (${oreToString(row.amount_net_ore)} kr net, ${oreToString(row.amount_fees_ore)} kr avgifter)`)
    return { status: 'booked', journalEntryId: journal_entry_id, errors }
  } catch (e) {
    if (isSyncAbortedError(e)) throw e
    errors.push(`payout ${row.stripe_txn_id}: ${e instanceof Error ? e.message : e}`)
    return { status: 'error', errors }
  }
}

/** Ett fullt körsteg. ankrar mot en store (demo-butiken = den enda i dagsläget). */
export async function runPayoutBooking(
  pool: Pool,
  acc: AccountedClient,
  storeId: string,
  gate: PayoutRunGate = false,
): Promise<RunResult> {
  const out: RunResult = { booked: 0, waiting_bank: 0, backfilled: 0, errors: [] }
  const approveBlocked = typeof gate === 'object' && gate !== null && gate.bookingMode === 'approve'
  if (isExternalMutationBlocked(gate) || approveBlocked) return out

  // 1) Nya payouts som väntar bokföring
  for (const row of await pendingPayouts(pool, storeId)) {
    const res = await bookPayoutRow(pool, acc, row, gate)
    if (res.status === 'booked') {
      out.booked++
      // F12: banklänken är icke-blockerande (verifikatet är postat) men felet
      // ska synas i körresultatet och backfill-körningen nästa runda.
      out.errors.push(...res.errors)
    } else if (res.status === 'waiting_bank') {
      out.waiting_bank++
    } else {
      out.errors.push(...res.errors)
    }
  }

  // 2) Backfill: bokförda payouts som saknar dokument- eller bankradslänk
  //    (samma numeric→number-normalisering som pendingPayouts — PG numeric = string)
  const backfill = await pool.query(
    `SELECT id, store_id, stripe_txn_id, amount_net, amount_fees, amount_gross,
            payout_date::text AS payout_date, state, journal_entry_id, bank_transaction_id,
            document_id, blocked_reason, raw
     FROM orderbridge.stripe_payouts
     WHERE store_id = $1::uuid AND state = 'booked'
       AND (document_id IS NULL OR bank_transaction_id IS NULL)`,
    [storeId],
  )
  for (const row of (backfill.rows as Array<Record<string, unknown>>).map(toPayoutBookingRow)) {
    try {
      let changed = false
      if (row.journal_entry_id) {
        if (!row.document_id) {
          await attachPayoutUnderlag(pool, acc, row, row.journal_entry_id, gate)
          changed = true
        }
        if (!row.bank_transaction_id) {
          const match = await findBankRow(pool, acc, row)
          if (match.status === 'matched') {
            const bank = match.transaction
            await acc.linkTransactionToJournalEntry(bank.id, row.journal_entry_id, `ob-payout-link:${row.stripe_txn_id}`)
            // F12: persistera länken — annars matchas raden om i evighet
            // (API-anrop varje sync; idempotensnyckeln hindrade dubbletter i
            // Accounted men DB:n uppdaterades aldrig). Skrivs bara efter
            // lyckad länk; fel kastar hit → nästa sync försöker igen.
            await pool.query(
              `UPDATE orderbridge.stripe_payouts
               SET bank_transaction_id = $1, updated_at = now()
               WHERE id = $2 AND bank_transaction_id IS NULL`,
              [bank.id, row.id],
            )
            row.bank_transaction_id = bank.id
            changed = true
          }
        }
      }
      if (changed) out.backfilled++
    } catch (e) {
      if (isSyncAbortedError(e)) throw e
      out.errors.push(`backfill ${row.stripe_txn_id}: ${e instanceof Error ? e.message : e}`)
    }
  }
  return out
}

export interface BookPayoutNowOptions {
  dryRun?: boolean
  testMode?: boolean
}

export interface BookPayoutNowResult {
  ok: boolean
  reason?: string
  state?: string
  journalEntryId?: string | null
  notFound?: boolean
}

/**
 * K4: manuell bokning av EN pending payout (panelens "Bokför"-knapp).
 * - Bokar endast raden med angivet id och state='new' (en i taget).
 * - K3: dry-run/test_mode blockerar före alla Accounted-anrop.
 * - Samma fail-closed-kedja som runPayoutBooking (K10: net+fees==gross i
 *   bookPayout, bankrad krävs, underlag + länk).
 * - Efter lyckad bokning är state='booked' → ett andra anrop nekas utan
 *   nya Accounted-anrop (idempotensnyckeln ob-payout:v4:<txn> skyddar även
 *   mot samtidiga dubbelklick).
 */
export async function bookPayoutNow(
  pool: Pool,
  acc: AccountedClient,
  payoutId: string,
  opts: BookPayoutNowOptions = {},
): Promise<BookPayoutNowResult> {
  if (opts.dryRun === true || opts.testMode === true) {
    return { ok: false, reason: 'dry-run/test_mode: payout booking blocked (K3)' }
  }
  const res = await pool.query(
    `SELECT p.id, p.store_id, p.stripe_txn_id, p.amount_net, p.amount_fees, p.amount_gross,
            p.payout_date::text AS payout_date, p.state, p.journal_entry_id, p.bank_transaction_id,
            p.document_id, p.blocked_reason, p.raw, s.test_mode,
            (SELECT value FROM orderbridge.settings WHERE key = 'dry_run_mode') AS dry_run_setting
     FROM orderbridge.stripe_payouts p
     JOIN orderbridge.stores s ON s.id = p.store_id
     WHERE p.id = $1::uuid`,
    [payoutId],
  )
  const raw = res.rows[0] as Record<string, unknown> | undefined
  if (!raw) return { ok: false, reason: 'payout not found', notFound: true }
  if (raw.state !== 'new') {
    return { ok: false, reason: `payout is not pending (state=${String(raw.state)})` }
  }
  if (raw.test_mode === true) {
    return { ok: false, reason: 'store test_mode: payout booking blocked (K3)' }
  }
  if ((raw.dry_run_setting as { enabled?: boolean } | null | undefined)?.enabled === true) {
    return { ok: false, reason: 'dry-run mode: payout booking blocked (K3)' }
  }
  const row = toPayoutBookingRow(raw)
  const booked = await bookPayoutRow(pool, acc, row, false)
  if (booked.status === 'waiting_bank') {
    return {
      ok: false,
      reason: booked.reason ?? `no matching unbooked bank transaction found for payout ${row.stripe_txn_id}`,
    }
  }
  if (booked.status === 'error') {
    return { ok: false, reason: booked.errors.join('; ') }
  }
  return { ok: true, state: 'booked', journalEntryId: booked.journalEntryId ?? null }
}

/** Underlags-PDF → WORM → länk till verifikatet (samma BFL-spår som ordrarna). */
export async function attachPayoutUnderlag(
  pool: Pool,
  acc: AccountedClient,
  row: PayoutBookingRow | PayoutRow,
  journalEntryId: string,
  gate: boolean | ExternalMutationGate = false,
) {
  const dryRun = isExternalMutationBlocked(gate)
  if (dryRun) return
  const pdf = buildPayoutUnderlagPdf(row)
  const doc = await acc.uploadDocument(`underlag-stripe-payout-${row.payout_date}.pdf`, pdf, `ob-payout-underlag:${row.stripe_txn_id}`, dryRun)
  await acc.linkDocument(doc.id, journalEntryId, `ob-payout-underlag-link:${row.stripe_txn_id}`, dryRun)
  row.document_id = doc.id
  await pool.query(
    `UPDATE orderbridge.stripe_payouts SET document_id = $1, updated_at = now() WHERE id = $2`,
    [doc.id, row.id],
  )
}
