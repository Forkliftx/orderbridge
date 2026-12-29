/**
 * validation.ts — validering av en normaliserad order.
 * Resultat: lista avvikelser (severity yellow/red). Röd ⇒ transfer blocked.
 * OrderBridge justerar ALDRIG belopp — en differens är en avvikelse, punkt.
 */
import type { NormalizedOrder, NormalizedPayment } from '../ps/normalize.js'
import { vatAmountOre } from './vat.js'

export type Severity = 'yellow' | 'red'

export interface Discrepancy {
  type:
    | 'sum_mismatch'          // radsummor vs ordertotaler
    | 'vat_unclear'           // rad med okänd momssats
    | 'payment_mismatch'      // betalningssumma != ordertotal
    | 'missing_txn_id'        // betalning utan transaktions-ID (gul)
    | 'missing_payment'       // inga betalningsposter alls (röd)
    | 'carrier_vat_unclear'   // fraktmoms okänd
    | 'discount_mismatch'     // rabatt vs radsummor
    | 'no_items'              // order utan rader
    | 'currency_mismatch'     // orderns valuta != butikens konfigurerade valuta
    | 'classification_warning' // klassificeringsvarning som måste hanteras innan export
    | 'customer_fetch_failed' // PS-anropet för kunduppgifter misslyckades (röd, blockerar)
  severity: Severity
  details: Record<string, unknown>
}

export interface ValidationResult {
  ok: boolean // false om någon RÖD avvikelse
  discrepancies: Discrepancy[]
}

/** Tolerans i öre för summajämförelser: PS:s egna avrundningar (öresavrundning på ordernivå). */
const SUM_TOLERANCE_ORE = 1

export interface PaymentValidationItem {
  id: string
  amountOre: number
  currency: string
}

export interface PaymentValidationIssue {
  type: Discrepancy['type']
  severity: 'red'
  details: Record<string, unknown>
  reason: string
}

export interface PaymentSelectionValidation {
  ok: boolean
  reason?: string
  issues: PaymentValidationIssue[]
  sumOre: number
}

const normalizeCurrency = (value: unknown): string => String(value ?? '').trim().toUpperCase()

/** Första duplicerade betalnings-ID, eller null om alla är unika. */
export function duplicatePaymentId(paymentIds: string[]): string | null {
  const seen = new Set<string>()
  for (const id of paymentIds) {
    if (seen.has(id)) return id
    seen.add(id)
  }
  return null
}

/** Varje betalningsrad måste ha rätt valuta, positivt heltalsbelopp i öre
 *  och unikt ID, och får aldrig överstiga orderbeloppet. */
export function validatePaymentRows(
  payments: PaymentValidationItem[],
  orderTotalOre: number,
  orderCurrency: string,
  storeCurrency = 'SEK',
): PaymentValidationIssue[] {
  const issues: PaymentValidationIssue[] = []
  const expectedOrder = normalizeCurrency(orderCurrency)
  const expectedStore = normalizeCurrency(storeCurrency) || 'SEK'

  const idCounts = new Map<string, number>()
  for (const payment of payments) {
    const id = String(payment.id ?? '')
    idCounts.set(id, (idCounts.get(id) ?? 0) + 1)
  }
  for (const [id, count] of idCounts) {
    if (count > 1) {
      issues.push({
        type: 'payment_mismatch',
        severity: 'red',
        reason: `duplicate payment id ${id} (${count} rows)`,
        details: { reason: 'duplicate_payment_id', payment_id: id, count },
      })
    }
  }

  for (const payment of payments) {
    const id = String(payment.id ?? '')
    const currency = normalizeCurrency(payment.currency)
    if (currency !== expectedOrder || currency !== expectedStore) {
      issues.push({
        type: 'currency_mismatch',
        severity: 'red',
        reason: `payment ${id} currency ${payment.currency || '(missing)'} does not match order/store currency ${expectedOrder || '(missing)'}/${expectedStore}`,
        details: {
          reason: 'payment_currency_mismatch',
          payment_id: id,
          paymentCurrency: payment.currency,
          orderCurrency: expectedOrder,
          storeCurrency: expectedStore,
        },
      })
    }
    if (!Number.isSafeInteger(payment.amountOre) || payment.amountOre <= 0) {
      issues.push({
        type: 'payment_mismatch',
        severity: 'red',
        reason: `payment ${id} amount ${String(payment.amountOre)} öre must be a positive integer`,
        details: { reason: 'invalid_payment_amount', payment_id: id, amount_ore: payment.amountOre },
      })
      continue
    }
    if (Number.isSafeInteger(orderTotalOre) && payment.amountOre > orderTotalOre) {
      issues.push({
        type: 'payment_mismatch',
        severity: 'red',
        reason: `payment ${id} amount ${payment.amountOre} öre exceeds order total ${orderTotalOre} öre`,
        details: {
          reason: 'payment_exceeds_order_total',
          payment_id: id,
          amount_ore: payment.amountOre,
          order_total_ore: orderTotalOre,
        },
      })
    }
  }
  return issues
}

