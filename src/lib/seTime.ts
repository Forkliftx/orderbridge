/**
 * seTime — kalenderdagar (bokföringsdatum) i installationens tidszon.
 *
 * Tidszonen är konfigurerbar per installation via settings-nyckeln 'timezone'
 * (bokföringskalendern är per bolag, inte per butik). Kärnfunktionerna är
 * tz-parametriserade (dateKeyIn/todayIn/startOfDayIn/endOfDayIn); se*-wrapparna
 * behåller Europe/Stockholm som default.
 *
 * Servern kör Etc/UTC och Postgres timezone=UTC — därför sker all offsethantering
 * här i JS, aldrig via pg ::date-jämförelser (som tolkas i serverns UTC).
 * Worker/ingest läser zonen en gång per körning och faller tillbaka på SE_TZ om
 * raden saknas eller är ogiltig.
 *
 * DST: EU byter klockan 02:00/03:00 lokal, aldrig vid midnatt — därför kan
 * start/slut-punkterna beräknas med tvåiterationskonvergens (skiftet max 2 h
 * gör att iterationen alltid konvergerar). Zoner som byter VID midnatt
 * (t.ex. America/Santiago) kan avvika en timme på själva växeldagen —
 * accepterat avstånd, EU-användare påverkas aldrig.
 */

/** Default-tidszon — bokföringskalenderns zon när settings-raden saknas. */
export const SE_TZ = 'Europe/Stockholm'

const PS_NAIVE_DATE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/
const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})?$/
const MIN_CALENDAR_YEAR = 2000
const MAX_CALENDAR_YEAR = 2100
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const

/**
 * isValidCalendarDate — strikt YYYY-MM-DD-validering för verkliga kalenderdagar
 * i intervallet 2000-2100.
 *
 * Varför: butiksinställningarnas datum kommer från panelen som text och
 * PostgreSQL tar emot värdet som text innan typkonvertering. DB-lagret ska
 * därför inte vara vår valideringsgräns för kalenderdagar: ett ogiltigt datum
 * blir antingen DB-fel/500 eller kan accepteras beroende på kolumn/miljö. En
 * ren regex räcker inte och `new Date()` med ett ogiltigt datum som 31 februari
 * rullar fram datumet till mars i stället för att avvisa det.
 *
 * Skottårslogiken är explicit (delbart med 4, men inte 100 om inte 400) i
 * stället för delegerad till Date, så att t.ex. 29 februari under icke-skottår
 * (inklusive sekelskiften som inte är skottår) avvisas medan 29 februari under
 * skottår accepteras deterministiskt i alla runtime- och tidszonsmiljöer.
 */
export function isValidCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = CALENDAR_DATE_RE.exec(value)
  if (!match) return false

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < MIN_CALENDAR_YEAR || year > MAX_CALENDAR_YEAR || month < 1 || month > 12 || day < 1) {
    return false
  }

  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const maxDay = month === 2 && leapYear ? 29 : DAYS_IN_MONTH[month - 1]
  return maxDay !== undefined && day <= maxDay
}

/** isValidIsoDate — giltigt YYYY-MM-DD eller ISO 8601-tidsstämpel i samma
 *  kalenderintervall. Datumdelen valideras med isValidCalendarDate innan
 *  Date.parse får avgöra om klock-/offsetdelen är giltig. */
export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 10) return isValidCalendarDate(value)

  const match = ISO_DATE_TIME_RE.exec(value)
  if (!match) return false
  const datePart = match[1]
  const hourRaw = match[2]
  const minuteRaw = match[3]
  const secondRaw = match[4]
  const zoneRaw = match[6]
  if (!datePart || !hourRaw || !minuteRaw || !isValidCalendarDate(datePart)) return false

  const hour = Number(hourRaw)
  const minute = Number(minuteRaw)
  const second = secondRaw === undefined ? 0 : Number(secondRaw)
  if (hour > 23 || minute > 59 || second > 59) return false
  if (zoneRaw !== undefined && zoneRaw !== 'Z') {
    const zoneHour = Number(zoneRaw.slice(1, 3))
    const zoneMinute = Number(zoneRaw.slice(4, 6))
    if (zoneHour > 23 || zoneMinute > 59) return false
  }
  return !Number.isNaN(Date.parse(value))
}

/**
 * parsePsDate — explicit UTC-tolkning av PrestaShop 1.6:s naiva datumsträngar.
 *
 * PS levererar date_add/date_upd/order_payments.date_add som
 * "YYYY-MM-DD HH:mm:ss" utan offset. `new Date(String(s))` tolkar en sådan
 * sträng i processens lokala tidszon och gör normaliseringen TZ-beroende.
 * Servern och Postgres kör UTC, så strängarna tolkas som UTC-väggklocka.
 * Vattenmärket i src/pipeline/watermark.ts gör samma tolkning explicit med
 * `(...::timestamp AT TIME ZONE 'UTC')`; den här parsern är den gemensamma
 * sanningen som normaliseringen använder och watermark-SQL:en speglar.
 *
 * Installationens `timezone` styr bokföringskalenderdagar (fakturadatum m.m.
 * via dateKeyIn), inte hur PS:s råa timestamptz tolkas. Att använda
 * Europe/Stockholm här skulle förskjuta redan lagrade datum (date_add/date_upd/
 * payment_date) 1–2 h och ändra syncfiltren.
 *
 * Endast exakt "YYYY-MM-DD HH:mm:ss" tolkas explicit som UTC. Andra format
 * (inkl. strängar med explicit offset) delegeras till Date-konstruktorn, och
 * ogiltiga värden blir Invalid Date utan att kasta.
 */
