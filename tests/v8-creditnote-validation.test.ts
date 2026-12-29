import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { buildPanelServer } from '../src/panel/server.js'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import {
  CREDIT_NOTE_DESCRIPTION_MAX_LENGTH,
  CREDIT_NOTE_REASON_MAX_LENGTH,
} from '../src/panel/creditNoteValidation.js'

const cfg = { password: 'hemligt', sessionSecret: 's' }

const snapshot = {
  psOrderId: 9001, classifiedAt: '', deliveryCountry: 'SE', exportOrder: false,
  lines: [{
    kind: 'product' as const, description: 'Testprodukt A', quantity: 6, unitPriceExclOre: 2560,
    lineTotalExclOre: 15360, rateBps: 2500 as const, vatAmountOre: 3840,
    lineTotalInclOre: 19200, basis: 'od:1',
  }],
  totalExclOre: 19560, totalVatOre: 4890, totalInclOre: 24450,
  orderTotalPaidInclOre: 24450, warnings: [],
}

const row = (overrides: Record<string, unknown> = {}) => ({
  description: 'Testprodukt A', quantity: 1, amountInclOre: 3200, vatBps: 2500,
  ...overrides,
})

const body = (overrides: Record<string, unknown> = {}) => ({
  reason: 'kund returnerade 1 st', rows: [row()], ...overrides,
})

const seedTransfer = (repo: MemoryRepo) => repo.seed({
  id: 't1', psOrderId: 9001, psReference: 'REF1', state: 'synced',
  snapshot, totalPaidInclOre: 24450, payments: [], discrepancies: [],
})

async function login(app: ReturnType<typeof buildPanelServer>) {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'hemligt' } })
  const cookie = r.cookies.find((c) => c.name === 'ob_session')
  return { cookieHeader: `ob_session=${cookie?.value}`, csrf: r.json().csrfToken as string }
}

describe('V8: kreditnotsvalidering i panel-API:t', () => {
  let app: ReturnType<typeof buildPanelServer>
  let repo: MemoryRepo
  let headers: { cookieHeader: string; csrf: string }

  beforeEach(async () => {
    repo = new MemoryRepo()
    app = buildPanelServer(repo, cfg)
    seedTransfer(repo)
    headers = await login(app)
  })

  const postCredit = (payload: unknown) => app.inject({
    method: 'POST',
    url: '/api/transfers/t1/credit',
    headers: { cookie: headers.cookieHeader, 'x-csrf-token': headers.csrf },
    payload,
  })

  it('(1) negativt belopp ger 400 och skapar ingen kreditnot', async () => {
    const r = await postCredit(body({ rows: [row({ amountInclOre: -100 })] }))
    expect(r.statusCode).toBe(400)
    expect(repo.creditNotes.size).toBe(0)
  })

  it('(2) icke-heltal och strängar i belopp ger 400', async () => {
    for (const amount of [100.5, '3200']) {
      const r = await postCredit(body({ rows: [row({ amountInclOre: amount })] }))
      expect(r.statusCode).toBe(400)
    }
    expect(repo.creditNotes.size).toBe(0)
  })

  it('(3) radsumma som inte matchar total_credited_ore ger 400', async () => {
    const r = await postCredit(body({ total_credited_ore: 3300 }))
    expect(r.statusCode).toBe(400)
    expect(r.json().reason).toContain('total_credited_ore')
    expect(repo.creditNotes.size).toBe(0)
  })

  it('(4) saknade obligatoriska fält ger 400', async () => {
    const invalidPayloads: unknown[] = [
      { rows: [row()] },
      { reason: 'saknar rader' },
      body({ rows: [row({ description: undefined })] }),
      body({ rows: [row({ quantity: undefined })] }),
      body({ rows: [row({ amountInclOre: undefined })] }),
      body({ rows: [row({ vatBps: undefined })] }),
    ]
    for (const payload of invalidPayloads) {
      const r = await postCredit(payload)
      expect(r.statusCode).toBe(400)
    }
    expect(repo.creditNotes.size).toBe(0)
  })

  it('(5) maxlängd-överskridande reason och description ger 400', async () => {
    const tooLongReason = await postCredit(body({ reason: 'x'.repeat(CREDIT_NOTE_REASON_MAX_LENGTH + 1) }))
    expect(tooLongReason.statusCode).toBe(400)
    const tooLongDescription = await postCredit(body({
      rows: [row({ description: 'x'.repeat(CREDIT_NOTE_DESCRIPTION_MAX_LENGTH + 1) })],
    }))
    expect(tooLongDescription.statusCode).toBe(400)
    expect(repo.creditNotes.size).toBe(0)
  })

  it('(5b) dubblerade rader ger 400', async () => {
    const r = await postCredit(body({
      rows: [row({ amountInclOre: 1000 }), row({ amountInclOre: 2200 })],
      total_credited_ore: 3200,
    }))
    expect(r.statusCode).toBe(400)
    expect(repo.creditNotes.size).toBe(0)
  })

  it('(6) frisk kreditnot passerar som för utan total_credited_ore', async () => {
    const r = await postCredit(body())
    expect(r.statusCode).toBe(200)
    expect(r.json().credit).toMatchObject({
      status: 'review_case', reason: 'kund returnerade 1 st', totalCreditedOre: 3200,
    })
    expect(repo.creditNotes.size).toBe(1)
  })

  it('(6b) frisk kreditnot med matchande total_credited_ore passerar', async () => {
    const r = await postCredit(body({ total_credited_ore: 3200 }))
    expect(r.statusCode).toBe(200)
    expect(r.json().credit.totalCreditedOre).toBe(3200)
  })

  it('cap-överskridande med giltig body ger fortsatt 409', async () => {
    const r = await postCredit(body({ rows: [row({ quantity: 10, amountInclOre: 40000 })] }))
    expect(r.statusCode).toBe(409)
    expect(r.json().reason).toContain('cap')
  })
})

