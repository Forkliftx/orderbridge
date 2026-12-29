/**
 * init.ts — bootstrap av panelhemligheter för nya installationer (IP13).
 *
 * Varför en egen modul: worker.ts är CLI-skalet, men reglerna för init ska
 * kunna testas utan process/argv. Ordningen är medveten:
 *   1. befintliga icke-tomma värden vinner (de skrivs aldrig över),
 *   2. saknade/tomma värden får kryptografiskt slumpade värden,
 *   3. slutkandidaten körs genom samma STRICT-regler som init/compose kan
 *      aktivera i loadConfig — innan filen skrivs, så en mall i en befintlig
 *      .env vägrar rent utan att lämna en halv uppdatering.
 */
import { randomBytes as nodeRandomBytes } from 'node:crypto'
import { completeEnvFile, getEnvFilePath, parseEnvFile } from '../panel/envFile.js'
import { assertStrictStartupSecrets } from './config.js'

export interface InitOptions {
  envFile?: string
  randomBytes?: (size: number) => Buffer
}

export interface InitResult {
  envFile: string
  written: string[]
  preserved: string[]
  /** Sätts ENDAST när ett nytt panel-lösenord genererades (visas en gång). */
  panelPassword?: string
  sessionSecretGenerated: boolean
  panelPasswordGenerated: boolean
}

const hasNonEmpty = (value: string | undefined): value is string =>
  typeof value === 'string' && value.length > 0

export function initEnvFile(options: InitOptions = {}): InitResult {
  const envFile = options.envFile ?? getEnvFilePath()
  const randomBytes = options.randomBytes ?? nodeRandomBytes
  const existing = parseEnvFile(envFile)

  // 32 byte = 256-bit sessionshemlighet; 24 byte = 192-bit panel-lösenord.
  const generatedSessionSecret = randomBytes(32).toString('hex')
  const generatedPanelPassword = randomBytes(24).toString('hex')

  const existingSession = existing.get('OB_SESSION_SECRET')
  const existingPanel = existing.get('OB_PANEL_PASSWORD')
  const finalSession = hasNonEmpty(existingSession) ? existingSession : generatedSessionSecret
  const finalPanel = hasNonEmpty(existingPanel) ? existingPanel : generatedPanelPassword

  // STRICT är avsiktligt endast på init/compose-vägen. Vanliga worker-anrop
  // använder loadConfig() utan strict och påverkas inte.
  assertStrictStartupSecrets(finalPanel, finalSession)

  const completion = completeEnvFile({
    OB_SESSION_SECRET: generatedSessionSecret,
    OB_PANEL_PASSWORD: generatedPanelPassword,
  }, envFile)
  const panelPasswordGenerated = completion.written.includes('OB_PANEL_PASSWORD')
  const sessionSecretGenerated = completion.written.includes('OB_SESSION_SECRET')

  return {
    envFile: completion.envFile,
    written: completion.written,
    preserved: completion.preserved,
    ...(panelPasswordGenerated ? { panelPassword: generatedPanelPassword } : {}),
    sessionSecretGenerated,
    panelPasswordGenerated,
  }
}
