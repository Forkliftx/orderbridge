#!/usr/bin/env node
/**
 * Docker-only: synka orderbridge_app:s lösenord med app-DSN:et.
 *
 * Varför: Admin-DSN-vägen skapar rollen med LOGIN men utan lösenord.
 * Compose-appen ansluter med OB_DB_URL (orderbridge_app) över TCP, vilket
 * kräver ett lösenord. Detta skript körs efter `ob migrate` i ob-migrate och
 * använder samma admin-DSN som migrationerna. Prod kör aldrig skriptet och
 * dess .env/systemd-flöde är oförändrat.
 */
import { Pool } from 'pg'

function passwordFromDbUrl(raw) {
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') return undefined
    // Compose-appen ska alltid använda den DDL-fria app-rollen, aldrig admin-rollen.
    if (parsed.username !== 'orderbridge_app') return undefined
    if (!parsed.password) return undefined
    return decodeURIComponent(parsed.password)
  } catch {
    return undefined
  }
}

const migrateUrl = process.env.OB_MIGRATE_DB_URL
const appUrl = process.env.OB_DB_URL
const appPassword = passwordFromDbUrl(appUrl)

if (!migrateUrl) {
  console.error('migrate: OB_MIGRATE_DB_URL saknas (krävs för roll-/lösenordssynk)')
  process.exit(1)
}
if (!appUrl || !appPassword) {
  console.error('migrate: OB_DB_URL måste använda orderbridge_app med lösenord')
  process.exit(1)
}

const pool = new Pool({ connectionString: migrateUrl, max: 1 })
try {
  const role = await pool.query(
    "SELECT 1 FROM pg_roles WHERE rolname = 'orderbridge_app'",
  )
  if ((role.rowCount ?? 0) === 0) {
    throw new Error('orderbridge_app saknas efter migrationen')
  }

  // ALTER ROLE tar inte parameterbindning; format(%L) citerar lösenordet säkert
  // i stället för att bygga SQL med strängkonkatenering.
  const statement = await pool.query(
    "SELECT format('ALTER ROLE orderbridge_app PASSWORD %L', $1::text) AS sql",
    [appPassword],
  )
  const sql = statement.rows[0]?.sql
  if (typeof sql !== 'string') throw new Error('kunde inte generera ALTER ROLE-sats')
  await pool.query(sql)
  console.log('migrate: orderbridge_app-lösenord synkat med OB_DB_URL')
} finally {
  await pool.end()
}
