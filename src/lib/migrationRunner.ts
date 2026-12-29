/**
 * migrationRunner.ts — kör alla SQL-filer i migrations/ i namnordning och
 * registrerar körda filer i orderbridge.schema_migrations.
 *
 * Legacy-baseline: äldre installationer saknar schema_migrations men har redan
 * orderbridge-schemat (t.ex. orderbridge.transfers). Eftersom flera migreringar
 * inte är idempotenta får de aldrig köras om. Vid första körningen mot en sådan
 * databas registreras därför de kända pre-runner-filerna som körda utan att
 * exekveras; endast nya filer körs. En helt tom databas kör allt.
 */
import { readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Pool } from 'pg'

/** Migreringar som fanns innan runnern infördes. */
export const LEGACY_BASELINE_MIGRATIONS = [
  '0001_init.sql',
  '0002_delivery_address.sql',
  '011_stripe_payouts.sql',
  '012_multistore.sql',
  '013_payment_selection.sql',
  '014_cutoff_settings.sql',
  '015_window.sql',
  '016_composite_pk.sql',
  '017_failed_from_state.sql',
  '018_manual_booking.sql',
] as const

export interface MigrationRunOptions {
  /** Katalog med .sql-filer. Default: <cwd>/migrations. */
  migrationsDir?: string
  /** Filer som ska baslinjeregistreras vid legacy-schema. Default: LEGACY_BASELINE_MIGRATIONS. */
  baselineFiles?: readonly string[]
  /**
   * True när poolen är ansluten via OB_MIGRATE_DB_URL (databasadministratör).
   * Endast då får runnern skapa/aktivera orderbridge_app LOGIN. App-DSN:et
   * (OB_DB_URL) förblir DDL-fritt och får aldrig skapa roller.
   */
  adminDsn?: boolean
  /**
   * Valfri sammanslagen fresh-install-baslinje. Används ENDAST när databasen
   * saknar både schema_migrations och legacy-schema; befintliga databaser
   * kör alltid den fullständiga kedjan oförändrad.
   */
  freshBaselineFile?: string
}

export interface MigrationRunResult {
  /** Filer som kördes i den här omgången. */
  applied: string[]
  /** Legacy-filer som registrerades som körda utan att exekveras. */
  baselined: string[]
  /** Filer som redan var registrerade före den här omgången. */
  skipped: string[]
  /** Satt till baslinjefilens namn när fresh-install-baslinjen användes. */
  freshBaseline?: string
}

export type AppRoleBootstrapResult = 'created' | 'login-enabled' | 'unchanged'

/**
 * Rollbootstrap för admin-DSN.
 *
 * Vissa äldre migrationer innehåller en vaktad CREATE ROLE, men de är redan
 * applicerade och får inte redigeras. På admin-vägen skapar vi därför rollen med
 * LOGIN före migrationerna så att migrationsblocket blir en no-op.
 * Saknas LOGIN på en befintlig roll rättas det bara här — aldrig via app-DSN.
 * På app-vägen anropas aldrig denna funktion: saknas rollen nekar Postgres DDL,
 * vilket är avsiktligt fail-closed.
 */
export async function ensureAppRoleForMigration(
  pool: Pick<Pool, 'query'>,
): Promise<AppRoleBootstrapResult> {
  const existing = await pool.query(
    "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'orderbridge_app'",
  )
  if (existing.rows.length === 0) {
    await pool.query('CREATE ROLE orderbridge_app LOGIN')
    return 'created'
  }
  if (existing.rows[0]?.rolcanlogin !== true) {
    await pool.query('ALTER ROLE orderbridge_app LOGIN')
    return 'login-enabled'
  }
  return 'unchanged'
}

