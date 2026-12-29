/**
 * AccountedClient.ts — HTTP-klient mot Accounted /api/v1.
 * Kärnegenskaper:
 *  - Obligatorisk Idempotency-Key på alla POST (format: orderbridge:<store>:<order>[:vN]).
 *  - Retry: timeout/5xx med SAMMA nyckel (Accounted replays svaret — gratis dubblettskydd).
 *    409 IDEMPOTENCY_KEY_REUSE = programmeringsfel → kastas hårt, aldrig ny nyckel.
 *  - verify-before-create: getInvoice/getCustomers för omföring och dedup-kontroller.
 *  - Fel typas: AccountedError med HTTP-status + kod, pipelinen bestämmer blocked vs retry.
 */
import type { InvoicePreview } from '../domain/classify.js'

export class AccountedError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string | null,
    readonly details: unknown,
    message: string,
  ) {
    super(message)
  }
  /** true = värt att försöka igen med samma idempotensnyckel (nätverksfel/5xx/timeout). */
  get retryable(): boolean {
    return this.httpStatus >= 500 || this.httpStatus === 429 || this.httpStatus === 409 // 409 reuse = nej egentligen; se classifyRetry
  }
  get isReuse(): boolean { return this.httpStatus === 409 && this.code === 'IDEMPOTENCY_KEY_REUSE' }
}

export interface AccountedConfig {
  baseUrl: string      // API-bas-URL, t.ex. http://localhost:3000/api/v1
  apiKey: string       // gnubok_sk_… (invoices:draft-scope)
  companyId: string
}

export interface AccountedCustomer {
  id: string
  name: string
  email: string | null
}

/**
 * Adressfält för kundskapande.
 * Accounteds POST /customers accepterar dessa fält:
 * address_line1, address_line2, postal_code, city, country — alla valfria.
 * OrderBridge fyller dem från PS-orderns leveransadress (för privatkunder i
 * PrestaShop är leverans- = fakturaadress). Skickas ENDAST vid kundSKAPELSE:
 * befintliga kunder ändras inte av ordinarie export.
 */
export interface AccountedCustomerAddressInput {
  address_line1?: string | null
  address_line2?: string | null
  postal_code?: string | null
  city?: string | null
  country?: string | null
}

export interface AccountedInvoice {
  id: string
  status: string
  invoiceNumber: string | null
}

/** Fullständig faktura (GET /invoices/:id?expand=items) — snake_case som API:et. */
export interface AccountedInvoiceFull {
  id: string
  status: string
  invoice_number: string | null
  currency: string | null
  vat_treatment: string | null
  delivery_country: string | null
  subtotal: number
  vat_amount: number
  total: number
  items?: Array<{ vat_rate: number | null; line_total: number; vat_amount?: number | null; line_type: string | null }>
}

/** Resultat från panelens lätta anslutningstest (inga retries, inga skrivningar). */
export interface AccountedConnectionTestResult {
  ok: boolean
  status: 'ok' | 'unauthorized' | 'timeout' | 'unreachable' | 'http_error'
  httpStatus: number | null
}

interface RequestOptions {
  method: 'GET' | 'POST' | 'DELETE'
  path: string
  idempotencyKey?: string
  body?: unknown
  query?: Record<string, string>
  dryRun?: boolean
  timeoutMs?: number
}

export class AccountedClient {
  constructor(private cfg: AccountedConfig) {}

  private endpoint(path: string, query?: Record<string, string>, dryRun = false): string {
    const qs = new URLSearchParams(query ?? {})
    if (dryRun) qs.set('dry_run', 'true')
    return `${this.cfg.baseUrl}/companies/${this.cfg.companyId}${path}${qs.size ? `?${qs}` : ''}`
  }

