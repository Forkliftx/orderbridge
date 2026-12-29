/**
 * PrestaShopClient.ts — adapter-kontrakt (leverantörsneutralt).
 * Resten av OrderBridge ser ALDRIG PS-versionens wire-format: Ps16Client översätter.
 * Andra PS-versioner kan implementera samma interface.
 */
import type { NormalizedOrder, NormalizedPayment } from './normalize.js'

export interface FetchOrdersQuery {
  /** PS order_state-id:n som räknas som betald (per store-konfig) */
  paidStateIds: number[]
  /** Inkrementell: enbart ordrar med date_upd >= denna tidpunkt (PS saknar
   *  filter/sort på date_upd — klienten filtrerar senaste N via sort=[id_DESC]) */
  since?: Date
  /** datumintervall på date_add — from = fönstrets start (order_cutoff) */
  from?: Date
  to?: Date
  /** enskild order */
  orderId?: number
  /** max antal senaste ordrar att hämta (PS 1.6 saknar datumfilter) */
  limit?: number
}

/** En PS-order som inte kunde normaliseras. Returneras separat så att workern kan
 *  göra felet synligt i panelen utan att stoppa friska ordrar i samma batch. */
export interface OrderNormalizationFailure {
  /** Numeriskt PS-id om raw.id gick att tolka; null om id saknas/är ogiltigt. */
  psOrderId: number | null
  /** Rå PS-order (sparas i ps_orders.raw för felsökning/eftergranskning). */
  raw: Record<string, unknown>
  error: string
}

export interface FetchOrdersResult {
  orders: NormalizedOrder[]
  normalizationErrors: OrderNormalizationFailure[]
}

export interface PrestaShopClient {
  /** Hämta betalda ordrar enligt query. Returnerar normaliserade order + rådata-snapshots. */
  fetchOrders(query: FetchOrdersQuery): Promise<NormalizedOrder[]>
  /** Valfri detaljerad variant: returnerar även ordrar som inte kunde normaliseras.
   *  Finns för att äldre/testklienter som bara implementerar fetchOrders ska fungera. */
  fetchOrdersWithFailures?(query: FetchOrdersQuery): Promise<FetchOrdersResult>
  /** Hämta betalningsposter för en ordereferens. */
  fetchPayments(orderReference: string): Promise<NormalizedPayment[]>
  /** Råformatet (för immutable snapshot) levereras med varje order. */
}
