/**
 * discrepancies.ts — matcha omräknade valideringsavvikelser mot
 * order_discrepancies-raderna (inkl. panelens kvitteringar).
 *
 * Workern räknar om avvikelser från PS-datan vid varje sync. Panelens
 * resolveDiscrepancy sätter resolved_at på befintliga rader. Utan matchning
 * skulle en kvitterad avvikelse räknas som ny varje runda och blockera för
 * evigt. Här matchas varje omräknad avvikelse mot befintliga rader på
 * (type, severity, canonical details) — en kvitterad rad täcker exakt en
 * likadan omräknad avvikelse (en-till-en, multiset). En avvikelse med samma
 * typ men annat innehåll (t.ex. annat n eller andra belopp) är en NY avvikelse
 * och täcks INTE av den gamla kvitteringen.
 */
import type { Discrepancy } from '../domain/validation.js'

export interface ExistingDiscrepancy {
  type: string
  severity: string
  details: unknown
  resolved: boolean
}

/** Deterministisk JSON-serialisering (sorterade nycklar) för details-jämförelse. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`
  }
  return JSON.stringify(v) ?? 'null'
}

/** Matchningsnyckel: typ + allvarlighetsgrad + exakt kontext (details). */
export function discrepancyKey(d: { type: string; severity: string; details: unknown }): string {
  return `${d.type}|${d.severity}|${stableStringify(d.details)}`
}

export interface ReconcileResult {
  /** Omräknade avvikelser som INTE täcks av en kvitterad rad (blockerar export/blockerar ordern). */
  open: Discrepancy[]
  /** Nya avvikelser som saknar motsvarande DB-rad → ska läggas till så panelen kan visa/kvittera dem. */
  toInsert: Discrepancy[]
}

export function reconcileDiscrepancies(computed: Discrepancy[], existing: ExistingDiscrepancy[]): ReconcileResult {
  const resolved = new Map<string, number>()
  const unresolved = new Map<string, number>()
  for (const row of existing) {
    const key = discrepancyKey(row)
    const m = row.resolved ? resolved : unresolved
    m.set(key, (m.get(key) ?? 0) + 1)
  }
  const open: Discrepancy[] = []
  const toInsert: Discrepancy[] = []
  for (const d of computed) {
    const key = discrepancyKey(d)
    const covered = resolved.get(key) ?? 0
    if (covered > 0) {
      resolved.set(key, covered - 1) // en kvittering täcker exakt en likadan avvikelse
      continue
    }
    const known = unresolved.get(key) ?? 0
    if (known > 0) unresolved.set(key, known - 1)
    else toInsert.push(d) // ny avvikelse: ingen befintlig rad att kvittera i panelen
    open.push(d)
  }
  return { open, toInsert }
}
