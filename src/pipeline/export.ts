/**
 * export.ts — Accounted-exportsteget.
 * Tar ett CLASSIFIED-utkast (snapshot + preview) och skapar fakturautkast i Accounted.
 * Regler:
 *  - Idempotensnyckel: orderbridge:<store_key>:<ps_order_id>[:vN] — sparas i transfers,
 *    ÅTERANVÄNDS vid retry (Accounted replays; 409 reuse = programmeringsfel → aldrig ny nyckel).
 *  - Verify-before-create vid retry efter okänt utfall: hämta först accounted_invoice_id;
 *    finns den kvar = redan skapat (blint skapa är förbjudet).
 *  - Testläge: dry_run=true — Accounted validerar och svarar, INGENTING skapas.
 *  - Ett utkast per PS-order. ALDRIG :send, ALDRIG bokföring (nyckeln kan inte ens).
 */
import type { AccountedClient, AccountedCustomer } from '../accounted/AccountedClient.js'
import { matchOrCreateCustomer, AccountedError } from '../accounted/AccountedClient.js'
import type { InvoicePreview } from '../domain/classify.js'
import type { CustomerType } from '../domain/customerType.js'

export interface ExportTransfer {
  storeKey: string
  /** Butikens visningsnamn (i your_reference/notes). */
  storeName?: string | null
  psOrderId: number
  psReference: string | null
  /** Sparat accounted_invoice_id från tidigare försök (null om aldrig skapat). */
  accountedInvoiceId: string | null
  idempotencyKey: string          // aktuell nyckel (vN-ingestionen sköts av panelens omföringsflöde)
  idempotencyVersion: number
  /** Manuell-flagga: true = ordern bokförs manuellt — exporten NEKAS. */
  manual?: boolean
}

export interface ExportOrderInfo {
  customerId: number
  customerName: string
  customerEmail: string | null
  customerType: CustomerType
  invoiceDate: string   // ISO
  dueDate: string       // ISO
  transactionId: string | null
  paymentMethod: string | null
  /** Leveransadress (från ps_orders.delivery_address) — skrivs på faktura-PDF + Peppol BG-13. */
  deliveryAddress: {
    address1: string; address2: string | null; postcode: string | null; city: string | null;
    country: string | null; phone: string | null; company: string | null; vat_number: string | null
  } | null
}

export interface ExportSink {
  /** Hämta ev. sparad kundmappning (store_key, ps_customer_id) → accounted_customer_id. */
  getCustomerMapping(storeKey: string, psCustomerId: number): Promise<string | null>
  saveCustomerMapping(storeKey: string, psCustomerId: number, accountedCustomerId: string, matchedBy: string): Promise<void>
  /** Spara utkast-id + markera accounted_created. */
  saveInvoiceCreated(storeKey: string, psOrderId: number, invoiceId: string, dryRun: boolean): Promise<void>
  /** Logga försök (attempt). */
  logAttempt(storeKey: string, psOrderId: number, step: string, ok: boolean, httpStatus: number | null, error: unknown): Promise<void>
}

export interface ExportResult {
  outcome: 'created' | 'replayed' | 'dry_run' | 'already_created'
  invoiceId: string | null
  customerId: string
  customerCreated: boolean
}

/** Manuell-flagga: export av en manuellt bokförd order är förbjuden. */
export class ManualTransferExportError extends Error {
  constructor(psOrderId: number) {
    super(`manual booking — export refused for PS order ${psOrderId}`)
    this.name = 'ManualTransferExportError'
  }
}

export function buildIdempotencyKey(storeKey: string, psOrderId: number, version: number): string {
  return version <= 1 ? `orderbridge:${storeKey}:${psOrderId}` : `orderbridge:${storeKey}:${psOrderId}:v${version}`
}

export function buildNotes(reference: string | null, psOrderId: number, txn: string | null, method: string | null,
  storeName?: string | null): string {
  // Butiksnamn prefixas först när det sänds med (bakåtkompatibelt — anrop utan
  // storeName ger oförändrad text och befintliga fakturor påverkas inte).
  const parts = [`${storeName ? storeName + ' ' : ''}PS-order ${psOrderId}${reference ? ` (ref ${reference})` : ''}`]
  if (txn) parts.push(`Txn: ${txn}`)
  if (method) parts.push(`Betalning: ${method}`)
  return parts.join(' · ')
}

/**
 * Referensformat "<StoreName> order #<psOrderId>"
 * för Accounted-fakturans your_reference. Används av worker vid NY export;
 * redan skapade fakturor påverkas inte.
 */
export function buildOrderLabel(storeName: string | null, psOrderId: number): string {
  return `${storeName ?? 'Butik'} order #${psOrderId}`
}

/**
 * Exportera EN order. Kastar AccountedError vid tekniskt fel (pipelinen/DB bestämmer retry).
 */
