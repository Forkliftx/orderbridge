/**
 * Ps16Client.ts — PrestaShop 1.6 Webservice-implementation (read-only).
 * PS Webservice svarar XML som standard; &output_format=JSON ger JSON.
 */
import type { PrestaShopClient, FetchOrdersQuery, FetchOrdersResult, OrderNormalizationFailure } from './PrestaShopClient.js'
import type { NormalizedOrder, NormalizedPayment, CurrencyContext } from './normalize.js'
import { normalizePs16Order, normalizePs16Payments } from './normalize.js'

const REQUEST_TIMEOUT_MS = 30_000
const MAX_ATTEMPTS = 2
const RETRY_BASE_DELAY_MS = 250
const DEFAULT_ORDERS_PAGE_SIZE = 100
// Skyddsräcke mot en server som fortsätter returnera fulla sidor utan slut.
const MAX_ORDER_PAGES = 1_000

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const parseOrderId = (v: unknown): number | null => {
  const n = Number(v)
  return Number.isInteger(n) && n >= 0 ? n : null
}

const parseRawDate = (v: unknown): Date | null => {
  if (v === undefined || v === null || v === '') return null
  const d = new Date(String(v))
  return Number.isFinite(d.getTime()) ? d : null
}

/** Om de fält som styr fönstret/statusen redan går att läsa och uppenbart ligger
 *  utanför frågan ska en senare normaliseringsmiss inte skapa en falsk felrad. */
function rawClearlyOutOfScope(raw: Record<string, unknown>, q: FetchOrdersQuery): boolean {
  const state = Number(raw.current_state)
  if (Number.isInteger(state) && !q.paidStateIds.includes(state)) return true
  const dateAdd = parseRawDate(raw.date_add)
  const dateUpd = raw.date_upd ? parseRawDate(raw.date_upd) : dateAdd
  if (q.from && dateAdd && dateAdd < q.from) return true
  if (q.to && dateAdd && dateAdd > q.to) return true
  if (q.since && dateUpd && dateUpd < q.since) return true
  return false
}

export interface Ps16Config {
  url: string          // t.ex. https://example-shop.se
  apiKey: string       // PS-nyckeln; klienten gör endast GET-anrop
  currencyIso: string  // butikens konfigurerade valuta (stores.currency) — normaliseringens default
}

export class Ps16Client implements PrestaShopClient {
  constructor(private cfg: Ps16Config) {}

  /**
   * PS 1.6 orders/payments skickar id_currency (heltal) och ingen ISO-kod.
   * /currencies ger id → iso_code; hämtas EN gång per klient (en gång per
   * sync-runda) och cachas i minnet.
   * Fel/oväntat svar ⇒ tom mapp (inte krasch): en order med id_currency får då
   * 'UNKNOWN:<id>' och blockeras av currency_mismatch (fail-closed), medan
   * legacy-rader utan id_currency faller tillbaka på butiksvalutan.
   */
  private currenciesPromise: Promise<Map<string, string>> | null = null

  private loadCurrencies(): Promise<Map<string, string>> {
    if (!this.currenciesPromise) {
      this.currenciesPromise = (async () => {
        const map = new Map<string, string>()
        try {
          const json = (await this.get('currencies', { display: 'full' })) as {
            currencies?: Array<{ id?: string | number; iso_code?: string }>
          }
          for (const c of json.currencies ?? []) {
            if (c.id !== undefined && c.id !== null && c.iso_code) {
              map.set(String(c.id), String(c.iso_code).toUpperCase())
            }
          }
        } catch (e) {
          console.error(`PS /currencies kunde ej hämtas (valutakod okänd — fail-closed): ${e instanceof Error ? e.message : e}`)
        }
        return map
      })()
    }
    return this.currenciesPromise
  }

  private async currencyContext(): Promise<CurrencyContext> {
    return {
      currencyById: await this.loadCurrencies(),
      defaultCurrency: this.cfg.currencyIso,
    }
  }

  /** GET mot PS webservice med Basic-auth + JSON-format; fel med kroppstympning. */
  private async get(resource: string, params: Record<string, string>): Promise<unknown> {
    const endpoint = `${this.cfg.url}/api/${resource}`
    const qs = new URLSearchParams({ output_format: 'JSON', ...params })
    const url = `${endpoint}?${qs}`
    const headers = { Authorization: 'Basic ' + Buffer.from(`${this.cfg.apiKey}:`).toString('base64') }

    for (let attempt = 1; ; attempt++) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, REQUEST_TIMEOUT_MS)

