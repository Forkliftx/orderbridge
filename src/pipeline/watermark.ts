/**
 * watermark.ts — inkrementellt vattenmärke per butik på PS date_upd.
 *
 * En order som skapas/efterregistreras med äldre date_add (eller blir betald sent
 * men har gammalt date_add) hamnar utanför ett date_add-baserat since-fönster.
 * PS uppdaterar date_upd vid statusändring, så vattenmärket följer date_upd och
 * fångar även sent uppdaterade ordrar.
 *
 * Vattenmärket läses ur den FRYSTA raw-snapshoten (raw->>'date_upd'), inte ur
 * en ny kolumn — ingen schemaändring behövs. Saknas date_upd i raw (äldre
 * snapshots) faller vi tillbaka på date_add. Ordrar som ligger i karantän
 * (normalization_error) räknas inte in: deras platshållar-snapshot får inte
 * flytta fram vattenmärket förbi en ännu ej normaliserad order.
 *
 * PS 1.6 saknar filter/sort på date_upd (felkod 32/38) → Ps16Client paginerar
 * HELA orders-listan
 * (sort=[id_DESC], limit=offset,antal) och filtrerar date_upd i klienten.
 * Hämtningen är allt-eller-inget: misslyckas en sida eller kan en full sida
 * inte följas vidare kastar klienten innan några ordrar returneras. Eftersom
 * vattenmärket räknas ur sparade ps_orders kan det därför aldrig avancera
 * förbi en order som inte kunde hämtas. Fönsterreglerna gäller FORTFARANDE
 * date_add (from = order_cutoff, to =
 * order_window_end) och påverkas inte av detta.
 */
import type { Pool } from 'pg'

/** Inkrementellt since-filter FÖR EN BUTIK: senast importerade orderns date_upd.
 *  Vattenmärket ligger i själva datat — INTE i sync_runs. Anledning:
 *  (1) den globala summary-raden i sync_runs har store_id=NULL (alla butiker delar den),
 *  (2) misslyckade sync-rundor med finished_at satt skulle förgifta since och dölja
 *  missade ordrar. Ny butik: inga ps_orders => NULL => full import.
 *  Overlap deduperas av transferState/unik-nyckeln, så en extra omgång är alltid ofarlig.
 *
 *  date_upd i raw är PS:s naiva sträng (samma format som date_add).
 *  Både normaliseringen (parsePsDate i src/lib/seTime.ts) och vattenmärket
 *  tolkar dessa strängar explicit som UTC — servern kör Etc/UTC och
 *  date_add lagras som timestamptz tolkat i UTC. AT TIME ZONE 'UTC' här ska
 *  därför ge samma instans som parsePsDate(raw->>'date_upd'). Ogiltigt/saknat
 *  värde (t.ex. '0000-00-00 00:00:00') faller tillbaka på date_add. */
export async function lastSyncDate(pool: Pool, storeId: string): Promise<Date | null> {
  const r = await pool.query(
    `SELECT MAX(COALESCE(
       CASE WHEN (o.raw->>'date_upd') ~ '^(19|20|21)[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01]) ([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$'
            THEN ((o.raw->>'date_upd')::timestamp AT TIME ZONE 'UTC')::timestamptz
       END,
       o.date_add)) AS last
     FROM orderbridge.ps_orders o
     WHERE o.store_id = $1::uuid
       AND NOT EXISTS (
         SELECT 1
         FROM orderbridge.transfers t
         JOIN orderbridge.order_discrepancies d ON d.transfer_id = t.id
         WHERE t.store_id = o.store_id AND t.ps_order_id = o.id
           AND d.type = 'normalization_error'
       )`, [storeId])
  return (r.rows[0]?.last as Date | null) ?? null
}
