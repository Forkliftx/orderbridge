import { describe, it, expect } from 'vitest'
import { reconcileDiscrepancies, discrepancyKey, stableStringify } from '../src/pipeline/discrepancies.js'
import type { Discrepancy } from '../src/domain/validation.js'

/**
 * Verifierar avvikelsematchning mellan syncar. Workern räknar om avvikelser
 * från PS varje sync; en avvikelse som kvitterats i panelen
 * (order_discrepancies.resolved_at satt) ska inte blockera exporten igen.
 * Matchningen är (type, severity, details) en-till-en.
 */

const disc = (type: Discrepancy['type'], severity: 'yellow' | 'red', details: Record<string, unknown> = {}): Discrepancy =>
  ({ type, severity, details })

const row = (d: Discrepancy, resolved: boolean) =>
  ({ type: d.type, severity: d.severity, details: d.details, resolved })

describe('F4: reconcileDiscrepancies — kvitterade avvikelser', () => {
  it('gul missing_txn_id kvitterad i panelen → blockerar inte exporten', () => {
    const d = disc('missing_txn_id', 'yellow', { n: 1 })
    const r = reconcileDiscrepancies([d], [row(d, true)])
    expect(r.open).toEqual([])
    expect(r.toInsert).toEqual([])
  })

  it('gul missing_txn_id INTE kvitterad → blockerar fortfarande', () => {
    const d = disc('missing_txn_id', 'yellow', { n: 1 })
    const r = reconcileDiscrepancies([d], [row(d, false)])
    expect(r.open).toEqual([d])
    expect(r.toInsert).toEqual([]) // raden finns redan i panelen
  })

  it('idempotens: ny avvikelse utan DB-rad läggs till en gång, nästa runda inget nytt', () => {
    const d = disc('missing_txn_id', 'yellow', { n: 2 })
    const first = reconcileDiscrepancies([d], [])
    expect(first.open).toEqual([d])
    expect(first.toInsert).toEqual([d])
    const second = reconcileDiscrepancies([d], [...first.toInsert.map((x) => row(x, false))])
    expect(second.open).toEqual([d])
    expect(second.toInsert).toEqual([])
  })

  it('samma typ men NY kontext (n ändrat 1→2) täcks INTE av gammal kvittering', () => {
    const old = disc('missing_txn_id', 'yellow', { n: 1 })
    const ny = disc('missing_txn_id', 'yellow', { n: 2 })
    const r = reconcileDiscrepancies([ny], [row(old, true)])
    expect(r.open).toEqual([ny])
    expect(r.toInsert).toEqual([ny])
  })

  it('en kvittering täcker exakt EN likadan avvikelse (multiset)', () => {
    const d1 = disc('vat_unclear', 'red', { order_detail: 1, name: 'A' })
    const d2 = disc('vat_unclear', 'red', { order_detail: 2, name: 'B' })
    const r = reconcileDiscrepancies([d1, d2], [row(d1, true)])
    expect(r.open).toEqual([d2]) // d1 kvitterad, d2 är ny/olöst
    expect(r.toInsert).toEqual([d2])
  })

  it('röd avvikelse olöst blockerar (open innehåller red)', () => {
    const d = disc('payment_mismatch', 'red', { paid_sum_ore: 20000, order_total_ore: 24450 })
    const r = reconcileDiscrepancies([d], [row(d, false)])
    expect(r.open).toEqual([d])
  })

  it('röd kvitterad: panelen tillåter resolve av röd + unblock → räknas inte som blockande', () => {
    const d = disc('payment_mismatch', 'red', { paid_sum_ore: 20000, order_total_ore: 24450 })
    const r = reconcileDiscrepancies([d], [row(d, true)])
    expect(r.open).toEqual([])
  })

  it('selectPayments-vägen: filtrerade betalningsrader ger inga avvikelser, gamla kvittade rader stör inte', () => {
    const oldRed = disc('payment_mismatch', 'red', { paid_sum_ore: 68000, order_total_ore: 34000, n_payments: 2 })
    const oldYellow = disc('missing_txn_id', 'yellow', { n: 1 })
    const r = reconcileDiscrepancies([], [row(oldRed, true), row(oldYellow, true)])
    expect(r.open).toEqual([])
    expect(r.toInsert).toEqual([])
  })

  it('details-jämförelsen är nyckelordsoberoende (jsonb kan ändra nyckelordning)', () => {
    const a = disc('sum_mismatch', 'red', { computed_ore: 100, order_paid_ore: 101 })
    const b = disc('sum_mismatch', 'red', { order_paid_ore: 101, computed_ore: 100 })
    expect(discrepancyKey(a)).toBe(discrepancyKey(b))
    expect(reconcileDiscrepancies([b], [row(a, true)]).open).toEqual([])
    expect(stableStringify({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}')
  })
})
