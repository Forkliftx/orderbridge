import { describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { MemoryRepo } from '../src/panel/MemoryRepo.js'
import { PostgresRepo } from '../src/panel/PostgresRepo.js'
import type { PayoutView, StoreDeleteStats, StoreSettingsView } from '../src/panel/repo.js'
import { DEFAULT_ACCOUNT_MAPPING, type AccountMappingPatch } from '../src/domain/accountMapping.js'

const STORE_ID = '11111111-1111-4111-8111-111111111111'

type StoreWindows = Pick<
  StoreSettingsView,
  'order_cutoff' | 'order_window_end' | 'payout_cutoff' | 'payout_window_end'
>
type StorePatch = Parameters<MemoryRepo['updateStoreSettings']>[1]

const emptyWindows: StoreWindows = {
  order_cutoff: null,
  order_window_end: null,
  payout_cutoff: null,
  payout_window_end: null,
}

function baseStore(overrides: Partial<StoreSettingsView> = {}): StoreSettingsView {
  return {
    id: 's1',
    key: 'shop_se',
    name: 'Shop',
    test_mode: true,
    customer_type_mode: 'b2c_only',
    order_cutoff: null,
    order_window_end: null,
    payout_cutoff: null,
    payout_window_end: null,
    stripe_key_env: null,
    ps_key_env: null,
    stripe_key_pattern: 'OB_STRIPE_KEY_SHOP_SE',
    ps_key_pattern: 'OB_PS_KEY_SHOP_SE',
    stripe_key_status: 'missing',
    ps_key_status: 'missing',
    ps_url: 'https://shop.se',
    ...overrides,
  }
}

function basePayout(overrides: Partial<PayoutView> = {}): PayoutView {
  return {
    id: 'p1',
    stripe_txn_id: 'txn_p1',
    payout_date: '2026-12-20',
    amount_net: 100,
    amount_fees: 5,
    amount_gross: 105,
    state: 'new',
    blocked_reason: null,
    journal_entry_id: null,
    bank_transaction_id: null,
    document_id: null,
    store_key: 'shop_se',
    store_name: 'Shop',
    ...overrides,
  }
}

function fakePool(options: {
  windows?: StoreWindows | null
  insertRows?: Array<{ id: string }>
  deleteStats?: StoreDeleteStats | null
} = {}) {
  const calls: Array<{ sql: string; params?: unknown[] }> = []
  const windows = options.windows === undefined ? emptyWindows : options.windows
  const insertRows = options.insertRows ?? [{ id: STORE_ID }]
  let currentDeleteStats = options.deleteStats ?? null
  const execute = async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params })
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql.trim())) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('SELECT value FROM orderbridge.settings')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('SELECT order_cutoff')) {
      return { rows: windows ? [windows] : [], rowCount: windows ? 1 : 0 }
    }
    if (sql.includes('FROM orderbridge.stores s') && sql.includes('AS transfers_synced')) {
      if (!currentDeleteStats) return { rows: [], rowCount: 0 }
      return {
        rows: [{
          name: currentDeleteStats.storeName,
          transfers: currentDeleteStats.transfers,
          transfers_synced: currentDeleteStats.transfersSynced,
          ps_orders: currentDeleteStats.psOrders,
          stripe_payouts: currentDeleteStats.stripePayouts,
        }],
        rowCount: 1,
      }
    }
    if (sql.includes('SELECT name FROM orderbridge.stores WHERE id = $1::uuid FOR UPDATE')) {
      return currentDeleteStats
        ? { rows: [{ name: currentDeleteStats.storeName }], rowCount: 1 }
        : { rows: [], rowCount: 0 }
    }
    if (sql.includes('AS transfers_synced')) {
      if (!currentDeleteStats) return { rows: [], rowCount: 0 }
      return {
        rows: [{
          transfers: currentDeleteStats.transfers,
          transfers_synced: currentDeleteStats.transfersSynced,
          ps_orders: currentDeleteStats.psOrders,
          stripe_payouts: currentDeleteStats.stripePayouts,
        }],
        rowCount: 1,
      }
    }
    if (sql.startsWith('INSERT INTO orderbridge.event_log')) {
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('DELETE FROM orderbridge.stores')) {
      const existed = currentDeleteStats !== null
      currentDeleteStats = null
      return { rows: [], rowCount: existed ? 1 : 0 }
    }
    if (sql.startsWith('INSERT INTO orderbridge.stores')) {
      return { rows: insertRows, rowCount: insertRows.length }
    }
    if (sql.startsWith('UPDATE orderbridge.stores')) {
      return { rows: [], rowCount: 1 }
    }
    throw new Error(`oväntad SQL i paritetstest: ${sql}`)
  }
  const pool = {
    query: execute,
    connect: async () => ({ query: execute, release: () => undefined }),
  } as unknown as Pool
  return { pool, calls }
}

