/**
 * classify.ts — momsklassificering, fraktrad, snapshot och fakturaförhandsgranskning.
 *
 * Regler:
 *  - Sats per rad är redan härledd (vat.ts). Oklar sats blockerar redan i valideringen.
 *  - Frakt blir EN EGEN RAD med orderns fraktmoms (carrier_tax_rate).
 *  - Rabatt: PS 1.6 bakar radrabatt i product_price; order-rabatt (total_discounts>0 med
 *    intakta radpriser) fördelas pro rata (exakt heltalsfördelning, rest-öre till dyraste raden).
 *    En differens som inte går ihop är en avvikelse — ALDRIG en tyst justering.
 *  - Land: leveransland utanför SE ⇒ samtliga rader export 0 % ENDAST för bekräftade 0 %-underlag
 *    (PS:s NOK-orders bär redan 0 % i priserna); annars gul flagga för manuell koll.
 *  - Snapshot: hela bedömningen (rad, sats, underlag, momsbelopp, grunder) fryses som JSONB —
 *    historiska fakturor påverkas ALDRIG av senare ändringar.
 */
import type { NormalizedOrder } from '../ps/normalize.js'
import { vatAmountOre, type VatRateBps } from './vat.js'
import type { Discrepancy } from './validation.js'

export interface ClassifiedLine {
  kind: 'product' | 'shipping' | 'discount'
  description: string
  quantity: number
  unitPriceExclOre: number
  lineTotalExclOre: number
  rateBps: VatRateBps
  vatAmountOre: number
  lineTotalInclOre: number
  basis: string // mänsklig grund: "unit_price_tax_excl×qty" | "total_shipping_tax_excl" | "pro_rata_discount"
}

export interface VatSnapshot {
  psOrderId: number
  classifiedAt: string // ISO
  deliveryCountry: string | null
  exportOrder: boolean
  lines: ClassifiedLine[]
  totalExclOre: number
  totalVatOre: number
  totalInclOre: number
  orderTotalPaidInclOre: number
  warnings: string[]
}

export interface ClassificationResult {
  ok: boolean                 // false ⇒ blocked (manuell åtgärd krävs)
  snapshot: VatSnapshot
}

/**
 * Klassificeringsvarningar måste persisteras som avvikelser så att panelen
 * kan visa/kvittera dem och workern aldrig exporterar en order med öppna varningar.
 * Details bär den frysta varningstexten — samma text varje sync ger stabil matchning.
 */
export function classificationWarningDiscrepancies(warnings: string[]): Discrepancy[] {
  return warnings.map((warning) => ({
    type: 'classification_warning',
    severity: 'yellow',
    details: { warning },
  }))
}

/** Pro-rata-rabatt i exakt heltalsaritmetik; rest-öre till de största raderna först. */
function allocateDiscount(amountOre: number, weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0)
  if (total === 0) return weights.map(() => 0)
  const raw = weights.map((w) => Math.floor((amountOre * w) / total))
  let rest = amountOre - raw.reduce((a, b) => a + b, 0)
  const order = weights.map((w, i) => ({ w, i })).sort((a, b) => b.w - a.w)
  const out = [...raw]
  for (const { i } of order) {
    if (rest <= 0) break
    out[i]! += 1
    rest -= 1
  }
  return out
}

/**
 * Klassificera en VALIDERAD order (import-steget garanterar rateBps != null på alla rader
 * och fraktsats vid frakt>0). Bygger fraktraden, fördelar eventuell orderrabatt, fryser snapshot.
 */