  private authorizationHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.cfg.apiKey}` }
  }

  private async request<T>(o: RequestOptions, attempt = 1): Promise<T> {
    const url = this.endpoint(o.path, o.query, o.dryRun)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), o.timeoutMs ?? 15_000)
    let res: Response
    try {
      res = await fetch(url, {
        method: o.method,
        headers: {
          ...this.authorizationHeaders(),
          ...(o.body && !(o.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
          ...(o.idempotencyKey ? { 'Idempotency-Key': o.idempotencyKey } : {}),
        },
        body: o.body instanceof FormData ? o.body : (o.body ? JSON.stringify(o.body) : undefined),
        signal: controller.signal,
      })
    } catch (e) {
      clearTimeout(timer)
      // Nätverksfel/timeout: ett retry kan komma fram server-side utan att vi ser svaret —
      // SAMMA idempotensnyckel på nästa försök garanterar ingen dubblett.
      if (attempt < 3) return this.request<T>(o, attempt + 1)
      throw new AccountedError(0, 'NETWORK', String(e), `network error towards Accounted: ${String(e)}`)
    }
    clearTimeout(timer)
    const json = (await res.json().catch(() => null)) as
      | { data?: unknown; error?: { code?: string; message?: string; details?: unknown } }
      | null

    if (!res.ok) {
      const code = json?.error?.code ?? null
      const err = new AccountedError(
        res.status,
        code,
        json?.error?.details ?? null,
        json?.error?.message ?? `HTTP ${res.status}`,
      )
      // 5xx/429: värd ett nytt försök med samma nyckel (servern kan ha hunnit skriva)
      if ((res.status >= 500 || res.status === 429) && attempt < 3) return this.request<T>(o, attempt + 1)
      throw err
    }
    return (json?.data ?? json) as T
  }

  /**
   * Lättviktigt autentiserat GET (limit=1) för panelens "Testa anslutning".
   * Medvetet utan retries och utan att ändra produktionsklientens request()-
   * beteende. Fel mappas till tydliga kategorier — aldrig råa svar som kan
   * innehålla hemligheter.
   */
  async testConnection(timeoutMs = 5_000): Promise<AccountedConnectionTestResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(this.endpoint('/invoices', { limit: '1' }), {
        method: 'GET',
        headers: this.authorizationHeaders(),
        signal: controller.signal,
      })
      await res.text().catch(() => '')
      if (res.ok) return { ok: true, status: 'ok', httpStatus: res.status }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, status: 'unauthorized', httpStatus: res.status }
      }
      return { ok: false, status: 'http_error', httpStatus: res.status }
    } catch (e) {
      const name = typeof e === 'object' && e !== null ? (e as { name?: string }).name : undefined
      const timedOut = controller.signal.aborted || name === 'AbortError'
      return { ok: false, status: timedOut ? 'timeout' : 'unreachable', httpStatus: null }
    } finally {
      clearTimeout(timer)
    }
  }

  // ── Kunder ─────────────────────────────────────────────────────────────
  /** Sök kunder på namn — ?search= söker inte på e-post. */
  async searchCustomers(term: string): Promise<AccountedCustomer[]> {
    const rows = await this.request<AccountedCustomer[]>({ method: 'GET', path: '/customers', query: { search: term } })
    return rows ?? []
  }

  /** Skapa kund. customer_type är obligatoriskt. */
  // Adressen skickas bara vid skapelse; matchning av befintlig kund rör inget.
  async createCustomer(input: {
    name: string
    email?: string | null
    customer_type: 'individual' | 'swedish_business' | 'eu_business' | 'non_eu_business'
    address_line1?: string | null
    address_line2?: string | null
    postal_code?: string | null
    city?: string | null
    country?: string | null
  }, idempotencyKey: string, dryRun = false): Promise<AccountedCustomer> {
    return this.request<AccountedCustomer>({
      method: 'POST', path: '/customers', body: input, idempotencyKey, dryRun,
    })
  }

  // ── Fakturor ──────────────────────────────────────────────────────────
  /** Skapa fakturautkast från preview (ore → decimaler här, ENDA flytals-punkten, mot wire-formatet). */
  async createDraftInvoice(
    preview: InvoicePreview,
    input: {
      customer_id: string
      invoice_date: string
      due_date: string
      notes?: string
      your_reference?: string
      invoice_marking?: string
      // Adressfälten är valfria (string | null | undefined). undefined utelämnas
      // helt ur JSON:en — Accounteds API avvisar
      // explicit null i address_line2 i praktiken (trots typen "string | null").
      delivery_address?: {
        name: string | null
        address_line1?: string | null
        address_line2?: string | null
        postal_code?: string | null
        city?: string | null
        country?: string | null
      } | null
    },
    idempotencyKey: string,
    dryRun = false,
  ): Promise<AccountedInvoice> {
    const body = {
      customer_id: input.customer_id,
      invoice_date: input.invoice_date,
      due_date: input.due_date,
      currency: preview.currency,
      delivery_country: preview.delivery_country ?? undefined,
      delivery_address: input.delivery_address ?? undefined,
      notes: input.notes,
      your_reference: input.your_reference,
      invoice_marking: input.invoice_marking,
      items: preview.lines.map((l) => ({
        description: l.description,
        quantity: l.quantity,
        unit: l.unit,
        unit_price: l.unit_price / 100,  // öre → kronor (wire-format, enda flytals-konverteringen)
        vat_rate: l.vat_rate,
      })),
    }
    return this.request<AccountedInvoice>({
      method: 'POST', path: '/invoices', body, idempotencyKey, dryRun,
    })
  }

  /** Hämta en befintlig faktura (verify-before-retry/retransfer). */
  async getInvoice(invoiceId: string): Promise<AccountedInvoiceFull | null> {
    try {
      return await this.request<AccountedInvoiceFull>({ method: 'GET', path: `/invoices/${invoiceId}`, query: { expand: 'items' } })
    } catch (e) {
      // Endast 404 betyder att fakturan verkligen saknas → null.
      // 400 (session-/validerings-/formatfel) och alla andra fel kastas, så att
      // status-verify inte tolkar felet som att utkastet tagits bort och gör en
      // ny auto-retransfer med ny nyckel (risk för dubbelfaktura). Ett kastat
      // fel avbryter sync för ordern och försöks igen nästa runda.
      if (e instanceof AccountedError && e.httpStatus === 404) return null
      throw e
    }
  }

  /** Lista fakturor med filter (omföringsverifiering: finns utkastet kvar?). */
  /** Skapa DRAFT-verifikat. Committa med commitJournalEntry. */
  async createJournalEntry(body: {
    fiscal_period_id: string
    entry_date: string
    description: string
    /** vat_code på en kostnadsrad = omvänd skattskyldighet: servern lägger
     *  fiktiva moms- och underlagsrader automatiskt (ruta 21-underlag + 30/48). */
    lines: Array<{ account_number: string; debit_amount: number; credit_amount: number; line_description?: string; vat_code?: { kind: 'eu_goods' | 'eu_services' | 'non_eu_services' | 'domestic_services'; rate: number } }>
  }, idempotencyKey: string, dryRun = false): Promise<{ id: string; status: string; voucher_series: string; voucher_number: number }> {
    return this.request({ method: 'POST', path: '/journal-entries', body, idempotencyKey, dryRun })
  }

  /** Committa ett draft-verifikat (allokerar verifikationsnummer, postar). */
  async commitJournalEntry(journalEntryId: string, idempotencyKey: string, dryRun = false): Promise<{ id: string; status: string; voucher_label?: string }> {
    return this.request({ method: 'POST', path: `/journal-entries/${journalEntryId}/commit`, body: {}, idempotencyKey, dryRun })
  }

  /** Lista bokföringsperioder — hittar perioden ett datum tillhör.
   *  API:t svarar {data:{fiscal_periods:[...]}}; request() unwrappar data, så här
   *  återstår {fiscal_periods:[...]} — vi plockar ut arrayen så att anropare
   *  får en lista i stället för wrapper-objektet. */
  async listFiscalPeriods(): Promise<Array<{ id: string; period_start: string; period_end: string; status: string }>> {
    const res = await this.request<{ fiscal_periods?: Array<{ id: string; period_start: string; period_end: string; status: string }> }>({ method: 'GET', path: '/fiscal-periods' })
    return res?.fiscal_periods ?? []
  }

  /** Sök banktransaktioner (oboktade) för att hitta payout-radens landning på 1930.
   *  OBS: request() unwrappar redan {data:...} — returen är SJÄLVA arrayen,
   *  inte {data:[...]}. */
  async listTransactions(query: { status?: 'booked' | 'unbooked'; date_from?: string; date_to?: string; search?: string; limit?: number }): Promise<Array<{ id: string; date: string; amount: number; description: string | null; journal_entry_id: string | null }>> {
    const qs = new URLSearchParams()
    if (query.status) qs.set('status', query.status)
    if (query.date_from) qs.set('date_from', query.date_from)
    if (query.date_to) qs.set('date_to', query.date_to)
    if (query.search) qs.set('search', query.search)
    qs.set('limit', String(query.limit ?? 100))
    const rows = await this.request<Array<{ id: string; date: string; amount: number; description: string | null; journal_entry_id: string | null }>>({ method: 'GET', path: '/transactions', query: Object.fromEntries(qs) })
    return rows ?? []
  }

  /** Länka bankrad till redan postat verifikat (ingen ny bokföring). */
  async linkTransactionToJournalEntry(transactionId: string, journalEntryId: string, idempotencyKey: string, dryRun = false): Promise<Record<string, unknown>> {
    return this.request({ method: 'POST', path: `/transactions/${transactionId}/link-journal-entry`, body: { journal_entry_id: journalEntryId }, idempotencyKey, dryRun })
  }

  /** Upload av underlagsdokument till WORM-arkivet (multipart). Returnerar dokument-id. */
  async uploadDocument(fileName: string, pdf: Buffer, idempotencyKey: string, dryRun = false): Promise<{ id: string }> {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), fileName)
    return this.request<{ id: string }>({ method: 'POST', path: '/documents', body: form, idempotencyKey, dryRun })
  }

  /** Länka uppladdat dokument till ett verifikat (journal entry). */
  async linkDocument(documentId: string, journalEntryId: string, idempotencyKey: string, dryRun = false): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>({ method: 'POST', path: `/documents/${documentId}/link`, body: { journal_entry_id: journalEntryId }, idempotencyKey, dryRun })
  }

  /** mark-sent: utfärdar fakturan (F-nummer, status sent) UTAN att maila kunden — för leverans utanför Accounted (PS skickar sin kopia). */
  async markSent(invoiceId: string, idempotencyKey: string, dryRun = false): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>({ method: 'POST', path: `/invoices/${invoiceId}/mark-sent`, body: {}, idempotencyKey, dryRun })
  }

  /** mark-paid: sätter fakturan betald + bokför betalningen (custom lines = konteringen). */
  async markPaid(invoiceId: string, body: { payment_date?: string; lines: Array<{ account_number: string; debit_amount: number; credit_amount: number; line_description: string }> }, idempotencyKey: string, dryRun = false): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>({ method: 'POST', path: `/invoices/${invoiceId}/mark-paid`, body, idempotencyKey, dryRun })
  }

  async listInvoices(query: Record<string, string>): Promise<AccountedInvoice[]> {
    const rows = await this.request<AccountedInvoice[]>({ method: 'GET', path: '/invoices', query })
    return rows ?? []
  }
}

/**
 * Kundmatchning: e-post är signal, (store, ps_customer) är identitet.
 * Strategi: sök på NAMN → exakt e-post-träff verifierar; annars skapa kund och mappa.
 * Returnerar {customer, created} — mappningen (store, ps_customer_id) sköts av sink.
 */
export async function matchOrCreateCustomer(
  client: AccountedClient,
  ps: {
    name: string
    email: string | null
    customer_type: 'individual' | 'swedish_business' | 'eu_business' | 'non_eu_business'
    // Adressfält skickas endast vid skapelse; befintliga kunder ändras inte.
    address?: AccountedCustomerAddressInput
  },
  idempotencyKey: string,
  dryRun = false,
): Promise<{ customer: AccountedCustomer; created: boolean }> {
  const hits = await client.searchCustomers(ps.name)
  if (ps.email) {
    const exact = hits.find((h) => !!ps.email && (h.email ?? '').toLowerCase() === ps.email.toLowerCase())
    if (exact) return { customer: exact, created: false }
  }
  // Ingen säker match: skapa (idempotent — replay vid retry).
  // Adressen sprids endast hit: en TRÄFF på befintlig kund lämnas orörd.
  const customer = await client.createCustomer(
    { name: ps.name, email: ps.email ?? undefined, customer_type: ps.customer_type, ...ps.address },
    idempotencyKey,
    dryRun,
  )
  return { customer, created: true }
}
