import { describe, it, expect } from 'vitest'
import { transitionTransfer, type Queryable } from '../src/lib/transferState.js'

/**
 * Verifierar att transitionTransfer placerar setSql-parametrar efter
 * where/state-parametrarna. Med tvåparams-nyckeln {storeId, psOrderId} är
 * state $3, så en setSql som refererar till $3 eller lägre nekas; med
 * enparams-nyckeln är $3 däremot ledigt.
 */

/** Fakedatabas som fångar SQL + params för att verifiera index-/ordnings­logiken. */
function stubDb(state = 'accounted_created') {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const db: Queryable = {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params: params ?? [] })
      return { rows: [{ id: 't1', state, changed: true }] } as never
    },
  }
  return { db, calls }
}

describe('F14: setSql-parametrar måste ligga efter where/state (order 2569)', () => {
  it('tvåparams-nyckel: state = $3 ⇒ setSql-referens till $3 nekas av guarden', async () => {
    const { db } = stubDb()
    // Exakt det anrop som fällde order 2569 i produktion:
    await expect(transitionTransfer(db, { storeId: 's1', psOrderId: 2569 }, 'accounted_created',
      { actor: 'worker', setSql: 'accounted_invoice_id = $3', params: ['inv-1'] }))
      .rejects.toThrow(/första fria index är \$4/)
  })

  it('tvåparams-nyckel: $4 binds till setSql-värdet — params-ordning verifierad', async () => {
    const { db, calls } = stubDb()
    const r = await transitionTransfer(db, { storeId: 's1', psOrderId: 2569 }, 'accounted_created',
      { actor: 'worker', setSql: 'accounted_invoice_id = $4', params: ['inv-1'] })
    expect(r).toEqual({ changed: true, state: 'accounted_created' })
    expect(calls[0]!.params).toEqual(['s1', 2569, 'accounted_created', 'inv-1', 'worker', expect.any(String)])
  })

  it('enparams-nyckel: $3 är ledigt för setSql (state = $2) — PostgresRepo-formen', async () => {
    const { db, calls } = stubDb()
    await transitionTransfer(db, { id: 't1' }, 'accounted_created',
      { actor: 'worker', setSql: 'accounted_invoice_id = $3', params: ['inv-1'] })
    expect(calls[0]!.params).toEqual(['t1', 'accounted_created', 'inv-1', 'worker', expect.any(String)])
  })

  it('setSql utan parametrar påverkas inte av guarden', async () => {
    const { db } = stubDb('synced')
    await expect(transitionTransfer(db, { storeId: 's1', psOrderId: 1 }, 'synced',
      { actor: 'system', setSql: 'attempt_count = 0' }))
      .resolves.toEqual({ changed: true, state: 'synced' })
  })
})