      let res: Response
      try {
        res = await fetch(url, { headers, signal: controller.signal })
      } catch (e) {
        clearTimeout(timer)
        // PS-klienten är read-only (GET), så timeout/nätverksfel kan säkert göras om.
        if (timedOut) {
          if (attempt < MAX_ATTEMPTS) {
            await wait(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
            continue
          }
          throw new Error(`PS ${resource} timeout after ${REQUEST_TIMEOUT_MS} ms: ${endpoint}`)
        }
        if (attempt < MAX_ATTEMPTS) {
          await wait(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
          continue
        }
        throw new Error(`PS ${resource} network error after ${MAX_ATTEMPTS} attempts: ${endpoint}: ${e instanceof Error ? e.message : String(e)}`)
      }
      clearTimeout(timer)

      if (!res.ok) {
        // Endast 5xx/timeout/nätverksfel retryas; 4xx (inkl. 401/403/404) är inte transienta.
        if (res.status >= 500 && attempt < MAX_ATTEMPTS) {
          await res.body?.cancel().catch(() => {})
          await wait(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
          continue
        }
        const body = await res.text().catch(() => '')
        throw new Error(`PS ${resource} HTTP ${res.status}: ${body.slice(0, 200)}`)
      }
      return res.json()
    }
  }

  async fetchOrders(q: FetchOrdersQuery): Promise<NormalizedOrder[]> {
    return (await this.fetchOrdersWithFailures(q)).orders
  }

  /** Som fetchOrders, men returnerar även ordrar som inte kunde normaliseras.
   *  Workern sparar dem som normalization_error i panelen i stället för att tappa dem.
   *
   *  Pagineringen läser HELA listan (en gammal order som uppdateras sent kan
   *  ligga långt utanför senaste sidan; misslyckas en sida kastar vi och
   *  vattenmärket kan aldrig passera en missad order), och normaliseringsfel per
   *  order samlas separat så en korrupt order kraschar
   *  aldrig hela syncen — den blir en synlig normalization_error-rad. */
  async fetchOrdersWithFailures(q: FetchOrdersQuery): Promise<FetchOrdersResult> {
    // PS 1.6 vägrar filter på current_state/date_add/date_upd (felkod 32/38), men stödjer
    // sort=[id_DESC] och paginering via limit=offset,antal.
    const pageSize = Number.isInteger(q.limit) && (q.limit as number) > 0
      ? (q.limit as number)
      : DEFAULT_ORDERS_PAGE_SIZE
    const out: NormalizedOrder[] = []
    const seenIds = new Set<string>()
    const normalizationErrors: OrderNormalizationFailure[] = []
    let currencyCtx: CurrencyContext | null = null
    let offset = 0
    let pageNo = 0

    for (;;) {
      const filters: Record<string, string> = {
        display: 'full',
        sort: '[id_DESC]',
        // Första sidan behåller limit=N (offset 0); följande sidor använder offset,antal.
        limit: offset === 0 ? String(pageSize) : `${offset},${pageSize}`,
      }
      if (q.orderId) filters['filter[id]'] = String(q.orderId)
      const json = (await this.get('orders', filters)) as { orders?: Record<string, unknown>[] }
      const page = json.orders ?? []
      pageNo++
      currencyCtx ??= await this.currencyContext()

      let fresh = 0
      for (const raw of page) {
        const rawId = String(raw.id)
        if (seenIds.has(rawId)) continue
        seenIds.add(rawId)
        fresh++
        // Rader klart utanför fönstret normaliseras inte alls (de är inte
        // normaliseringsfel — de ska aldrig synas som felrader i panelen).
        if (rawClearlyOutOfScope(raw, q)) continue
        try {
          const order = normalizePs16Order(raw, currencyCtx)
          if (!q.paidStateIds.includes(order.currentState)) continue
          // Inkrementellt fönster på date_upd — en order som skapas/efterregistreras
          // med gammalt date_add (eller blir betald sent) har nytt date_upd och fångas.
          if (q.since && order.dateUpd < q.since) continue
          // Fönsterreglerna gäller fortfarande date_add.
          if (q.from && order.dateAdd < q.from) continue
          if (q.to && order.dateAdd > q.to) continue
          out.push(order)
        } catch (e) {
          // En order som inte kan normaliseras blir en synlig normalization_error
          // (med raw för panelen) i stället för att tyst begravas av vattenmärket.
          const error = e instanceof Error ? e.message : String(e)
          const psOrderId = parseOrderId(raw.id)
          normalizationErrors.push({ psOrderId, raw, error })
          console.error(`PS-order ${psOrderId ?? String(raw.id ?? '<okant>')} kunde ej normaliseras: ${error}`)
        }
      }

      // PS 1.6 returnerar ingen total; en sida kortare an sidstorleken ar sista sidan.
      if (page.length < pageSize) break

      if (fresh === 0) {
        const msg = `PS orders: full sida ${pageNo} (${pageSize} ordrar, offset ${offset}) gav inga nya ordrar — pagineringen kan inte fortsatta och hamtningen ar trunkerad (vattenmarketet rors inte)`
        console.error(msg)
        throw new Error(msg)
      }
      if (pageNo >= MAX_ORDER_PAGES) {
        const msg = `PS orders: full sida ${pageNo} men sakerhetsgransen ${MAX_ORDER_PAGES} sidor ar nadd — hamtningen ar trunkerad (vattenmarketet rors inte)`
        console.error(msg)
        throw new Error(msg)
      }
      offset += page.length
    }

    return { orders: out.sort((a, b) => b.psOrderId - a.psOrderId), normalizationErrors }
  }

  async fetchPayments(orderReference: string): Promise<NormalizedPayment[]> {
    const json = (await this.get('order_payments', {
      'filter[order_reference]': orderReference,
      display: 'full',
    })) as { order_payments?: unknown[] }
    return normalizePs16Payments(json.order_payments ?? [], await this.currencyContext())
  }

  /** Kunduppgifter (orders-resursen saknar namn/e-post). */
  async fetchCustomer(psCustomerId: number): Promise<{ name: string; email: string | null }> {
    const json = (await this.get('customers', {
      'filter[id]': String(psCustomerId),
      display: 'full',
    })) as { customers?: Array<{ firstname?: string; lastname?: string; email?: string }> }
    const c = json.customers?.[0]
    return {
      name: c ? `${c.firstname ?? ''} ${c.lastname ?? ''}`.trim() || `Kund ${psCustomerId}` : `Kund ${psCustomerId}`,
      email: c?.email || null,
    }
  }

  /** Leveransland (ISO-kod): address → id_country → countries.iso_code. Tveksamhet → null (gul flagga). */
  async fetchDeliveryCountry(addressId: number): Promise<string | null> {
    try {
      const addr = (await this.get('addresses', {
        'filter[id]': String(addressId), display: 'full',
      })) as { addresses?: Array<{ id_country?: string }> }
      const countryId = Number(addr.addresses?.[0]?.id_country ?? 0)
      if (!countryId) return null
      const country = (await this.get('countries', {
        'filter[id]': String(countryId), display: 'full',
      })) as { countries?: Array<{ iso_code?: string }> }
      return country.countries?.[0]?.iso_code ?? null
    } catch {
      return null // tveksamhet = null = gul flagga, aldrig gissning
    }
  }

  /** Full leveransadress (jsonb-shape, direkt sparbar i ps_orders.delivery_address). */
  async fetchDeliveryAddress(addressId: number): Promise<{
    address1: string; address2: string | null; postcode: string; city: string;
    country: string | null; phone: string | null; alias: string | null;
    company: string | null; vat_number: string | null;
  } | null> {
    try {
      const addr = (await this.get('addresses', {
        'filter[id]': String(addressId), display: 'full',
      })) as { addresses?: Array<Record<string, string>> }
      const a = addr.addresses?.[0]
      if (!a) return null
      const countryId = Number(a.id_country ?? 0)
      let country: string | null = null
      if (countryId) {
        const c = (await this.get('countries', { 'filter[id]': String(countryId), display: 'full' })) as { countries?: Array<{ iso_code?: string }> }
        country = c.countries?.[0]?.iso_code ?? null
      }
      return {
        address1: a.address1 ?? '',
        address2: a.address2 || null,
        postcode: a.postcode ?? '',
        city: a.city ?? '',
        country,
        phone: a.phone || a.phone_mobile || null,
        alias: a.alias || null,
        // PS 8.2 utelämnar tomma fält ur JSON-svaret helt (PS 1.6 skickar tomma
        // strängar). `|| null` hanterar både saknad nyckel (undefined) och ''.
        company: a.company || null,
        vat_number: a.vat_number || null,
      }
    } catch {
      return null // tveksamhet = null, aldrig gissning
    }
  }
}
