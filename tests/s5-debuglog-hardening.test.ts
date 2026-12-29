/**
 * Verifierar att debugLog-tee aldrig kastar på konsollargument och att
 * debug.jsonl får rättighet 0600 (kund-/orderdata). Testerna använder alltid en
 * tillfällig katalog via OB_DEBUG_DIR — aldrig produktionsloggar.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const originalLog = console.log
const originalWarn = console.warn
const originalError = console.error
const originalDebugDir = process.env.OB_DEBUG_DIR
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ob-debuglog-'))
  tempDirs.push(dir)
  return dir
}

async function installTee(dir: string, log = vi.fn()) {
  process.env.OB_DEBUG_DIR = dir
  vi.resetModules()
  const { installConsoleTee } = await import('../src/lib/debugLog.js')
  console.log = log
  console.warn = vi.fn()
  console.error = vi.fn()
  installConsoleTee('test')
  return { log, file: join(dir, 'debug.jsonl') }
}

function lastEntry(file: string): { msg: string } {
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  return JSON.parse(lines[lines.length - 1] ?? '{}') as { msg: string }
}

afterEach(() => {
  console.log = originalLog
  console.warn = originalWarn
  console.error = originalError
  if (originalDebugDir === undefined) delete process.env.OB_DEBUG_DIR
  else process.env.OB_DEBUG_DIR = originalDebugDir
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.resetModules()
})

describe('S5: säker serialisering i debugLog-tee', () => {
  it('loggar circular referens utan att kasta och använder platshållare', async () => {
    const { log, file } = await installTee(makeTempDir())
    const circular: Record<string, unknown> = { orderId: 123 }
    circular.self = circular

    expect(() => console.log(circular)).not.toThrow()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0]?.[0]).toBe(circular)
    const entry = lastEntry(file)
    expect(entry.msg).toContain('"orderId":123')
    expect(entry.msg).toContain('[Unserializable: Circular]')
  })

  it('loggar BigInt utan att kasta och använder platshållare', async () => {
    const { log, file } = await installTee(makeTempDir())

    expect(() => console.log({ total: 9007199254740993n })).not.toThrow()
    expect(log).toHaveBeenCalledTimes(1)
    expect(lastEntry(file).msg).toContain('[Unserializable: BigInt]')
  })

  it('låter originalanropet leva när stringify kastar och skriver feltypens platshållare', async () => {
    const log = vi.fn()
    const { file } = await installTee(makeTempDir(), log)
    let originalCalled = false
    log.mockImplementation(() => { originalCalled = true })
    const exploding = {
      toJSON() {
        expect(originalCalled).toBe(true)
        throw new TypeError('kan inte serialisera')
      },
    }

    expect(() => console.log('konsollutdata', exploding)).not.toThrow()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0]?.[0]).toBe('konsollutdata')
    expect(lastEntry(file).msg).toBe('konsollutdata [Unserializable: TypeError]')
  })
})

describe('S5: debug.jsonl har filrättighet 0600', () => {
  it('skapar filen med 0600', async () => {
    const { file } = await installTee(makeTempDir())
    console.log('kunddata för order 123')
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('chmoddar befintlig debug.jsonl och roterad .1 till 0600 vid install', async () => {
    const dir = makeTempDir()
    const file = join(dir, 'debug.jsonl')
    const oldFile = `${file}.1`
    writeFileSync(file, 'befintlig rad\n')
    writeFileSync(oldFile, 'roterad rad\n')
    chmodSync(file, 0o644)
    chmodSync(oldFile, 0o644)

    const { log } = await installTee(dir)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(oldFile).mode & 0o777).toBe(0o600)

    console.log('ny rad')
    expect(log).toHaveBeenCalledWith('ny rad')
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })
})