function makeRepos(current: StoreWindows = emptyWindows) {
  const store = baseStore(current)
  const memory = new MemoryRepo()
  memory.seedStoreSettings(store)
  const fake = fakePool({ windows: current })
  const postgres = new PostgresRepo(fake.pool)
  return { store, memory, postgres, calls: fake.calls }
}

describe('S8: MemoryRepo har samma updateStoreSettings-kontrakt som PostgresRepo', () => {
  const invalidCases: Array<{ name: string; patch: StorePatch; reason: string }> = [
    {
      name: 'test_mode som inte är boolean',
      patch: { test_mode: 'true' as unknown as boolean },
      reason: 'test_mode must be true or false',
    },
    {
      name: 'okänd customer_type_mode',
      patch: { customer_type_mode: 'b2b_only' as never },
      reason: 'customer_type_mode must be b2c_only or b2c_b2b',
    },
    {
      name: 'ps_url med javascript-protokoll',
      patch: { ps_url: 'javascript:alert(1)' },
      reason: 'ps_url: invalid URL protocol "javascript:" (only http/https allowed)',
    },
    {
      name: 'ps_url utan protokoll',
      patch: { ps_url: 'shop.se' },
      reason: 'ps_url: invalid URL "shop.se" (expected https://domain.se)',
    },
    {
      name: 'ps_url med credentials',
      patch: { ps_url: 'https://user:pass@shop.se' },
      reason: 'ps_url: URL credentials are not allowed',
    },
    {
      name: 'order_cutoff med ogiltigt kalenderdatum',
      patch: { order_cutoff: '2026-02-31' },
      reason: 'order_cutoff: invalid date "2026-02-31" (expected valid YYYY-MM-DD, 2000-2100)',
    },
    {
      name: 'order_window_end med ogiltigt kalenderdatum',
      patch: { order_window_end: '2024-02-30' },
      reason: 'order_window_end: invalid date "2024-02-30" (expected valid YYYY-MM-DD, 2000-2100)',
    },
    {
      name: 'payout_cutoff utanför tillåtet årtal',
      patch: { payout_cutoff: '2101-01-01' },
      reason: 'payout_cutoff: invalid date "2101-01-01" (expected valid YYYY-MM-DD, 2000-2100)',
    },
    {
      name: 'payout_window_end med ogiltigt kalenderdatum',
      patch: { payout_window_end: '2026-02-29' },
      reason: 'payout_window_end: invalid date "2026-02-29" (expected valid YYYY-MM-DD, 2000-2100)',
    },
    {
      name: 'stripe_key_env med ps-prefix',
      patch: { stripe_key_env: 'OB_PS_KEY_SHOP_SE' },
      reason: 'stripe_key_env: invalid env name "OB_PS_KEY_SHOP_SE" (expected OB_STRIPE_KEY_<STOREKEY>)',
    },
    {
      name: 'ps_key_env med stripe-prefix',
      patch: { ps_key_env: 'OB_STRIPE_KEY_SHOP_SE' },
      reason: 'ps_key_env: invalid env name "OB_STRIPE_KEY_SHOP_SE" (expected OB_PS_KEY_<STOREKEY>)',
    },
    {
      name: 'stripe_key_env med känsligt namn',
      patch: { stripe_key_env: 'OB_SESSION_SECRET' },
      reason: 'stripe_key_env: sensitive env name "OB_SESSION_SECRET" is not allowed',
    },
    {
      name: 'ps_key_env med känsligt namn',
      patch: { ps_key_env: 'OB_DB_URL' },
      reason: 'ps_key_env: sensitive env name "OB_DB_URL" is not allowed',
    },
    {
      name: 'stripe_key_env utan butikssuffix',
      patch: { stripe_key_env: 'OB_STRIPE_KEY_' },
      reason: 'stripe_key_env: invalid env name "OB_STRIPE_KEY_" (expected OB_STRIPE_KEY_<STOREKEY>)',
    },
    {
      name: 'tom patch',
      patch: {},
      reason: 'inget att uppdatera',
    },
    {
      name: 'patch med bara okänt fält',
      patch: { unknown_field: 'x' } as unknown as StorePatch,
      reason: 'inget att uppdatera',
    },
  ]

  it.each(invalidCases)('nekar $name med samma reason i båda reporna', async ({ patch, reason }) => {
    const { memory, postgres, calls } = makeRepos()
    const memoryResult = await memory.updateStoreSettings('s1', patch, 'test')
    const postgresResult = await postgres.updateStoreSettings('s1', patch, 'test')

    expect(postgresResult).toEqual({ ok: false, reason })
    expect(memoryResult).toEqual(postgresResult)
    expect(calls).toHaveLength(0)
  })

  const windowCases: Array<{
    name: string
    current: StoreWindows
    patch: StorePatch
    reason: string
  }> = [
    {
      name: 'order_window_end före befintlig order_cutoff',
      current: { ...emptyWindows, order_cutoff: '2026-01-01' },
      patch: { order_window_end: '2025-12-31' },
      reason: 'order_window_end: window end (2025-12-31) is before start (2026-01-01)',
    },
    {
      name: 'order_cutoff efter befintlig order_window_end',
      current: { ...emptyWindows, order_window_end: '2026-12-31' },
      patch: { order_cutoff: '2027-01-01' },
      reason: 'order_window_end: window end (2026-12-31) is before start (2027-01-01)',
    },
    {
      name: 'payout_window_end före payout_cutoff i samma patch',
      current: emptyWindows,
      patch: { payout_cutoff: '2026-06-01', payout_window_end: '2026-05-31' },
      reason: 'payout_window_end: window end (2026-05-31) is before start (2026-06-01)',
    },
    {
      name: 'payout_cutoff efter befintlig payout_window_end',
      current: { ...emptyWindows, payout_window_end: '2026-12-31' },
      patch: { payout_cutoff: '2027-01-01' },
      reason: 'payout_window_end: window end (2026-12-31) is before start (2027-01-01)',
    },
    {
      name: 'order-fönstret kontrolleras före payout-fönstret',
      current: emptyWindows,
      patch: {
        order_cutoff: '2026-06-01',
        order_window_end: '2026-05-31',
        payout_cutoff: '2026-06-01',
        payout_window_end: '2026-05-31',
      },
      reason: 'order_window_end: window end (2026-05-31) is before start (2026-06-01)',
    },
  ]

  it.each(windowCases)('nekar $name med samma reason i båda reporna', async ({ current, patch, reason }) => {
    const { memory, postgres, calls } = makeRepos(current)
    const memoryResult = await memory.updateStoreSettings('s1', patch, 'test')
    const postgresResult = await postgres.updateStoreSettings('s1', patch, 'test')

    expect(postgresResult).toEqual({ ok: false, reason })
    expect(memoryResult).toEqual(postgresResult)
    expect(calls.some((c) => c.sql.startsWith('UPDATE orderbridge.stores'))).toBe(false)
  })

  it('accepterar slutdatum samma som startdatum i båda reporna', async () => {
    const { memory, postgres } = makeRepos()
    const patch: StorePatch = { order_cutoff: '2026-01-01', order_window_end: '2026-01-01' }

    expect(await postgres.updateStoreSettings('s1', patch, 'test')).toEqual({ ok: true })
    expect(await memory.updateStoreSettings('s1', patch, 'test')).toEqual({ ok: true })
  })

  it('normaliserar ps_url, env-namn och tomma värden likadant i båda reporna', async () => {
    const { memory, postgres, calls } = makeRepos({ ...emptyWindows, order_cutoff: '2026-01-01' })
    const patch: StorePatch = {
      test_mode: false,
      customer_type_mode: 'b2c_b2b',
      ps_url: ' https://shop.se/api/ ',
      order_window_end: '',
      stripe_key_env: ' OB_STRIPE_KEY_SHOP_SE ',
      ps_key_env: '',
    }

    expect(await postgres.updateStoreSettings('s1', patch, 'test')).toEqual({ ok: true })
    expect(await memory.updateStoreSettings('s1', patch, 'test')).toEqual({ ok: true })

    const stored = (await memory.listStoreSettings()).find((s) => s.id === 's1')
    expect(stored).toMatchObject({
      test_mode: false,
      customer_type_mode: 'b2c_b2b',
      ps_url: 'https://shop.se',
      order_window_end: null,
      stripe_key_env: 'OB_STRIPE_KEY_SHOP_SE',
      ps_key_env: null,
    })
    const update = calls.find((c) => c.sql.startsWith('UPDATE orderbridge.stores'))
    expect(update?.params).toEqual([
      's1', false, 'b2c_b2b', 'https://shop.se', null, 'OB_STRIPE_KEY_SHOP_SE', null,
    ])
  })

  it('nekar saknad butik med samma reason i båda reporna', async () => {
    const memory = new MemoryRepo()
    const fake = fakePool({ windows: null })
    const postgres = new PostgresRepo(fake.pool)

    const memoryResult = await memory.updateStoreSettings('saknas', { test_mode: false }, 'test')
    const postgresResult = await postgres.updateStoreSettings('saknas', { test_mode: false }, 'test')

    expect(postgresResult).toEqual({ ok: false, reason: 'butiken finns inte' })
    expect(memoryResult).toEqual(postgresResult)
  })
})

