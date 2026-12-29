/**
 * customerType.ts — kundtyp per butik.
 *
 * Läget lagras på stores.customer_type_mode:
 *  - b2c_only (default): alla kunder skickas som 'individual'.
 *  - b2c_b2b: leveransadressens vat_number avgör. Ifyllt VAT-nummer = företag,
 *    tomt/saknat = privatperson.
 *
 * STRICT VAT-markör: endast vat_number räknas. company-fältet är inte en markör
 * och ingen regexvalidering av VAT-numret görs; ett ifyllt vat_number klassas
 * som business.
 *
 * Kundtypen påverkar ALDRIG moms, belopp eller konton. Momsen ägs helt av
 * PrestaShop; OrderBridge räder eller räknar aldrig om pengar efter kundtyp.
 */
export const CUSTOMER_TYPE_MODES = ['b2c_only', 'b2c_b2b'] as const
export type CustomerTypeMode = (typeof CUSTOMER_TYPE_MODES)[number]
export const DEFAULT_CUSTOMER_TYPE_MODE: CustomerTypeMode = 'b2c_only'

export type CustomerType = 'individual' | 'swedish_business' | 'eu_business' | 'non_eu_business'

export interface CustomerTypeAddress {
  vat_number?: string | null
  country?: string | null
}

/**
 * Hårdkodad ISO-lista över EU:s 27 medlemsstater. Länder utanför listan klassas
 * som non_eu_business. Listan är avsiktligt en namngiven konstant så den är enkel
 * att granska.
 */
export const EU_MEMBER_STATE_ISO_CODES: ReadonlySet<string> = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU',
  'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
])

export function isCustomerTypeMode(value: unknown): value is CustomerTypeMode {
  return value === 'b2c_only' || value === 'b2c_b2b'
}

/**
 * Fail-closed: saknat, NULL eller okänt läge behandlas som b2c_only. Koden får
 * aldrig anta att stores-raden har ett giltigt värde (DB-DEFAULT/CHECK skyddar
 * DB-nivån, men äldre rader, mocks och trasiga konfigurationer ska inte öppna B2B).
 */
export function normalizeCustomerTypeMode(mode: unknown): CustomerTypeMode {
  return mode === 'b2c_b2b' ? 'b2c_b2b' : DEFAULT_CUSTOMER_TYPE_MODE
}

export function deriveCustomerType(
  mode: unknown,
  deliveryAddress: CustomerTypeAddress | null | undefined,
): CustomerType {
  if (normalizeCustomerTypeMode(mode) !== 'b2c_b2b') return 'individual'
  // STRICT VAT: endast ett icke-tomt vat_number gör kunden till företag.
  // company ignoreras medvetet (se filhuvudet) och ingen formatvalidering görs.
  const vatNumber = typeof deliveryAddress?.vat_number === 'string'
    ? deliveryAddress.vat_number.trim()
    : ''
  if (!vatNumber) return 'individual'

  const country = (deliveryAddress?.country ?? '').trim().toUpperCase()
  if (country === 'SE') return 'swedish_business'
  if (EU_MEMBER_STATE_ISO_CODES.has(country)) return 'eu_business'
  return 'non_eu_business'
}
