/**
 * Verifierar svenska kalenderdagar (Europe/Stockholm) och konfigurerbar
 * installationstidszon. Bokföringsdatum följer lokal kalenderdag, inte UTC:
 * nyårsnatten 23:00–00:59 UTC kan ge fel dag i UTC, och sommartidsväxlingarna
 * flyttar offsetten mellan +1 och +2.
 */
import { describe, it, expect } from 'vitest'
import { seDateKey, seToday, seStartOfDay, seEndOfDay, seDatePlusDays, dateKeyIn, endOfDayIn, isValidTimeZone } from '../src/lib/seTime.js'

describe('seTime — svenska kalenderdagar (Europe/Stockholm)', () => {
  it('vinter (+1): 23:30 UTC är nästa dag svensk tid — nyårskanten', () => {
    // 23:30 UTC är 00:30 nästa dag svensk tid: fakturadatum ska bli 1 jan
    expect(seDateKey(new Date('2026-12-31T23:30:00Z'))).toBe('2027-01-01')
  })

  it('sommar (+2): 22:30 UTC är nästa dag svensk tid', () => {
    expect(seDateKey(new Date('2026-07-31T22:30:00Z'))).toBe('2026-08-01')
    // ...men 20:30 UTC sommartid är samma dag (22:30 svensk)
    expect(seDateKey(new Date('2026-07-31T20:30:00Z'))).toBe('2026-07-31')
    // Och kantcheck: 23:30 UTC sommartid (+2) är 01:30 NÄSTA dag svensk
    expect(seDateKey(new Date('2026-07-31T23:30:00Z'))).toBe('2026-08-01')
  })

  it('dagstart: svensk midnatt som UTC-instans (vinter +1, sommar +2)', () => {
    expect(seStartOfDay('2027-01-01').toISOString()).toBe('2026-12-31T23:00:00.000Z')
    expect(seStartOfDay('2026-07-01').toISOString()).toBe('2026-06-30T22:00:00.000Z')
  })

  it('dagsslut: sista millisekunden svensk tid', () => {
    expect(seEndOfDay('2026-12-31').toISOString()).toBe('2026-12-31T22:59:59.999Z')
    expect(seEndOfDay('2026-06-30').toISOString()).toBe('2026-06-30T21:59:59.999Z')
  })

  it('DST-växel hösten 2026-10-25: midnatt är före bytet, dagsslut efter', () => {
    // Sommar→vinter 03:00→02:00 den 25:e: 00:00 lokal är fortfarande CEST (+2) …
    expect(seStartOfDay('2026-10-25').toISOString()).toBe('2026-10-24T22:00:00.000Z')
    // … men dagens sista millisekund ligger efter bytet → CET (+1)
    expect(seEndOfDay('2026-10-25').toISOString()).toBe('2026-10-25T22:59:59.999Z')
  })

  it('DST-växel våren 2026-03-29: dagsslut efter byte till sommartid', () => {
    // 23:59:59.999 lokal den 29:e är CEST (+2) (bytet skedde 02:00→03:00)
    expect(seEndOfDay('2026-03-29').toISOString()).toBe('2026-03-29T21:59:59.999Z')
    // och midnatten före bytet är vintertid (+1)
    expect(seStartOfDay('2026-03-29').toISOString()).toBe('2026-03-28T23:00:00.000Z')
  })

  it('datumaritmetik: +14 dagar över månadsskifte och nyår (förfallodag)', () => {
    expect(seDatePlusDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(seDatePlusDays('2026-11-20', 14)).toBe('2026-12-04')
    expect(seDatePlusDays('2026-10-30', 1)).toBe('2026-10-31')
  })

  it('seToday: dagens svenska kalenderdag (aldrig UTC-dagen)', () => {
    const viaIntl = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Europe/Stockholm', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date())
    expect(seToday()).toBe(viaIntl)
  })
})

// ── tz-parametriserad kärna (konfigurerbar installationstidszon) ──────────
describe('seTime 015k — konfigurerbar tidszon', () => {
  it('dateKeyIn: America/New_York — 03:00 UTC är samma dag, 03:00 UTC kan vara nästa', () => {
    // EST vintertid (-5): 04:59 UTC den 9:e = 23:59 lokal den 8:e
    expect(dateKeyIn('America/New_York', new Date('2026-12-09T04:59:00Z'))).toBe('2026-12-08')
    // 05:01 UTC den 9:e = 00:01 lokal den 9:e
    expect(dateKeyIn('America/New_York', new Date('2026-12-09T05:01:00Z'))).toBe('2026-12-09')
  })

  it('dateKeyIn: Europe/Berlin (+1) — samma princip som SE', () => {
    expect(dateKeyIn('Europe/Berlin', new Date('2026-12-31T23:30:00Z'))).toBe('2027-01-01')
  })

  it('endOfDayIn: New York-vintern dagsslut = 04:59:59.999 UTC nästa dag', () => {
    // EST (-5): lokal 23:59:59.999 den 31 dec = 04:59:59.999 UTC 1 jan
    expect(endOfDayIn('America/New_York', '2026-12-31').toISOString()).toBe('2027-01-01T04:59:59.999Z')
  })

  it('endOfDayIn: Berlin sommartid (+2, DST) — dagsslut 21:59:59.999 UTC', () => {
    expect(endOfDayIn('Europe/Berlin', '2026-06-30').toISOString()).toBe('2026-06-30T21:59:59.999Z')
  })

  it('isValidTimeZone: giltiga IANA-namn + ogiltiga avvisas', () => {
    expect(isValidTimeZone('Europe/Stockholm')).toBe(true)
    expect(isValidTimeZone('America/New_York')).toBe(true)
    expect(isValidTimeZone('Europe/Berlin')).toBe(true)
    expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false)
    expect(isValidTimeZone('')).toBe(false)
  })
})
