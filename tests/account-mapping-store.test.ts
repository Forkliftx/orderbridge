import { describe, expect, it } from 'vitest'
import {
  AccountMappingError,
  DEFAULT_ACCOUNT_MAPPING,
  type AccountMappingPatch,
} from '../src/domain/accountMapping.js'
import { loadAccountMapping, saveAccountMappingPatch } from '../src/accounting/accountMappingStore.js'

interface Row { key: string; account_number: unknown }

function fakeDb(initial: Row[] = []) {
  let rows = [...initial]
  const calls: Array<{ sql: string; params?: unknown[] }> = []
  const db = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params })
      if (sql.startsWith('SELECT key, account_number FROM orderbridge.account_mappings')) {
        return { rows: [...rows], rowCount: rows.length }
      }
      if (sql.includes('WITH deleted AS')) {
        const deleteKeys = (params?.[0] as string[] | undefined) ?? []
        rows = rows.filter((row) => !deleteKeys.includes(row.key))
        const keys = (params?.[1] as string[] | undefined) ?? []
        const values = (params?.[2] as string[] | undefined) ?? []
        keys.forEach((key, index) => {
          rows = rows.filter((row) => row.key !== key)
          rows.push({ key, account_number: values[index] })
        })
        return { rows: [], rowCount: keys.length + deleteKeys.length }
      }
      throw new Error(`oväntad SQL: ${sql}`)
    },
  }
  return { db, calls, setRows: (next: Row[]) => { rows = [...next] } }
}

describe('accountMappingStore: färsk läsning', () => {
  it('läser kända overrides med ett SELECT och blandar med standardvärden', async () => {
    const fake = fakeDb([
      { key: 'revenue_se_25', account_number: '3001' },
      { key: 'bank', account_number: '0123' },
    ])
    const mapping = await loadAccountMapping(fake.db)

    expect(mapping.revenue_se_25).toBe('3001')
    expect(mapping.bank).toBe('0123')
    expect(mapping.vat_25).toBe(DEFAULT_ACCOUNT_MAPPING.vat_25)
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]!.sql).toContain('FROM orderbridge.account_mappings')
    expect(fake.calls[0]!.sql).toContain('key = ANY($1::text[])')
  })

  it('två anrop med olika DB-svar ger olika mappning — ingen modulcache', async () => {
    const fake = fakeDb([{ key: 'bank', account_number: '1940' }])
    const first = await loadAccountMapping(fake.db)
    fake.setRows([{ key: 'bank', account_number: '1950' }])
    const second = await loadAccountMapping(fake.db)

    expect(first.bank).toBe('1940')
    expect(second.bank).toBe('1950')
    expect(fake.calls).toHaveLength(2)
  })

  it('ogiltig icke-tom rad i DB kastar AccountMappingError fail-closed', async () => {
    const fake = fakeDb([{ key: 'stripe_fees', account_number: '60A5' }])
    await expect(loadAccountMapping(fake.db)).rejects.toBeInstanceOf(AccountMappingError)
  })
})

describe('accountMappingStore: atomär patch', () => {
  it('tar bort default/nollvärden och upsertar endast avvikelser i en mutation', async () => {
    const fake = fakeDb([
      { key: 'bank', account_number: '1940' },
      { key: 'vat_25', account_number: '2600' },
    ])
    const patch: AccountMappingPatch = {
      revenue_se_25: '3001',
      bank: '1930', // lika med default => DELETE
      vat_25: null, // återställ => DELETE
      stripe_fees: '', // tomt => DELETE
    }
    const mapping = await saveAccountMappingPatch(fake.db, patch)

    expect(mapping.revenue_se_25).toBe('3001')
    expect(mapping.bank).toBe('1930')
    expect(mapping.vat_25).toBe('2611')
    expect(mapping.stripe_fees).toBe('6065')

    const mutation = fake.calls.find((c) => c.sql.includes('WITH deleted AS'))
    expect(mutation).toBeTruthy()
    expect(mutation!.sql).toContain('DELETE FROM orderbridge.account_mappings')
    expect(mutation!.sql).toContain('INSERT INTO orderbridge.account_mappings')
    expect(mutation!.sql).toContain('ON CONFLICT (key) DO UPDATE')
    expect(mutation!.params).toEqual([
      ['vat_25', 'bank', 'stripe_fees'],
      ['revenue_se_25'],
      ['3001'],
    ])
    expect(fake.calls.filter((c) => c.sql.includes('WITH deleted AS'))).toHaveLength(1)
  })

  it('validerar hela patchen innan någon SQL skrivs', async () => {
    const fake = fakeDb([{ key: 'bank', account_number: '1940' }])
    await expect(saveAccountMappingPatch(fake.db, {
      revenue_se_25: '3001',
      bank: '19A0',
    })).rejects.toThrow(/bank: account must be exactly 4 digits/)
    expect(fake.calls).toHaveLength(0)
  })

  it('tom patch avvisas utan skrivning', async () => {
    const fake = fakeDb()
    await expect(saveAccountMappingPatch(fake.db, {})).rejects.toThrow(/no account mappings in patch/)
    expect(fake.calls).toHaveLength(0)
  })
})
