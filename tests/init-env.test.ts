import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initEnvFile } from '../src/pipeline/init.js'
import { parseEnvFile } from '../src/panel/envFile.js'

const debugMocks = vi.hoisted(() => ({
  installConsoleTee: vi.fn(),
}))

vi.mock('../src/lib/debugLog.js', () => ({
  installConsoleTee: debugMocks.installConsoleTee,
}))

const { main } = await import('../src/pipeline/worker.js')

let tmpDir = ''
let envFile = ''
let originalEnvFile: string | undefined
let originalArgv: string[]

beforeEach(async () => {
  originalEnvFile = process.env.OB_ENV_FILE
  originalArgv = [...process.argv]
  tmpDir = await mkdtemp(join(tmpdir(), 'ob-init-'))
  envFile = join(tmpDir, '.env')
  process.env.OB_ENV_FILE = envFile
  debugMocks.installConsoleTee.mockClear()
})

afterEach(async () => {
  if (originalEnvFile === undefined) delete process.env.OB_ENV_FILE
  else process.env.OB_ENV_FILE = originalEnvFile
  process.argv = originalArgv
  await rm(tmpDir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('IP13: init genererar och kompletterar .env', () => {
  it('genererar session secret + panel-lösenord, skriver atomärt med 0600 och returnerar lösenordet en gång', async () => {
    const result = initEnvFile()

    expect(result.written).toEqual(['OB_SESSION_SECRET', 'OB_PANEL_PASSWORD'])
    expect(result.preserved).toEqual([])
    expect(result.sessionSecretGenerated).toBe(true)
    expect(result.panelPasswordGenerated).toBe(true)
    expect(result.panelPassword).toMatch(/^[0-9a-f]{48}$/)

    const values = parseEnvFile(envFile)
    expect(values.get('OB_SESSION_SECRET')).toMatch(/^[0-9a-f]{64}$/)
    expect(values.get('OB_PANEL_PASSWORD')).toBe(result.panelPassword)
    expect((await stat(envFile)).mode & 0o777).toBe(0o600)
  })

  it('skriver inte över existerande icke-tomma värden och bevarar kommentarer/övriga rader', async () => {
    await writeFile(envFile, [
      '# befintlig konfiguration',
      'OB_DB_URL=postgresql://orderbridge_app:pw@db/ob',
      'OB_PANEL_PASSWORD=existing-panel-password',
      '',
    ].join('\n'), { mode: 0o600 })

    const result = initEnvFile()

    expect(result.panelPassword).toBeUndefined()
    expect(result.panelPasswordGenerated).toBe(false)
    expect(result.preserved).toContain('OB_PANEL_PASSWORD')
    expect(result.written).toEqual(['OB_SESSION_SECRET'])

    const content = await readFile(envFile, 'utf8')
    expect(content).toContain('# befintlig konfiguration')
    expect(content).toContain('OB_DB_URL=postgresql://orderbridge_app:pw@db/ob')
    expect(content).toContain('OB_PANEL_PASSWORD=existing-panel-password')
    expect(content.match(/^OB_PANEL_PASSWORD=/gm)).toHaveLength(1)
  })

  it('fyller tomma rader men skriver inte över andra värden', async () => {
    await writeFile(envFile, 'OB_PANEL_PASSWORD=\nOB_SESSION_SECRET=\n', { mode: 0o600 })

    const result = initEnvFile()

    expect(result.written).toEqual(['OB_SESSION_SECRET', 'OB_PANEL_PASSWORD'])
    expect(result.panelPassword).toMatch(/^[0-9a-f]{48}$/)
    const values = parseEnvFile(envFile)
    expect(values.get('OB_PANEL_PASSWORD')).toBe(result.panelPassword)
    expect(values.get('OB_SESSION_SECRET')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('strict-läget vägrar mallvärden och lämnar filen helt orörd', async () => {
    const original = 'OB_PANEL_PASSWORD=byttmig\nOB_SESSION_SECRET=slumpad-lång-sträng\n'
    await writeFile(envFile, original, { mode: 0o600 })

    expect(() => initEnvFile()).toThrow('mallvärdet')
    expect(await readFile(envFile, 'utf8')).toBe(original)
  })

  it('ob init visar nytt panel-lösenord exakt en gång i stdout och aldrig via debug-tee; omkörning visar det inte igen', async () => {
    const firstLogs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      firstLogs.push(args.map(String).join(' '))
    })
    process.argv = ['node', 'ob', 'init']

    await main()

    const firstOutput = firstLogs.join('\n')
    const match = /OB_PANEL_PASSWORD \(visas endast nu\): ([0-9a-f]{48})/.exec(firstOutput)
    expect(match?.[1]).toBeTruthy()
    expect(firstOutput.split(match?.[1] ?? '').length - 1).toBe(1)
    expect(debugMocks.installConsoleTee).not.toHaveBeenCalled()

    const password = match?.[1] ?? ''
    const afterFirst = await readFile(envFile, 'utf8')
    const secondLogs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      secondLogs.push(args.map(String).join(' '))
    })

    await main()

    expect(await readFile(envFile, 'utf8')).toBe(afterFirst)
    expect(secondLogs.join('\n')).not.toContain(password)
    expect(secondLogs.join('\n')).toContain('behöll befintliga: OB_SESSION_SECRET, OB_PANEL_PASSWORD')
  })
})