/** Gemensam validering för panelens selectPayments (PostgresRepo + MemoryRepo). */
export function validatePaymentSelection(
  paymentIds: string[],
  payments: PaymentValidationItem[],
  orderTotalOre: number,
  orderCurrency: string,
  storeCurrency = 'SEK',
): PaymentSelectionValidation {
  const duplicateId = duplicatePaymentId(paymentIds)
  if (duplicateId !== null) {
    const issue: PaymentValidationIssue = {
      type: 'payment_mismatch',
      severity: 'red',
      reason: `duplicate payment id ${duplicateId}`,
      details: { reason: 'duplicate_payment_id', payment_id: duplicateId },
    }
    return { ok: false, reason: issue.reason, issues: [issue], sumOre: 0 }
  }

  const rowIssues = validatePaymentRows(payments, orderTotalOre, orderCurrency, storeCurrency)
  if (rowIssues.length > 0) {
    return {
      ok: false,
      reason: rowIssues.map((issue) => issue.reason).join('; '),
      issues: rowIssues,
      sumOre: 0,
    }
  }

  const sumOre = payments.reduce((sum, payment) => sum + payment.amountOre, 0)
  if (!Number.isSafeInteger(sumOre) || sumOre !== orderTotalOre) {
    const issue: PaymentValidationIssue = {
      type: 'payment_mismatch',
      severity: 'red',
      reason: `selected rows sum to ${sumOre} öre ≠ order total ${orderTotalOre} öre`,
      details: {
        reason: 'payment_sum_mismatch',
        paid_sum_ore: sumOre,
        order_total_ore: orderTotalOre,
        n_payments: payments.length,
      },
    }
    return { ok: false, reason: issue.reason, issues: [issue], sumOre }
  }
  return { ok: true, issues: [], sumOre }
}

