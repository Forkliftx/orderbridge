/**
 * underlagPdf.ts — handskriven minimalistisk PDF-generator (inga beroenden).
 *
 * BFL 5-7 kap: varje verifikation ska ha ett underlag. PrestaShop 1.6:s
 * webservice saknar faktura-PDF-resurs, så OrderBridge skapar själv ett
 * underlag från order-/fakturadatan (order, rader, belopp, Stripe-txn) och
 * laddar upp det till Accounteds WORM-arkiv (documents:write) och länkar
 * det till betalningsverifikatet.
 */

export interface UnderlagRow {
  text: string
  amount?: string
}

export interface UnderlagData {
  title: string
  meta: string[]          // ordernummer, referens, datum, txn osv.
  rows: UnderlagRow[]
  total: string
  footer?: string
}

const PAGE_WIDTH = 595
const PAGE_HEIGHT = 842
const MARGIN_X = 60
const TOP_Y = 800
// En ny sida bryts när nästa textbaslinje annars skulle hamna under denna
// gräns (48 pt från A4-sidans underkant). Då ritas ingen text i bottmarginalen.
const BOTTOM_MARGIN = 48
const LINE_GAP = 6

// Standard 14 Helvetica/Helvetica-Bold-bredder i 1/1000 em för ASCII 32–126.
// Används för att radbryta mot sidbredden innan texten skickas till PDF:en.
const HELVETICA_ASCII_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
]
const HELVETICA_BOLD_ASCII_WIDTHS = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
]
const SWEDISH_WIDTHS: Record<string, number> = { Ä: 667, Å: 667, Ö: 778, ä: 556, å: 556, ö: 556 }
const SWEDISH_BOLD_WIDTHS: Record<string, number> = { Ä: 722, Å: 722, Ö: 778, ä: 556, å: 556, ö: 611 }

/** Ersätt \r\n, \n, \r, \t och övriga C0/DEL/C1-kontrolltecken med mellanslag. */
function sanitizeControls(s: string): string {
  return s.replace(/\r\n/g, ' ').replace(/[\x00-\x1F\x7F-\x9F]/g, ' ')
}

/**
 * Escape ( ) \ i PDF-sträng.
 *
 * Saneringen sitter här eftersom all text som hamnar i en PDF-sträng passerar
 * esc(): råa kontrolltecken (inklusive \n/\r/\t) ersätts med mellanslag innan
 * PDF-syntaxen escapas. Då kan PS-data aldrig lämna en rå radbrytning eller
 * annat kontrolltecken i en Tj-sträng.
 */
