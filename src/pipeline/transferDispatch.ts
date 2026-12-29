/**
 * transferDispatch.ts — workerns beslut för en transfer som redan finns i DB,
 * inklusive manuell-flaggan.
 *
 * En transfer med manual=true (och state='manual') ska ALDRIG bearbetas:
 * ingen validering, ingen avvikelseomräkning, ingen export, ingen mark-paid.
 * Panelen sätter/rensar manual + state atomärt via transitionTransfer.
 *
 * Beslutet är en ren funktion så att regeln kan testas utan att starta
 * worker-CLI:t (worker.ts kör main() vid import).
 */
export interface TransferSnapshot {
  state: string
  manual: boolean
}

export type TransferAction = 'process' | 'continue' | 'skip'

/**
 * 'process'  = ny order (ingen transfer-rad) → processOrder
 * 'continue' = väntar i classified/validated → continueTransfer
 * 'skip'     = manual=true/state='manual' eller annat state (blocked/synced/…)
 */
export function decideTransferAction(row: TransferSnapshot | null): TransferAction {
  if (row === null) return 'process'
  if (row.manual === true || row.state === 'manual') return 'skip'
  if (row.state === 'classified' || row.state === 'validated') return 'continue'
  return 'skip'
}
