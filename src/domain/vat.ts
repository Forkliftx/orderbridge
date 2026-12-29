/**
 * vat.ts — momssatshärledning i basispunkter (2500 = 25 %). Aldrig flyttal.
 * Härledning: (inkl − exkl) / exkl mot närmaste lagliga sats; ej entydigt = null (avvikelse, aldrig gissning).
 */

export const LEGAL_RATE_BPS = [0, 600, 1200, 2500] as const
export type VatRateBps = (typeof LEGAL_RATE_BPS)[number]

/** Skillnad (i bps) som fortfarande räknas som entydig träff — PS:s 6 decimaler ger smuts. */
const TOLERANCE_BPS = 30 // 0,3 %-enhet

/**
 * Härled sats från inkl/exkl-öre. Returnerar exakt matchande laglig sats,
 * eller null om ingen sats ligger inom toleransen (oklar moms → avvikelse).
 */
export function deriveRateBps(inclOre: number, exclOre: number): VatRateBps | null {
  if (exclOre === 0) return inclOre === 0 ? 0 : null
  if (inclOre < exclOre) return null // negativ moms = ogiltigt underlag
  const actualBps = Math.round(((inclOre - exclOre) / exclOre) * 10000)
  let best: VatRateBps | null = null
  let bestDiff = Infinity
  for (const rate of LEGAL_RATE_BPS) {
    const diff = Math.abs(rate - actualBps)
    if (diff < bestDiff) { bestDiff = diff; best = rate }
  }
  return bestDiff <= TOLERANCE_BPS ? best : null
}

/** Fraktens moms från PS:s carrier_tax_rate ("25.000" procent) → bps; ogiltigt = null. */
export function carrierRateBps(carrierTaxRate: string | null | undefined): VatRateBps | null {
  if (!carrierTaxRate) return null
  const pct = Number(carrierTaxRate)
  if (!Number.isFinite(pct)) return null
  const bps = Math.round(pct * 100)
  return (LEGAL_RATE_BPS as readonly number[]).includes(bps) ? (bps as VatRateBps) : null
}

/** Momsbelopp i öre för exkl-belopp + sats. Bankaregeln (vanligast i PS 1.6 round_mode 2). */
export function vatAmountOre(exclOre: number, rateBps: VatRateBps): number {
  return Math.round((exclOre * rateBps) / 10000)
}
