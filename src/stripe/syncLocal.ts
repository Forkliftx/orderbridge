/**
 * syncLocal.ts — säker lokal Stripe-payoutinsamling.
 *
 * Miljön läses och parsas i Node i stället för att shell-sourcea .env. Alla
 * barnprocesser får sin miljö satt programmatiskt (ingen shell-evaluering).
 */
import { readFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateStoreKeyEnvName } from '../lib/securityValidation.js'
import { parseEnvText as parseSharedEnvText } from '../lib/envParse.js'

export interface StripePayoutSyncOptions {
  cwd?: string
}

export interface ResolvedStripeKey {
  apiKey: string | null
  source: 'explicit' | 'pattern' | null
  envName: string | null
  invalidExplicit: boolean
}

/** Parsa .env-text utan att evaluera shell-expansioner eller kommandon. */
export function parseEnvText(text: string): Record<string, string> {
  return parseSharedEnvText(text)
}

export function resolveStoreStripeKey(
  storeKey: string,
  explicitEnvName: string | null,
  env: Record<string, string | undefined>,
): ResolvedStripeKey {
  const pattern = 'OB_STRIPE_KEY_' + storeKey.toUpperCase().replace(/-/g, '_')
  const checkedPattern = validateStoreKeyEnvName('stripe', pattern)

  if (explicitEnvName) {
    const checkedExplicit = validateStoreKeyEnvName('stripe', explicitEnvName)
    if (!checkedExplicit.ok) {
      return { apiKey: null, source: null, envName: checkedPattern.ok ? pattern : null, invalidExplicit: true }
    }
    const apiKey = env[checkedExplicit.value]
    if (apiKey) return { apiKey, source: 'explicit', envName: checkedExplicit.value, invalidExplicit: false }
  }

  if (checkedPattern.ok) {
    const apiKey = env[pattern]
    if (apiKey) return { apiKey, source: 'pattern', envName: pattern, invalidExplicit: false }
  }
  return { apiKey: null, source: null, envName: checkedPattern.ok ? pattern : null, invalidExplicit: false }
}

interface StoreRow {
  id: string
  key: string
  stripeKeyEnv: string
}

export function parseStoreRows(output: string): StoreRow[] {
  const rows: StoreRow[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const [id, key, stripeKeyEnv = ''] = line.split('|')
    if (id && key) rows.push({ id, key, stripeKeyEnv })
  }
  return rows
}

/** .env får bara bidra med applikationens egna nycklar, aldrig PATH/NODE_OPTIONS/LD_PRELOAD. */
export function buildChildEnv(processEnv: NodeJS.ProcessEnv, fileEnv: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...processEnv }
  for (const [key, value] of Object.entries(fileEnv)) {
    if (key === 'STRIPE_API_KEY' || /^OB_[A-Z0-9_]+$/.test(key)) env[key] = value
  }
  return env
}

function runPsql(args: string[], env: NodeJS.ProcessEnv): string {
  const res = spawnSync(
    'sudo',
    ['docker', 'exec', '-i', 'supabase-db', 'psql', '-U', 'postgres', '-d', 'postgres', ...args],
    { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  if (res.error) throw res.error
  if (res.stderr) process.stderr.write(res.stderr)
  if (res.status !== 0) throw new Error(`psql misslyckades (exit ${res.status ?? 1})`)
  return res.stdout
}

function runCollectIngest(cwd: string, storeId: string, apiKey: string, baseEnv: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const collect = spawn(process.execPath, [join(cwd, 'dist/stripe/collect.js'), `--store=${storeId}`], {
      cwd,
      env: { ...baseEnv, STRIPE_API_KEY: apiKey },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const ingest = spawn(process.execPath, [join(cwd, 'dist/stripe/ingest.js')], {
      cwd,
      env: baseEnv,
      stdio: ['pipe', 'inherit', 'inherit'],
    })

    let collectCode: number | null = null
    let ingestCode: number | null = null
    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      collect.kill()
      ingest.kill()
      reject(err)
    }
    const finish = () => {
      if (settled || collectCode === null || ingestCode === null) return
      if (collectCode === 0 && ingestCode === 0) {
        settled = true
        resolvePromise()
        return
      }
      fail(new Error(`Stripe-pipeline misslyckades (collect=${collectCode}, ingest=${ingestCode})`))
    }

    collect.on('error', fail)
    ingest.on('error', fail)
    collect.stdout.on('error', fail)
    ingest.stdin.on('error', fail)
    collect.stdout.pipe(ingest.stdin)
    collect.on('close', (code) => { collectCode = code ?? 1; finish() })
    ingest.on('close', (code) => { ingestCode = code ?? 1; finish() })
  })
}

export async function runStripePayoutSync(options: StripePayoutSyncOptions = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd()
  const fileEnv = parseEnvText(readFileSync(join(cwd, '.env'), 'utf8'))
  const baseEnv = buildChildEnv(process.env, fileEnv)

  const mode = runPsql(
    ['-At', '-c', "SELECT COALESCE(value->>'mode','live') FROM orderbridge.settings WHERE key='bridge_mode'"],
    process.env,
  ).trim()
  if (mode === 'paused') {
    console.log('stripe-collect: SKIP — OrderBridge pausad (bridge_mode)')
    return 0
  }

  const stores = parseStoreRows(runPsql(
    ['-At', '-F|', '-c', 'SELECT id, key, COALESCE(stripe_key_env, \'\') FROM orderbridge.stores ORDER BY key'],
    process.env,
  ))

  for (const store of stores) {
    const resolved = resolveStoreStripeKey(store.key, store.stripeKeyEnv || null, baseEnv)
    if (resolved.invalidExplicit) {
      console.error(`stripe-collect: VARNING — ogiltigt stripe_key_env for ${store.key}; ignorerar namnet`)
    }
    if (resolved.apiKey) {
      await runCollectIngest(cwd, store.id, resolved.apiKey, baseEnv)
      continue
    }
    if (baseEnv.STRIPE_API_KEY && stores.length <= 1) {
      console.log(`stripe-collect: ${store.key} använder global STRIPE_API_KEY (enda butiken — övergångsläge)`)
      await runCollectIngest(cwd, store.id, baseEnv.STRIPE_API_KEY, baseEnv)
      continue
    }
    console.log(`stripe-collect: SKIP ${store.key} — saknar ${store.stripeKeyEnv || resolved.envName || 'butiksnyckel'} i .env (global nyckel används inte för flera butiker)`)
  }
  return 0
}

const invokedDirectly = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
const isVitest = process.env.VITEST !== undefined
if (invokedDirectly && !isVitest) {
  runStripePayoutSync()
    .then((code) => { if (code !== 0) process.exit(code) })
    .catch((err) => { console.error(err); process.exit(1) })
}
