import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawn, type ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function syncLoopScriptFromCompose(): Promise<string> {
  const compose = await readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8')
  const marker = '    command:\n      - |\n'
  const start = compose.indexOf(marker)
  expect(start).toBeGreaterThanOrEqual(0)
  const scriptLines: string[] = []
  for (const line of compose.slice(start + marker.length).split('\n')) {
    if (!line.startsWith('        ')) break
    scriptLines.push(line.slice(8))
  }
  expect(scriptLines.join('\n')).toContain('wait "$$child"')
  // Compose gör $$ -> $ innan /bin/sh får kommandot.
  return scriptLines.join('\n').replace(/\$\$/g, '$')
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('compose-trapen avslutade inte inom tidsgränsen'))
    }, timeoutMs)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })
}

async function waitForText(file: string, text: string, timeoutMs = 3_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const content = await readFile(file, 'utf8').catch(() => '')
    if (content.includes(text)) return content
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`hittade inte ${text} i ${file}`)
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function runComposeTrap(mode: 'handled' | 'ignore'): Promise<{
  code: number | null
  elapsedMs: number
  marker: string
  childPid: number
}> {
  const dir = await mkdtemp(join(tmpdir(), 'ob-compose-trap-'))
  tempDirs.push(dir)
  const binDir = join(dir, 'bin')
  await mkdir(binDir)
  const fakeNode = join(binDir, 'node')
  await writeFile(fakeNode, `#!/bin/sh
if [ "$MODE" = ignore ]; then
  trap '' TERM INT
else
  trap 'sleep 0.4; echo handled >> "$MARKER"; exit 0' TERM INT
fi
echo "started $$" >> "$MARKER"
while :; do sleep 0.05; done
`)
  await chmod(fakeNode, 0o755)
  const marker = join(dir, 'marker.log')
  const child = spawn('/bin/sh', ['-c', await syncLoopScriptFromCompose()], {
    env: {
      PATH: `${binDir}:/usr/bin:/bin`,
      MODE: mode,
      MARKER: marker,
      OB_SYNC_STOP_GRACE_SECONDS: '1',
    },
    stdio: 'ignore',
  })
  try {
    const initial = await waitForText(marker, 'started')
    const childPid = Number(/started (\d+)/.exec(initial)?.[1])
    expect(Number.isInteger(childPid)).toBe(true)
    const started = Date.now()
    child.kill('SIGTERM')
    const { code } = await waitForExit(child, 4_000)
    const elapsedMs = Date.now() - started
    const content = await readFile(marker, 'utf8')
    return { code, elapsedMs, marker: content, childPid }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}

describe('compose ob-sync trap: bunden väntan på barnet', () => {
  it('väntar på barnets SIGTERM-cleanup innan shellen avslutar', async () => {
    const result = await runComposeTrap('handled')
    expect(result.code).toBe(0)
    expect(result.elapsedMs).toBeGreaterThanOrEqual(250)
    expect(result.marker).toContain('handled')
    expect(isProcessAlive(result.childPid)).toBe(false)
  })

  it('tvingar SIGKILL efter grace när barnet ignorerar SIGTERM och hänger inte', async () => {
    const result = await runComposeTrap('ignore')
    expect(result.code).toBe(0)
    expect(result.elapsedMs).toBeGreaterThanOrEqual(800)
    expect(result.elapsedMs).toBeLessThan(3_500)
    expect(isProcessAlive(result.childPid)).toBe(false)
  })
})
