/**
 * server.ts — panelens HTTP-API (Fastify, LAN-only).
 * Session-cookie (HttpOnly) + CSRF-token på POST, rate-limit på login.
 * Panelen berör ALDRIG Accounted/PS direkt: alla åtgärder går via PanelRepo;
 * omföringens verify-steg (finns utkastet kvar i Accounted?) anropas av anroparen
 * och skickas INTE här — panelen anropar repo.prepareRetransfer + worker-export.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import type { AccountedConnectionConfig, AccountedSettingsView, PanelRepo, UiLanguage } from './repo.js'
import { hashPassword, verifyPassword, parseHash, serializeHash, passwordSettingsKey, MIN_PASSWORD_LENGTH } from './passwords.js'
import { isValidTimeZone } from '../lib/seTime.js' // validera IANA-zonnamn i POST /api/timezone
import { parseCreditNoteInput } from './creditNoteValidation.js'
import { validateStoreId } from './repoValidation.js'
import { AccountedClient, type AccountedConnectionTestResult } from '../accounted/AccountedClient.js'
import { isPlaceholderConfigValue, validateAccountedSettingsPatch } from './accountedSettings.js'
import { MANUAL_SYNC_BUSY_ERROR } from '../pipeline/manualSync.js'
import { API_MESSAGE_CODES, apiMessage, withApiMessage, withRepoMessage, type ApiMessageCode } from './apiMessages.js'
import {
  ACCOUNT_MAPPING_GROUPS,
  ACCOUNT_MAPPING_KEYS,
  DEFAULT_ACCOUNT_MAPPING,
  parseAccountMappingPatch,
  type AccountMapping,
  type AccountMappingPatchErrorCode,
} from '../domain/accountMapping.js'

export type SyncRunStartResult =
  | { ok: true; run_id: string }
  | { ok: false; error?: string; busy?: boolean }

export interface PanelConfig {
  password: string        // från .env
  sessionSecret: string   // från .env
  host?: string           // default 127.0.0.1 (LAN-only)
  port?: number           // default 3001
  /** Verifiera i Accounted att ett utkast fortfarande finns (status ska spegla verkligheten). */
  verifyInvoice?: (invoiceId: string) => Promise<boolean>
  /** Kör en omedelbar sync för en enskild order — omföring exporterar direkt, inget sync-fönster. */
  runSyncForOrder?: (psOrderId: number) => Promise<{ ok: boolean; output: string }>
  /** "Skanna om perioden" — sync med since = butikens fönsterstart.
   *  Dedupe hoppar allt redan importerat; bara glipor plockas upp. */
  rescanStore?: (storeId: string, sinceIso: string) => Promise<{ ok: boolean; output: string }>
  /** Manuell bokning av EN väntande transfer (approve-läget). Callbacken
   *  kör export + mark-sent + mark-paid i workern (panelen rör aldrig Accounted). */
  bookTransfer?: (transferId: string) => Promise<ManualBookResult>
  /** Manuell bokning av EN pending Stripe-payout (en rad i taget). */
  bookPayout?: (payoutId: string) => Promise<ManualBookResult>
  /** "Kör sync nu": startar worker.js sync som barnprocess och returnerar run_id direkt. */
  runSyncNow?: () => Promise<SyncRunStartResult>
  /** Override för anslutningstestet (tester/worker). Default använder AccountedClient. */
  testAccountedConnection?: (config: AccountedConnectionConfig) => Promise<AccountedConnectionTestResult>
}

/** Resultat från manuell bokning (worker-callback → panelen). */
export interface ManualBookResult {
  ok: boolean
  reason?: string
  state?: string
  accountedInvoiceId?: string | null
  journalEntryId?: string | null
  notFound?: boolean
}

const ACCOUNTED_ACTIVATION_NOTE =
  'Värden sparas i .env (källa för nya processer). Worker-processen läser env vid start: ändringar träder i kraft vid nästa sync-start — i compose startar ob-sync om varje runda, i systemd-prod vid nästa timerkörning.'

function accountMappingList(accounts: AccountMapping) {
  return ACCOUNT_MAPPING_KEYS.map((key) => ({
    key,
    account_number: accounts[key],
    default_account_number: DEFAULT_ACCOUNT_MAPPING[key],
    customized: accounts[key] !== DEFAULT_ACCOUNT_MAPPING[key],
    group: ACCOUNT_MAPPING_GROUPS[key],
  }))
}

function accountMappingMessageCode(code: AccountMappingPatchErrorCode): ApiMessageCode {
  switch (code) {
    case 'invalid_account': return API_MESSAGE_CODES.accountMappingInvalidAccount
    case 'unknown_key': return API_MESSAGE_CODES.accountMappingUnknownKey
    case 'empty': return API_MESSAGE_CODES.accountMappingEmpty
  }
}

function accountedResponse(view: AccountedSettingsView) {
  return {
    ok: true,
    url: view.url,
    cid: view.cid,
    key_configured: view.key_configured,
    key_masked: view.key_masked,
    complete: view.complete,
    activation: 'next-sync-start',
    note: ACCOUNTED_ACTIVATION_NOTE,
    note_code: API_MESSAGE_CODES.accountedActivationNote,
  }
}