describe('S8: createStore normaliserar ps_url och validerar likadant som PostgresRepo', () => {
  const invalidCases: Array<{
    name: string
    input: { key: string; name: string; ps_url: string }
    reason: string
  }> = [
    {
      name: 'ogiltig butiksnyckel',
      input: { key: 'SÖNDÄR TECKEN!', name: 'Shop', ps_url: 'https://shop.se' },
      reason: 'ogiltig butiksyckel "SÖNDÄR TECKEN!" (a-z, siffror, - och _, minst 2 tecken)',
    },
    {
      name: 'för kort butiksnyckel',
      input: { key: 'a', name: 'Shop', ps_url: 'https://shop.se' },
      reason: 'ogiltig butiksyckel "a" (a-z, siffror, - och _, minst 2 tecken)',
    },
    {
      name: 'tomt butiksnamn',
      input: { key: 'shop_se', name: '   ', ps_url: 'https://shop.se' },
      reason: 'name required',
    },
    {
      name: 'ftp-url',
      input: { key: 'shop_se', name: 'Shop', ps_url: 'ftp://shop.se' },
      reason: 'ps_url: invalid URL protocol "ftp:" (only http/https allowed)',
    },
    {
      name: 'url med credentials',
      input: { key: 'shop_se', name: 'Shop', ps_url: 'https://user:pass@shop.se' },
      reason: 'ps_url: URL credentials are not allowed',
    },
    {
      name: 'ogiltig url',
      input: { key: 'shop_se', name: 'Shop', ps_url: 'inte-en-url' },
      reason: 'ps_url: invalid URL "inte-en-url" (expected https://domain.se)',
    },
  ]

  it.each(invalidCases)('nekar $name med samma reason i båda reporna', async ({ input, reason }) => {
    const memory = new MemoryRepo()
    const fake = fakePool()
    const postgres = new PostgresRepo(fake.pool)

    const memoryResult = await memory.createStore(input, 'test')
    const postgresResult = await postgres.createStore(input, 'test')

    expect(postgresResult).toEqual({ ok: false, reason })
    expect(memoryResult).toEqual(postgresResult)
    expect(fake.calls).toHaveLength(0)
  })

  it('normaliserar ps_url och butiksdata identiskt i båda reporna', async () => {
    const input = { key: '  Shop_SE ', name: '  Min Shop  ', ps_url: 'https://Shop.SE/api/' }
    const memory = new MemoryRepo()
    const fake = fakePool()
    const postgres = new PostgresRepo(fake.pool)

    const memoryResult = await memory.createStore(input, 'test')
    const postgresResult = await postgres.createStore(input, 'test')

    expect(memoryResult.ok).toBe(true)
    expect(postgresResult).toEqual({ ok: true, id: STORE_ID })
    const stored = (await memory.listStoreSettings()).find((s) => s.key === 'shop_se')
    expect(stored).toMatchObject({ key: 'shop_se', name: 'Min Shop', ps_url: 'https://shop.se' })
    const insert = fake.calls.find((c) => c.sql.startsWith('INSERT INTO orderbridge.stores'))
    expect(insert?.params?.slice(0, 3)).toEqual(['shop_se', 'Min Shop', 'https://shop.se'])
  })

  it('nekar dubblett med samma reason i båda reporna', async () => {
    const memory = new MemoryRepo()
    memory.seedStoreSettings(baseStore({ key: 'demo_eu' }))
    const fake = fakePool({ insertRows: [] })
    const postgres = new PostgresRepo(fake.pool)
    const input = { key: 'DEMO_EU', name: 'Shop', ps_url: 'https://shop.se' }

    const memoryResult = await memory.createStore(input, 'test')
    const postgresResult = await postgres.createStore(input, 'test')

    expect(postgresResult).toEqual({ ok: false, reason: 'butiken "demo_eu" finns redan' })
    expect(memoryResult).toEqual(postgresResult)
  })
})

