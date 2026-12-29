/**
 * Central spärr för externa mutationer: dry-run och butikens test_mode ska
 * alltid blockera skrivningar mot Accounted (och andra externa system).
 */
export interface ExternalMutationGate {
  dryRun?: boolean
  testMode?: boolean
}

export function isExternalMutationBlocked(
  gate: boolean | ExternalMutationGate = false,
): boolean {
  if (typeof gate === 'boolean') return gate
  return gate.dryRun === true || gate.testMode === true
}

export function externalMutationsAllowed(
  gate: boolean | ExternalMutationGate = false,
): boolean {
  return !isExternalMutationBlocked(gate)
}

/**
 * Gemensam avbrottstyp för en sync vars globala advisory-lås har tappats
 * eller som fått SIGTERM. Externa mutationer får aldrig svälja den i en
 * per-order-catch och fortsätta mot PS/Accounted.
 */
export class SyncAbortedError extends Error {
  constructor(message = 'sync avbröts') {
    super(message)
    this.name = new.target.name
  }
}

export function isSyncAbortedError(error: unknown): error is SyncAbortedError {
  return error instanceof SyncAbortedError
}