export function classifyOrder(order: NormalizedOrder, deliveryCountry: string | null): ClassificationResult {
  const warnings: string[] = []
  const lines: ClassifiedLine[] = []

  // Landlogik: utanför SE = exportkandidat. PS:s NOK-order bär 0 % i priserna;
  // om raderna INTE är 0 % trots utlandet → flagga för manuell koll, blockera inte tyst.
  const exportOrder = deliveryCountry !== null && deliveryCountry !== 'SE'
  if (exportOrder && order.items.some((i) => i.rateBps !== 0 && i.rateBps !== null)) {
    warnings.push(`delivery country ${deliveryCountry} but lines with Swedish VAT — requires manual review (VOEC=v2)`)
  }
  if (!deliveryCountry) warnings.push('delivery country missing — check in the panel')

  // Produktrader (rabatten ligger redan i PS:s radpriser i normalfallet)
  for (const item of order.items) {
    const rate = item.rateBps ?? 0 // null är redan blockerad i valideringen; defensivt 0 här
    lines.push({
      kind: 'product',
      description: item.name,
      quantity: item.quantity,
      unitPriceExclOre: item.unitPriceExclOre,
      lineTotalExclOre: item.totalExclOre,
      rateBps: rate,
      vatAmountOre: vatAmountOre(item.totalExclOre, rate),
      lineTotalInclOre: item.totalInclOre,
      basis: `od:${item.psOrderDetailId}`,
    })
  }

  // Frakt: EGEN RAD med korrekt moms
  if (order.totalShippingInclOre > 0 || order.totalShippingExclOre > 0) {
    const rate = order.carrierRateBps
    if (rate === null) throw new Error(`order ${order.psOrderId}: frakt utan sats blockerades i valideringen`)
    lines.push({
      kind: 'shipping',
      description: 'Frakt',
      quantity: 1,
      unitPriceExclOre: order.totalShippingExclOre,
      lineTotalExclOre: order.totalShippingExclOre,
      rateBps: rate,
      vatAmountOre: order.totalShippingInclOre - order.totalShippingExclOre,
      lineTotalInclOre: order.totalShippingInclOre,
      basis: 'total_shipping_tax_excl',
    })
  }

  // Orderrabatt: PS 1.6:s radpriser är PRE-rabatt när total_discounts > 0 (total_paid =
  // rader + frakt − discounts). Rabatten blir därför egna
  // negativa rader, fördelade pro rata (exakt heltalsfördelning, rest-öre till störst rad).
  // Fördelas med respektive radens momsats — en 12 %-produkt krediteras aldrig 25 % moms.
  if (order.totalDiscountOre > 0) {
    const weights = order.items.map((i) => i.totalInclOre)
    const alloc = allocateDiscount(order.totalDiscountOre, weights)
    order.items.forEach((item, idx) => {
      const share = alloc[idx] ?? 0
      if (share > 0) {
        const rate = item.rateBps ?? 0
        const excl = Math.round((share * 10000) / (10000 + rate)) // rabatt inkl → exakt exkl
        lines.push({
          kind: 'discount',
          description: `Rabatt (${item.name})`,
          quantity: 1,
          unitPriceExclOre: -excl,
          lineTotalExclOre: -excl,
          rateBps: rate,
          vatAmountOre: -(share - excl),
          lineTotalInclOre: -share,
          basis: 'pro_rata_discount',
        })
      }
    })
  }

  const totalExclOre = lines.reduce((a, l) => a + l.lineTotalExclOre, 0)
  const totalVatOre = lines.reduce((a, l) => a + l.vatAmountOre, 0)
  const totalInclOre = lines.reduce((a, l) => a + l.lineTotalInclOre, 0)

  // Slutkontroll: klassificerade summor MÅSTE stämma mot ordern — annars avvikelse, aldrig tyst just.
  const diff = totalInclOre - order.totalPaidInclOre
  if (Math.abs(diff) > 1) {
    warnings.push(`classified total ${totalInclOre} differs by ${diff} öre from order total_paid — requires manual review`)
  }

  const snapshot: VatSnapshot = {
    psOrderId: order.psOrderId,
    classifiedAt: new Date().toISOString(),
    deliveryCountry,
    exportOrder,
    lines,
    totalExclOre,
    totalVatOre,
    totalInclOre,
    orderTotalPaidInclOre: order.totalPaidInclOre,
    warnings,
  }

  return { ok: warnings.length === 0, snapshot }
}

/**
 * Preview: exakt den Accounted-payload som exporten bygger (minus customer_id, som
 * löses vid exporttillfället). Panelen visar detta; testläget jämför mot det.
 */
export interface InvoicePreviewLine {
  description: string
  quantity: number
  unit: string
  unit_price: number   // exkl moms, öre
  vat_rate: number     // procent 0–100 (Accounteds format)
}
export interface InvoicePreview {
  psOrderId: number
  currency: string
  delivery_country: string | null
  lines: InvoicePreviewLine[]
  totalExclOre: number
  totalVatOre: number
  totalInclOre: number
  notes: string
}

export function buildInvoicePreview(order: NormalizedOrder, snap: VatSnapshot, notes: string): InvoicePreview {
  return {
    psOrderId: order.psOrderId,
    currency: order.currency,
    delivery_country: snap.deliveryCountry,
    lines: snap.lines.map((l) => ({
      description: l.description,
      quantity: l.quantity,
      unit: 'st',
      unit_price: l.unitPriceExclOre,
      vat_rate: l.rateBps / 100,
    })),
    totalExclOre: snap.totalExclOre,
    totalVatOre: snap.totalVatOre,
    totalInclOre: snap.totalInclOre,
    notes,
  }
}
