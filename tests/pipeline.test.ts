import { describe, it, expect } from 'vitest'
import { toOre, oreToString, sumOre, MoneyParseError } from '../src/domain/money.js'
import { deriveRateBps, carrierRateBps, vatAmountOre } from '../src/domain/vat.js'
import { normalizePs16Order, normalizePs16Payments, NormalizationError } from '../src/ps/normalize.js'
import { validateOrder } from '../src/domain/validation.js'
import fs from 'node:fs'
import path from 'node:path'

const fx = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'))

describe('money: exakt öre-aritmetik', () => {
  it('PS:s 6-decimalsträngar blir exakta öre', () => {
    expect(toOre('244.500000')).toBe(24450)
    expect(toOre('25.600000')).toBe(2560)
    expect(toOre('32.000000')).toBe(3200)
    expect(toOre('0')).toBe(0)
    expect(toOre('195.60')).toBe(19560)
  })
  it('vägrar ogiltiga värden och del-öre', () => {
    expect(() => toOre('244.505')).toThrow(MoneyParseError) // del-öre = förlorad precision
    expect(() => toOre('abc')).toThrow(MoneyParseError)
    expect(() => toOre('')).toThrow(MoneyParseError)
    expect(() => toOre(null)).toThrow(MoneyParseError)
  })
  it('toString rund-trippar', () => {
    expect(oreToString(24450)).toBe('244.50')
    expect(oreToString(sumOre([100, 24450]))).toBe('245.50')
  })
})

describe('vat: sats-härledning', () => {
  it('25/12/6/0 % känns igen exakt', () => {
    expect(deriveRateBps(3200, 2560)).toBe(2500)
    expect(deriveRateBps(1120, 1000)).toBe(1200)
    expect(deriveRateBps(1060, 1000)).toBe(600)
    expect(deriveRateBps(1000, 1000)).toBe(0)
  })
  it('oklara satser ger null, aldrig gissning', () => {
    expect(deriveRateBps(1155, 1000)).toBeNull() // 15,5 % finns inte
    expect(deriveRateBps(1000, 2000)).toBeNull() // negativ moms
  })
  it('carrier_tax_rate tolkas', () => {
    expect(carrierRateBps('25.000')).toBe(2500)
    expect(carrierRateBps('8.5')).toBeNull()
    expect(carrierRateBps(null)).toBeNull()
  })
  it('momsbelopp beräknas exakt', () => {
    expect(vatAmountOre(4200, 2500)).toBe(1050) // fraktexemplet: 42,00 exkl → 10,50 moms
  })
})

describe('normalize: PS 1.6-order (fixture baserad på riktigt PS-svar)', () => {
  it('normaliserar strukturen exakt', () => {
    const raw = fx('ps_order_se_25.json').orders[0]
    const o = normalizePs16Order(raw)
    expect(o.psOrderId).toBe(9001)
    expect(o.reference).toBe('TESTREF1')
    expect(o.totalPaidInclOre).toBe(24450)
    expect(o.totalProductsExclOre).toBe(15360)
    expect(o.totalShippingExclOre).toBe(4200)
    expect(o.items).toHaveLength(1)
    const i = o.items[0]!
    expect(i.quantity).toBe(6)
    expect(i.unitPriceExclOre).toBe(2560)
    expect(i.unitPriceInclOre).toBe(3200)
    expect(i.totalExclOre).toBe(15360)
    expect(i.totalInclOre).toBe(19200)
    expect(i.rateBps).toBe(2500)
    expect(o.raw).toEqual(raw) // immutable snapshot
  })
  it('vägrar order utan rader/priser', () => {
    expect(() => normalizePs16Order({ id: '1', associations: {} })).toThrow(NormalizationError)
  })
  it('normaliserar betalningar', () => {
    const p = normalizePs16Payments(fx('ps_payments.json').order_payments)
    expect(p).toHaveLength(1)
    expect(p[0]!.transactionId).toBe('ch_TESTTXN123')
    expect(p[0]!.amountOre).toBe(24450)
  })
})

describe('validation: gul/röd avvikelselogik', () => {
  const order = () => normalizePs16Order(fx('ps_order_se_25.json').orders[0])

  it('fullständig giltig order + betalning = OK', () => {
    const payments = normalizePs16Payments(fx('ps_payments.json').order_payments)
    const r = validateOrder(order(), payments)
    expect(r.discrepancies).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('betalningssumma != ordertotal = RÖD payment_mismatch', () => {
    const p = normalizePs16Payments([{ ...fx('ps_payments.json').order_payments[0], amount: '200.00' }])
    const r = validateOrder(order(), p)
    const red = r.discrepancies.find((x) => x.type === 'payment_mismatch')
    expect(red?.severity).toBe('red')
    expect(r.ok).toBe(false)
  })

  it('saknat txn-ID men korrekt summa = GUL, ej blockering', () => {
    const p = normalizePs16Payments(fx('ps_payments_no_txn.json').order_payments)
    const r = validateOrder(order(), p)
    expect(r.ok).toBe(true) // gul blockerar inte
    expect(r.discrepancies.find((x) => x.type === 'missing_txn_id')?.severity).toBe('yellow')
  })

  it('inga betalningsposter = RÖD missing_payment', () => {
    const r = validateOrder(order(), [])
    expect(r.ok).toBe(false)
    expect(r.discrepancies.find((x) => x.type === 'missing_payment')?.severity).toBe('red')
  })

  it('rad med okänd moms = RÖD vat_unclear', () => {
    const o = order()
    o.items[0]!.rateBps = null
    const p = normalizePs16Payments(fx('ps_payments.json').order_payments)
    const r = validateOrder(o, p)
    expect(r.ok).toBe(false)
    expect(r.discrepancies.find((x) => x.type === 'vat_unclear')).toBeTruthy()
  })

  it('radsummor som inte matchar ordertotal = RÖD sum_mismatch', () => {
    const o = order()
    o.items[0]!.totalInclOre = 15000 // saboterad rad
    const p = normalizePs16Payments(fx('ps_payments.json').order_payments)
    const r = validateOrder(o, p)
    expect(r.ok).toBe(false)
    expect(r.discrepancies.find((x) => x.type === 'sum_mismatch')).toBeTruthy()
  })
})
