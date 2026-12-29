/**
 * accountMappingStore.ts — färsk DB-resolver för kontomappningen.
 *
 * Ingen modulnivåcache och inget ObConfig-värde: varje bokningsförsök läser en
 * egen snapshot från DB. Därför slår en sparad ändring igenom nästa verifikat
 * utan omstart, och alla rader inom samma verifikat använder samma mappning.
 */

import type { Pool } from 'pg'
import {
  ACCOUNT_MAPPING_KEYS,
  AccountMappingError,
  DEFAULT_ACCOUNT_MAPPING,
  mergeAccountMapping,
  parseAccountMappingPatch,
  type AccountMapping,
  type AccountMappingKey,
  type AccountMappingPatch,
  type AccountMappingRow,
} from '../domain/accountMapping.js'

type Queryable = Pick<Pool, 'query'>

/** Läs alla kända overrides och blanda med standardvärden. Saknad rad = default. */
export async function loadAccountMapping(db: Queryable): Promise<AccountMapping> {
  const result = await db.query(
    'SELECT key, account_number FROM orderbridge.account_mappings WHERE key = ANY($1::text[])',
    [ACCOUNT_MAPPING_KEYS],
  )
  return mergeAccountMapping(result.rows as AccountMappingRow[])
}

/**
 * Spara en redan validerad partial patch atomärt.
 *
 * - null/tomt värde eller värde lika med standard => DELETE (endast avvikelser
 *   lagras; borttagen rad faller tillbaka till exakt dagens konton).
 * - Övriga värden => INSERT ... ON CONFLICT DO UPDATE.
 *
 * Mutationen är EN data-modifierande SQL-sats, så ett fel kan aldrig lämna en
 * halv patch. Därefter läses en färsk sammanslagen mappning tillbaka.
 */
export async function saveAccountMappingPatch(
  db: Queryable,
  patch: AccountMappingPatch,
): Promise<AccountMapping> {
  const parsed = parseAccountMappingPatch(patch)
  if (!parsed.ok) throw new Error(parsed.reason)

  const deleteKeys: AccountMappingKey[] = []
  const upsertKeys: AccountMappingKey[] = []
  const upsertValues: string[] = []

  for (const key of ACCOUNT_MAPPING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(parsed.patch, key)) continue
    const value = parsed.patch[key]
    if (value === null || value === undefined || value === DEFAULT_ACCOUNT_MAPPING[key]) {
      deleteKeys.push(key)
    } else {
      if (!/^[0-9]{4}$/.test(value)) throw new AccountMappingError(key, value)
      upsertKeys.push(key)
      upsertValues.push(value)
    }
  }

  if (deleteKeys.length > 0 || upsertKeys.length > 0) {
    await db.query(
      `WITH deleted AS (
         DELETE FROM orderbridge.account_mappings
         WHERE key = ANY($1::text[])
       ), upserted AS (
         INSERT INTO orderbridge.account_mappings (key, account_number, updated_at)
         SELECT patch.key, patch.account_number, now()
         FROM unnest($2::text[], $3::text[]) AS patch(key, account_number)
         ON CONFLICT (key) DO UPDATE
           SET account_number = EXCLUDED.account_number, updated_at = now()
       )
       SELECT 1`,
      [deleteKeys, upsertKeys, upsertValues],
    )
  }

  return loadAccountMapping(db)
}
