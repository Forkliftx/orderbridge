/**
 * orderUnderlag.ts — data för weborder-underlaget (BFL 5–7 kap).
 *
 * Orderdatum formateras som ISO-datum med dateKeyIn(tz, date), det vill säga
 * lokal kalenderdag i installationens tidszon (default Europe/Stockholm).
 * Det undviker att Date.toString ger engelska veckodagsnamn i stället för
 * YYYY-MM-DD.
 */
import { dateKeyIn } from '../lib/seTime.js'
import type { UnderlagData } from './underlagPdf.js'

export interface OrderUnderlagInput {
  psOrderId: number
  customerName: string | null
  reference: string | null
  dateAdd: Date | string
  raw: { reference?: string; payment?: string;
    order_rows?: Array<{ product_name?: string; product_quantity?: string | number; unit_price_tax_incl?: string }> }
  invoiceNumber: string | null
  invoiceTotal: number
}

/** Bygg underlagsdatan för en weborder. Orderdatum = lokal kalenderdag i tz. */
export function buildOrderUnderlagData(input: OrderUnderlagInput, tz: string): UnderlagData {
  const { psOrderId, raw } = input
  const rows = (raw.order_rows ?? []).map((r) => ({
    text: `${r.product_name ?? 'Rad'} x${r.product_quantity ?? 1}`,
    amount: `${r.unit_price_tax_incl ?? ''} kr/st`,
  }))
  const dateAdd = input.dateAdd instanceof Date ? input.dateAdd : new Date(String(input.dateAdd))
  return {
    title: `Underlag weborder PS-${psOrderId}`,
    meta: [
      `PrestaShop-order: ${psOrderId} (${raw.reference ?? input.reference ?? '-'})`,
      `Kund: ${input.customerName}`,
      `Orderdatum: ${dateKeyIn(tz, dateAdd)}`, // ISO YYYY-MM-DD, lokal dag i tz
      `Betalning: ${raw.payment ?? '-'}`,
      `Accounted-faktura: ${input.invoiceNumber ?? '-'} (intern bokforingsfaktura)`,
      `Belopp totalt: ${input.invoiceTotal.toFixed(2)} kr`,
    ],
    rows,
    total: `${input.invoiceTotal.toFixed(2)} kr`,
    footer: 'Automatiskt genererat underlag fran OrderBridge (PrestaShop-orderdata). ' +
      'Kunden har fatt sin fakturakopia fran webshoppen; detta ar den interna bokforingens underlag.',
  }
}