describe('S8: writeEnvKey har samma namn- och värdevalidering som PostgresRepo', () => {
  const invalidNames: Array<{ name: string; input: string; reason: string }> = [
    {
      name: 'tomt namn',
      input: '',
      reason: 'invalid name — only API keys (OB_STRIPE_KEY_*/OB_PS_KEY_*/STRIPE_API_KEY) may be written',
    },
    {
      name: 'känsligt namn',
      input: 'OB_DB_URL',
      reason: 'invalid name — sensitive env name "OB_DB_URL" is not allowed',
    },
    {
      name: 'panel-lösenord',
      input: 'OB_PANEL_PASSWORD',
      reason: 'invalid name — sensitive env name "OB_PANEL_PASSWORD" is not allowed',
    },
    {
      name: 'tomt butikssuffix',
      input: 'OB_STRIPE_KEY_',
      reason: 'invalid name — invalid env name "OB_STRIPE_KEY_" (expected OB_STRIPE_KEY_<STOREKEY>)',
    },
    {
      name: 'gemener i suffixet',
      input: 'OB_PS_KEY_shop',
      reason: 'invalid name — invalid env name "OB_PS_KEY_shop" (expected OB_PS_KEY_<STOREKEY>)',
    },
  ]

  it.each(invalidNames)('nekar $name med samma reason i båda reporna', async ({ input, reason }) => {
    const memory = new MemoryRepo()
    const fake = fakePool()
    const postgres = new PostgresRepo(fake.pool)

    const memoryResult = await memory.writeEnvKey(input, 'sk_live_valid_123456')
    const postgresResult = await postgres.writeEnvKey(input, 'sk_live_valid_123456')

    expect(postgresResult).toEqual({ ok: false, reason })
    expect(memoryResult).toEqual(postgresResult)
    expect(fake.calls).toHaveLength(0)
  })

  const invalidValues: Array<{ name: string; input: string; reason: string }> = [
    {
      name: 'tomt värde',
      input: '',
      reason: 'invalid value (at least 8 characters)',
    },
    {
      name: 'för kort värde',
      input: '1234567',
      reason: 'invalid value (at least 8 characters)',
    },
    {
      name: 'blanksteg',
      input: 'sk_live_abc 123456',
      reason: 'invalid value (whitespace is not allowed)',
    },
    {
      name: 'tabb',
      input: 'sk_live_abc\t123456',
      reason: 'invalid value (whitespace is not allowed)',
    },
    {
      name: 'nyrad',
      input: 'sk_live_abc\n123456',
      reason: 'invalid value (whitespace is not allowed)',
    },
    {
      name: 'semikolon',
      input: 'sk_live_abc;123456',
      reason: 'invalid value (shell metacharacters are not allowed)',
    },
    {
      name: 'dollartecken',
      input: 'sk_live_abc$123456',
      reason: 'invalid value (shell metacharacters are not allowed)',
    },
    {
      name: 'backtick',
      input: 'sk_live_abc`123456',
      reason: 'invalid value (shell metacharacters are not allowed)',
    },
    {
      name: 'backslash',
      input: 'sk_live_abc\\123456',
      reason: 'invalid value (shell metacharacters are not allowed)',
    },
  ]

  it.each(invalidValues)('nekar $name med samma reason i båda reporna', async ({ input, reason }) => {
    const memory = new MemoryRepo()
    const fake = fakePool()
    const postgres = new PostgresRepo(fake.pool)

    const memoryResult = await memory.writeEnvKey('OB_STRIPE_KEY_SHOP_SE', input)
    const postgresResult = await postgres.writeEnvKey('OB_STRIPE_KEY_SHOP_SE', input)

    expect(postgresResult).toEqual({ ok: false, reason })
    expect(memoryResult).toEqual(postgresResult)
    expect(fake.calls).toHaveLength(0)
  })

  it('accepterar giltigt namn och värde i MemoryRepo', async () => {
    const memory = new MemoryRepo()
    expect(await memory.writeEnvKey(' OB_STRIPE_KEY_SHOP_SE ', 'sk_live_valid_123456')).toEqual({ ok: true })
  })
})

