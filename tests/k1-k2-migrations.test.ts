import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Pool } from 'pg'
import {
  ensureAppRoleForMigration,
  LEGACY_BASELINE_MIGRATIONS,
  runMigrations,
} from '../src/lib/migrationRunner.js'

const DB_URL = process.env.OB_TEST_DB_URL
const MIGRATIONS_DIR = resolve(process.cwd(), 'migrations')
const BASELINE_FILE = resolve(MIGRATIONS_DIR, 'baseline', '001_baseline.sql')

async function listMigrationFiles(dir = MIGRATIONS_DIR): Promise<string[]> {
  return (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()
}

describe.skipIf(!DB_URL)('K1/K2: migrationsrunner + stripe_payouts grants/RLS', () => {
  const dbUrl = DB_URL ?? ''
  let createdAppRole = false

  beforeAll(async () => {
    const admin = new Pool({ connectionString: dbUrl, max: 1 })
    try {
      const r = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = 'orderbridge_app'")
      if ((r.rowCount ?? 0) === 0) {
        await admin.query('CREATE ROLE orderbridge_app LOGIN')
        createdAppRole = true
      }
    } finally {
      await admin.end()
    }
  })

  afterAll(async () => {
    if (!createdAppRole) return
    const admin = new Pool({ connectionString: dbUrl, max: 1 })
    try {
      await admin.query('DROP ROLE IF EXISTS orderbridge_app')
    } finally {
      await admin.end()
    }
  })

  async function withTempDatabase<T>(fn: (pool: Pool) => Promise<T>): Promise<T> {
    const dbName = `ob_k1k2_${process.pid}_${randomBytes(4).toString('hex')}`
    const admin = new Pool({ connectionString: dbUrl, max: 1 })
    let created = false
    try {
      await admin.query(`CREATE DATABASE "${dbName}"`)
      created = true
      const url = new URL(dbUrl)
      url.pathname = `/${dbName}`
      const pool = new Pool({ connectionString: url.toString(), max: 2 })
      try {
        return await fn(pool)
      } finally {
        await pool.end()
      }
    } finally {
      if (created) {
        try {
          await admin.query(
            'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
            [dbName],
          )
          await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`)
        } finally {
          await admin.end()
        }
      } else {
        await admin.end()
      }
    }
  }

  it('färsk DB: runnern kör alla filer i namnordning och registrerar filnamn + tid', async () => {
    const files = await listMigrationFiles()
    await withTempDatabase(async (pool) => {
      const first = await runMigrations(pool, { migrationsDir: MIGRATIONS_DIR })
      expect(first.applied).toEqual(files)
      expect(first.baselined).toEqual([])
      expect(first.skipped).toEqual([])

      const rows = (await pool.query(
        'SELECT filename, executed_at FROM orderbridge.schema_migrations ORDER BY filename',
      )).rows as Array<{ filename: string; executed_at: Date }>
      expect(rows.map((r) => r.filename)).toEqual(files)
      expect(rows.every((r) => r.executed_at instanceof Date)).toBe(true)

      expect((await pool.query(
        "SELECT to_regclass('orderbridge.stripe_payouts') IS NOT NULL AS ok",
      )).rows[0].ok).toBe(true)
      const pk = (await pool.query(
        `SELECT array_agg(a.attname::text ORDER BY k.ord) AS cols
         FROM pg_constraint c
         CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
         WHERE c.conrelid = 'orderbridge.ps_orders'::regclass AND c.contype = 'p'`,
      )).rows[0].cols
      expect(pk).toEqual(['store_id', 'id'])
    })
  })

  it('redan körd fil körs inte igen vid nästa omgång', async () => {
    const files = await listMigrationFiles()
    await withTempDatabase(async (pool) => {
      await runMigrations(pool, { migrationsDir: MIGRATIONS_DIR })
      const second = await runMigrations(pool, { migrationsDir: MIGRATIONS_DIR })
      expect(second.applied).toEqual([])
      expect(second.baselined).toEqual([])
      expect(second.skipped).toEqual(files)
      expect((await pool.query('SELECT count(*)::int AS n FROM orderbridge.schema_migrations')).rows[0].n).toBe(files.length)
    })
  })

  it('admin-DSN: rollbootstrap skapar saknad roll, aktiverar LOGIN och är no-op när allt är rätt', async () => {
    const missingCalls: string[] = []
    const missingPool = {
      query: async (sql: string) => {
        missingCalls.push(sql)
        return { rows: [] }
      },
    } as unknown as Pick<Pool, 'query'>
    expect(await ensureAppRoleForMigration(missingPool)).toBe('created')
    expect(missingCalls).toContain('CREATE ROLE orderbridge_app LOGIN')

    const noLoginCalls: string[] = []
    const noLoginPool = {
      query: async (sql: string) => {
        noLoginCalls.push(sql)
        return { rows: [{ rolcanlogin: false }] }
      },
    } as unknown as Pick<Pool, 'query'>
    expect(await ensureAppRoleForMigration(noLoginPool)).toBe('login-enabled')
    expect(noLoginCalls).toContain('ALTER ROLE orderbridge_app LOGIN')

    const unchangedCalls: string[] = []
    const unchangedPool = {
      query: async (sql: string) => {
        unchangedCalls.push(sql)
        return { rows: [{ rolcanlogin: true }] }
      },
    } as unknown as Pick<Pool, 'query'>
    expect(await ensureAppRoleForMigration(unchangedPool)).toBe('unchanged')
    expect(unchangedCalls).toEqual(["SELECT rolcanlogin FROM pg_roles WHERE rolname = 'orderbridge_app'"])
  })

  it('fresh-install-baslinje via runnern: adminDsn använder 001_baseline, registrerar 0001–024 och kör 025 efteråt', async () => {
    const files = await listMigrationFiles()
    await withTempDatabase(async (pool) => {
      const first = await runMigrations(pool, {
        migrationsDir: MIGRATIONS_DIR,
        adminDsn: true,
        freshBaselineFile: BASELINE_FILE,
      })
      expect(first.freshBaseline).toBe('001_baseline.sql')
      expect(first.applied).toEqual(['025_account_mappings.sql'])
      expect(first.baselined).toEqual([])
      expect(first.skipped).toEqual([])

      const registered = (await pool.query(
        'SELECT filename FROM orderbridge.schema_migrations ORDER BY filename',
      )).rows.map((r) => r.filename)
      expect(registered).toEqual(files)
      expect((await pool.query('SELECT count(*)::int AS n FROM orderbridge.stores')).rows[0].n).toBe(0)
      expect((await pool.query(
        "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'orderbridge_app'",
      )).rows[0].rolcanlogin).toBe(true)

      const second = await runMigrations(pool, {
        migrationsDir: MIGRATIONS_DIR,
        adminDsn: true,
        freshBaselineFile: BASELINE_FILE,
      })
      expect(second.freshBaseline).toBeUndefined()
      expect(second.applied).toEqual([])
      expect(second.skipped).toEqual(files)
    })
  })

  it('tom schema_migrations: kör 001_baseline först, registrerar 0001–024 och kör 025 efteråt', async () => {
    const files = await listMigrationFiles()
    await withTempDatabase(async (pool) => {
      await pool.query('CREATE SCHEMA orderbridge')
      await pool.query(
        `CREATE TABLE orderbridge.schema_migrations (
           filename    text PRIMARY KEY,
           executed_at timestamptz NOT NULL DEFAULT now()
         )`,
      )
      expect((await pool.query(
        'SELECT count(*)::int AS n FROM orderbridge.schema_migrations',
      )).rows[0].n).toBe(0)

      const result = await runMigrations(pool, {
        migrationsDir: MIGRATIONS_DIR,
        adminDsn: true,
        freshBaselineFile: BASELINE_FILE,
      })
      expect(result.freshBaseline).toBe('001_baseline.sql')
      expect(result.applied).toEqual(['025_account_mappings.sql'])
      expect(result.baselined).toEqual([])
      expect(result.skipped).toEqual([])

      const registered = (await pool.query(
        'SELECT filename FROM orderbridge.schema_migrations ORDER BY filename',
      )).rows.map((r) => r.filename)
      expect(registered).toEqual(files)
      // Den historiska kedjans 012-seed ska inte ha körts.
      expect((await pool.query('SELECT count(*)::int AS n FROM orderbridge.stores')).rows[0].n).toBe(0)

      const second = await runMigrations(pool, {
        migrationsDir: MIGRATIONS_DIR,
        adminDsn: true,
        freshBaselineFile: BASELINE_FILE,
      })
      expect(second.freshBaseline).toBeUndefined()
      expect(second.applied).toEqual([])
      expect(second.skipped).toEqual(files)
    })
  })

  it('icke-tom schema_migrations: baslinjen används inte, endast saknad migration körs inkrementellt', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ob-migrations-'))
    try {
      await writeFile(join(tmp, '025_probe.sql'), 'CREATE TABLE orderbridge.probe_025 (id int);')
      await withTempDatabase(async (pool) => {
        await pool.query('CREATE SCHEMA orderbridge')
        await pool.query(
          `CREATE TABLE orderbridge.schema_migrations (
             filename    text PRIMARY KEY,
             executed_at timestamptz NOT NULL DEFAULT now()
           )`,
        )
        await pool.query(
          "INSERT INTO orderbridge.schema_migrations (filename) VALUES ('0001_init.sql')",
        )

        const result = await runMigrations(pool, {
          migrationsDir: tmp,
          adminDsn: true,
          freshBaselineFile: BASELINE_FILE,
        })
        expect(result.freshBaseline).toBeUndefined()
        expect(result.applied).toEqual(['025_probe.sql'])
        expect(result.baselined).toEqual([])
        expect(result.skipped).toEqual([])
        expect((await pool.query(
          "SELECT to_regclass('orderbridge.stores') IS NOT NULL AS ok",
        )).rows[0].ok).toBe(false)
        expect((await pool.query(
          "SELECT to_regclass('orderbridge.probe_025') IS NOT NULL AS ok",
        )).rows[0].ok).toBe(true)
        expect((await pool.query(
          'SELECT filename FROM orderbridge.schema_migrations ORDER BY filename',
        )).rows.map((r) => r.filename)).toEqual(['0001_init.sql', '025_probe.sql'])
      })
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('befintligt schema utan schema_migrations: baslinjerar 0001–018 utan att köra om och kör bara nya migrationer', async () => {
    const legacyFiles = (await listMigrationFiles()).filter((f) =>
      (LEGACY_BASELINE_MIGRATIONS as readonly string[]).includes(f),
    )
    const newFiles = (await listMigrationFiles()).filter((f) =>
      !(LEGACY_BASELINE_MIGRATIONS as readonly string[]).includes(f),
    )
    await withTempDatabase(async (pool) => {
      for (const file of legacyFiles) {
        await pool.query(await readFile(join(MIGRATIONS_DIR, file), 'utf8'))
      }
      await pool.query(
        `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
         VALUES ('k1-sentinel', 'Sentinel', 'https://example.invalid', '\\x00'::bytea)`,
      )
      expect((await pool.query(
        "SELECT to_regclass('orderbridge.schema_migrations') AS sm",
      )).rows[0].sm).toBeNull()

      const result = await runMigrations(pool, { migrationsDir: MIGRATIONS_DIR })
      expect(result.baselined).toEqual(legacyFiles)
      expect(result.applied).toEqual(newFiles)
      expect(result.skipped).toEqual([])
      expect((await pool.query(
        "SELECT count(*)::int AS n FROM orderbridge.stores WHERE key = 'k1-sentinel'",
      )).rows[0].n).toBe(1)

      const rows = (await pool.query(
        'SELECT filename FROM orderbridge.schema_migrations ORDER BY filename',
      )).rows.map((r) => r.filename)
      expect(rows).toEqual(await listMigrationFiles())
    })
  })

  it('baseline rör inte legacy-filen; ny fil körs vid nästa omgång och gamla filer aldrig igen', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ob-migrations-'))
    try {
      await writeFile(join(tmp, '0001_legacy.sql'), [
        'CREATE TABLE orderbridge.legacy_probe (id int);',
        'INSERT INTO orderbridge.legacy_probe VALUES (1);',
      ].join('\n'))
      await writeFile(join(tmp, '020_new.sql'), 'CREATE TABLE orderbridge.new_probe (id int);')

      await withTempDatabase(async (pool) => {
        await pool.query('CREATE SCHEMA orderbridge')
        await pool.query('CREATE TABLE orderbridge.transfers (id int)')
        await pool.query(await readFile(join(tmp, '0001_legacy.sql'), 'utf8'))

        const first = await runMigrations(pool, {
          migrationsDir: tmp,
          baselineFiles: ['0001_legacy.sql'],
        })
        expect(first.baselined).toEqual(['0001_legacy.sql'])
        expect(first.applied).toEqual(['020_new.sql'])
        expect(first.skipped).toEqual([])
        expect((await pool.query(
          'SELECT count(*)::int AS n FROM orderbridge.legacy_probe',
        )).rows[0].n).toBe(1)
        expect((await pool.query(
          "SELECT to_regclass('orderbridge.new_probe') IS NOT NULL AS ok",
        )).rows[0].ok).toBe(true)

        await writeFile(join(tmp, '021_probe.sql'), 'CREATE TABLE orderbridge.third_probe (id int);')
        const second = await runMigrations(pool, {
          migrationsDir: tmp,
          baselineFiles: ['0001_legacy.sql'],
        })
        expect(second.baselined).toEqual([])
        expect(second.applied).toEqual(['021_probe.sql'])
        expect(second.skipped).toEqual(['0001_legacy.sql', '020_new.sql'])
        expect((await pool.query(
          'SELECT count(*)::int AS n FROM orderbridge.legacy_probe',
        )).rows[0].n).toBe(1)

        const third = await runMigrations(pool, {
          migrationsDir: tmp,
          baselineFiles: ['0001_legacy.sql'],
        })
        expect(third.applied).toEqual([])
        expect(third.skipped).toEqual(['0001_legacy.sql', '020_new.sql', '021_probe.sql'])
      })
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('K2: orderbridge_app kan läsa/skriva stripe_payouts med grants, RLS och policy', async () => {
    await withTempDatabase(async (pool) => {
      await runMigrations(pool, { migrationsDir: MIGRATIONS_DIR })

      const rls = (await pool.query(
        "SELECT relrowsecurity FROM pg_class WHERE oid = 'orderbridge.stripe_payouts'::regclass",
      )).rows[0]
      expect(rls.relrowsecurity).toBe(true)

      const policy = (await pool.query(
        `SELECT roles::text[] AS roles, cmd, qual, with_check
         FROM pg_policies
         WHERE schemaname = 'orderbridge' AND tablename = 'stripe_payouts' AND policyname = 'app_all'`,
      )).rows[0]
      expect(policy).toBeTruthy()
      expect(policy.roles).toEqual(['orderbridge_app'])
      expect(policy.cmd).toBe('ALL')
      expect(policy.qual).toBe('true')
      expect(policy.with_check).toBe('true')

      const grants = (await pool.query(
        `SELECT privilege_type
         FROM information_schema.role_table_grants
         WHERE table_schema = 'orderbridge' AND table_name = 'stripe_payouts'
           AND grantee = 'orderbridge_app'
         ORDER BY privilege_type`,
      )).rows.map((r) => r.privilege_type)
      expect(grants).toEqual(['INSERT', 'SELECT', 'UPDATE'])

      const storeId = String((await pool.query(
        `INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc)
         VALUES ('k2-payout-test', 'K2', 'https://example.invalid', '\\x00'::bytea)
         RETURNING id`,
      )).rows[0].id)

      await pool.query('BEGIN')
      try {
        await pool.query('SET LOCAL ROLE orderbridge_app')
        await pool.query(
          `INSERT INTO orderbridge.stripe_payouts
             (store_id, stripe_txn_id, amount_net, amount_fees, amount_gross, payout_date, raw)
           VALUES ($1::uuid, 'po_k2', 100, 5, 105, '2026-12-20', '{}'::jsonb)`,
          [storeId],
        )
        expect((await pool.query(
          "SELECT stripe_txn_id FROM orderbridge.stripe_payouts WHERE stripe_txn_id = 'po_k2'",
        )).rows).toHaveLength(1)
        await pool.query(
          "UPDATE orderbridge.stripe_payouts SET state = 'booked' WHERE stripe_txn_id = 'po_k2'",
        )
        expect((await pool.query(
          "SELECT state FROM orderbridge.stripe_payouts WHERE stripe_txn_id = 'po_k2'",
        )).rows[0].state).toBe('booked')
      } finally {
        await pool.query('ROLLBACK')
      }
    })
  })

  it('025: account_mappings är idempotent, har CHECK, RLS, grants och app-rollens CRUD', async () => {
    const migrationPath = join(MIGRATIONS_DIR, '025_account_mappings.sql')
    const migrationSql = await readFile(migrationPath, 'utf8')
    await withTempDatabase(async (pool) => {
      await runMigrations(pool, { migrationsDir: MIGRATIONS_DIR })
      // Direkt omkörning bevisar att filen är idempotent även utanför runnern.
      await pool.query(migrationSql)
      await pool.query(migrationSql)

      expect((await pool.query(
        "SELECT to_regclass('orderbridge.account_mappings') IS NOT NULL AS ok",
      )).rows[0].ok).toBe(true)
      expect((await pool.query('SELECT count(*)::int AS n FROM orderbridge.account_mappings')).rows[0].n).toBe(0)

      const rls = (await pool.query(
        "SELECT relrowsecurity FROM pg_class WHERE oid = 'orderbridge.account_mappings'::regclass",
      )).rows[0]
      expect(rls.relrowsecurity).toBe(true)

      const policy = (await pool.query(
        `SELECT roles::text[] AS roles, cmd, qual, with_check
         FROM pg_policies
         WHERE schemaname = 'orderbridge' AND tablename = 'account_mappings' AND policyname = 'app_all'`,
      )).rows[0]
      expect(policy).toMatchObject({
        roles: ['orderbridge_app'], cmd: 'ALL', qual: 'true', with_check: 'true',
      })

      const grants = (await pool.query(
        `SELECT privilege_type
         FROM information_schema.role_table_grants
         WHERE table_schema = 'orderbridge' AND table_name = 'account_mappings'
           AND grantee = 'orderbridge_app'
         ORDER BY privilege_type`,
      )).rows.map((r) => r.privilege_type)
      expect(grants).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE'])

      await expect(pool.query(
        "INSERT INTO orderbridge.account_mappings (key, account_number) VALUES ('bank', '19A0')",
      )).rejects.toMatchObject({ code: '23514' })

      await pool.query('BEGIN')
      try {
        await pool.query('SET LOCAL ROLE orderbridge_app')
        await pool.query(
          "INSERT INTO orderbridge.account_mappings (key, account_number) VALUES ('bank', '0123')",
        )
        expect((await pool.query(
          "SELECT account_number FROM orderbridge.account_mappings WHERE key = 'bank'",
        )).rows[0].account_number).toBe('0123')
        await pool.query(
          "UPDATE orderbridge.account_mappings SET account_number = '1940' WHERE key = 'bank'",
        )
        expect((await pool.query(
          "SELECT account_number FROM orderbridge.account_mappings WHERE key = 'bank'",
        )).rows[0].account_number).toBe('1940')
        await pool.query('DELETE FROM orderbridge.account_mappings WHERE key = $1', ['bank'])
        expect((await pool.query(
          "SELECT count(*)::int AS n FROM orderbridge.account_mappings WHERE key = 'bank'",
        )).rows[0].n).toBe(0)
      } finally {
        await pool.query('ROLLBACK')
      }
    })
  })
})
