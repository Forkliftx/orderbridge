/**
 * passwords.ts — panel-lösenord: scrypt-hash i orderbridge.settings, aldrig klartext.
 * Migration: finns inget hash lagrat gäller env-lösenordet (OB_PANEL_PASSWORD);
 * första lyckade inloggningen hashar och sparar det i DB → env behövs inte längre.
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const KEY = 'panel_password_hash'
export const MIN_PASSWORD_LENGTH = 8

export interface StoredHash { algo: 'scrypt'; hash: string; salt: string }

export function hashPassword(password: string): StoredHash {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, 64).toString('hex')
  return { algo: 'scrypt', hash, salt }
}

export function verifyPassword(password: string, stored: StoredHash): boolean {
  if (stored?.algo !== 'scrypt' || !stored.hash || !stored.salt) return false
  const candidate = scryptSync(password, stored.salt, 64)
  const expected = Buffer.from(stored.hash, 'hex')
  return candidate.length === expected.length && timingSafeEqual(candidate, expected)
}

/** settings-nyckel + serialisering (settings.value är jsonb). */
export const passwordSettingsKey = KEY
export const serializeHash = (h: StoredHash): string => JSON.stringify(h)
export const parseHash = (raw: unknown): StoredHash | null => {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o.algo !== 'scrypt' || typeof o.hash !== 'string' || typeof o.salt !== 'string') return null
  return { algo: 'scrypt', hash: o.hash, salt: o.salt }
}