async function readFreshBaseline(path: string | undefined): Promise<{ name: string; sql: string } | null> {
  if (!path) return null
  try {
    return { name: basename(path), sql: await readFile(path, 'utf8') }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

async function migrationFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.sql'))
    .map((e) => e.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export async function runMigrations(
  pool: Pool,
  opts: MigrationRunOptions = {},
): Promise<MigrationRunResult> {
  const dir = opts.migrationsDir ?? join(process.cwd(), 'migrations')
  const files = await migrationFiles(dir)
  const baselineCandidates = new Set(opts.baselineFiles ?? LEGACY_BASELINE_MIGRATIONS)
  const result: MigrationRunResult = { applied: [], baselined: [], skipped: [] }

  const state = await pool.query(
    `SELECT to_regclass('orderbridge.schema_migrations') IS NOT NULL AS has_migrations_table,
            to_regclass('orderbridge.transfers') IS NOT NULL AS has_legacy_schema`,
  )
  const hasMigrationsTable = state.rows[0]?.has_migrations_table === true
  const hasLegacySchema = state.rows[0]?.has_legacy_schema === true
  const needsBaseline = !hasMigrationsTable && hasLegacySchema

  // En tom schema_migrations-tabell är också en fresh install: om migrate
  // skapade tabellen men avbröts innan första filen.
  // Kontrollera rader endast när tabellen finns; annars är den implicit tom.
  let migrationsTableEmpty = false
  if (hasMigrationsTable) {
    const existing = await pool.query('SELECT 1 FROM orderbridge.schema_migrations LIMIT 1')
    migrationsTableEmpty = existing.rows.length === 0
  }

  // Admin-DSN är den enda vägen som får röra roller. Körs före migreringarna så
  // att migrationernas oföränderliga CREATE ROLE-block aldrig behöver agera.
  if (opts.adminDsn === true) await ensureAppRoleForMigration(pool)

  // Fresh-install: tom databas eller tom schema_migrations. Baslinjen skiljer
  // sig avsiktligt från kedjan men ger samma slutschema och registrerar
  // baslinjefilerna i schema_migrations för framtida filer. Finns legacy-schema
  // (transfers) är databasen aldrig fresh — då gäller den vanliga kedjan.
  const freshBaseline = !hasLegacySchema && (!hasMigrationsTable || migrationsTableEmpty)
    ? await readFreshBaseline(opts.freshBaselineFile)
    : null
  if (freshBaseline) {
    // Baslinjefilen skapar schema_migrations utan IF NOT EXISTS. En redan
    // befintlig tom tabell tas därför bort innan baslinjen körs (inga rader kan
    // förloras); baslinjen skapar den på nytt med baslinjefilerna registrerade.
    if (hasMigrationsTable) await pool.query('DROP TABLE orderbridge.schema_migrations')
    await pool.query(freshBaseline.sql)
    // Säkerställ att tabellen finns även om en framtida baslinjefil glömt den;
    // IF NOT EXISTS gör detta till en no-op när baslinjen redan skapat den.
    await pool.query('CREATE SCHEMA IF NOT EXISTS orderbridge')
    await pool.query(
      `CREATE TABLE IF NOT EXISTS orderbridge.schema_migrations (
         filename    text PRIMARY KEY,
         executed_at timestamptz NOT NULL DEFAULT now()
       )`,
    )
    const registered = await pool.query(
      'SELECT filename FROM orderbridge.schema_migrations ORDER BY filename',
    )
    const baselineApplied = new Set(registered.rows.map((r) => String(r.filename)))
    result.freshBaseline = freshBaseline.name

    // Endast framtida filer utanför baslinjens registrering ska köras nu.
    for (const file of files) {
      if (baselineApplied.has(file)) continue
      const sql = await readFile(join(dir, file), 'utf8')
      await pool.query(sql)
      await pool.query(
        `INSERT INTO orderbridge.schema_migrations (filename)
         VALUES ($1)
         ON CONFLICT (filename) DO NOTHING`,
        [file],
      )
      result.applied.push(file)
    }
    return result
  }

  await pool.query('CREATE SCHEMA IF NOT EXISTS orderbridge')
  await pool.query(
    `CREATE TABLE IF NOT EXISTS orderbridge.schema_migrations (
       filename    text PRIMARY KEY,
       executed_at timestamptz NOT NULL DEFAULT now()
     )`,
  )

  const beforeRows = await pool.query('SELECT filename FROM orderbridge.schema_migrations')
  const alreadyApplied = new Set(beforeRows.rows.map((r) => String(r.filename)))

  if (needsBaseline) {
    for (const file of files) {
      if (!baselineCandidates.has(file)) continue
      const inserted = await pool.query(
        `INSERT INTO orderbridge.schema_migrations (filename)
         VALUES ($1)
         ON CONFLICT (filename) DO NOTHING
         RETURNING filename`,
        [file],
      )
      if ((inserted.rowCount ?? 0) > 0) result.baselined.push(file)
    }
  }

  for (const file of files) {
    if (alreadyApplied.has(file)) {
      result.skipped.push(file)
      continue
    }
    if (result.baselined.includes(file)) continue

    const sql = await readFile(join(dir, file), 'utf8')
    await pool.query(sql)
    await pool.query(
      `INSERT INTO orderbridge.schema_migrations (filename)
       VALUES ($1)
       ON CONFLICT (filename) DO NOTHING`,
      [file],
    )
    result.applied.push(file)
  }

  return result
}
