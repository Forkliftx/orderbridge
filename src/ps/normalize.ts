/**
 * normalize.ts — normalisering av PS 1.6-ordrar till leverantörsneutralt, öre-exakt format.
 * PS:s order_rows saknar radtotaler: endast product_price/unit_price_tax_excl/incl + quantity.
 * Radtotal = unit_price × qty, exakt i heltalsaritmetik (inget avrundningssteg förrän jämförelse).
 */
import { toOre, toOreRound, MoneyParseError } from '../domain/money.js'
import { deriveRateBps, carrierRateBps, type VatRateBps } from '../domain/vat.js'
import { parsePsDate } from '../lib/seTime.js'

export interface NormalizedItem {
  psOrderDetailId: number
  name: string
  productReference: string | null
  quantity: number // PS 1.6 product_quantity är alltid heltal (decimalstöd finns i 1.7)
  unitPriceExclOre: number
  unitPriceInclOre: number
  totalExclOre: number
  totalInclOre: number
  rateBps: VatRateBps | null // null = oklar → avvikelse
}

export interface NormalizedPayment {
  psPaymentId: string
  orderReference: string
  paymentMethod: string
  transactionId: string | null
  amountOre: number
  currency: string
  paymentDate: Date
  raw: unknown
}

export interface NormalizedOrder {
  psOrderId: number
  reference: string | null
  currentState: number
  customerId: number
  currency: string
  totalPaidInclOre: number   // total_paid (det kunden betalat)
  totalPaidTaxExclOre: number
  totalProductsExclOre: number
  totalProductsInclOre: number
  totalShippingExclOre: number
  totalShippingInclOre: number
  totalDiscountOre: number  // total_discounts (inkl moms)
  carrierRateBps: VatRateBps | null
  dateAdd: Date
  /** PS date_upd — uppdateras vid statusändring (t.ex. order blir betald). Saknas i
   *  äldre raw-snapshots → faller tillbaka på dateAdd. */
  dateUpd: Date
  raw: unknown // immutable snapshot — sparas omodifierad i ps_orders.raw
  items: NormalizedItem[]
}

export class NormalizationError extends Error {
  constructor(readonly psOrderId: number, message: string) {
    super(`order ${psOrderId}: ${message}`)
  }
}

const int = (v: string | undefined, ctx: string): number => {
  const n = Number(v)
  if (!Number.isInteger(n) || n < 0) throw new Error(`ogiltigt heltal ${ctx}: ${JSON.stringify(v)}`)
  return n
}

/** Valuta-kontext för normaliseringen. PS skickar id_currency (heltal), inte ISO.
 *  currencyById = PS /currencies-mappningen (id → iso_code) som Ps16Client hämtar.
 *  Saknas id_currency i raw (äldre fixture) → butikens konfigurerade valuta (default SEK).
 *  Finns id_currency men mappningen saknar id → 'UNKNOWN:<id>' (fail-closed: valideringen
 *  ser då en valuta som skiljer sig från butikens → röd currency_mismatch, aldrig tyst SEK). */
export interface CurrencyContext {
  currencyById?: Map<string, string>
  defaultCurrency?: string
}

function resolveCurrency(rawId: unknown, ctx?: CurrencyContext): string {
  const def = (ctx?.defaultCurrency ?? 'SEK').toUpperCase()
  if (rawId === undefined || rawId === null || rawId === '') return def
  const id = String(rawId)
  const iso = ctx?.currencyById?.get(id)
  return iso ? iso.toUpperCase() : `UNKNOWN:${id}`
}

/**
 * Normalisera EN PS 1.6-order (objekt ur GET /orders JSON).
 * Kastar NormalizationError vid strukturella fel — importen fångar och flaggar (röd avvikelse),
 * den tappar ALDRIG data tyst.
 */
