/**
 * stripePaid.ts — konteringsrader för Stripe-förbetalda webshopordrar.
 *
 * Pengarna sitter hos Stripe när ordern läggs; Accounteds banksync ser dem
 * först vid payout-klumpen. Därför bokförs fakturan betald direkt mot
 * 1962 (Stripe-fordran) med PS:ns betaldatum, och payouten kvittas senare
 * 1962 -> 1930 i bankavstämningen.
 *
 * Konton följer Accounteds bokföringsdialog: varuförsäljning i Sverige per sats
 * 3051/3052/3053,
 * export varor -> 3105 (ruta 36), EU-varor -> 3108 (ruta 35),
 * övriga 0 %-tjänster -> 3305/3308. Moms per sats: 2611/2621/2631.
 * Numren ovan är standardvärden; radbyggaren får en färdigläst AccountMapping
 * så att bokningen aldrig läser DB själv och alla rader i samma verifikat
 * använder en och samma snapshot.
 */
import { DEFAULT_ACCOUNT_MAPPING, type AccountMapping } from './accountMapping.js'

export interface StripePaidInvoiceSource {
  currency: string | null
  vat_treatment: string | null
  delivery_country: string | null
  subtotal: number
  vat_amount: number
  total: number
  items?: Array<{ vat_rate: number | null; line_total: number; vat_amount?: number | null; line_type: string | null }>
}

export interface JournalLine {
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description: string
}

function round2(n: number): number { return Math.round(n * 100) / 100 }

function toOre(value: number, field: string): number {
  if (!Number.isFinite(value)) throw new Error(`stripe mark-paid: ogiltigt belopp i ${field} (${value})`)
  return Math.round(value * 100)
}

function revenueAccount(
  treatment: string | null,
  deliveryCountry: string | null,
  rate: number,
  accounts: AccountMapping,
): string {
  switch (treatment) {
    case 'export': return deliveryCountry ? accounts.revenue_export_goods : accounts.revenue_services_export
    case 'reverse_charge': return deliveryCountry ? accounts.revenue_eu_goods : accounts.revenue_services_eu
    default:
      // Svensk varuförsäljning per sats (motsvarar dialogens 3051-förslag)
      if (rate === 12) return accounts.revenue_se_12
      if (rate === 6) return accounts.revenue_se_6
      return accounts.revenue_se_25
  }
}

function vatAccount(rate: number, accounts: AccountMapping): string {
  if (rate === 12) return accounts.vat_12
  if (rate === 6) return accounts.vat_6
  return accounts.vat_25
}

/**
 * Konteringsrader för mark-paid: Dr Fordran Stripe = total, Cr intäkt per momssats,
 * Cr moms per momssats. Enkel-sats snabbväg använder fakturans exakta
 * subtotal/vat_amount; blandade satser grupperas per rad och använder
 * faktiska vat_amount per rad (aldrig rate * underlag).
 * Fail-closed: subtotal + moms måste vara inv.total och konteringen måste
 * balansera mot inv.total innan några rader returneras.
 * Kastar Error på icke-SEK (FX-pathen är inte vår — källkritiskt vägra).
 */
export function buildStripePaidLines(
  inv: StripePaidInvoiceSource,
  label: string,
  accounts: AccountMapping = DEFAULT_ACCOUNT_MAPPING,
): JournalLine[] {
  if ((inv.currency ?? 'SEK') !== 'SEK') throw new Error(`stripe mark-paid: vägrar icke-SEK (${inv.currency})`)
  const subtotalOre = toOre(inv.subtotal, 'subtotal')
  const vatOre = toOre(inv.vat_amount, 'vat_amount')
  const totalOre = toOre(inv.total, 'total')
  if (subtotalOre + vatOre !== totalOre) {
    throw new Error(
      `stripe mark-paid: subtotal ${round2(inv.subtotal)} + moms ${round2(inv.vat_amount)} ` +
      `stämmer inte med total ${round2(inv.total)}`,
    )
  }

  const items = (inv.items ?? []).filter((it) => it.line_type !== 'text' && toOre(it.line_total, 'item.line_total') !== 0)
  const rates = [...new Set(items.map((it) => it.vat_rate ?? 0))]
  const lines: JournalLine[] = []

  if (rates.length <= 1) {
    // En momssats: använd fakturans exakta huvudbelopp
    const rate = rates[0] ?? (vatOre > 0 ? 25 : 0)
    const rev = revenueAccount(inv.vat_treatment, inv.delivery_country, rate, accounts)
    lines.push({ account_number: rev, debit_amount: 0, credit_amount: round2(inv.subtotal), line_description: `Försäljning ${label}` })
    if (vatOre > 0) {
      lines.push({ account_number: vatAccount(rate, accounts), debit_amount: 0, credit_amount: round2(inv.vat_amount), line_description: `Utgående moms ${label}` })
    }
  } else {
    // Blandade satser: per grupp. Faktiska momsbelopp per rad krävs (fail-closed).
    let groupedSubtotalOre = 0
    let groupedVatOre = 0
    for (const rate of rates) {
      const group = items.filter((it) => (it.vat_rate ?? 0) === rate)
      const groupSubtotalOre = group.reduce((sum, it) => sum + toOre(it.line_total, 'item.line_total'), 0)
      const groupVatOre = group.reduce((sum, it) => {
        if (it.vat_amount === null || it.vat_amount === undefined) {
          if (rate === 0) return sum
          throw new Error(`stripe mark-paid: saknar faktiskt momsbelopp (vat_amount) på rad med ${rate} % moms`)
        }
        return sum + toOre(it.vat_amount, 'item.vat_amount')
      }, 0)
      groupedSubtotalOre += groupSubtotalOre
      groupedVatOre += groupVatOre
      lines.push({
        account_number: revenueAccount(inv.vat_treatment, inv.delivery_country, rate, accounts),
        debit_amount: 0,
        credit_amount: groupSubtotalOre / 100,
        line_description: `Försäljning ${rate} % ${label}`,
      })
      if (groupVatOre !== 0) {
        lines.push({
          account_number: vatAccount(rate, accounts),
          debit_amount: 0,
          credit_amount: groupVatOre / 100,
          line_description: `Utgående moms ${rate} % ${label}`,
        })
      }
    }
    if (groupedSubtotalOre !== subtotalOre) {
      throw new Error(
        `stripe mark-paid: radsumma ${groupedSubtotalOre / 100} stämmer inte med subtotal ${round2(inv.subtotal)}`,
      )
    }
    if (groupedVatOre !== vatOre) {
      throw new Error(
        `stripe mark-paid: radernas moms ${groupedVatOre / 100} stämmer inte med fakturans moms ${round2(inv.vat_amount)}`,
      )
    }
  }

  const creditsOre = lines.reduce((sum, line) => sum + toOre(line.credit_amount, 'credit_amount'), 0)
  if (creditsOre !== totalOre) {
    throw new Error(
      `stripe mark-paid: kreditsumma ${creditsOre / 100} stämmer inte med fakturans total ${round2(inv.total)}`,
    )
  }
  lines.push({
    account_number: accounts.ar_stripe,
    debit_amount: round2(inv.total),
    credit_amount: 0,
    line_description: `Betalning Stripe ${label}`,
  })
  return lines
}