export function parsePsDate(value: unknown): Date {
  const s = String(value)
  if (PS_NAIVE_DATE_RE.test(s)) {
    // ISO-format med Z: samma kalender-/klockslagsvalidering som Date, men
    // alltid UTC oavsett processens TZ (t.ex. '0000-00-00 00:00:00' → Invalid).
    return new Date(`${s.replace(' ', 'T')}Z`)
  }
  return new Date(s)
}

/** Validera ett IANA-zonnamn (t.ex. 'Europe/Berlin'). Ogiltiga namn → false. */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

// Formatter-cache per zon (en sync-runda använder en zon — cache trimmar CPU).
const dayFmtCache = new Map<string, Intl.DateTimeFormat>()
function dayFmt(tz: string): Intl.DateTimeFormat {
  let f = dayFmtCache.get(tz)
  if (!f) {
    // 'sv-SE' ger YYYY-MM-DD direkt; formatet är instansoberoende av värd-TZ.
    f = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    dayFmtCache.set(tz, f)
  }
  return f
}

const offsetFmtCache = new Map<string, Intl.DateTimeFormat>()
function offsetFmt(tz: string): Intl.DateTimeFormat {
  let f = offsetFmtCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    offsetFmtCache.set(tz, f)
  }
  return f
}

/** Offset (ms) för zonen vid en given instans: local-as-UTC minus UTC-instansen. */
function offsetMs(tz: string, date: Date): number {
  const parts = offsetFmt(tz).formatToParts(date)
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value)
  const asUTC = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour') % 24, n('minute'), n('second'))
  // Formateringen släpper instansens millisekunder, så råa offseten kan
  // innehålla 1–999 ms brus. Alla verkliga offsetter är hela minuter
  // (60/120 min; även +5:30 och +5:45) — runda.
  const raw = asUTC - date.getTime()
  return Math.round(raw / 60000) * 60000
}

// ── tz-parametriserad kärna ─────────────────────────────────────────────────

/** Kalenderdag (YYYY-MM-DD) som en tidsstämpel tillhör i zonen. */
export function dateKeyIn(tz: string, date: Date): string {
  return dayFmt(tz).format(date)
}

/** Dagens kalenderdag i zonen (inte UTC-dagen — skiljer vid dygnsväxeln). */
export function todayIn(tz: string): string {
  return dateKeyIn(tz, new Date())
}

/** Zonens dagstart (00:00 lokal) som UTC-instans. */
export function startOfDayIn(tz: string, isoDate: string): Date {
  const naive = Date.parse(isoDate + 'T00:00:00Z')
  // Två iterationer: offset vid ~midnatt lokal är dagens offset (inget DST-byte
  // sker vid midnatt i EU), men itererar ändå en extra gång för robusthet.
  const t1 = naive - offsetMs(tz, new Date(naive))
  const t2 = naive - offsetMs(tz, new Date(t1))
  return new Date(t2)
}

/** Zonens dagsslut (23:59:59.999 lokal) som UTC-instans. */
export function endOfDayIn(tz: string, isoDate: string): Date {
  const naive = Date.parse(isoDate + 'T23:59:59.999Z')
  const t1 = naive - offsetMs(tz, new Date(naive))
  const t2 = naive - offsetMs(tz, new Date(t1))
  return new Date(t2)
}

// ── SE-behållare med Europe/Stockholm som default ───────────────────────────

/** Kalenderdag i svensk tid. */
export function seDateKey(date: Date): string { return dateKeyIn(SE_TZ, date) }

/** Dagens svenska kalenderdag. */
export function seToday(): string { return todayIn(SE_TZ) }

/** Svensk dagstart som UTC-instans. */
export function seStartOfDay(isoDate: string): Date { return startOfDayIn(SE_TZ, isoDate) }

/** Svenskt dagsslut som UTC-instans. */
export function seEndOfDay(isoDate: string): Date { return endOfDayIn(SE_TZ, isoDate) }

/** pg DATE-kolumn (Date-objekt vid UTC-midnatt) eller datumsträng → YYYY-MM-DD.
 * pg levererar DATE som Date-objekt; String(date).slice(0,10) ger ett
 * veckodagsnamn. toISOString ger rätt datum eftersom pg DATE:ar är UTC-midnatt
 * utan tidszonbetydelse (ren kalenderdag). */
export function dateKey(v: unknown): string | null {
  if (v == null) return null
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  return String(v).slice(0, 10)
}

/** Ren kalenderdagsaritmetik på YYYY-MM-DD-nycklar (förfallodag = fakturadag + 14).
 * Tidszonoberoende: nycklarna ÄR kalenderdagar, 12:00 UTC är samma kalenderdag
 * i alla zoner (inga zoner byter DST vid 12:00 lokal). */
export function seDatePlusDays(isoDate: string, days: number): string {
  const d = new Date(isoDate + 'T12:00:00Z')
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}
