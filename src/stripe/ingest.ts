/**
 * ingest.ts — läser attribuerad payout-JSON (från
 * collect.js, insamlad gateway-side) på stdin och uppsertar rader i
 * orderbridge.stripe_payouts. All affärslogik (state-reglerna) delas med
 * payoutSync.ts via upsertPayout.
 */

import { readFileSync } from 'node:fs'
import pg from 'pg'
import { loadDbConfig } from '../pipeline/config.js'
import { upsertPayout } from './payoutSync.js'
import { isValidTimeZone, SE_TZ } from '../lib/seTime.js' // installationens tidszon
import { attribute } from './attribution.js'
import { installConsoleTee } from '../lib/debugLog.js'

async function main() {
  installConsoleTee('ingest')
  const cfg = loadDbConfig()        // OB_DB_URL från .env — inga Stripe-anrop här
  const pool = new pg.Pool({ connectionString: cfg.dbUrl, max: 2 })
  const input = JSON.parse(readFileSync(0, 'utf8')) as {
    store_id: string
    payouts: ReturnType<typeof attribute>
  }
  // Installationens tidszon (samma läsning som workern — saknas/ogiltig
  // rad = Europe/Stockholm). Läses EN gång, inte per payout.
  const tzRow = await pool.query("SELECT value FROM orderbridge.settings WHERE key = 'timezone'")
  const tzRaw = (tzRow.rows[0]?.value as { tz?: string } | undefined)?.tz
  const tz = tzRaw && isValidTimeZone(tzRaw) ? tzRaw : SE_TZ
  const summary = { inserted: 0, new: 0, blocked: 0, skipped: 0, deferred: 0 }
  for (const r of input.payouts) {
    const state = await upsertPayout(pool, input.store_id, r, tz)
    summary.inserted++
    if (state === 'new') summary.new++
    else if (state === 'blocked') summary.blocked++
    else if (state === 'deferred') summary.deferred++
    else summary.skipped++
  }
  await pool.end()
  console.log('payout-ingest klar:', JSON.stringify(summary))
}

main().catch((e) => { console.error(e); process.exit(1) })
