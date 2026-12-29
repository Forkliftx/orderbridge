/**
 * saveOrder.ts — DB-skrivningen av ps_orders-familjen.
 *
 * PK i ps_orders, ps_order_items och ps_order_payments är komposit (store_id, id)
 * PS-id:n är per-butik: alla ON CONFLICT nedan konflikthanterar
 * på (store_id, id) — aldrig på enbart (id), annars tystnar en annan butiks rad.
 */
import type { Pool } from 'pg'
import type { NormalizedOrder, NormalizedPayment } from '../ps/normalize.js'
import type { Ps16Client } from '../ps/Ps16Client.js'

/** Leveransadressen som frystes vid importen (tålig mot senare PS-API-fel). */
export async function savedDeliveryAddress(pool: Pool, storeId: string, psOrderId: number): Promise<{
  address1: string; address2: string | null; postcode: string | null; city: string | null;
  country: string | null; phone: string | null; company: string | null; vat_number: string | null
} | null> {
  const r = await pool.query('SELECT delivery_address FROM orderbridge.ps_orders WHERE store_id = $1::uuid AND id = $2', [storeId, psOrderId])
  return (r.rows[0]?.delivery_address as any) ?? null
}

/** Dedup: finns ordern redan i ps_orders? ((store_id, id) är PK.) */
export async function orderExists(pool: Pool, storeId: string, psOrderId: number): Promise<boolean> {
  const r = await pool.query('SELECT 1 FROM orderbridge.ps_orders WHERE store_id = $1::uuid AND id = $2', [storeId, psOrderId])
  return (r.rowCount ?? 0) > 0
}

/**
 * Betaldatum för ordern. PS 1.6-orders-resursen saknar date_paid, men
 * order_payments-radens date_add (speglad som
 * ps_order_payments.payment_date) är PS:s egen betalningstidpunkt.
 * En order är betald när sista betalningen kommit → senaste payment_date.
 * Inga betalningsrader (kan inträffa vid valideringsfel) → orderdatum.
 */
export function deriveDatePaid(order: Pick<NormalizedOrder, 'dateAdd'>, payments: NormalizedPayment[]): Date {
  let latest: Date | null = null
  for (const p of payments) {
    if (latest === null || p.paymentDate > latest) latest = p.paymentDate
  }
  return latest ?? order.dateAdd
}

/**
 * Spara ordern + rader + betalningar + kund till ps_orders-familjen.
 *
 * Omimport är idempotent via kompositnyckeln (store_id, id).
 *   ps_orders uppdateras vid omimport, medan items/payments använder DO NOTHING
 *   så att redan sparade PS-rader inte dubbletteras. raw sparas OMODIFIERAD
 *   (BFL-spar), leveransadressen fryses vid första kända värde med COALESCE,
 *   och redan sparade kunduppgifter skyddas mot tomma fallback-värden när ett
 *   PS-anrop tillfälligt misslyckas.
 * Transaktion: hela ordern (order + rader + betalningar + kund) skrivs på EN
 * client från den befintliga poolen med BEGIN/COMMIT. Fel i något steg gör
 * ROLLBACK så att ingen halv order kan bli kvar och missförstås av senare
 * syncar. Klienten lämnas alltid tillbaka i finally.
 *
 * delivery_country: ISO-landskoden kommer från deliveryAddress.country, som
 * worker redan har hämtat via ps.fetchDeliveryAddress() och skickar in här —
 * alltså inget extra PS-anrop i saveOrder.
 *
 * customer === null betyder att PS-anropet för kunduppgifter misslyckades
 * (okänt värde), inte ett giltigt tomt namn. Då sparas NULL i ps_orders —
 * aldrig '' som ser ut som en riktig kund. Ett lyckat svar där namnet är tomt
 * i PS-källan är fortsatt { name: '', ... } och sparas som ''.
 */
