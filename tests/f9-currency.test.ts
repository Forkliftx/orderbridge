/**
 * Verifierar valutaflödet från PS till validering, utan konvertering:
 *  - Ps16Client hämtar /currencies (id → iso_code) en gång per klient och
 *    skickar mappningen till normaliseringen. id_currency som saknas i
 *    mappningen, eller /currencies som felar, ger 'UNKNOWN:<id>'.
 *  - Legacy-rader utan id_currency använder butikens konfigurerade valuta
 *    (stores.currency).
 *  - validateOrder ger röd currency_mismatch när orderns valuta skiljer sig
 *    från butiksvalutan och blockerar ordern före klassificering/export.
 *
 * Allt är fail-closed: belopp konverteras aldrig mellan valutor.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { normalizePs16Order, normalizePs16Payments } from '../src/ps/normalize.js'
import { Ps16Client } from '../src/ps/Ps16Client.js'
import { validateOrder } from '../src/domain/validation.js'

const fx = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'))
const rawOrder = (over: Record<string, unknown> = {}) => ({ ...fx('ps_order_se_25.json').orders[0], ...over })
const rawPayment = (over: Record<string, unknown> = {}) => ({ ...fx('ps_payments.json').order_payments[0], ...over })

// PS 1.6 /currencies-svar (verifierat format från example-shop.se)
const currenciesJson = {
  currencies: [
    { id: '1', name: 'Krona', iso_code: 'SEK', iso_code_num: '752', active: '1' },
    { id: '2', name: 'Dollar', iso_code: 'USD', iso_code_num: '840', active: '0' },
    { id: '3', name: 'Euro', iso_code: 'EUR', iso_code_num: '978', active: '0' },
  ],
}
const currencyMap = new Map([['1', 'SEK'], ['2', 'USD'], ['3', 'EUR']])

describe('F9: normalize — id_currency → ISO (aldrig tyst SEK)', () => {
  it('id_currency 3 mappas till EUR, 1 till SEK', () => {
    const eur = normalizePs16Order(rawOrder({ id_currency: '3' }), { currencyById: currencyMap, defaultCurrency: 'SEK' })
    expect(eur.currency).toBe('EUR')
    const sek = normalizePs16Order(rawOrder({ id_currency: '1' }), { currencyById: currencyMap, defaultCurrency: 'SEK' })
    expect(sek.currency).toBe('SEK')
  })

  it('betalningsraden använder också id_currency', () => {
    const p = normalizePs16Payments([rawPayment({ id_currency: '3' })], { currencyById: currencyMap, defaultCurrency: 'SEK' })
    expect(p[0]!.currency).toBe('EUR')
  })

  it('legacy-raw utan id_currency → butikens konfigurerade valuta', () => {
    const raw = rawOrder()
    expect(raw.id_currency).toBeUndefined()
    expect(normalizePs16Order(raw, { currencyById: currencyMap, defaultCurrency: 'SEK' }).currency).toBe('SEK')
    expect(normalizePs16Order(raw, { currencyById: currencyMap, defaultCurrency: 'EUR' }).currency).toBe('EUR')
  })

  it('id_currency som saknas i mappningen → UNKNOWN:<id> (fail-closed, aldrig SEK)', () => {
    const o = normalizePs16Order(rawOrder({ id_currency: '9' }), { currencyById: currencyMap, defaultCurrency: 'SEK' })
    expect(o.currency).toBe('UNKNOWN:9')
  })

  it('utan kontext (befintliga anropare) är legacy-beteendet SEK', () => {
    expect(normalizePs16Order(rawOrder()).currency).toBe('SEK')
  })
})

describe('F9: validateOrder — currency_mismatch är RÖD och blockerar', () => {
  it('EUR-order mot SEK-butik → röd currency_mismatch med details', () => {
    const o = normalizePs16Order(rawOrder({ id_currency: '3' }), { currencyById: currencyMap, defaultCurrency: 'SEK' })
    const p = normalizePs16Payments([rawPayment({ id_currency: '3' })], { currencyById: currencyMap, defaultCurrency: 'SEK' })
    const r = validateOrder(o, p, 'SEK')
    const d = r.discrepancies.find((x) => x.type === 'currency_mismatch')
    expect(d).toBeTruthy()
    expect(d!.severity).toBe('red')
    expect(d!.details).toEqual({ orderCurrency: 'EUR', storeCurrency: 'SEK' })
    expect(r.ok).toBe(false)
  })

  it('SEK-order mot SEK-butik → ingen valutaavvikelse, oförändrat OK', () => {
    const o = normalizePs16Order(rawOrder({ id_currency: '1' }), { currencyById: currencyMap, defaultCurrency: 'SEK' })
    const p = normalizePs16Payments([rawPayment({ id_currency: '1' })], { currencyById: currencyMap, defaultCurrency: 'SEK' })
    const r = validateOrder(o, p, 'SEK')
    expect(r.discrepancies).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('legacy-raw (utan id_currency) → butiksvalutan, ingen avvikelse', () => {
    const o = normalizePs16Order(rawOrder(), { currencyById: currencyMap, defaultCurrency: 'SEK' })
    const p = normalizePs16Payments(fx('ps_payments.json').order_payments)
    const r = validateOrder(o, p, 'SEK')
    expect(r.discrepancies).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('okänd id_currency → UNKNOWN:<id> ⇒ röd currency_mismatch (blockeras)', () => {
    const o = normalizePs16Order(rawOrder({ id_currency: '9' }), { currencyById: currencyMap, defaultCurrency: 'SEK' })
    const p = normalizePs16Payments(fx('ps_payments.json').order_payments)
    const r = validateOrder(o, p, 'SEK')
    const d = r.discrepancies.find((x) => x.type === 'currency_mismatch')
    expect(d?.severity).toBe('red')
    expect(d?.details).toEqual({ orderCurrency: 'UNKNOWN:9', storeCurrency: 'SEK' })
    expect(r.ok).toBe(false)
  })
})

describe('F9: Ps16Client — /currencies hämtas en gång och cachas', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('en /currencies-förfrågan för orders + payments; id_currency mappas', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url)
      calls.push(u)
      if (u.includes('/api/currencies')) {
        return new Response(JSON.stringify(currenciesJson), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (u.includes('/api/orders')) {
        return new Response(JSON.stringify({ orders: [rawOrder({ id: '9101', id_currency: '3' }), rawOrder({ id: '9102', id_currency: '1' })] }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        })
      }
      if (u.includes('/api/order_payments')) {
        return new Response(JSON.stringify({ order_payments: [rawPayment({ id_currency: '3' })] }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    }))
    const client = new Ps16Client({ url: 'http://ps.invalid', apiKey: '***', currencyIso: 'SEK' })
    const orders = await client.fetchOrders({ paidStateIds: [3] })
    expect(orders.map((o) => o.currency).sort()).toEqual(['EUR', 'SEK'])
    const payments = await client.fetchPayments('TESTREF1')
    expect(payments[0]!.currency).toBe('EUR')
    expect(calls.filter((c) => c.includes('/api/currencies'))).toHaveLength(1)
  })

  it('/currencies-fel ⇒ UNKNOWN:<id> för ordrar med id_currency (fail-closed), legacy oförändrad', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url)
      if (u.includes('/api/currencies')) return new Response('down', { status: 500 })
      return new Response(JSON.stringify({ orders: [rawOrder({ id: '9201', id_currency: '1' }), rawOrder({ id: '9202' })] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }))
    const client = new Ps16Client({ url: 'http://ps.invalid', apiKey: '***', currencyIso: 'SEK' })
    const orders = await client.fetchOrders({ paidStateIds: [3] })
    const byId = new Map(orders.map((o) => [o.psOrderId, o.currency]))
    expect(byId.get(9201)).toBe('UNKNOWN:1') // kan inte verifieras ⇒ blockeras, aldrig tyst SEK
    expect(byId.get(9202)).toBe('SEK')       // legacy utan id_currency ⇒ butiksvalutan
  })
})
