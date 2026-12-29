import { describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Pool } from 'pg'
import { runMigrations } from '../src/lib/migrationRunner.js'

const DB_URL = process.env.OB_TEST_DB_URL
const MIGRATIONS_DIR = resolve(process.cwd(), 'migrations')
const FIX_MIGRATION = join(MIGRATIONS_DIR, '022_credit_note_trigger_fix.sql')

async function withTempDatabase<T>(fn: (pool: Pool) => Promise<T>): Promise<T> {
  if (!DB_URL) throw new Error('OB_TEST_DB_URL saknas')
  const dbName = `ob_v7_${process.pid}_${randomBytes(4).toString('hex')}`
  const admin = new Pool({ connectionString: DB_URL, max: 1 })
  let created = false
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`)
    created = true
    const url = new URL(DB_URL)
    url.pathname = `/${dbName}`
    const pool = new Pool({ connectionString: url.toString(), max: 2 })
    try {
      await runMigrations(pool, { migrationsDir: MIGRATIONS_DIR })
      return await fn(pool)
    } finally {
      await pool.end()
    }
  } finally {
    if (created) {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      )
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`)
    }
    await admin.end()
  }
}

async function seedTransfer(pool: Pool, totalPaidOre: number): Promise<string> {
  const storeId = (await pool.query(
    `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
     VALUES ('v7-store', 'V7', 'https://example.invalid', '\\x00'::bytea)
     RETURNING id`,
  )).rows[0].id as string
  await pool.query(
    `INSERT INTO orderbridge.ps_orders
       (id, store_id, current_state, customer_id, currency, total_paid_ore, total_products_ore, date_add, raw)
     VALUES (7101, $1::uuid, 2, 1, 'SEK', $2, $2, now(), '{}'::jsonb)`,
    [storeId, totalPaidOre],
  )
  return (await pool.query(
    `INSERT INTO orderbridge.transfers (store_id, ps_order_id, state, idempotency_key)
     VALUES ($1::uuid, 7101, 'classified', 'v7-trigger:7101')
     RETURNING id`,
    [storeId],
  )).rows[0].id as string
}

async function insertCreditNote(pool: Pool, transferId: string, totalOre: number): Promise<string> {
  return (await pool.query(
    `INSERT INTO orderbridge.credit_notes (transfer_id, reason, rows, total_credited_ore)
     VALUES ($1::uuid, 'V7 retur', '[]'::jsonb, $2)
     RETURNING id`,
    [transferId, totalOre],
  )).rows[0].id as string
}

async function triggerFunctionSource(pool: Pool): Promise<string> {
  return (await pool.query(
    "SELECT prosrc FROM pg_proc WHERE proname = 'check_credit_cap'",
  )).rows[0].prosrc as string
}

describe.skipIf(!DB_URL)('V7/F31: kreditnottriggern hanterar TG_OP', () => {
  it('INSERT i credit_notes lyckas och cap-skyddet gäller', async () => {
    await withTempDatabase(async (pool) => {
      const transferId = await seedTransfer(pool, 10000)

      const inserted = await pool.query(
        `INSERT INTO orderbridge.credit_notes (transfer_id, reason, rows, total_credited_ore)
         VALUES ($1::uuid, 'V7 retur', '[]'::jsonb, 4000)
         RETURNING total_credited_ore`,
        [transferId],
      )
      expect(Number(inserted.rows[0].total_credited_ore)).toBe(4000)

      await expect(insertCreditNote(pool, transferId, 6001)).rejects.toThrow(/credit_cap_exceeded/)

      const src = await triggerFunctionSource(pool)
      expect(src).toMatch(/TG_OP\s*=\s*'UPDATE'/)
    })
  })

  it('UPDATE behåller cap-skyddet (subtraherar OLD.total_credited_ore)', async () => {
    await withTempDatabase(async (pool) => {
      const transferId = await seedTransfer(pool, 10000)
      const noteId = await insertCreditNote(pool, transferId, 6000)

      const updated = await pool.query(
        `UPDATE orderbridge.credit_notes SET total_credited_ore = $2
         WHERE id = $1::uuid RETURNING total_credited_ore`,
        [noteId, 9000],
      )
      expect(Number(updated.rows[0].total_credited_ore)).toBe(9000)

      await expect(pool.query(
        `UPDATE orderbridge.credit_notes SET total_credited_ore = $2 WHERE id = $1::uuid`,
        [noteId, 10001],
      )).rejects.toThrow(/credit_cap_exceeded/)

      const afterRejected = await pool.query(
        'SELECT total_credited_ore FROM orderbridge.credit_notes WHERE id = $1::uuid',
        [noteId],
      )
      expect(Number(afterRejected.rows[0].total_credited_ore)).toBe(9000)

      const atCap = await pool.query(
        `UPDATE orderbridge.credit_notes SET total_credited_ore = $2
         WHERE id = $1::uuid RETURNING total_credited_ore`,
        [noteId, 10000],
      )
      expect(Number(atCap.rows[0].total_credited_ore)).toBe(10000)
    })
  })

  it('022 är idempotent (körs två gånger) och repar befintlig trigger', async () => {
    await withTempDatabase(async (pool) => {
      const migrationSql = await readFile(FIX_MIGRATION, 'utf8')

      await pool.query(`
        CREATE OR REPLACE FUNCTION orderbridge.check_credit_cap()
        RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE v_total bigint; v_invoiced bigint;
        BEGIN
          SELECT total_paid_ore INTO v_invoiced
          FROM orderbridge.ps_orders o
          WHERE (o.store_id, o.id) = ((SELECT store_id, ps_order_id FROM orderbridge.transfers WHERE id = NEW.transfer_id));
          SELECT COALESCE(SUM(total_credited_ore), 0) INTO v_total
          FROM orderbridge.credit_notes WHERE transfer_id = NEW.transfer_id AND status <> 'rejected';
          IF (v_total - COALESCE(OLD.total_credited_ore, 0) + NEW.total_credited_ore) > v_invoiced THEN
            RAISE EXCEPTION 'credit_cap_exceeded: krediterat % öre överstiger fakturan % öre', v_total, v_invoiced;
          END IF;
          RETURN NEW;
        END $$;
      `)
      expect(await triggerFunctionSource(pool)).not.toMatch(/TG_OP/)

      await pool.query(migrationSql)
      await pool.query(migrationSql)

      expect(await triggerFunctionSource(pool)).toMatch(/TG_OP\s*=\s*'UPDATE'/)
      const triggerCount = (await pool.query(
        `SELECT count(*)::int AS n FROM pg_trigger
         WHERE tgrelid = 'orderbridge.credit_notes'::regclass
           AND tgname = 'trg_credit_cap' AND NOT tgisinternal`,
      )).rows[0].n as number
      expect(triggerCount).toBe(1)

      const transferId = await seedTransfer(pool, 10000)
      const noteId = await insertCreditNote(pool, transferId, 6000)
      const updated = await pool.query(
        `UPDATE orderbridge.credit_notes SET total_credited_ore = $2
         WHERE id = $1::uuid RETURNING total_credited_ore`,
        [noteId, 10000],
      )
      expect(Number(updated.rows[0].total_credited_ore)).toBe(10000)
      await expect(pool.query(
        `UPDATE orderbridge.credit_notes SET total_credited_ore = $2 WHERE id = $1::uuid`,
        [noteId, 10001],
      )).rejects.toThrow(/credit_cap_exceeded/)
    })
  })
})