export function normalizePs16Order(o: Record<string, unknown>, currencyCtx?: CurrencyContext): NormalizedOrder {
  const id = int(String(o.id), 'id')
  const fail = (m: string): never => { throw new NormalizationError(id, m) }
  const num = <K extends string>(k: K): number => {
    const v = o[k]
    if (typeof v !== 'string' && typeof v !== 'number') fail(`field ${k} missing`)
    try { return toOre(v as string | number) } catch { return fail(`field ${k}: invalid amount ${JSON.stringify(v)}`) }
  }
  const rows = ((o.associations as Record<string, unknown> | undefined)?.order_rows ?? []) as Record<string, unknown>[]
  if (rows.length === 0) fail('associations.order_rows saknas')

  const items: NormalizedItem[] = rows.map((r) => {
    const row = r as Record<string, unknown>
    const qty = int(String(row.product_quantity), 'product_quantity')
    // PS 1.6: product_price kan bära 6 decimaler ("26.999852", pre-ecotax/pre-rabatt) —
    // enhetspriser avrundas till öre; unit_price_tax_excl är det faktiska priset, inte product_price.
    // Ordertotaler tolkas fortfarande strikt (toOre) i orderobjektet — radsummor jämförs med tolerans.
    let unitExcl: number, unitIncl: number
    try {
      unitExcl = toOreRound(String(row.unit_price_tax_excl ?? row.product_price ?? ''))
      unitIncl = toOreRound(String(row.unit_price_tax_incl ?? ''))
    } catch { return fail(`rad ${String(row.id)}: ogiltiga priser (exkl=${JSON.stringify(row.unit_price_tax_excl ?? row.product_price)}, inkl=${JSON.stringify(row.unit_price_tax_incl)})`) }
    return {
      psOrderDetailId: int(String(row.id), 'order_row.id'),
      name: String(row.product_name ?? ''),
      productReference: row.product_reference ? String(row.product_reference) : null,
      quantity: qty,
      unitPriceExclOre: unitExcl,
      unitPriceInclOre: unitIncl,
      totalExclOre: unitExcl * qty,
      totalInclOre: unitIncl * qty,
      rateBps: deriveRateBps(unitIncl, unitExcl),
    }
  })

  return {
    psOrderId: id,
    reference: o.reference ? String(o.reference) : null,
    currentState: int(String(o.current_state), 'current_state'),
    customerId: int(String(o.id_customer), 'id_customer'),
    currency: resolveCurrency(o.id_currency, currencyCtx), // PS:ns faktiska order-valuta (id_currency → ISO)
    totalPaidInclOre: num('total_paid'),
    totalPaidTaxExclOre: num('total_paid_tax_excl'),
    totalProductsExclOre: num('total_products'),
    totalProductsInclOre: num('total_products_wt'),
    totalShippingExclOre: num('total_shipping_tax_excl'),
    totalShippingInclOre: num('total_shipping_tax_incl'),
    totalDiscountOre: num('total_discounts'),
    carrierRateBps: carrierRateBps(typeof o.carrier_tax_rate === 'string' ? o.carrier_tax_rate : null),
    dateAdd: parsePsDate(o.date_add),
    // PS sätter date_upd vid varje uppdatering (inkl. betalstatus).
    // Samma explicita UTC-tolkning som date_add (parsePsDate).
    dateUpd: o.date_upd ? parsePsDate(o.date_upd) : parsePsDate(o.date_add),
    raw: o, // immutable: pekar på det parsade svaret, sparas som JSONB
    items,
  }
}

/** Normalisera PS 1.6 order_payments-rader (hämtade per order_reference). */
export function normalizePs16Payments(ps: unknown, currencyCtx?: CurrencyContext): NormalizedPayment[] {
  if (!Array.isArray(ps)) throw new Error('order_payments: ogiltigt svar (ej array)')
  return ps.map((p) => {
    const r = p as Record<string, unknown>
    return {
      psPaymentId: String(r.id),
      orderReference: String(r.order_reference),
      paymentMethod: String(r.payment_method ?? ''),
      transactionId: r.transaction_id ? String(r.transaction_id) : null,
      amountOre: toOre(String(r.amount ?? '')),
      currency: resolveCurrency(r.id_currency, currencyCtx), // betalningsradens valuta
      paymentDate: parsePsDate(r.date_add),
      raw: r,
    }
  })
}
