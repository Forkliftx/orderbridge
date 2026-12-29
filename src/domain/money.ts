/**
 * money.ts — exakt pengahantering. ALLA belopp i OrderBridge är heltals-öre.
 * PS:s decimalsträngar ("244.500000") konverteras exakt EN gång här — aldrig parseFloat.
 */

export class MoneyParseError extends Error {}

const DECIMAL_RE = /^-?\d+(\.\d+)?$/

/** Decimalsträng/number → exakta öre. PS skickar "244.500000" (6 decimaler). */
/** String/number -> ore, EXAKT (kastar pa >2 decimaler eller ogiltigt). For totaler. */
export function toOre(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === '') throw new MoneyParseError(`ogiltigt belopp: ${JSON.stringify(value)}`)
  let s: string
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new MoneyParseError(`ogiltigt tal: ${value}`)
    s = String(value)
  } else {
    s = value.trim()
  }
  if (!DECIMAL_RE.test(s)) throw new MoneyParseError(`ogiltigt belopp: ${JSON.stringify(value)}`)
  const neg = s.startsWith('-')
  const abs = neg ? s.slice(1) : s
  const [int, frac = ''] = abs.split('.')
  // PS max 6 decimaler; vi tar maximalt de som betyder något för öre (2),
  // men vägrar tredje decimalsiffer != 0 (skulle vara förlorad precision).
  const fracPadded = (frac + '000000').slice(0, 6)
  if (frac.length > 6) throw new MoneyParseError(`too many decimals: ${value}`)
  const ore = Number(int) * 100 + Number(fracPadded.slice(0, 2))
  const rest = fracPadded.slice(2)
  if (rest !== '0000'.padEnd(rest.length, '0') || /[^0]/.test(rest)) {
    throw new MoneyParseError(`amount with sub-öre (below 1 öre precision): ${value}`)
  }
  return neg ? -ore : ore
}

/** Öre → decimalsträng med 2 decimaler (t.ex. för logg/UI). */
/** Ore -> "12.34"-form (tva decimaler, minus bevaras). For utskrift/PDF. */
export function oreToString(ore: number): string {
  const neg = ore < 0
  const abs = Math.abs(ore)
  const whole = Math.floor(abs / 100)
  const frac = String(abs % 100).padStart(2, '0')
  return `${neg ? '-' : ''}${whole}.${frac}`
}

/**
 * Decimalsträng → öre med AVRUNDNING (närmaste öre). För PS:s RÅA enhetspriser
 * (product_price kan bära 6 decimaler, t.ex. "26.999852" — pre-ecotax/pre-rabatt).
 * OrderTOTALER ska ALDRIG rundas: använd toOre (strikt) där.
 */
/** String/number -> ore med avrundning (PS:s 6-decimalers enhetspriser). For radpriser. */
export function toOreRound(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === '') throw new MoneyParseError(`ogiltigt belopp: ${JSON.stringify(value)}`)
  const s = typeof value === 'number' ? String(value) : value.trim()
  if (!DECIMAL_RE.test(s)) throw new MoneyParseError(`ogiltigt belopp: ${JSON.stringify(value)}`)
  const neg = s.startsWith('-')
  const abs = neg ? s.slice(1) : s
  const [int, frac = ''] = abs.split('.')
  if (frac.length > 6) throw new MoneyParseError(`too many decimals: ${value}`)
  const micro = Number(int) * 1_000_000 + Number((frac + '000000').slice(0, 6))
  const ore = Math.round(micro / 10_000) // närmaste öre
  return neg ? -ore : ore
}

/** Heltalssumma av ore-belopp (inga avrundningar nar). */
export const sumOre = (values: number[]): number => values.reduce((a, b) => a + b, 0)