export function buildPanelServer(repo: PanelRepo, cfg: PanelConfig) {
  const app = Fastify({ logger: false })
  void app.register(cookie)

  // enkel in-memory-session (en användare räcker)
  const sessions = new Map<string, { expires: number }>()
  const newToken = () => randomBytes(32).toString('hex')
  const signSessionToken = (token: string) => `${token}.${createHmac('sha256', cfg.sessionSecret).update(token).digest('hex')}`
  const verifySessionToken = (signed: string): string | null => {
    const sep = signed.lastIndexOf('.')
    if (sep <= 0 || sep === signed.length - 1) return null
    const token = signed.slice(0, sep)
    const signature = signed.slice(sep + 1)
    const expected = createHmac('sha256', cfg.sessionSecret).update(token).digest('hex')
    if (signature.length !== expected.length) return null
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null
    return token
  }
  const loginAttempts = new Map<string, number[]>() // rate-limit per IP
  const SESSION_TTL_MS = 30 * 60e3

  const csrfTokens = new Map<string, string>() // session → token

  const auth = (req: { cookies: Record<string, string | undefined> }): string | null => {
    const signed = req.cookies['ob_session']
    if (!signed) return null
    const tok = verifySessionToken(signed)
    if (!tok) return null
    const s = sessions.get(tok)
    if (!s || s.expires < Date.now()) return null
    return tok
  }
  const csrfOk = (req: { cookies: Record<string, string | undefined> }, headers: Record<string, unknown>): boolean => {
    const tok = auth(req)
    return !!tok && csrfTokens.get(tok) === headers['x-csrf-token']
  }

  // POST-auth + CSRF på alla /api-åtgärder utom login
  app.addHook('onRequest', async (req, reply) => {
    const url = req.url
    if (!url.startsWith('/api/')) return
    if (url === '/api/login') return
    if (req.method === 'GET') {
      if (!auth(req)) return void reply.code(401).send({ error: 'unauthorized' })
      return
    }
    if (!csrfOk(req, req.headers as Record<string, unknown>)) {
      if (url === '/api/password') console.log(`[password-hook] ip=${req.ip} session=${auth(req) ? 'ja' : 'NEJ'} csrf=${csrfOk(req, req.headers as Record<string, unknown>) ? 'ok' : 'FEL'}`)
      return void reply.code(403).send({ error: 'csrf' })
    }
  })

  // ── auth ────────────────────────────────────────────────────────────
  app.post('/api/login', async (req, reply) => {
    const ip = req.ip
    const now = Date.now()
    const recent = (loginAttempts.get(ip) ?? []).filter((t) => now - t < 60e3)
    recent.push(now)
    loginAttempts.set(ip, recent)
    if (recent.length > 10) {
      return reply.code(429).send(withApiMessage({ error: 'rate_limited' }, API_MESSAGE_CODES.authRateLimited))
    }

    const body = req.body as { password?: string } | undefined
    if (!body?.password) {
      return reply.code(401).send(withApiMessage({ error: 'wrong_password' }, API_MESSAGE_CODES.authWrongPassword))
    }
    console.log(`[login] ip=${req.ip} (misslyckade visas som wrong_password nedan)`)

    // DB-hash först; null = ej migrerat → env-lösenordet gäller, och migreras vid lyckad inloggning
    const storedRaw = await repo.getPanelPasswordHash()
    const stored = parseHash(storedRaw)
    let ok: boolean
    if (stored) ok = verifyPassword(body.password, stored)
    else {
      ok = body.password === cfg.password
      if (ok && cfg.password) {
        await repo.setPanelPasswordHash(JSON.parse(serializeHash(hashPassword(cfg.password))))
        void repo.logEvent(null as unknown as string, 'panel', 'password_migrated_from_env', { key: passwordSettingsKey })
      }
    }
    if (!ok) {
      console.log(`[login] ip=${req.ip} resultat=FEL`)
      return reply.code(401).send(withApiMessage({ error: 'wrong_password' }, API_MESSAGE_CODES.authWrongPassword))
    }
    console.log(`[login] ip=${req.ip} resultat=OK`)
    const tok = newToken()
    sessions.set(tok, { expires: now + SESSION_TTL_MS })
    const csrf = newToken()
    csrfTokens.set(tok, csrf)
    reply.setCookie('ob_session', signSessionToken(tok), {
      httpOnly: true, sameSite: 'strict', path: '/', maxAge: SESSION_TTL_MS / 1000,
      secure: req.protocol === 'https',
    })
    return { csrfToken: csrf }
  })

  // Byt lösenord: kräver inloggad session + nuvarande lösenord. Övriga sessioner dör; den aktiva kvarstår (se activeTok nedan).
  app.post('/api/password', async (req, reply) => {
    console.log(`[password] ip=${req.ip} session=${auth(req) ? 'ja' : 'NEJ'} csrf_ok=${csrfOk(req, req.headers as Record<string, unknown>)}`)
    const body = req.body as { current?: string; next?: string; confirm?: string } | undefined
    if (!body?.current || !body?.next) {
      return reply.code(400).send(withApiMessage({ error: 'bad_request' }, API_MESSAGE_CODES.passwordFieldsRequired))
    }
    if (body.next !== body.confirm) {
      return reply.code(400).send(withApiMessage(
        { error: 'mismatch', reason: 'New passwords do not match' },
        API_MESSAGE_CODES.passwordMismatch,
      ))
    }
    if (body.next.length < MIN_PASSWORD_LENGTH) {
      return reply.code(400).send(withApiMessage(
        { error: 'too_short', reason: `At least ${MIN_PASSWORD_LENGTH} characters` },
        API_MESSAGE_CODES.passwordTooShort,
        { min: MIN_PASSWORD_LENGTH },
      ))
    }
    // verifiera nuvarande
    const storedRaw = await repo.getPanelPasswordHash()
    const stored = parseHash(storedRaw)
    const okNow = stored ? verifyPassword(body.current, stored) : body.current === cfg.password
    if (!okNow) {
      return reply.code(401).send(withApiMessage(
        { error: 'wrong_password', reason: 'Wrong current password' },
        API_MESSAGE_CODES.passwordCurrentWrong,
      ))
    }
    // spara ny hash, dÖDA alla sessioner utom den aktiva (kvarstår inloggad)
    await repo.setPanelPasswordHash(JSON.parse(serializeHash(hashPassword(body.next))))
    const activeTok = auth(req)
    for (const k of sessions.keys()) if (k !== activeTok) { sessions.delete(k); csrfTokens.delete(k) }
    void repo.logEvent(null as unknown as string, 'panel', 'password_changed', {})
    return { ok: true }
  })

  app.post('/api/logout', async (req, reply) => {
    const tok = auth(req)
    if (tok) { sessions.delete(tok); csrfTokens.delete(tok) }
    reply.clearCookie('ob_session', { path: '/' })
    return { ok: true }
  })

  // ── läs-endpoints ───────────────────────────────────────────────────
  // ── läs-endpoints ───────────────────────────────────────────────────
  // återupprätta CSRF vid sidrefresh (sessionen lever 30 min i minnet — se SESSION_TTL_MS ovan)
  app.get('/api/session', async (req) => {
    const tok = auth(req)
    if (!tok) return { csrfToken: null }
    let csrf = csrfTokens.get(tok)
    if (!csrf) { csrf = newToken(); csrfTokens.set(tok, csrf) }
    return { csrfToken: csrf }
  })

  app.get('/api/dashboard', async () => repo.dashboard())
  // Stripe-payouts: ny avdelning i panelen (state-filter som /api/transfers).
  app.get('/api/payouts', async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>
    const raw = typeof q.state === 'string' ? q.state.trim() : ''
    return { payouts: await repo.listPayouts(raw === '' ? {} : { state: raw }) }
  })

  app.get('/api/transfers', async (req) => {
    const q = req.query as { state?: string; q?: string }
    // tomma filtervärden från frontendens select/搜kruta = inget filter, inte matcha-tom-sträng
    const clean = { state: q.state || undefined, q: q.q || undefined }
    return { transfers: await repo.listTransfers(clean) }
  })

  app.get('/api/transfers/:id', async (req, reply) => {
    const t = await repo.getTransfer((req.params as { id: string }).id)
    if (!t) {
      return reply.code(404).send(withApiMessage(
        { error: 'not_found' },
        API_MESSAGE_CODES.transferNotFound,
      ))
    }
    return t
  })

  app.get('/api/transfers/:id/credits', async (req) => {
    const id = (req.params as { id: string }).id
    return { credits: await repo.listCreditNotes(id) }
  })

  // ── åtgärder ────────────────────────────────────────────────────────
  app.post('/api/transfers/:id/retry', async (req, reply) => {
    const r = await repo.retry((req.params as { id: string }).id, 'panel')
    if (!r.ok) return reply.code(409).send(withRepoMessage(r))
    return r
  })

  app.post('/api/transfers/:id/unblock', async (req, reply) => {
    const r = await repo.unblock((req.params as { id: string }).id, 'panel')
    if (!r.ok) return reply.code(409).send(withRepoMessage(r))
    return r
  })

  // Manuell-flagga: ordern bokförs manuellt i Accounted utanför OB.
  // Sätter manual=true + manual_note + state='manual' i EN övergång via
  // transitionTransfer; workern hoppar över manual=true helt (ingen
  // validering, ingen export, ingen mark-paid) — omöjliggör dubbelbokföring.
  app.post('/api/transfers/:id/manual', async (req, reply) => {
    const body = (req.body ?? {}) as { note?: unknown }
    const note = typeof body.note === 'string' && body.note.trim() !== '' ? body.note.trim().slice(0, 500) : null
    const r = await repo.markManual((req.params as { id: string }).id, note, 'panel')
    if (!r.ok) return reply.code(409).send(withRepoMessage(r))
    return r
  })

  // Återaktivera: manual=false + manual_note=NULL + state='validated' —
  // workern plockar upp raden igen via continueTransfer (klassificerar,
  // validerar och exporterar vid nästa sync).
  app.post('/api/transfers/:id/manual/clear', async (req, reply) => {
    const r = await repo.clearManual((req.params as { id: string }).id, 'panel')
    if (!r.ok) return reply.code(409).send(withRepoMessage(r))
    return r
  })

  app.post('/api/transfers/:id/discrepancies/:discrepancyId/resolve', async (req, reply) => {
    const p = req.params as { id: string; discrepancyId: string }
    const ok = await repo.resolveDiscrepancy(p.id, p.discrepancyId, 'panel')
    if (!ok) {
      return reply.code(404).send(withApiMessage(
        { ok: false, reason: 'discrepancy not found' },
        API_MESSAGE_CODES.transferDiscrepancyNotFound,
      ))
    }
    return { ok: true }
  })

  // PS 8.x Stripe dubbelregistrering: välj vilka payment-rader som utgör betalningen.
  // Validerar (state=blocked, summa == ordertotal EXAKT) och låser upp till validated;
  // worker plockar upp ordern vid nästa sync och exporterar via det persisterade valet.
  app.post('/api/transfers/:id/select-payments', async (req, reply) => {
    const id = (req.params as { id: string }).id
    const body = req.body as { paymentIds?: string[] }
    if (!Array.isArray(body?.paymentIds) || body.paymentIds.length === 0) {
      return reply.code(400).send(withApiMessage(
        { ok: false, reason: 'paymentIds (non-empty list) required' },
        API_MESSAGE_CODES.transferNoPaymentsSelected,
      ))
    }
    const r = await repo.selectPayments(id, body.paymentIds, 'panel')
    if (!r.ok) return reply.code(409).send(withRepoMessage(r))
    return r
  })

  app.post('/api/transfers/:id/credit', async (req, reply) => {
    const p = req.params as { id: string }
    const parsed = parseCreditNoteInput(req.body)
    if (!parsed.ok) return reply.code(400).send(withRepoMessage({ ok: false, reason: parsed.reason }))
    const r = await repo.createCreditNote(p.id, parsed.input, 'panel')
    if (!r.ok) return reply.code(409).send(withRepoMessage(r))
    return r
  })

  app.post('/api/transfers/:id/retransfer', async (req, reply) => {
    const id = (req.params as { id: string }).id
    const t = await repo.getTransfer(id)
    if (!t) {
      return reply.code(404).send(withApiMessage(
        { ok: false, reason: 'transfer not found' },
        API_MESSAGE_CODES.transferNotFound,
      ))
    }
    // Verify-before-retransfer: finns utkastet kvar i Accounted? Då FINNS fakturan redan —
    // inget nytt ska skapas (API:t får inte radera utkast, det gör användaren i Accounted-UI:t).
    if (cfg.verifyInvoice && t.accountedInvoiceId && !t.dryRunExported) {
      const exists = await cfg.verifyInvoice(t.accountedInvoiceId)
      if (exists) {
        return reply.code(409).send(withRepoMessage({
          ok: false,
          reason: `The invoice is already in Accounted (${t.accountedInvoiceId.slice(0, 8)}…) — nothing new is created. Delete the draft in Accounted if you want to redo, then retransfer works.`,
        }))
      }
    }
    const r = await repo.prepareRetransfer(id, 'panel')
    if (!r.ok) return reply.code(409).send(withRepoMessage(r))
    // Direkt export — vänta ALDRIG på nästa sync-fönster. Manuell och automatisk sync är oberoende.
    if (cfg.runSyncForOrder) {
      const res = await cfg.runSyncForOrder(t.psOrderId)
      const after = await repo.getTransfer(id)
      return {
        ok: true, newKey: r.newKey,
        exported: res.ok,
        state: after?.state ?? null,
        accountedInvoiceId: after?.accountedInvoiceId ?? null,
        ...(res.ok ? {} : withRepoMessage({ reason: `Export failed: ${res.output}` })),
      }
    }
    return r
  })

  // ── manuell bokning i approve-läget ─────────────────────────────────
  // Bokför ENDAST den valda transfern (exportOne + markSent + markPaid via
  // worker-callbacken). Grindar dubbelkontrolleras här (state, öppna
  // avvikelser/varningar, store test_mode, dry-run) och i workern. Både den
  // dokumenterade singular-rutten och den plurala aliasen stöds.
  const bookTransferHandler = async (
    req: { params: unknown },
    reply: { code: (n: number) => { send: (b: unknown) => unknown } },
  ) => {
    const id = (req.params as { id: string }).id
    const t = await repo.getTransfer(id)
    if (!t) {
      return reply.code(404).send(withApiMessage(
        { ok: false, reason: 'transfer not found' },
        API_MESSAGE_CODES.transferNotFound,
      ))
    }
    if (t.manual) {
      return reply.code(409).send(withApiMessage(
        { ok: false, reason: 'manual booking — cannot book in OrderBridge' },
        API_MESSAGE_CODES.transferManualCannotBook,
      ))
    }
    const awaiting = t.blockedReason === 'awaiting_approval'
    const bookable = awaiting && (t.state === 'classified'
      || (t.state === 'accounted_created' && !!t.accountedInvoiceId && !t.dryRunExported))
    if (!bookable) {
      return reply.code(409).send(withApiMessage(
        { ok: false, reason: `transfer is not awaiting approval (state=${t.state})` },
        API_MESSAGE_CODES.transferNotAwaitingApproval,
        { state: t.state },
      ))
    }
    const open = t.discrepancies.filter((d) => !d.resolvedAt)
    if (open.length > 0) {
      return reply.code(409).send(withApiMessage(
        { ok: false, reason: `${open.length} open discrepancies/warnings — resolve them first` },
        API_MESSAGE_CODES.transferOpenDiscrepancies,
        { count: open.length },
      ))
    }
    const stores = await repo.listStoreSettings()
    const store = stores.find((s) => s.key === t.storeKey)
    if (store?.test_mode === true) {
      return reply.code(409).send(withApiMessage(
        { ok: false, reason: 'store test_mode: transfer booking blocked (K3)' },
        API_MESSAGE_CODES.transferTestModeBlocked,
      ))
    }
    const dash = await repo.dashboard()
    if (dash.dryRunMode) {
      return reply.code(409).send(withApiMessage(
        { ok: false, reason: 'dry-run mode: transfer booking blocked (K3)' },
        API_MESSAGE_CODES.transferDryRunBlocked,
      ))
    }
    if (!cfg.bookTransfer) {
      return reply.code(503).send(withApiMessage(
        { ok: false, reason: 'booking not supported in this mode' },
        API_MESSAGE_CODES.transferBookingUnsupported,
      ))
    }
    const r = await cfg.bookTransfer(id)
    if (!r.ok) return reply.code(r.notFound ? 404 : 409).send(withRepoMessage(r))
    return r
  }
  app.post('/api/transfer/:id/book', bookTransferHandler)
  app.post('/api/transfers/:id/book', bookTransferHandler)

  // Boka EN pending Stripe-payout (state=new). Samma grindar som
  // transfer-knappen: endast vald rad, aldrig test_mode/dry-run, och workern
  // kör bankmatchning + bookPayout + underlag (fail-closed).
  app.post('/api/payouts/:id/book', async (req, reply) => {
    const id = (req.params as { id: string }).id
    const payouts = await repo.listPayouts()
    const p = payouts.find((x) => x.id === id)
    if (!p) {
      return reply.code(404).send(withApiMessage(
        { ok: false, reason: 'payout not found' },
        API_MESSAGE_CODES.payoutNotFound,
      ))
    }
    if (p.state !== 'new') {
      return reply.code(409).send(withApiMessage(
        { ok: false, reason: `payout is not pending (state=${p.state})` },
        API_MESSAGE_CODES.payoutNotPending,
        { state: p.state },
      ))
    }
    const stores = await repo.listStoreSettings()
    const store = p.store_key ? stores.find((s) => s.key === p.store_key) : undefined
    if (store?.test_mode === true) {
      return reply.code(409).send(withApiMessage(
        { ok: false, reason: 'store test_mode: payout booking blocked (K3)' },
        API_MESSAGE_CODES.payoutTestModeBlocked,
      ))
    }
    const dash = await repo.dashboard()
    if (dash.dryRunMode) {
      return reply.code(409).send(withApiMessage(
        { ok: false, reason: 'dry-run mode: payout booking blocked (K3)' },
        API_MESSAGE_CODES.payoutDryRunBlocked,
      ))
    }
    if (!cfg.bookPayout) {
      return reply.code(503).send(withApiMessage(
        { ok: false, reason: 'booking not supported in this mode' },
        API_MESSAGE_CODES.payoutBookingUnsupported,
      ))
    }
    const r = await cfg.bookPayout(id)
    if (!r.ok) return reply.code(r.notFound ? 404 : 409).send(withRepoMessage(r))
    return r
  })

  // ── per-butiks settings — cutoffs + nyckelSTATUS (aldrig värden) ────────
  app.get('/api/settings/stores', async () => repo.listStoreSettings())
  // Räkneverk + totalradering av butik (2-stegsbekräftelse i SPA:n).
  app.get('/api/settings/stores/:id/delete-stats', async (req, reply) => {
    const checked = validateStoreId((req.params as { id: string }).id)
    if (!checked.ok) return reply.code(400).send(withRepoMessage({ ok: false, reason: checked.reason }))
    const stats = await repo.getStoreDeleteStats(checked.value)
    if (!stats) {
      return reply.code(404).send(withApiMessage(
        { ok: false, reason: 'store not found' },
        API_MESSAGE_CODES.commonStoreNotFound,
      ))
    }
    return stats
  })
  app.post('/api/settings/stores/:id/delete', async (req, reply) => {
    const checked = validateStoreId((req.params as { id: string }).id)
    if (!checked.ok) return reply.code(400).send(withRepoMessage({ ok: false, reason: checked.reason }))
    const r = await repo.deleteStore(checked.value)
    if (!r.ok) return reply.code(r.notFound ? 404 : 400).send(withRepoMessage(r))
    return { deleted: true, storeName: r.storeName, counts: r.counts }
  })
  app.post('/api/settings/stores/:id', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    // test_mode (boolean) + fönsterdatumen (samma datumvalidering i repot)
    const patch: Record<string, unknown> = {}
    if ('test_mode' in body) patch.test_mode = body.test_mode === true || body.test_mode === 'true'
    for (const k of ['order_cutoff', 'order_window_end', 'payout_cutoff', 'payout_window_end', 'stripe_key_env', 'ps_key_env', 'ps_url', 'customer_type_mode']) {
      if (k in body) patch[k] = body[k] === null ? null : String(body[k])
    }
    if (Object.keys(patch).length === 0) {
      return reply.code(400).send(withApiMessage(
        { ok: false, reason: 'no known fields in body' },
        API_MESSAGE_CODES.commonNoFields,
      ))
    }
    const r = await repo.updateStoreSettings((req.params as { id: string }).id, patch, 'panel')
    if (!r.ok) return reply.code(400).send(withRepoMessage(r))
    return r
  })

  // nyckelVÄRDE → .env. Endast butikens EGNA
  // env-namn (stripe_key_env/ps_key_env) eller globala fallback-namn får
  // skrivas — aldrig t.ex. OB_PANEL_PASSWORD. Värdet returneras aldrig.
  app.post('/api/settings/stores/:id/env-key', async (req, reply) => {
    const body = (req.body ?? {}) as { name?: string; value?: string }
    const storeId = (req.params as { id: string }).id
    const name = typeof body.name === 'string' ? body.name : ''
    const value = typeof body.value === 'string' ? body.value.trim() : ''
    const stores = await repo.listStoreSettings()
    const store = stores.find((s) => s.id === storeId)
    if (!store) {
      return reply.code(404).send(withApiMessage(
        { ok: false, reason: 'store not found' },
        API_MESSAGE_CODES.commonStoreNotFound,
      ))
    }
    const allowed = new Set([store.stripe_key_env, store.ps_key_env, store.stripe_key_pattern, store.ps_key_pattern, 'STRIPE_API_KEY', 'OB_PS_KEY'].filter(Boolean))
    if (!allowed.has(name)) {
      return reply.code(400).send(withRepoMessage({
        ok: false,
        reason: `invalid key name "${name}" — must be the store's env name/pattern (or global fallback)`,
      }))
    }
    const r = await repo.writeEnvKey(name, value)
    if (!r.ok) return reply.code(400).send(withRepoMessage(r))
    return { ok: true, name, length: value.length }
  })

  // Skapa ny butik (+-knappen i Inställningar). Repo sätter säkra
  // defaults: test_mode=true (live = explicit val), cutoff=idag (annars
  // importerar en ny shop hela sin orderhistorik), paid_state_ids={2,3}.
  app.post('/api/settings/stores', async (req, reply) => {
    const body = (req.body ?? {}) as { key?: string; name?: string; ps_url?: string }
    const r = await repo.createStore({
      key: String(body.key ?? ''),
      name: String(body.name ?? ''),
      ps_url: String(body.ps_url ?? ''),
    }, 'panel')
    if (!r.ok) return reply.code(400).send(withRepoMessage(r))
    return { ...r, storeKey: String(body.key ?? '').trim().toLowerCase() }
  })

  // ── Accounted-anslutning + onboarding ──────────────────────────────────
  // Värdena bor i .env (nya processer läser dem vid start). Panelen läser
  // filen per anrop för visning/test; OB_ACC_KEY returneras endast maskerad.
  app.get('/api/settings/accounted', async () => accountedResponse(await repo.getAccountedSettings()))

  app.post('/api/settings/accounted', async (req, reply) => {
    const body = req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body as Record<string, unknown>
      : {}
    const pick = (camel: string, envName: string): unknown => {
      if (camel in body) return body[camel]
      if (envName in body) return body[envName]
      return undefined
    }
    const checked = validateAccountedSettingsPatch({
      url: pick('url', 'OB_ACC_URL'),
      cid: pick('cid', 'OB_ACC_CID'),
      key: pick('key', 'OB_ACC_KEY'),
    })
    if (!checked.ok) return reply.code(400).send(withRepoMessage({ ok: false, reason: checked.reason }))
    const r = await repo.updateAccountedSettings(checked.value, 'panel')
    if (!r.ok) return reply.code(400).send(withRepoMessage(r))
    return accountedResponse(await repo.getAccountedSettings())
  })

  // Lättviktigt autentiserat GET mot Accounted (limit=1, inga retries).
  // 200 även vid nådd-fel så SPA:ns api() aldrig misstar Accounteds 401 för
  // panelens egen session-401. Nyckelvärden varken skickas eller loggas.
  app.post('/api/settings/accounted/test', async (_req, reply) => {
    const config = await repo.getAccountedConnectionConfig()
    if (!config) {
      const message = 'Fyll i OB_ACC_URL, OB_ACC_CID och OB_ACC_KEY innan du testar anslutningen.'
      return reply.code(400).send(withApiMessage({
        ok: false,
        status: 'not_configured',
        reason: message,
        message,
      }, API_MESSAGE_CODES.accountedTestNotConfigured))
    }
    let result: AccountedConnectionTestResult
    try {
      result = cfg.testAccountedConnection
        ? await cfg.testAccountedConnection(config)
        : await new AccountedClient({
          baseUrl: config.url,
          apiKey: config.key,
          companyId: config.cid,
        }).testConnection(5_000)
    } catch {
      result = { ok: false, status: 'unreachable', httpStatus: null }
    }
    const message = result.status === 'ok'
      ? 'Anslutning OK — Accounted nåddes.'
      : result.status === 'unauthorized'
        ? `Accounted avvisade API-nyckeln (HTTP ${result.httpStatus ?? 401}).`
        : result.status === 'timeout'
          ? 'Timeout — Accounted svarade inte inom 5 sekunder.'
          : result.status === 'unreachable'
            ? 'Inte nådd — kunde inte ansluta till Accounted. Kontrollera OB_ACC_URL och nätverket.'
            : `Accounted svarade med HTTP ${result.httpStatus ?? '?'}.`
    const messageFields = result.status === 'ok'
      ? { message_code: API_MESSAGE_CODES.accountedTestOk } as const
      : result.status === 'unauthorized'
        ? { message_code: API_MESSAGE_CODES.accountedTestUnauthorized, message_params: { status: result.httpStatus ?? 401 } }
        : result.status === 'timeout'
          ? { message_code: API_MESSAGE_CODES.accountedTestTimeout }
          : result.status === 'unreachable'
            ? { message_code: API_MESSAGE_CODES.accountedTestUnreachable }
            : { message_code: API_MESSAGE_CODES.accountedTestHttpError, message_params: { status: result.httpStatus ?? '?' } }
    return {
      ok: result.ok,
      status: result.status,
      http_status: result.httpStatus,
      message,
      ...messageFields,
    }
  })

  // Onboarding-guide: endast för helt tom installation utan konfigurerade
  // env-nycklar. Produktion har butiker → guiden visas aldrig där. Avfärdad
  // status sparas i settings (ingen migration) så den inte återkommer.
  app.get('/api/onboarding', async () => {
    const [stores, accounted, dismissed, envKeysPresent] = await Promise.all([
      repo.listStoreSettings(),
      repo.getAccountedSettings(),
      repo.getOnboardingDismissed(),
      repo.hasAnyEnvKeys(),
    ])
    const accountedReady = accounted.complete
      && !isPlaceholderConfigValue(accounted.url)
      && !isPlaceholderConfigValue(accounted.cid)
      && envKeysPresent
    return {
      ok: true,
      show_wizard: stores.length === 0 && !envKeysPresent && !dismissed,
      stores_count: stores.length,
      env_keys_present: envKeysPresent,
      accounted_configured: accounted.complete,
      accounted_ready: accountedReady,
      dismissed,
    }
  })

  app.post('/api/onboarding/dismiss', async () => {
    await repo.dismissOnboarding('panel')
    return { ok: true, dismissed: true, show_wizard: false }
  })

  // Skanna om perioden — sync med since = butikens fönsterstart. Plockar
  // upp glipor (missade ordrar) utan att röra det som redan hanterats (dedupe).
  app.post('/api/settings/stores/:id/rescan', async (req, reply) => {
    const id = (req.params as { id: string }).id
    const stores = await repo.listStoreSettings()
    const s = stores.find((x) => x.id === id)
    if (!s) {
      return reply.code(404).send(withApiMessage(
        { ok: false, reason: 'store not found' },
        API_MESSAGE_CODES.commonStoreNotFound,
      ))
    }
    const since = s.order_cutoff
    if (!since) {
      return reply.code(400).send(withApiMessage(
        { ok: false, reason: 'store has no window start (order_cutoff) — set it first' },
        API_MESSAGE_CODES.storeWindowStartMissing,
      ))
    }
    if (!cfg.rescanStore) {
      return reply.code(503).send(withApiMessage(
        { ok: false, reason: 'rescan not supported in this mode' },
        API_MESSAGE_CODES.storeRescanUnsupported,
      ))
    }
    const res = await cfg.rescanStore(id, since)
    return { ok: res.ok, since, output: res.output.slice(-400) }
  })

  // globalt live/pausat-läge (kill-switch). PAUSAT = worker-syncen och
  // Stripe-insamlingen avslutar direkt utan ett enda externt anrop; panelen
  // (vyer + inställningar) fungerar kvar som vanligt.
  app.get('/api/bridge-mode', async () => ({ mode: await repo.getBridgeMode() }))
  app.post('/api/bridge-mode', async (req, reply) => {
    const body = (req.body ?? {}) as { mode?: string }
    if (body.mode !== 'live' && body.mode !== 'paused') {
      return reply.code(400).send(withApiMessage(
        { ok: false, reason: 'mode must be live or paused' },
        API_MESSAGE_CODES.bridgeModeInvalid,
      ))
    }
    await repo.setBridgeMode(body.mode, 'panel')
    return { ok: true, mode: body.mode }
  })

  // bokföringsläge (auto/approve). Saknas inställning = auto. Endast
  // exakt 'auto' eller 'approve' accepteras — allt annat nekas med 400.
  app.get('/api/settings/booking-mode', async () => ({ mode: await repo.getBookingMode() }))
  app.post('/api/settings/booking-mode', async (req, reply) => {
    const body = (req.body ?? {}) as { mode?: unknown }
    if (body.mode !== 'auto' && body.mode !== 'approve') {
      return reply.code(400).send(withApiMessage(
        { ok: false, reason: 'mode must be auto or approve' },
        API_MESSAGE_CODES.bookingModeInvalid,
      ))
    }
    await repo.setBookingMode(body.mode, 'panel')
    return { ok: true, mode: body.mode }
  })

  // Panelens språk (sv/en). Samma settings-mönster som booking_mode/timezone:
  // saknad rad = sv, ingen migration behövs. Svarar med språket så SPA:n kan
  // applicera det innan första vyn ritas.
  app.get('/api/settings/ui', async () => ({ language: await repo.getUiLanguage() }))
  app.post('/api/settings/ui', async (req, reply) => {
    const body = (req.body ?? {}) as { language?: unknown; lang?: unknown }
    const language = body.language ?? body.lang
    if (language !== 'sv' && language !== 'en') {
      return reply.code(400).send(withApiMessage(
        { ok: false, reason: 'language must be sv or en' },
        API_MESSAGE_CODES.uiInvalidLanguage,
      ))
    }
    await repo.setUiLanguage(language as UiLanguage, 'panel')
    return { ok: true, language }
  })

  // installationens tidszon — kalenderdagszonen för alla bokföringsdatum
  // (installationsnivå, inte per butik — se repo.getTimezone-dokumentationen).
  app.get('/api/timezone', async () => ({ tz: await repo.getTimezone() }))
  app.post('/api/timezone', async (req, reply) => {
    const body = (req.body ?? {}) as { tz?: string }
    if (!body.tz || !isValidTimeZone(body.tz)) {
      return reply.code(400).send(withApiMessage(
        { ok: false, reason: 'invalid IANA timezone (e.g. Europe/Stockholm)' },
        API_MESSAGE_CODES.timezoneInvalid,
        { example: 'Europe/Stockholm' },
      ))
    }
    await repo.setTimezone(body.tz, 'panel')
    return { ok: true, tz: body.tz }
  })

  // Global kontomappning: endast avvikelser sparas, saknad rad = dagens
  // standardkonto. Svarar i stabil nyckelordning så UI:t kan rendera utan att
  // känna till serverns gruppering eller standardvärden.
  app.get('/api/settings/account-mappings', async () => ({
    mappings: accountMappingList(await repo.getAccountMappings()),
  }))
  app.post('/api/settings/account-mappings', async (req, reply) => {
    const body = (req.body ?? {}) as { mappings?: unknown }
    const parsed = parseAccountMappingPatch(body.mappings)
    if (!parsed.ok) {
      const fieldErrors = parsed.errors.map((error) => ({
        key: error.key,
        ...apiMessage(
          accountMappingMessageCode(error.code),
          error.code === 'invalid_account'
            ? { account: error.account ?? '' }
            : { key: error.key },
        ),
      }))
      const first = parsed.errors[0]
      const topParams = parsed.code === 'empty'
        ? undefined
        : parsed.code === 'invalid_account'
          ? { key: first?.key ?? '', account: first?.account ?? '' }
          : { key: first?.key ?? '' }
      return reply.code(400).send({
        ok: false,
        reason: parsed.reason,
        ...apiMessage(accountMappingMessageCode(parsed.code), topParams),
        field_errors: fieldErrors,
      })
    }
    try {
      const res = await repo.updateAccountMappings(parsed.patch, 'panel')
      if (!res.ok) {
        const payload = withRepoMessage({ ok: false, reason: res.reason ?? 'account mapping update failed' })
        if (!('message_code' in payload)) {
          return reply.code(400).send({ ...payload, ...apiMessage(API_MESSAGE_CODES.accountMappingSaveFailed) })
        }
        return reply.code(400).send(payload)
      }
      const mappings = res.mappings ?? await repo.getAccountMappings()
      return { ok: true, mappings: accountMappingList(mappings) }
    } catch (e) {
      return reply.code(500).send({
        ok: false,
        reason: e instanceof Error ? e.message : String(e),
        ...apiMessage(API_MESSAGE_CODES.accountMappingSaveFailed),
      })
    }
  })

  // sync-status för onboardingens slutförandelänk. Samma data som
  // dashboarden, men eget tydligt JSON-svar för curl/UI.
  app.get('/api/sync-status', async () => ({ ok: true, ...(await repo.dashboard()) }))

  // "Kör sync nu": session + CSRF krävs via onRequest-hooken. 202 betyder
  // "försök registrerat" och requesten hålls aldrig öppen under rundan. Vid
  // samtidiga anrop kan barnets lås göra försöket skipped; panelens
  // /api/sync-status håller busy-statusen tills alla oavslutade rader är klara.
  app.post('/api/sync/run', async (_req, reply) => {
    if (!cfg.runSyncNow) {
      return reply.code(503).send(withApiMessage(
        { ok: false, error: 'sync not supported in this mode' },
        API_MESSAGE_CODES.syncUnsupported,
      ))
    }
    try {
      const res = await cfg.runSyncNow()
      if (!res.ok) {
        const busy = res.busy === true || res.error === MANUAL_SYNC_BUSY_ERROR
        return reply.code(busy ? 409 : 503).send(withApiMessage({
          ok: false,
          error: busy ? MANUAL_SYNC_BUSY_ERROR : (res.error ?? 'kunde inte starta sync'),
        }, busy ? API_MESSAGE_CODES.syncBusy : API_MESSAGE_CODES.syncStartFailed))
      }
      return reply.code(202).send({ ok: true, run_id: res.run_id })
    } catch {
      return reply.code(500).send(withApiMessage(
        { ok: false, error: 'kunde inte starta sync' },
        API_MESSAGE_CODES.syncStartFailed,
      ))
    }
  })

  // Statiskt SPA (index.html i panel/public) — efter alla API-rutter
  app.get('/', async (_req, reply) => {
    const fs = await import('node:fs')
    return reply.type('text/html; charset=utf-8').send(
      fs.readFileSync(new URL('./public/index.html', import.meta.url), 'utf8'),
    )
  })

  // baslinje-CSP + säkerhetsheaders på panelens svar. Inline
  // script/style behövs för den självständiga SPA:n; escapingen i index.html är
  // primärt XSS-skydd och CSP begränsar dessutom anslutningar till self.
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    )
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Referrer-Policy', 'no-referrer')
    return payload
  })

  return app
}

/** Starta panelen (worker-CLI använder detta). */
export async function startPanel(repo: PanelRepo, cfg: PanelConfig) {
  const app = buildPanelServer(repo, cfg)
  const host = cfg.host ?? '127.0.0.1'
  const port = cfg.port ?? 3001
  await app.listen({ host, port })
  return app
}
