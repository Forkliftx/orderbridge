/**
 * normalizationErrors.ts — en PS-order som inte kan normaliseras ska synas
 * i panelen i stället för att försvinna tyst.
 *
 * Design:
 *  - ps_orders får en platshållar-snapshot (rådata + säkra fallbackvärden) så att
 *    transfers-FK:n och panelens JOIN fungerar. Rådatan är kvar oförändrad i raw.
 *  - transfers skapas i state='failed' med blockerad orsak normalization_error och
 *    en röd order_discrepancies-rad av typen normalization_error.
 *  - När ordern senare kan normaliseras igen återställs ps_orders-raden med riktiga
 *    värden och karantänstransfern tas bort; workern kör då normala flödet från början.
 */
import type { Pool } from 'pg'
import type { OrderNormalizationFailure } from '../ps/PrestaShopClient.js'
import type { NormalizedOrder, NormalizedPayment } from '../ps/normalize.js'
import { buildIdempotencyKey } from './export.js'
import { deriveDatePaid } from './saveOrder.js'
import { transitionTransfer } from '../lib/transferState.js'

const asRawRecord = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

const rawInt = (v: unknown, fallback: number): number => {
  const n = Number(v)
  return Number.isInteger(n) && n >= 0 ? n : fallback
}

const rawDate = (v: unknown): Date | null => {
  if (v === undefined || v === null || v === '') return null
  const d = new Date(String(v))
  return Number.isFinite(d.getTime()) ? d : null
}

const rawString = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

const char3Currency = (v: string): string => {
  const c = (v || 'SEK').toUpperCase()
  return /^[A-Z]{3}$/.test(c) ? c : 'UNK'
}

/** Finns en transfer med en normalization_error-avvikelse för ordern? */
export async function isNormalizationErrorTransfer(pool: Pool, storeId: string, psOrderId: number): Promise<boolean> {
  const r = await pool.query(
    `SELECT 1
     FROM orderbridge.transfers t
     JOIN orderbridge.order_discrepancies d ON d.transfer_id = t.id
     WHERE t.store_id = $1::uuid AND t.ps_order_id = $2
       AND d.type = 'normalization_error'
     LIMIT 1`,
    [storeId, psOrderId])
  return (r.rowCount ?? r.rows.length) > 0
}

/** Skapa/uppdatera en synlig normalization_error-transfer + röd avvikelse.
 *  Returnerar false om ordern redan har en vanlig transfer (rör den aldrig). */