export async function exportOne(
  client: AccountedClient,
  transfer: ExportTransfer,
  order: ExportOrderInfo,
  preview: InvoicePreview,
  sink: ExportSink,
  dryRun: boolean,
): Promise<ExportResult> {
  // Manuell-flagga: en order märkt som manuell bokföring får ALDRIG
  // exporteras (skulle bli dubbelbokföring). Sista skyddsnätet — workern
  // hoppar redan över manual=true innan hit.
  if (transfer.manual === true) {
    await sink.logAttempt(transfer.storeKey, transfer.psOrderId, 'export', false, null, 'manual booking — export refused')
    throw new ManualTransferExportError(transfer.psOrderId)
  }

  // 1. Verify-before-create: om ett tidigare försök sparat ett invoice-id, hämta det först.
  //    Finns det kvar = redan skapat (inget nytt skapas — dubblettskydd utan att gissa).
  if (transfer.accountedInvoiceId && !dryRun) {
    const existing = await client.getInvoice(transfer.accountedInvoiceId)
    if (existing) {
      await sink.logAttempt(transfer.storeKey, transfer.psOrderId, 'export', true, 200, { note: 'verify: already created' })
      return { outcome: 'already_created', invoiceId: existing.id, customerId: '', customerCreated: false }
    }
  }

  // 2. Kund: mappning först, annars match/skapa (idempotent på egen nyckel).
  let customerId = await sink.getCustomerMapping(transfer.storeKey, order.customerId)
  let customer: AccountedCustomer | null = null
  let created = false
  if (customerId) {
    customer = { id: customerId, name: order.customerName, email: order.customerEmail }
  } else {
    const m = await matchOrCreateCustomer(
      client,
      {
        name: order.customerName,
        email: order.customerEmail,
        customer_type: order.customerType,
        // Kundposter i Accounted skapas med adress, hämtad från PS-orderns leveransadress
        // (för PS-privatkunder är leverans- = fakturaadress). Skickas ENDAST vid
        // SKAPELSE — matchad befintlig kund eller mappning rörs inte.
        address: order.deliveryAddress ? {
          address_line1: order.deliveryAddress.address1,
          // PS levererar null när kunden inte fyllt i rad 2; Accounted-typen säger
          // string | null men API:t avvisar null i praktiken. ?? undefined = fältet
          // utelämnas helt ur JSON:en i stället för att skickas som null.
          address_line2: order.deliveryAddress.address2 ?? undefined,
          postal_code: order.deliveryAddress.postcode,
          city: order.deliveryAddress.city,
          country: order.deliveryAddress.country,
        } : undefined,
      },
      `${transfer.idempotencyKey}:customer`,
      dryRun,
    )
    customer = m.customer
    created = m.created
    customerId = m.customer.id
    if (!dryRun) await sink.saveCustomerMapping(transfer.storeKey, order.customerId, customerId, created ? 'created' : 'matched')
    // dry-run på kundskapande ger INTE något id (inget skapas) — fakturavalidering
    // kräver riktigt customer_id (INVOICE_CUSTOMER_NOT_FOUND gäller även i dry-run).
    // Dry-run slutar här: kundsteget är validerat, fakturapayloaden är redan lokalt beräknad.
    if (dryRun && !customerId) {
      await sink.logAttempt(transfer.storeKey, transfer.psOrderId, 'export', true, 200, { note: 'dry_run: kund skulle skapas; fakturapayload beräknad lokalt' })
      return { outcome: 'dry_run', invoiceId: null, customerId: '', customerCreated: true }
    }
  }

  // 3. Fakturautkast — samma nyckel igen: replay vid retry ger samma faktura tillbaka.
  const notes = buildNotes(transfer.psReference, transfer.psOrderId, order.transactionId, order.paymentMethod)
  try {
    const invoice = await client.createDraftInvoice(
      preview,
      {
        customer_id: customerId,
        invoice_date: order.invoiceDate,
        due_date: order.dueDate,
        notes,
        // Referensen "<StoreName> order #<psOrderId>"
        // gör fakturan identifierbar per butik direkt i Accounted. Endast NYA exports:
        // befintliga fakturor ändras inte retroaktivt via denna kod.
        your_reference: buildOrderLabel(transfer.storeName ?? null, transfer.psOrderId),
        invoice_marking: order.transactionId ?? undefined,
        delivery_address: order.deliveryAddress ? {
          name: order.customerName, // leverans till kunden själv; name är obligat i Accounted
          address_line1: order.deliveryAddress.address1,
          address_line2: order.deliveryAddress.address2 ?? undefined, // samma null-hantering som ovan
          postal_code: order.deliveryAddress.postcode,
          city: order.deliveryAddress.city,
          country: order.deliveryAddress.country,
        } : undefined,
      },
      transfer.idempotencyKey,
      dryRun,
    )
    const outcome: ExportResult['outcome'] = dryRun
      ? 'dry_run'
      : transfer.accountedInvoiceId ? 'replayed' : 'created'
    if (!dryRun && invoice.id) await sink.saveInvoiceCreated(transfer.storeKey, transfer.psOrderId, invoice.id, false)
    await sink.logAttempt(transfer.storeKey, transfer.psOrderId, 'export', true, 201, { outcome })
    return { outcome, invoiceId: invoice.id, customerId, customerCreated: created }
  } catch (e) {
    await sink.logAttempt(transfer.storeKey, transfer.psOrderId, 'export', false, e instanceof AccountedError ? e.httpStatus : null, e)
    throw e
  }
}
