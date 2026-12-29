/**
 * Verifierar att PDF-underlaget paginerar långa rader inom A4-sidans marginaler
 * och sanerar kontrolltecken. esc() ska inte lämna råa \n/\r/\t i PDF-strängar.
 */
import { describe, it, expect } from 'vitest'
import { buildUnderlagPdf, type UnderlagData } from '../src/domain/underlagPdf.js'

const PAGE_WIDTH = 595
const PAGE_MARGIN = 60
const BOTTOM_MARGIN = 48

interface PdfTextOp {
  font: string
  size: number
  x: number
  y: number
  text: string
}

function pdfTextOps(pdf: Buffer): PdfTextOp[] {
  const pattern = /\/(F[12]) (\d+) Tf 1 0 0 1 (\d+) (\d+) Tm \(((?:\\.|[^\\)])*)\) Tj/g
  return [...pdf.toString('latin1').matchAll(pattern)].map((match) => ({
    font: match[1]!,
    size: Number(match[2]),
    x: Number(match[3]),
    y: Number(match[4]),
    text: match[5]!.replace(/\\([()\\])/g, '$1'),
  }))
}

function pdfPageCount(pdf: Buffer): number {
  const match = pdf.toString('latin1').match(/\/Type \/Pages \/Kids \[[^\]]*\] \/Count (\d+)/)
  if (!match) throw new Error('PDF saknar /Pages /Count')
  return Number(match[1])
}

function pdfPageObjectCount(pdf: Buffer): number {
  return (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length
}

const normalData: UnderlagData = {
  title: 'Underlag weborder PS-2568',
  meta: [
    'PrestaShop-order: 2568 (REF1)',
    'Kund: Test Kund',
    'Orderdatum: 2026-12-14',
    'Betalning: Stripe',
    'Accounted-faktura: F-1 (intern bokforingsfaktura)',
    'Belopp totalt: 125.00 kr',
  ],
  rows: [
    { text: 'Pryl x1', amount: '100.00 kr/st' },
    { text: 'Pryl 2 x2', amount: '12.50 kr/st' },
  ],
  total: '125.00 kr',
  footer: 'Automatiskt genererat underlag fran OrderBridge (PrestaShop-orderdata). ' +
    'Kunden har fatt sin fakturakopia fran webshoppen; detta ar den interna bokforingens underlag.',
}

describe('S6: PDF-underlagets paginering och kontrolltecken', () => {
  it('många rader (45) ger flera sidor, alla rader finns kvar och titel/meta/huvud upprepas inte', () => {
    const rows = Array.from({ length: 45 }, (_, index) => ({
      text: `Orderrad ${index + 1}`,
      amount: `${index + 1}.00 kr/st`,
    }))
    const pdf = buildUnderlagPdf({ ...normalData, rows, total: '45.00 kr' })
    const ops = pdfTextOps(pdf)
    const texts = ops.map((op) => op.text)

    expect(pdfPageCount(pdf)).toBeGreaterThan(1)
    expect(pdfPageObjectCount(pdf)).toBe(pdfPageCount(pdf))

    for (let row = 1; row <= 45; row++) {
      expect(texts.some((text) => text.startsWith(`Orderrad ${row} `))).toBe(true)
    }
    expect(texts.filter((text) => text === normalData.title)).toHaveLength(1)
    expect(texts.filter((text) => text.startsWith('Kund: Test Kund'))).toHaveLength(1)
    expect(texts.filter((text) => text.trim() === 'Rad')).toHaveLength(1)
    expect(ops.every((op) => op.y >= BOTTOM_MARGIN && op.y <= 842)).toBe(true)
  })

  it('en rad på 200 tecken radbryts, bevaras i sin helhet och hålls innanför sidbredden', () => {
    const longText = 'Q'.repeat(200)
    const pdf = buildUnderlagPdf({ ...normalData, rows: [{ text: longText }] })
    const ops = pdfTextOps(pdf)
    const chunks = ops.filter((op) => /^Q+$/.test(op.text))

    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.map((op) => op.text).join('')).toBe(longText)
    for (const op of chunks) {
      const width = (op.text.length * 778 * op.size) / 1000
      expect(op.x + width).toBeLessThanOrEqual(PAGE_WIDTH - PAGE_MARGIN)
      expect(op.x + width).toBeLessThanOrEqual(PAGE_WIDTH)
    }
  })

  it('sanerar \\n, \\r, \\t och övriga kontrolltecken i alla PDF-fält', () => {
    const pdf = buildUnderlagPdf({
      title: 'Underlag\n\r\t\x00\x0B\x1F\x7F\x85',
      meta: ['Kund: Anna\nBerg\r\nAB\t(REF)\\1'],
      rows: [{ text: 'Produkt\tA\nB\rC\x00D\x85', amount: '10.00 kr/st' }],
      total: '10.00 kr',
      footer: 'Fot\r\ntext\x01',
    })
    const raw = pdf.toString('latin1')
    const ops = pdfTextOps(pdf)

    for (const op of ops) {
      expect(op.text).not.toMatch(/[\x00-\x1F\x7F-\x9F]/)
    }
    expect(ops.map((op) => op.text)).toContain('Kund: Anna Berg AB (REF)\\1')
    expect(raw).toContain('Kund: Anna Berg AB \\(REF\\)\\\\1')
    expect(ops.some((op) => op.text.trim() === 'Underlag')).toBe(true)
    expect(ops.some((op) => op.text.startsWith('Produkt A B C D'))).toBe(true)
    expect(ops.some((op) => op.text.startsWith('Fot text'))).toBe(true)
    expect(raw).not.toContain('Anna\nBerg')
    expect(raw).not.toContain('Produkt\tA')
  })

  it('normalorder behåller tidigare layout för titel, tabellhuvud, rader och totalrad', () => {
    const pdf = buildUnderlagPdf(normalData)
    const raw = pdf.toString('latin1')
    const ops = pdfTextOps(pdf)

    expect(pdfPageCount(pdf)).toBe(1)
    expect(raw).toContain('/F2 14 Tf 1 0 0 1 60 800 Tm (Underlag weborder PS-2568) Tj')
    expect(raw).toContain(`/F2 9 Tf 1 0 0 1 60 676 Tm (${'Rad'.padEnd(70, ' ')}) Tj`)
    expect(raw).toContain(`/F1 9 Tf 1 0 0 1 60 661 Tm (${'Pryl x1'.padEnd(66, ' ')} ${'100.00 kr/st'.padStart(14, ' ')}) Tj`)
    expect(raw).toContain(`/F1 9 Tf 1 0 0 1 60 646 Tm (${'Pryl 2 x2'.padEnd(66, ' ')} ${'12.50 kr/st'.padStart(14, ' ')}) Tj`)
    expect(raw).toContain(`/F2 11 Tf 1 0 0 1 60 627 Tm (${'Totalt'.padEnd(66, ' ')} ${'125.00 kr'.padStart(14, ' ')}) Tj`)

    const footerLines = ops.filter((op) => op.size === 8).map((op) => op.text)
    expect(footerLines.join('')).toBe(normalData.footer)
  })
})