describe('S8: deleteStore + getStoreDeleteStats har samma kontrakt i MemoryRepo och PostgresRepo', () => {
  const counts = { transfers: 2, transfersSynced: 1, psOrders: 3, stripePayouts: 1 }
  const stats: StoreDeleteStats = { storeName: 'Shop', ...counts }

  function makeDeleteRepos() {
    const memory = new MemoryRepo()
    memory.seedStoreSettings(baseStore({ id: STORE_ID, key: 'shop_se', name: 'Shop' }))
    memory.seed({ id: 't1', storeKey: 'shop_se', psOrderId: 9001, state: 'synced' })
    memory.seed({ id: 't2', storeKey: 'shop_se', psOrderId: 9002, state: 'validated' })
    memory.seedPsOrder('shop_se', 9003)
    memory.seedPayout(basePayout({ id: 'p1', store_key: 'shop_se' }))
    const fake = fakePool({ deleteStats: stats })
    return { memory, postgres: new PostgresRepo(fake.pool), calls: fake.calls }
  }

  it('happy path: samma räkneverk, radering av butikens data och bevarad event_log-rad', async () => {
    const { memory, postgres, calls } = makeDeleteRepos()

    expect(await memory.getStoreDeleteStats(STORE_ID)).toEqual(stats)
    expect(await postgres.getStoreDeleteStats(STORE_ID)).toEqual(stats)

    const memoryResult = await memory.deleteStore(STORE_ID)
    const postgresResult = await postgres.deleteStore(STORE_ID)

    expect(postgresResult).toEqual({ ok: true, storeName: 'Shop', counts })
    expect(memoryResult).toEqual(postgresResult)
    expect(await memory.getStoreDeleteStats(STORE_ID)).toBeNull()
    expect((await memory.listStoreSettings()).find((s) => s.id === STORE_ID)).toBeUndefined()
    expect(memory.transfers.size).toBe(0)
    expect(memory.psOrders.size).toBe(0)
    expect(memory.payouts.size).toBe(0)

    expect(memory.eventLog).toHaveLength(1)
    expect(memory.eventLog[0]).toMatchObject({
      storeId: STORE_ID, transferId: null, actor: 'panel', action: 'store_deleted',
      details: { storeName: 'Shop', ...counts },
    })

    const insertIdx = calls.findIndex((c) => c.sql.startsWith('INSERT INTO orderbridge.event_log'))
    const deleteIdx = calls.findIndex((c) => c.sql.startsWith('DELETE FROM orderbridge.stores'))
    expect(insertIdx).toBeGreaterThan(-1)
    expect(deleteIdx).toBeGreaterThan(insertIdx)
    const eventInsert = calls[insertIdx]!
    expect(eventInsert.sql).toContain("'panel'")
    expect(eventInsert.sql).toContain("'store_deleted'")
    expect(eventInsert.params?.[0]).toBe(STORE_ID)
    expect(JSON.parse(String(eventInsert.params?.[1]))).toEqual({ storeName: 'Shop', ...counts })
  })

  it('ogiltigt UUID nekas likadant och når aldrig SQL', async () => {
    const { memory, postgres, calls } = makeDeleteRepos()
    const badId = 'inte-ett-uuid'
    const expected = { ok: false, reason: 'ogiltigt butiks-id "inte-ett-uuid" (förväntade UUID)' }

    const memoryResult = await memory.deleteStore(badId)
    const postgresResult = await postgres.deleteStore(badId)

    expect(postgresResult).toEqual(expected)
    expect(memoryResult).toEqual(postgresResult)
    expect(await memory.getStoreDeleteStats(badId)).toBeNull()
    expect(await postgres.getStoreDeleteStats(badId)).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('saknad butik nekas likadant och skriver ingen store_deleted-rad', async () => {
    const missingId = '22222222-2222-4222-8222-222222222222'
    const memory = new MemoryRepo()
    const fake = fakePool({ deleteStats: null })
    const postgres = new PostgresRepo(fake.pool)
    const expected = { ok: false, reason: 'butiken finns inte', notFound: true }

    const memoryResult = await memory.deleteStore(missingId)
    const postgresResult = await postgres.deleteStore(missingId)

    expect(postgresResult).toEqual(expected)
    expect(memoryResult).toEqual(postgresResult)
    expect(memory.eventLog).toHaveLength(0)
    expect(fake.calls.some((c) => c.sql.startsWith('INSERT INTO orderbridge.event_log'))).toBe(false)
    expect(fake.calls.some((c) => c.sql.startsWith('DELETE FROM orderbridge.stores'))).toBe(false)
  })
})

describe('S8: getAccountMappings/updateAccountMappings har samma kontrakt i MemoryRepo och PostgresRepo', () => {
  function fakeAccountMappingPool() {
    let rows = new Map<string, string>()
    const calls: Array<{ sql: string; params?: unknown[] }> = []
    const query = async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params })
      if (sql.startsWith('SELECT key, account_number FROM orderbridge.account_mappings')) {
        return {
          rows: [...rows.entries()].map(([key, account_number]) => ({ key, account_number })),
          rowCount: rows.size,
        }
      }
      if (sql.includes('WITH deleted AS')) {
        for (const key of (params?.[0] as string[] | undefined) ?? []) rows.delete(key)
        const keys = (params?.[1] as string[] | undefined) ?? []
        const values = (params?.[2] as string[] | undefined) ?? []
        keys.forEach((key, index) => rows.set(key, String(values[index])))
        return { rows: [], rowCount: keys.length }
      }
      throw new Error(`oväntad SQL i kontomappningsparitet: ${sql}`)
    }
    return {
      pool: { query } as unknown as Pool,
      calls,
      overrides: () => new Map(rows),
    }
  }

  it('saknad override ger exakt samma standardmappning i båda reporna', async () => {
    const memory = new MemoryRepo()
    const postgres = new PostgresRepo(fakeAccountMappingPool().pool)
    expect(await memory.getAccountMappings()).toEqual(DEFAULT_ACCOUNT_MAPPING)
    expect(await postgres.getAccountMappings()).toEqual(DEFAULT_ACCOUNT_MAPPING)
  })

  it('partiell patch, återställning och lagring av endast avvikelser är identiskt', async () => {
    const memory = new MemoryRepo()
    const fake = fakeAccountMappingPool()
    const postgres = new PostgresRepo(fake.pool)

    const firstPatch: AccountMappingPatch = { revenue_se_25: '3001', bank: '0123', vat_25: '2600' }
    const memoryFirst = await memory.updateAccountMappings(firstPatch, 'test')
    const postgresFirst = await postgres.updateAccountMappings(firstPatch, 'test')
    expect(postgresFirst).toEqual(memoryFirst)
    expect(postgresFirst.ok).toBe(true)
    expect(postgresFirst.mappings).toMatchObject({ revenue_se_25: '3001', bank: '0123', vat_25: '2600' })
    expect(fake.overrides()).toEqual(new Map([
      ['revenue_se_25', '3001'], ['bank', '0123'], ['vat_25', '2600'],
    ]))

    const resetPatch: AccountMappingPatch = { revenue_se_25: null, bank: '1930', vat_25: '' }
    const memoryReset = await memory.updateAccountMappings(resetPatch, 'test')
    const postgresReset = await postgres.updateAccountMappings(resetPatch, 'test')
    expect(postgresReset).toEqual(memoryReset)
    expect(postgresReset).toEqual({ ok: true, mappings: DEFAULT_ACCOUNT_MAPPING })
    expect(fake.overrides().size).toBe(0)
  })

  it.each([
    {
      name: 'okänd nyckel',
      patch: { future_key: '3001' } as unknown as AccountMappingPatch,
      reason: 'unknown account mapping key "future_key"',
    },
    {
      name: 'ogiltigt konto',
      patch: { revenue_se_25: '3001', bank: '19A0' },
      reason: 'bank: account must be exactly 4 digits (got "19A0")',
    },
    {
      name: 'tom patch',
      patch: {} as AccountMappingPatch,
      reason: 'no account mappings in patch',
    },
  ])('nekar $name med samma reason och ingen skrivning i båda reporna', async ({ patch, reason }) => {
    const memory = new MemoryRepo()
    const fake = fakeAccountMappingPool()
    const postgres = new PostgresRepo(fake.pool)

    const memoryResult = await memory.updateAccountMappings(patch, 'test')
    const postgresResult = await postgres.updateAccountMappings(patch, 'test')
    expect(postgresResult).toEqual({ ok: false, reason })
    expect(memoryResult).toEqual(postgresResult)
    expect(fake.calls).toHaveLength(0)
    expect(await memory.getAccountMappings()).toEqual(DEFAULT_ACCOUNT_MAPPING)
  })
})
