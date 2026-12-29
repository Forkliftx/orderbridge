import { describe, it, expect } from 'vitest'
import { classifyOrder, buildInvoicePreview } from '../src/domain/classify.js'
import { normalizePs16Order, normalizePs16Payments } from '../src/ps/normalize.js'
import fs from 'node:fs'
import path from 'node:path'

const fx = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'))
const mkOrder = (over: Record<string, unknown> = {}) =>
  normalizePs16Order({ ...fx('ps_order_se_25.json').orders[0], ...over })

describe('classify: frakt som egen rad + snapshot', () => {
  it('svensk order: produktrad 25 % + fraktrad 25 %, summor exakta', () => {
    const order = mkOrder()
    const r = classifyOrder(order, 'SE')
    expect(r.ok).toBe(true)
    const snap = r.snapshot
    expect(snap.exportOrder).toBe(false)
    expect(snap.lines).toHaveLength(2)
    const [product, shipping] = snap.lines
    expect(product?.kind).toBe('product')
    expect(product?.rateBps).toBe(2500)
    expect(shipping?.kind).toBe('shipping')
    expect(shipping?.rateBps).toBe(2500)
    expect(shipping?.lineTotalExclOre).toBe(4200)
    expect(shipping?.vatAmountOre).toBe(1050)
    // summor: 15360 exkl produkter + 4200 exkl frakt = 19560; moms 3840+1050=4890; inkl 24450
    expect(snap.totalExclOre).toBe(19560)
    expect(snap.totalVatOre).toBe(4890)
    expect(snap.totalInclOre).toBe(24450)
    expect(snap.totalInclOre).toBe(order.totalPaidInclOre) // stämmer mot ordern exakt
  })

  it('snapshot: immortal — innehåller alla grunder och datum', () => {
    const snap = classifyOrder(mkOrder(), 'SE').snapshot
    expect(snap.classifiedAt).toBeTruthy()
    expect(snap.lines.every((l) => l.basis && typeof l.vatAmountOre === 'number')).toBe(true)
  })

  it('utan leveransland = varning (ok=false, blockeras inte hårt)', () => {
    const r = classifyOrder(mkOrder(), null)
    expect(r.ok).toBe(false)
    expect(r.snapshot.warnings.some((w) => w.includes('delivery country missing'))).toBe(true)
  })

  it('norsk 0%-order (export) med 0%-rader klassas som export utan varning', () => {
    const order = mkOrder({
      total_paid: '200.000000',
      total_paid_tax_excl: '200.000000',
      total_products: '200.000000',
      total_products_wt: '200.000000',
      total_shipping_tax_excl: '0.000000',
      total_shipping_tax_incl: '0.000000',
      carrier_tax_rate: '0.000',
      associations: {
        order_rows: [{
          id: '5001', product_quantity: '1', product_name: 'Norsk rad',
          product_reference: 'NR', product_price: '200.000000',
          unit_price_tax_incl: '200.000000', unit_price_tax_excl: '200.000000',
        }],
      },
    })
    const r = classifyOrder(order, 'NO')
    expect(r.ok).toBe(true)
    expect(r.snapshot.exportOrder).toBe(true)
    expect(r.snapshot.lines[0]?.rateBps).toBe(0)
    expect(r.snapshot.totalVatOre).toBe(0)
  })

  it('exportland + svensk moms på rad = varning (VOEC-manuell)', () => {
    const r = classifyOrder(mkOrder(), 'NO') // 25%-rad men leverans NO
    expect(r.ok).toBe(false)
    expect(r.snapshot.warnings.some((w) => w.includes('manual review'))).toBe(true)
  })

  it('orderrabatt utanför radpriserna fördelas pro rata som negativa rader', () => {
    // total_paid 50 kr lägre än rader+frakt ⇒ 5000 öre rabatt att fördela
    const order = mkOrder({ total_paid: '194.500000', total_discounts: '50.000000' })
    const r = classifyOrder(order, 'SE')
    const discountLines = r.snapshot.lines.filter((l) => l.kind === 'discount')
    expect(discountLines).toHaveLength(1)
    expect(discountLines[0]?.lineTotalInclOre).toBe(-5000)
    expect(r.snapshot.totalInclOre).toBe(19450) // stämmer mot total_paid
    expect(r.ok).toBe(true)
  })

  it('pro rata: rest-öre hamnar på största raden, summan alltid exakt', () => {
    const order = mkOrder({
      total_paid: '289.990000',   // 237.50 rader + 52.50 frakt − 0.01 rabatt
      total_paid_tax_excl: '231.990000',
      total_products: '190.000000',   // 3×30 + 100 exkl
      total_products_wt: '237.500000', // 3×37.50 + 125 inkl
      total_discounts: '0.010000',
      associations: {
        order_rows: [
          { id: '6001', product_quantity: '3', product_name: 'Rad 1', product_reference: '', product_price: '30.000000', unit_price_tax_incl: '37.500000', unit_price_tax_excl: '30.000000' },
          { id: '6002', product_quantity: '1', product_name: 'Rad 2', product_reference: '', product_price: '100.000000', unit_price_tax_incl: '125.000000', unit_price_tax_excl: '100.000000' },
        ],
      },
    })
    const r = classifyOrder(order, 'SE')
    expect(r.ok).toBe(true)
    expect(r.snapshot.totalInclOre).toBe(28999) // exakt mot total_paid
    const discounts = r.snapshot.lines.filter((l) => l.kind === 'discount')
    expect(discounts).toHaveLength(1) // 1 öre rest → största raden (Rad 2)
    expect(discounts[0]?.lineTotalInclOre).toBe(-1)
  })

  it('frakt utan sats kastar (valideringen borde ha blockerat)', () => {
    const order = mkOrder({ carrier_tax_rate: '8.500' })
    expect(() => classifyOrder(order, 'SE')).toThrow(/sats/)
  })
})

describe('preview: Accounted-payload form', () => {
  it('bygger exakt den payload FAS 5 skickar (unit, vat_rate i procent)', () => {
    const order = mkOrder()
    const snap = classifyOrder(order, 'SE').snapshot
    const p = buildInvoicePreview(order, snap, 'PS 9001 / TESTREF1')
    expect(p.lines).toHaveLength(2)
    expect(p.lines[0]).toMatchObject({ description: 'Testprodukt A', quantity: 6, unit: 'st', unit_price: 2560, vat_rate: 25 })
    expect(p.lines[1]).toMatchObject({ description: 'Frakt', unit_price: 4200, vat_rate: 25 })
    expect(p.delivery_country).toBe('SE')
    expect(p.notes).toContain('9001')
  })
})