describe('V8: samma validering i MemoryRepo och PostgresRepo', () => {
  const invalidInputs: unknown[] = [
    body({ rows: [row({ amountInclOre: -100 })] }),
    body({ rows: [row({ amountInclOre: 100.5 })] }),
    body({ total_credited_ore: 3300 }),
    { rows: [row()] },
    body({ reason: 'x'.repeat(CREDIT_NOTE_REASON_MAX_LENGTH + 1) }),
    body({ rows: [row(), row()] }),
  ]

  it('båda repon avvisar ogiltig input innan cap-beräkning eller SQL', async () => {
    const connect = vi.fn(async () => { throw new Error('DB ska inte anropas') })
    const pgRepo = new PostgresRepo({ connect } as unknown as Pool)
    const memRepo = new MemoryRepo()

    for (const input of invalidInputs) {
      const memResult = await memRepo.createCreditNote('t1', input as never, 'panel')
      const pgResult = await pgRepo.createCreditNote('t1', input as never, 'panel')
      expect(memResult.ok).toBe(false)
      expect(pgResult).toEqual(memResult)
    }
    expect(connect).not.toHaveBeenCalled()
  })

  it('PostgresRepo accepterar giltig kreditnot med matchande total', async () => {
    const query = vi.fn(async (sql: string) => {
      const trimmed = sql.trim()
      if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') return { rows: [], rowCount: 0 }
      if (trimmed.startsWith('SELECT vat_snapshot, ps_order_id')) {
        return { rows: [{ vat_snapshot: snapshot, ps_order_id: 9001 }], rowCount: 1 }
      }
      if (trimmed.startsWith('SELECT COALESCE(SUM(total_credited_ore)')) return { rows: [{ s: '0' }], rowCount: 1 }
      if (trimmed.startsWith('SELECT rows FROM orderbridge.credit_notes')) return { rows: [], rowCount: 0 }
      if (trimmed.startsWith('INSERT INTO orderbridge.credit_notes')) {
        return { rows: [{ id: 'cn-pg-1', created_at: new Date('2026-12-21T00:00:00Z') }], rowCount: 1 }
      }
      if (trimmed.startsWith('INSERT INTO orderbridge.event_log')) return { rows: [], rowCount: 1 }
      throw new Error(`oväntad SQL: ${trimmed}`)
    })
    const release = vi.fn()
    const pool = { connect: vi.fn(async () => ({ query, release })) }
    const repo = new PostgresRepo(pool as unknown as Pool)

    const r = await repo.createCreditNote('t1', body({ total_credited_ore: 3200 }) as never, 'panel')
    expect(r.ok).toBe(true)
    expect(r.credit).toMatchObject({ status: 'review_case', totalCreditedOre: 3200 })
    expect(release).toHaveBeenCalledTimes(1)
  })
})
