import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { Ps16Client } from '../src/ps/Ps16Client.js'

const fx = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'))
const rawOrder = (over: Record<string, unknown>) => ({
  ...fx('ps_order_se_25.json').orders[0],
  ...over,
})

const currenciesJson = {
  currencies: [{ id: '1', name: 'Krona', iso_code: 'SEK', active: '1' }],
}

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
})

const client = () => new Ps16Client({ url: 'http://ps.invalid', apiKey: '***', currencyIso: 'SEK' })

/** Stubbar PS 1.6: sort=[id_DESC] + limit=offset,antal. */
function stubPaginatedPs(orders: Record<string, unknown>[]) {
  const sorted = [...orders].sort((a, b) => Number(b.id) - Number(a.id))
  const orderCalls: URL[] = []
  const currencyCalls: URL[] = []

  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
    const u = new URL(String(url))
    if (u.pathname.endsWith('/api/currencies')) {
      currencyCalls.push(u)
      return jsonResponse(currenciesJson)
    }
    if (!u.pathname.endsWith('/api/orders')) throw new Error(`oväntat anrop: ${u}`)
    orderCalls.push(u)

    const limitParam = u.searchParams.get('limit') ?? '100'
    let offset = 0
    let count = 100
    if (limitParam.includes(',')) {
      const [rawOffset, rawCount] = limitParam.split(',').map(Number)
      offset = rawOffset!
      count = rawCount!
    } else {
      count = Number(limitParam)
    }

    const filterId = u.searchParams.get('filter[id]')
    const matched = filterId ? sorted.filter((o) => String(o.id) === filterId) : sorted
    return jsonResponse({ orders: matched.slice(offset, offset + count) })
  }))

  return { orderCalls, currencyCalls }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('V3: Ps16Client paginerar hela orders-listan', () => {
  it('fler ordrar än page-limit hämtas alla', async () => {
    const { orderCalls } = stubPaginatedPs([
      rawOrder({ id: '110' }),
      rawOrder({ id: '109' }),
      rawOrder({ id: '108' }),
      rawOrder({ id: '107' }),
      rawOrder({ id: '106' }),
    ])

    const rows = await client().fetchOrders({ paidStateIds: [2, 3], limit: 2 })

    expect(rows.map((o) => o.psOrderId)).toEqual([110, 109, 108, 107, 106])
    expect(orderCalls.map((u) => u.searchParams.get('limit'))).toEqual(['2', '2,2', '4,2'])
  })

  it('gammal order med sent date_upd utanför senaste sidan fångas', async () => {
    const { orderCalls } = stubPaginatedPs([
      rawOrder({ id: '110', date_add: '2026-12-10 10:00:00', date_upd: '2026-12-10 10:00:00' }),
      rawOrder({ id: '109', date_add: '2026-11-01 10:00:00', date_upd: '2026-11-01 10:00:00' }),
      rawOrder({ id: '108', date_add: '2026-11-02 10:00:00', date_upd: '2026-11-02 10:00:00' }),
      rawOrder({ id: '107', date_add: '2026-11-03 10:00:00', date_upd: '2026-11-03 10:00:00' }),
      // Lågt id men uppdaterad sent: hamnar långt utanför första sidan.
      rawOrder({ id: '106', date_add: '2026-10-01 10:00:00', date_upd: '2026-12-20 09:00:00' }),
    ])

    const rows = await client().fetchOrders({
      paidStateIds: [2, 3],
      since: new Date('2026-12-05T00:00:00.000Z'),
      limit: 2,
    })

    expect(rows.map((o) => o.psOrderId)).toEqual([110, 106])
    expect(orderCalls).toHaveLength(3)
  })

  it('normalflöde under sidstorleken gör bara ett orders-anrop', async () => {
    const { orderCalls, currencyCalls } = stubPaginatedPs([
      rawOrder({ id: '9202', date_add: '2026-12-10 10:00:00', date_upd: '2026-12-10 10:00:00' }),
      rawOrder({ id: '9201', current_state: '2', date_add: '2026-11-10 10:00:00', date_upd: '2026-11-10 10:00:00' }),
    ])

    const rows = await client().fetchOrders({
      paidStateIds: [2, 3],
      since: new Date('2026-12-01T00:00:00.000Z'),
    })

    expect(rows.map((o) => o.psOrderId)).toEqual([9202])
    expect(orderCalls).toHaveLength(1)
    expect(orderCalls[0]!.searchParams.get('limit')).toBe('100')
    expect(orderCalls[0]!.searchParams.get('sort')).toBe('[id_DESC]')
    expect(currencyCalls).toHaveLength(1)
  })

  it('full sida som inte kan pagineras vidare larmar och trunkerar inte tyst', async () => {
    const fullPage = [rawOrder({ id: '9302' }), rawOrder({ id: '9301' })]
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = new URL(String(url))
      if (u.pathname.endsWith('/api/currencies')) return jsonResponse(currenciesJson)
      // Simulerar server som ignorerar offset: samma fulla sida om och om igen.
      return jsonResponse({ orders: fullPage })
    }))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(client().fetchOrders({ paidStateIds: [2, 3], limit: 2 }))
      .rejects.toThrow(/trunkerad/)
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('full sida'))
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('trunkerad'))
  })

  it('senare sidfel ger inget partiellt resultat (allt-eller-inget)', async () => {
    let orderAttempt = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = new URL(String(url))
      if (u.pathname.endsWith('/api/currencies')) return jsonResponse(currenciesJson)
      orderAttempt++
      if (orderAttempt === 1) return jsonResponse({ orders: [rawOrder({ id: '9402' }), rawOrder({ id: '9401' })] })
      return jsonResponse({ error: 'nere' }, 400)
    }))

    await expect(client().fetchOrders({ paidStateIds: [2, 3], limit: 2 }))
      .rejects.toThrow('PS orders HTTP 400')
  })
})
