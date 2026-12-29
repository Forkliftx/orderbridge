/**
 * Verifierar att externa klienter inte hänger cron-jobbet. Ps16Client och
 * StripeClient är read-only (GET), så begränsat retry är säkert för nätverksfel,
 * timeout och 5xx; 4xx (t.ex. 401/404) ska aldrig göras om.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Ps16Client } from '../src/ps/Ps16Client.js'
import { listBalanceTransactions } from '../src/stripe/StripeClient.js'

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const hangingFetch = () => vi.fn((_url: string | URL, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(new DOMException('This operation was aborted', 'AbortError'))
    })
  }),
)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('V17: Ps16Client timeout och retry', () => {
  it('avbryter hängande anrop efter 30 s och namnger endpoint', async () => {
    vi.useFakeTimers()
    const fetchMock = hangingFetch()
    vi.stubGlobal('fetch', fetchMock)
    const client = new Ps16Client({ url: 'http://ps.invalid', apiKey: 'key', currencyIso: 'SEK' })

    const promise = client.fetchOrders({ paidStateIds: [3] })
    const rejection = expect(promise).rejects.toThrow(/PS orders timeout after 30000 ms: http:\/\/ps\.invalid\/api\/orders/)

    await vi.advanceTimersByTimeAsync(30_000)
    await vi.advanceTimersByTimeAsync(250)
    await vi.advanceTimersByTimeAsync(30_000)

    await rejection
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('gör om ett engångs-nätverksfel exakt en gång och lyckas', async () => {
    const orderCalls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url)
      if (u.includes('/api/orders')) {
        orderCalls.push(u)
        if (orderCalls.length === 1) throw new TypeError('fetch failed')
        return jsonResponse({ orders: [] })
      }
      if (u.includes('/api/currencies')) return jsonResponse({ currencies: [] })
      throw new Error(`oväntat anrop: ${u}`)
    }))
    const client = new Ps16Client({ url: 'http://ps.invalid', apiKey: 'key', currencyIso: 'SEK' })

    await expect(client.fetchOrders({ paidStateIds: [3] })).resolves.toEqual([])
    expect(orderCalls).toHaveLength(2)
  })

  it.each([401, 404])('gör inte om HTTP %i', async (status) => {
    const fetchMock = vi.fn(async () => new Response('fel', { status }))
    vi.stubGlobal('fetch', fetchMock)
    const client = new Ps16Client({ url: 'http://ps.invalid', apiKey: 'key', currencyIso: 'SEK' })

    await expect(client.fetchOrders({ paidStateIds: [3] })).rejects.toThrow(`PS orders HTTP ${status}`)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('V17: StripeClient timeout och retry', () => {
  it('avbryter hängande anrop efter 30 s och namnger endpoint', async () => {
    vi.useFakeTimers()
    const fetchMock = hangingFetch()
    vi.stubGlobal('fetch', fetchMock)

    const promise = listBalanceTransactions({ apiKey: 'sk_test' })
    const rejection = expect(promise).rejects.toThrow(
      /Stripe balance_transactions timeout after 30000 ms: api\.stripe\.com\/v1\/balance_transactions/,
    )

    await vi.advanceTimersByTimeAsync(30_000)
    await vi.advanceTimersByTimeAsync(250)
    await vi.advanceTimersByTimeAsync(30_000)

    await rejection
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('gör om ett engångs-503 exakt en gång och lyckas', async () => {
    let calls = 0
    const fetchMock = vi.fn(async () => {
      calls++
      if (calls === 1) return new Response('busy', { status: 503 })
      return jsonResponse({ object: 'list', data: [], has_more: false })
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(listBalanceTransactions({ apiKey: 'sk_test' })).resolves.toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each([401, 404])('gör inte om HTTP %i', async (status) => {
    const fetchMock = vi.fn(async () => new Response('fel', { status }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(listBalanceTransactions({ apiKey: 'sk_test' })).rejects.toThrow(`Stripe ${status}`)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