function esc(s: string): string {
  return sanitizeControls(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

function charWidth(ch: string, bold: boolean): number {
  const code = ch.charCodeAt(0)
  if (code >= 32 && code <= 126) {
    return (bold ? HELVETICA_BOLD_ASCII_WIDTHS : HELVETICA_ASCII_WIDTHS)[code - 32] ?? 1000
  }
  // Övriga Latin-1-tecken mäts konservativt som 1000/1000 em (hela teckenbredden),
  // vilket aldrig underskattar standardfontens bredd och därför inte kan ge overflow.
  return (bold ? SWEDISH_BOLD_WIDTHS : SWEDISH_WIDTHS)[ch] ?? 1000
}

/**
 * Radbryter text mot maxWidth. Bryter helst efter senaste mellanslag, men
 * delar långa ord mitt i när de inte får plats. Alla tecken (även brytande
 * mellanslag) bevaras i någon av de returnerade raderna.
 */
function wrapText(text: string, size: number, bold: boolean, maxWidth: number): string[] {
  if (text.length === 0) return ['']
  const wrapped: string[] = []
  let start = 0
  while (start < text.length) {
    let end = start
    let width = 0
    let lastSpace = -1
    while (end < text.length) {
      const nextWidth = (charWidth(text[end]!, bold) * size) / 1000
      if (end > start && width + nextWidth > maxWidth) break
      width += nextWidth
      if (text[end] === ' ') lastSpace = end
      end++
    }
    if (end === text.length) {
      wrapped.push(text.slice(start))
      break
    }
    const breakAt = lastSpace > start ? lastSpace + 1 : end
    wrapped.push(text.slice(start, breakAt))
    start = breakAt
  }
  return wrapped
}

/**
 * Genererar en A4-PDF (en eller flera sidor). Text radbryts mot sidbredden och
 * fortsätter på en ny sida när raderna når sidans botten. Nya sidor är enkla
 * fortsättningssidor: rubrik, meta och tabellhuvud upprepas inte.
 *
 * Latin-1: utanför Windows-1252 ersätts tecknet med '?' (tillbörligt försiktigt;
 * vårt underlag är ASCII + svenska åäö).
 */
export function buildUnderlagPdf(data: UnderlagData): Buffer {
  const win: string[] = []
  const toLatin1 = (s: string): string =>
    s.replace(/[^\x00-\xFF]/g, (ch) => {
      const cp = ch.codePointAt(0) ?? 63
      // Grov UTF-8 -> Latin-1 för svenska tecken; övriga blir '?'
      const map: Record<number, number> = { 0x2013: 0x2D, 0x2014: 0x2D, 0x2018: 0x27, 0x2019: 0x27, 0x201C: 0x22, 0x201D: 0x22, 0xC4: 0xC4, 0xE4: 0xE4, 0xC5: 0xC5, 0xE5: 0xE5, 0xD6: 0xD6, 0xF6: 0xF6 }
      return map[cp] != null ? String.fromCharCode(map[cp]) : '?'
    })

  const pages: string[][] = [[]]
  let y = TOP_Y
  const push = (text: string, x = MARGIN_X, size = 11, font = '/F2') => {
    // Sanera före breddmätningen så att mätningen ser samma tecken som esc()
    // skriver ut; esc() behåller saneringen som sista grind för PDF-strängen.
    const safe = sanitizeControls(toLatin1(text))
    const bold = font === '/F2'
    const maxWidth = PAGE_WIDTH - x - MARGIN_X
    for (const line of wrapText(safe, size, bold, maxWidth)) {
      if (y < BOTTOM_MARGIN) {
        pages.push([])
        y = TOP_Y
      }
      pages[pages.length - 1]!.push(`${font} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${esc(line)}) Tj`)
      y -= size + LINE_GAP
    }
  }

  push(data.title, MARGIN_X, 14, '/F2')
  y -= 6
  for (const m of data.meta) push(m, MARGIN_X, 9, '/F1')
  y -= 8
  push('Rad'.padEnd(70, ' '), MARGIN_X, 9, '/F2')
  for (const r of data.rows) {
    if (r.amount != null) push(`${r.text.padEnd(66, ' ')} ${r.amount.padStart(14, ' ')}`, MARGIN_X, 9, '/F1')
    else push(r.text, MARGIN_X, 9, '/F1')
  }
  y -= 4
  push(`${'Totalt'.padEnd(66, ' ')} ${data.total.padStart(14, ' ')}`, MARGIN_X, 11, '/F2')
  if (data.footer) { y -= 10; push(data.footer, MARGIN_X, 8, '/F1') }

  const fontF1 = 3 + pages.length * 2
  const fontF2 = fontF1 + 1
  const objects: string[] = []
  // 1: katalog, 2: pages, därefter page/content-par per sida, sist fonter.
  // Första sidan behåller objektnummer 3/4/5/6 så att en-sidiga PDF:er får samma struktur.
  objects.push('<< /Type /Catalog /Pages 2 0 R >>')
  const kids = pages.map((_, pageIndex) => `${3 + pageIndex * 2} 0 R`).join(' ')
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`)
  pages.forEach((ops, pageIndex) => {
    const contentObject = 4 + pageIndex * 2
    const content = ops.join('\n')
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 ${fontF1} 0 R /F2 ${fontF2} 0 R >> >> /Contents ${contentObject} 0 R >>`)
    objects.push(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`)
  })
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>')

  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefPos = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`
  return Buffer.from(pdf, 'latin1')
}