export async function saveOrder(pool: Pool, storeId: string, order: NormalizedOrder, payments: NormalizedPayment[],
  customer: { name: string; email: string | null } | null,
  deliveryAddress: Awaited<ReturnType<Ps16Client['fetchDeliveryAddress']>>): Promise<void> {
  const o = order.raw as Record<string, unknown>
  const datePaid = deriveDatePaid(order, payments)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO orderbridge.ps_orders (id, store_id, reference, current_state, state_name, customer_id, customer_name, customer_email,
         delivery_country, currency, total_paid_ore, total_products_ore, total_shipping_ore, total_discount_ore, date_add, date_paid, delivery_address, raw)
       VALUES ($1,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$18::jsonb,$17::jsonb)
       -- Idempotent omimport på kompositnyckeln (store_id, id): uppdatera raden
       -- i stället för att skapa en dubblett.
       ON CONFLICT (store_id, id) DO UPDATE SET
         -- Kundskyddet gäller bara namn/e-post: redan sparade värden skrivs inte
         -- över av tomma fallback-värden. Skyddet ligger i CASE så att det inte
         -- längre blockerar current_state nedan.
         customer_name = CASE
           WHEN orderbridge.ps_orders.customer_name IS NULL OR orderbridge.ps_orders.customer_name = ''
             THEN EXCLUDED.customer_name
           ELSE orderbridge.ps_orders.customer_name
         END,
         customer_email = CASE
           WHEN orderbridge.ps_orders.customer_name IS NULL OR orderbridge.ps_orders.customer_name = ''
             THEN EXCLUDED.customer_email
           ELSE orderbridge.ps_orders.customer_email
         END,
         -- PS:s aktuella state ska alltid speglas vid omimport.
         current_state = EXCLUDED.current_state,
         -- Fryst första kända leveransadress/land; importen skriver aldrig över.
         delivery_address = COALESCE(orderbridge.ps_orders.delivery_address, EXCLUDED.delivery_address),
         delivery_country = COALESCE(orderbridge.ps_orders.delivery_country, EXCLUDED.delivery_country)`,
      [order.psOrderId, storeId, order.reference, order.currentState, null, order.customerId,
        customer?.name ?? null, customer?.email ?? null, deliveryAddress?.country ?? null,
        order.currency, order.totalPaidInclOre, order.totalProductsExclOre, order.totalShippingInclOre, order.totalDiscountOre,
        order.dateAdd.toISOString(), datePaid.toISOString(), JSON.stringify(o), deliveryAddress ? JSON.stringify(deliveryAddress) : null])
    for (const i of order.items) {
      await client.query(
        `INSERT INTO orderbridge.ps_order_items (id, store_id, order_id, product_name, product_reference, quantity,
           unit_price_excl_ore, unit_price_incl_ore, total_excl_ore, total_incl_ore, vat_rate_bps, raw)
         VALUES ($1,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
         -- PS-orderrader är stabila per (store_id, id); omimport ska inte dubblettera.
         ON CONFLICT (store_id, id) DO NOTHING`,
        [i.psOrderDetailId, storeId, order.psOrderId, i.name, i.productReference, i.quantity,
          i.unitPriceExclOre, i.unitPriceInclOre, i.totalExclOre, i.totalInclOre, i.rateBps, JSON.stringify(o)])
    }
    for (const p of payments) {
      await client.query(
        `INSERT INTO orderbridge.ps_order_payments (id, store_id, order_id, payment_provider, payment_method,
           transaction_id, amount_ore, currency, payment_status, payment_date, raw)
         VALUES ($1,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
         -- Betalningsrader är stabila per (store_id, id); omimport ska inte dubblettera.
         ON CONFLICT (store_id, id) DO NOTHING`,
        [p.psPaymentId, storeId, order.psOrderId, null, p.paymentMethod, p.transactionId,
          p.amountOre, p.currency, null, p.paymentDate.toISOString(), JSON.stringify(p.raw)])
    }
    await client.query(
      `INSERT INTO orderbridge.customers (store_id, ps_customer_id, name) VALUES ($1::uuid, $2, $3)
       -- Kundregistret är dedup: redan skapad kund lämnas orörd.
       ON CONFLICT (store_id, ps_customer_id) DO NOTHING`,
      [storeId, order.customerId, `Kund ${order.customerId}`])
    await client.query('COMMIT')
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}