export function validateOrder(
  order: NormalizedOrder,
  payments: NormalizedPayment[],
  storeCurrency = 'SEK',
  selectedPaymentIds?: string[] | null,
): ValidationResult {
  const d: Discrepancy[] = []
  const add = (type: Discrepancy['type'], severity: Severity, details: Record<string, unknown>) =>
    d.push({ type, severity, details })

  // 0. VALUTA (fail-closed, ingen konvertering): orderns faktiska valuta
  //    (id_currency → ISO via PS /currencies, normaliserad i normalize.ts) måste
  //    vara butikens konfigurerade valuta (stores.currency). Allt annat — inkl.
  //    'UNKNOWN:<id>' när /currencies-mappningen saknar id:t — är en RÖD avvikelse
  //    och blockerar ordern innan någon öre-beräkning/export sker. Legacy-rader
  //    utan id_currency normaliseras till butiksvalutan och passerar (ingen avvikelse).
  const expectedCurrency = (storeCurrency || 'SEK').trim().toUpperCase()
  const orderCurrency = (order.currency || '').trim().toUpperCase()
  if (orderCurrency !== expectedCurrency) {
    add('currency_mismatch', 'red', { orderCurrency: order.currency, storeCurrency: expectedCurrency })
  }

  // 1. Rader finns
  if (order.items.length === 0) add('no_items', 'red', {})

  // 2. Radsummor vs ordertotaler (produkter)
  const rowExcl = order.items.reduce((a, i) => a + i.totalExclOre, 0)
  const rowIncl = order.items.reduce((a, i) => a + i.totalInclOre, 0)
  const productsDiffExcl = Math.abs(rowExcl - order.totalProductsExclOre)
  const productsDiffIncl = Math.abs(rowIncl - order.totalProductsInclOre)
  if (productsDiffExcl > SUM_TOLERANCE_ORE || productsDiffIncl > SUM_TOLERANCE_ORE) {
    add('sum_mismatch', 'red', {
      row_excl_ore: rowExcl, order_products_excl_ore: order.totalProductsExclOre,
      row_incl_ore: rowIncl, order_products_incl_ore: order.totalProductsInclOre,
    })
  }

  // 3. Moms per rad härledd?
  for (const i of order.items) {
    if (i.rateBps === null) add('vat_unclear', 'red', { order_detail: i.psOrderDetailId, name: i.name })
  }

  // 4. Fraktmoms
  if (order.totalShippingInclOre > 0 && order.carrierRateBps === null) {
    add('carrier_vat_unclear', 'red', {
      shipping_incl_ore: order.totalShippingInclOre, shipping_excl_ore: order.totalShippingExclOre,
    })
  }

  // 5. Rabatt: radernas rabatt vs total_discounts (rabatter i PS ligger oftast redan inbakade i radpriserna —
  //    om total_discounts > 0 kontrollerar vi bara att summan inte är absurd; exakt rabattfördelning sker i klassificeringen)
  if (order.totalDiscountOre > 0) {
    const grandTotal = rowIncl + order.totalShippingInclOre - order.totalDiscountOre
    if (Math.abs(grandTotal - order.totalPaidInclOre) > SUM_TOLERANCE_ORE) {
      add('discount_mismatch', 'red', {
        computed_ore: grandTotal, order_paid_ore: order.totalPaidInclOre,
      })
    }
  } else {
    // 6. Totalsumma: rader + frakt vs total_paid
    const grandTotal = rowIncl + order.totalShippingInclOre
    if (Math.abs(grandTotal - order.totalPaidInclOre) > SUM_TOLERANCE_ORE) {
      add('sum_mismatch', 'red', {
        computed_ore: grandTotal, order_paid_ore: order.totalPaidInclOre,
      })
    }
  }

  // 7. Betalningsverifiering — orderstatus "betald" räcker INTE ensamt.
  //    Eventuella sparade selected_payment_ids (worker) filtrerar vilka rader
  //    som ska verifieras, men valet självt måste vara unikt och alla valda
  //    ID:n måste finnas — annars är det en röd avvikelse, aldrig tyst hopp.
  const hasSelection = selectedPaymentIds !== undefined && selectedPaymentIds !== null
  let verifiedPayments = payments
  if (hasSelection) {
    const selected = new Set<string>()
    for (const id of selectedPaymentIds) {
      if (selected.has(id)) {
        add('payment_mismatch', 'red', {
          reason: 'duplicate_payment_id', payment_id: id, selection: true,
        })
      } else {
        selected.add(id)
      }
    }
    const availableIds = new Set(payments.map((p) => p.psPaymentId))
    for (const id of selected) {
      if (!availableIds.has(id)) {
        add('payment_mismatch', 'red', {
          reason: 'selected_payment_not_found', payment_id: id,
        })
      }
    }
    verifiedPayments = payments.filter((p) => selected.has(p.psPaymentId))
  }

  if (verifiedPayments.length === 0) {
    add('missing_payment', 'red', {})
  } else {
    const paymentIssues = validatePaymentRows(
      verifiedPayments.map((p) => ({ id: p.psPaymentId, amountOre: p.amountOre, currency: p.currency })),
      order.totalPaidInclOre,
      order.currency,
      expectedCurrency,
    )
    for (const issue of paymentIssues) add(issue.type, issue.severity, issue.details)
    if (paymentIssues.length === 0) {
      const paidSum = verifiedPayments.reduce((a, p) => a + p.amountOre, 0)
      if (!Number.isSafeInteger(paidSum) || paidSum !== order.totalPaidInclOre) {
        add('payment_mismatch', 'red', {
          paid_sum_ore: paidSum, order_total_ore: order.totalPaidInclOre, n_payments: verifiedPayments.length,
        })
      }
    }
    // saknat txn-ID men annars verifierad = GUL avvikelse, ej blockering
    const noTxn = verifiedPayments.filter((p) => !p.transactionId)
    if (noTxn.length > 0) add('missing_txn_id', 'yellow', { n: noTxn.length })
  }

  // 8. Fraktens momsbelopp stämmer mot satsen? (snittykontroll, tolerans 1 öre per rad)
  if (order.carrierRateBps !== null && order.totalShippingInclOre > 0) {
    const expected = order.totalShippingExclOre + vatAmountOre(order.totalShippingExclOre, order.carrierRateBps)
    if (Math.abs(expected - order.totalShippingInclOre) > SUM_TOLERANCE_ORE) {
      add('carrier_vat_unclear', 'yellow', { expected_incl_ore: expected, actual_incl_ore: order.totalShippingInclOre })
    }
  }

  return { ok: !d.some((x) => x.severity === 'red'), discrepancies: d }
}