export async function recordNormalizationFailure(
  pool: Pool,
  storeId: string,
  storeKey: string,
  storeCurrency: string,
  failure: OrderNormalizationFailure,
): Promise<boolean> {
  if (failure.psOrderId === null) return false
  const psOrderId = failure.psOrderId
  const raw = asRawRecord(failure.raw)
  const error = failure.error.slice(0, 1000)
  const blockedReason = `normalization_error: ${error}`.slice(0, 500)
  const details = {
    error,
    psOrderId,
    rawId: raw.id ?? null,
    stage: 'normalization',
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existing = await client.query(
      `SELECT t.id, t.state, t.manual,
              EXISTS (
                SELECT 1 FROM orderbridge.order_discrepancies d
                WHERE d.transfer_id = t.id AND d.type = 'normalization_error'
              ) AS has_normalization_error
       FROM orderbridge.transfers t
       WHERE t.store_id = $1::uuid AND t.ps_order_id = $2
       FOR UPDATE`,
      [storeId, psOrderId])

    const current = existing.rows[0]
    if (current) {
      if (current.manual === true || current.has_normalization_error !== true) {
        await client.query('ROLLBACK')
        return false
      }
      const transferId = String(current.id)
      await transitionTransfer(client, { id: transferId }, 'failed', {
        actor: 'worker',
        setSql: 'blocked_reason = $3',
        params: [blockedReason],
      })
      const updated = await client.query(
        `UPDATE orderbridge.order_discrepancies
            SET details = $2::jsonb, resolved_at = NULL, resolved_by = NULL
          WHERE transfer_id = $1::uuid AND type = 'normalization_error'`,
        [transferId, JSON.stringify(details)])
      if ((updated.rowCount ?? 0) === 0) {
        await client.query(
          `INSERT INTO orderbridge.order_discrepancies (transfer_id, type, severity, details)
           VALUES ($1::uuid, 'normalization_error', 'red', $2::jsonb)`,
          [transferId, JSON.stringify(details)])
      }
      await client.query(
        'UPDATE orderbridge.ps_orders SET raw = $2::jsonb, updated_at = now() WHERE store_id = $1::uuid AND id = $3',
        [storeId, JSON.stringify(raw), psOrderId])
      await client.query('COMMIT')
      return true
    }

    const dateAdd = rawDate(raw.date_add) ?? new Date(0)
    await client.query(
      `INSERT INTO orderbridge.ps_orders
         (id, store_id, reference, current_state, customer_id, currency,
          total_paid_ore, total_products_ore, total_shipping_ore, total_discount_ore, date_add, raw)
       VALUES ($1, $2::uuid, $3, $4, $5, $6, 0, 0, 0, 0, $7, $8::jsonb)
       ON CONFLICT (store_id, id) DO NOTHING`,
      [psOrderId, storeId, rawString(raw.reference), rawInt(raw.current_state, 0),
        rawInt(raw.id_customer, 0), char3Currency(storeCurrency), dateAdd.toISOString(), JSON.stringify(raw)])

    const inserted = await client.query(
      `INSERT INTO orderbridge.transfers
         (store_id, ps_order_id, state, blocked_reason, idempotency_key, idempotency_version, failed_from_state)
       VALUES ($1::uuid, $2, 'failed', $3, $4, 1, 'validated')
       ON CONFLICT (store_id, ps_order_id) DO NOTHING
       RETURNING id`,
      [storeId, psOrderId, blockedReason, buildIdempotencyKey(storeKey, psOrderId, 1)])
    const transferId = inserted.rows[0]?.id as string | undefined
    if (!transferId) {
      await client.query('ROLLBACK')
      return false
    }
    await client.query(
      `INSERT INTO orderbridge.order_discrepancies (transfer_id, type, severity, details)
       VALUES ($1::uuid, 'normalization_error', 'red', $2::jsonb)`,
      [transferId, JSON.stringify(details)])
    await client.query('COMMIT')
    return true
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

/** Ordern normaliseras nu igen: skriv riktiga värden till platshållar-raden och ta bort
 *  karantänstransfern. Därefter kör workern normala processOrder från början. */
export async function recoverNormalizationError(
  pool: Pool,
  storeId: string,
  order: NormalizedOrder,
  payments: NormalizedPayment[],
): Promise<boolean> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const found = await client.query(
      `SELECT t.id
       FROM orderbridge.transfers t
       WHERE t.store_id = $1::uuid AND t.ps_order_id = $2
         AND EXISTS (
           SELECT 1 FROM orderbridge.order_discrepancies d
           WHERE d.transfer_id = t.id AND d.type = 'normalization_error'
         )
       FOR UPDATE`,
      [storeId, order.psOrderId])
    const transferId = found.rows[0]?.id as string | undefined
    if (!transferId) {
      await client.query('ROLLBACK')
      return false
    }

    const datePaid = deriveDatePaid(order, payments)
    const updated = await client.query(
      `UPDATE orderbridge.ps_orders
          SET reference = $3, current_state = $4, customer_id = $5, currency = $6,
              total_paid_ore = $7, total_products_ore = $8, total_shipping_ore = $9,
              total_discount_ore = $10, date_add = $11, date_paid = $12,
              raw = $13::jsonb, updated_at = now()
        WHERE store_id = $1::uuid AND id = $2`,
      [storeId, order.psOrderId, order.reference, order.currentState, order.customerId, order.currency,
        order.totalPaidInclOre, order.totalProductsExclOre, order.totalShippingInclOre,
        order.totalDiscountOre, order.dateAdd.toISOString(), datePaid.toISOString(), JSON.stringify(order.raw)])
    if ((updated.rowCount ?? 0) === 0) {
      await client.query('ROLLBACK')
      return false
    }
    await client.query('DELETE FROM orderbridge.transfers WHERE id = $1::uuid', [transferId])
    await client.query('COMMIT')
    return true
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}
