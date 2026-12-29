/**
 * Verifierar att underlags-PDF:ens orderdatum visas som lokal kalenderdag i
 * installationens tidszon. date_add är en PG timestamptz som blir JS Date;
 * dateKeyIn(tz, date) härleder rätt kalenderdag i stället för att klippa en
 * engelsk datumsträng.
 */
import { describe, it, expect } from 'vitest'
import { buildOrderUnderlagData } from '../src/domain/orderUnderlag.js'
import { buildUnderlagPdf } from '../src/domain/underlagPdf.js'
import { dateKeyIn } from '../src/lib/seTime.js'

const base = {
  psOrderId: 2568,
  customerName: 'Test Kund',
  reference: 'REF1',
  raw: { reference: 'REF1', payment: 'Stripe', order_rows: [{ product_name: 'Pryl', product_quantity: 1, unit_price_tax_incl: '100.00' }] },
  invoiceNumber: 'F-1',
  invoiceTotal: 125,
}

const metaLine = (dateAdd: Date, tz: string, field: 'Orderdatum:') =>
  buildOrderUnderlagData({ ...base, dateAdd }, tz).meta.find((m) => m.startsWith(field))

describe('F1: Orderdatum i weborder-underlaget', () => {
  it('gammalt beteende gav engelskt datum (String(Date).slice(0,10))', () => {
    const d = new Date('2026-12-04T12:00:00Z')
    expect(String(d).slice(0, 10)).toMatch(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) /)
  })

  it('mitt på dagen: ISO YYYY-MM-DD i lokal dag', () => {
    expect(metaLine(new Date('2026-12-04T12:00:00Z'), 'Europe/Stockholm', 'Orderdatum:')).toBe('Orderdatum: 2026-12-04')
  })

  it('vintertid (+1): 23:30 UTC = nästa dag i Stockholm, 22:30 UTC = samma dag', () => {
    // Stockholm vintertid = UTC+1: 22:30Z = 23:30 lokal 4 dec, 23:30Z = 00:30 lokal 5 dec
    expect(dateKeyIn('Europe/Stockholm', new Date('2026-12-04T22:30:00Z'))).toBe('2026-12-04')
    expect(metaLine(new Date('2026-12-04T22:30:00Z'), 'Europe/Stockholm', 'Orderdatum:')).toBe('Orderdatum: 2026-12-04')
    expect(metaLine(new Date('2026-12-04T23:30:00Z'), 'Europe/Stockholm', 'Orderdatum:')).toBe('Orderdatum: 2026-12-05')
  })

  it('sommartid (+2): 22:30 UTC = nästa dag i Stockholm', () => {
    expect(dateKeyIn('Europe/Stockholm', new Date('2026-07-31T22:30:00Z'))).toBe('2026-08-01')
    expect(metaLine(new Date('2026-07-31T22:30:00Z'), 'Europe/Stockholm', 'Orderdatum:')).toBe('Orderdatum: 2026-08-01')
  })

  it('installationens tz styr (Berlin/New York)', () => {
    // Berlin vintertid UTC+1: 23:30Z = 00:30 lokal 5 dec; 22:30Z = 23:30 lokal 4 dec
    expect(metaLine(new Date('2026-12-04T23:30:00Z'), 'Europe/Berlin', 'Orderdatum:')).toBe('Orderdatum: 2026-12-05')
    // New York vintertid UTC-5: 02:30Z är 21:30 lokal föregående dag
    expect(metaLine(new Date('2026-12-05T02:30:00Z'), 'America/New_York', 'Orderdatum:')).toBe('Orderdatum: 2026-12-04')
  })

  it('date_add som sträng (t.ex. från test/drivrutin) hanteras också', () => {
    const data = buildOrderUnderlagData({ ...base, dateAdd: '2026-12-04T12:00:00Z' }, 'Europe/Stockholm')
    expect(data.meta.find((m) => m.startsWith('Orderdatum:'))).toBe('Orderdatum: 2026-12-04')
  })

  it('PDF:en innehåller ISO-datumet och aldrig veckodagsnamn', () => {
    const pdf = buildUnderlagPdf(buildOrderUnderlagData({ ...base, dateAdd: new Date('2026-12-14T10:00:00Z') }, 'Europe/Stockholm'))
    const txt = pdf.toString('latin1')
    expect(txt).toContain('Orderdatum: 2026-12-14')
    expect(txt).not.toMatch(/Orderdatum: (Mon|Tue|Wed|Thu|Fri|Sat|Sun) /)
  })
})
