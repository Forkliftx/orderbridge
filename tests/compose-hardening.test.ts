import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

async function composeText(): Promise<string> {
  return readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8')
}

function serviceBlock(compose: string, service: string): string {
  const lines = compose.split('\n')
  const start = lines.findIndex((line) => line === `  ${service}:`)
  expect(start).toBeGreaterThanOrEqual(0)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^  [A-Za-z0-9_-]+:$/.test(line) || /^\S/.test(line))
  return (end === -1 ? rest : rest.slice(0, end)).join('\n')
}

function environmentKeys(block: string): Set<string> {
  const keys = new Set<string>()
  for (const line of block.split('\n')) {
    const match = /^      ([A-Z][A-Z0-9_]*):/.exec(line)
    if (match?.[1]) keys.add(match[1])
  }
  return keys
}

describe('compose-smoke: per-tjänste-env utan owner-hemligheter i app/sync', () => {
  it('använder inga env_file och lägger inte POSTGRES_* eller OB_MIGRATE_DB_URL i ob-app/ob-sync', async () => {
    const compose = await composeText()
    expect(compose).not.toMatch(/^\s*env_file:/m)

    for (const service of ['ob-app', 'ob-sync']) {
      const keys = environmentKeys(serviceBlock(compose, service))
      for (const forbidden of ['POSTGRES_PASSWORD', 'POSTGRES_USER', 'POSTGRES_DB', 'OB_MIGRATE_DB_URL']) {
        expect(keys.has(forbidden), `${service} får inte ha ${forbidden}`).toBe(false)
      }
    }
  })

  it('ob-sync får bara app-DSN, overlay och driftvariabler', async () => {
    const keys = environmentKeys(serviceBlock(await composeText(), 'ob-sync'))
    for (const required of ['OB_DB_URL', 'OB_ENV_FILE', 'OB_ENV_FILE_OVERLAY', 'OB_DEBUG_DIR', 'OB_SYNC_INTERVAL_SECONDS']) {
      expect(keys.has(required), `ob-sync saknar ${required}`).toBe(true)
    }
    for (const forbidden of [
      'OB_PANEL_PASSWORD', 'OB_SESSION_SECRET', 'OB_ACC_URL', 'OB_ACC_CID',
      'OB_ACC_KEY', 'OB_PS_KEY', 'STRIPE_API_KEY',
    ]) {
      expect(keys.has(forbidden), `ob-sync får inte ha ${forbidden}`).toBe(false)
    }
  })

  it('ob-app får panel-/Accounted-konfig men inte sync- eller owner-DSN', async () => {
    const keys = environmentKeys(serviceBlock(await composeText(), 'ob-app'))
    for (const required of ['OB_DB_URL', 'OB_ACC_URL', 'OB_ACC_CID', 'OB_ACC_KEY', 'OB_PANEL_PASSWORD', 'OB_SESSION_SECRET']) {
      expect(keys.has(required), `ob-app saknar ${required}`).toBe(true)
    }
    expect(keys.has('OB_ENV_FILE_OVERLAY')).toBe(false)
  })

  it('ob-migrate behåller migrations-DSN:erna', async () => {
    const keys = environmentKeys(serviceBlock(await composeText(), 'ob-migrate'))
    expect(keys.has('OB_DB_URL')).toBe(true)
    expect(keys.has('OB_MIGRATE_DB_URL')).toBe(true)
  })

  it('monterar ./data som katalog i app/sync så env-skrivningen kan renamea atomiskt', async () => {
    const compose = await composeText()
    const app = serviceBlock(compose, 'ob-app')
    const sync = serviceBlock(compose, 'ob-sync')
    expect(app).toContain('- ./data:/app/data:rw')
    expect(sync).toContain('- ./data:/app/data:ro')
    expect(compose).not.toMatch(/\.\/\.env:\/app\/data\/\.env/)
  })

  it('Docker-guiden använder data/.env med --env-file så compose och mount pekar på samma fil', async () => {
    const [example, readme] = await Promise.all([
      readFile(new URL('../.env.docker.example', import.meta.url), 'utf8'),
      readFile(new URL('../docker/README.md', import.meta.url), 'utf8'),
    ])
    expect(example).toContain('cp .env.docker.example data/.env')
    expect(readme).toContain('docker compose --env-file data/.env up -d')
    expect(readme).toContain('./data` monteras in')
  })
})
