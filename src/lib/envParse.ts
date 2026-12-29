/**
 * envParse.ts — delad .env-parser (panel, Stripe-sync och env-overlay).
 *
 * Parsern är medvetet INTE en shell: ingen expansion, ingen kommandokörning.
 * Stödjer `KEY=value` och `export KEY=value`, kommentarer, enkla/dubbla
 * citattecken och escape-sekvenser i dubbla citattecken.
 */

const ENV_LINE_RE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/

export function unquoteEnvValue(raw: string): string {
  const value = raw.trim()
  if (value.length < 2) return value
  const quote = value[0]
  if ((quote !== '"' && quote !== "'") || value[value.length - 1] !== quote) return value
  const inner = value.slice(1, -1)
  if (quote === "'") return inner
  return inner.replace(/\\([\\"nrt])/g, (_m, ch: string) => {
    if (ch === 'n') return '\n'
    if (ch === 'r') return '\r'
    if (ch === 't') return '\t'
    return ch
  })
}

/** Parsa .env-text till Map. Senare förekomst av samma nyckel vinner. */
export function parseEnv(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = ENV_LINE_RE.exec(line)
    if (!match) continue
    const key = match[1]
    const value = match[2]
    if (key === undefined || value === undefined) continue
    out.set(key, unquoteEnvValue(value))
  }
  return out
}

/** Samma parser som parseEnv, men som null-prototype-objekt (äldre API-kontrakt). */
export function parseEnvText(text: string): Record<string, string> {
  const out = Object.create(null) as Record<string, string>
  for (const [key, value] of parseEnv(text)) out[key] = value
  return out
}
