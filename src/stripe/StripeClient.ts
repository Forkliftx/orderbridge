/**
 * StripeClient.ts — tunn read-only REST-klient mot Stripe.
 *
 * Körs på gateway-sidan där STRIPE_API_KEY hanteras av egress-proxyn.
 * OrderBridge-servern behöver aldrig nyckeln: payoutdata hämtas här och skickas
 * vidare till OrderBridge via SSH.
 *
 * Vi behöver INTE /v1/payouts (kräver payout_read): balance_transactions
 * räcker — type=payout ger utbetalningarna (amount = netto som landar på
 * banken) och type=charge/refund ger inkassot med exakta avgifter.
 */

export interface StripeBalanceTxn {
  id: string
  object: 'balance_transaction'
  amount: number          // öre; positivt charge, negativt payout/refund
  available_on: number    // unix
  created: number        // unix
  currency: string
  description: string | null
  fee: number             // öre
  fee_details: Array<{ amount: number; type: string; description: string | null }>
  net: number             // amount - fee
  payout: string | null   // koppling till payout-objektet (kan vara null i listvy)
  reporting_category: string
  status: string
  type: string             // 'charge' | 'payout' | 'refund' | …
  source: string          // ch_/re_/po_-id
}

interface StripeList<T> { object: string; data: T[]; has_more: boolean }

const REQUEST_TIMEOUT_MS = 30_000
const MAX_ATTEMPTS = 2
const RETRY_BASE_DELAY_MS = 250

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function fetchBalanceTransactionsPage(url: string, apiKey: string): Promise<StripeList<StripeBalanceTxn>> {
  const parsed = new URL(url)
  const endpoint = `${parsed.host}${parsed.pathname}`

  for (let attempt = 1; ; attempt++) {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, REQUEST_TIMEOUT_MS)

    let res: Response
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      })
    } catch (e) {
      clearTimeout(timer)
      // Stripe-anropen är read-only (GET), så timeout/nätverksfel kan säkert göras om.
      if (timedOut) {
        if (attempt < MAX_ATTEMPTS) {
          await wait(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
          continue
        }
        throw new Error(`Stripe balance_transactions timeout after ${REQUEST_TIMEOUT_MS} ms: ${endpoint}`)
      }
      if (attempt < MAX_ATTEMPTS) {
        await wait(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
        continue
      }
      throw new Error(`Stripe balance_transactions network error after ${MAX_ATTEMPTS} attempts: ${endpoint}: ${e instanceof Error ? e.message : String(e)}`)
    }
    clearTimeout(timer)

    if (!res.ok) {
      // Endast 5xx/timeout/nätverksfel retryas; 4xx (inkl. 401/403/404) är inte transienta.
      if (res.status >= 500 && attempt < MAX_ATTEMPTS) {
        await res.body?.cancel().catch(() => {})
        await wait(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
        continue
      }
      throw new Error(`Stripe ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`)
    }
    return (await res.json()) as StripeList<StripeBalanceTxn>
  }
}

/**
 * Hämtar alla balance_transactions (paginerad, 100 sidvis) av en given typ
 * och valfri tidsram. Read-only nyckeln tillåter exakt detta.
 */
export async function listBalanceTransactions(opts: {
  apiKey: string
  type?: 'payout' | 'charge' | 'payment' | 'refund' | 'payout_fee'
  createdAfter?: number   // unix, exklusivt (start på insamlingen)
  limit?: number
}): Promise<StripeBalanceTxn[]> {
  const out: StripeBalanceTxn[] = []
  let url: string | null =
    `https://api.stripe.com/v1/balance_transactions?limit=100` +
    (opts.type ? `&type=${opts.type}` : '') +
    (opts.createdAfter ? `&created[gt]=${opts.createdAfter}` : '')
  while (url) {
    const page = await fetchBalanceTransactionsPage(url, opts.apiKey)
    out.push(...page.data)
    const last = page.data[page.data.length - 1]
    url = page.has_more && last
      ? `https://api.stripe.com/v1/balance_transactions?limit=100&starting_after=${last.id}${opts.type ? `&type=${opts.type}` : ''}${opts.createdAfter ? `&created[gt]=${opts.createdAfter}` : ''}`
      : null
  }
  return out
}
