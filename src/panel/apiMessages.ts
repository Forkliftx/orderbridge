/**
 * apiMessages.ts — stabila meddelandekoder för panelens användarriktade svar.
 *
 * Klienten översätter message_code + message_params via panelens sv/en-ordbok.
 * Legacy-fälten reason/error finns kvar oförändrade för befintliga klienter
 * och tester. Fritext som kommer från sync_runs, event_log eller externa API:er
 * är diagnostik/data och ska inte kodas om här. Även ovanliga/okända repo-
 * eller Accounted-fel utan träff i REPO_MESSAGE_RULES faller tillbaka till
 * legacy-reason och visas då som diagnostik (inte översatt).
 */

export type MessageParamValue = string | number | boolean
export type MessageParams = Record<string, MessageParamValue | null | undefined>

export const API_MESSAGE_CODES = {
  authWrongPassword: 'api.auth.wrong_password',
  authRateLimited: 'api.auth.rate_limited',
  passwordFieldsRequired: 'api.password.fields_required',
  passwordMismatch: 'api.password.mismatch',
  passwordTooShort: 'api.password.too_short',
  passwordCurrentWrong: 'api.password.current_wrong',
  commonBadRequest: 'api.common.bad_request',
  commonStoreNotFound: 'api.common.store_not_found',
  commonInvalidStoreId: 'api.common.invalid_store_id',
  commonNoFields: 'api.common.no_fields',
  uiInvalidLanguage: 'api.settings.ui.invalid_language',
  bridgeModeInvalid: 'api.settings.bridge_mode.invalid',
  bookingModeInvalid: 'api.settings.booking_mode.invalid',
  timezoneInvalid: 'api.settings.timezone.invalid',
  accountMappingInvalidAccount: 'api.settings.account_mapping.invalid_account',
  accountMappingUnknownKey: 'api.settings.account_mapping.unknown_key',
  accountMappingEmpty: 'api.settings.account_mapping.empty',
  accountMappingSaveFailed: 'api.settings.account_mapping.save_failed',
  accountedActivationNote: 'api.settings.accounted.activation_note',
  accountedUrlRequired: 'api.settings.accounted.url_required',
  accountedUrlInvalid: 'api.settings.accounted.url_invalid',
  accountedCidInvalid: 'api.settings.accounted.cid_invalid',
  accountedKeyInvalid: 'api.settings.accounted.key_invalid',
  accountedKeyMasked: 'api.settings.accounted.key_masked',
  accountedTestNotConfigured: 'api.settings.accounted.test_not_configured',
  accountedTestOk: 'api.settings.accounted.test_ok',
  accountedTestUnauthorized: 'api.settings.accounted.test_unauthorized',
  accountedTestTimeout: 'api.settings.accounted.test_timeout',
  accountedTestUnreachable: 'api.settings.accounted.test_unreachable',
  accountedTestHttpError: 'api.settings.accounted.test_http_error',
  storeKeyInvalid: 'api.settings.store.key_invalid',
  storeNameRequired: 'api.settings.store.name_required',
  storeUrlInvalid: 'api.settings.store.url_invalid',
  storeTestModeInvalid: 'api.settings.store.test_mode_invalid',
  storeCustomerTypeInvalid: 'api.settings.store.customer_type_invalid',
  storeDateInvalid: 'api.settings.store.date_invalid',
  storeEnvNameInvalid: 'api.settings.store.env_name_invalid',
  storeWindowOrderInvalid: 'api.settings.store.window_order_invalid',
  storeDuplicate: 'api.settings.store.duplicate',
  storeWindowStartMissing: 'api.settings.store.window_start_missing',
  storeRescanUnsupported: 'api.settings.store.rescan_unsupported',
  storeDbError: 'api.settings.store.db_error',
  envKeyInvalidName: 'api.settings.env_key.invalid_name',
  envKeySensitive: 'api.settings.env_key.sensitive',
  envKeyNotAllowed: 'api.settings.env_key.not_allowed',
  envKeyValueTooShort: 'api.settings.env_key.value_too_short',
  envKeyValueInvalid: 'api.settings.env_key.value_invalid',
  envFileWriteFailed: 'api.settings.env_file.write_failed',
  syncBusy: 'api.sync.busy',
  syncUnsupported: 'api.sync.unsupported',
  syncStartFailed: 'api.sync.start_failed',
  transferNotFound: 'api.transfer.not_found',
  transferDiscrepancyNotFound: 'api.transfer.discrepancy_not_found',
  transferNotBlocked: 'api.transfer.not_blocked',
  transferUnresolvedRed: 'api.transfer.unresolved_red',
  transferAlreadyManual: 'api.transfer.already_manual',
  transferNotManual: 'api.transfer.not_manual',
  transferManualStateUnrestorable: 'api.transfer.manual_state_unrestorable',
  transferManualStateUnknown: 'api.transfer.manual_state_unknown',
  transferNoPaymentsSelected: 'api.transfer.no_payments_selected',
  transferDuplicatePayment: 'api.transfer.duplicate_payment',
  transferPaymentScopeMismatch: 'api.transfer.payment_scope_mismatch',
  transferPaymentSumMismatch: 'api.transfer.payment_sum_mismatch',
  transferPaymentCurrencyMismatch: 'api.transfer.payment_currency_mismatch',
  transferPaymentAmountInvalid: 'api.transfer.payment_amount_invalid',
  transferPaymentExceedsTotal: 'api.transfer.payment_exceeds_total',
  transferPaymentNotFound: 'api.transfer.payment_not_found',
  transferNoVatSnapshot: 'api.transfer.no_vat_snapshot',
  transferManualCannotBook: 'api.transfer.manual_cannot_book',
  transferNotAwaitingApproval: 'api.transfer.not_awaiting_approval',
  transferOpenDiscrepancies: 'api.transfer.open_discrepancies',
  transferTestModeBlocked: 'api.transfer.test_mode_blocked',
  transferDryRunBlocked: 'api.transfer.dry_run_blocked',
  transferBookingUnsupported: 'api.transfer.booking_unsupported',
  transferAlreadyBooked: 'api.transfer.already_booked',
  transferWarningOpen: 'api.transfer.warning_open',
  transferExportFailed: 'api.transfer.export_failed',
  transferExportNoInvoiceId: 'api.transfer.export_no_invoice_id',
  transferInvoiceNotFound: 'api.transfer.invoice_not_found',
  transferStateChanged: 'api.transfer.state_changed',
  transferInvoiceExists: 'api.transfer.invoice_exists',
  transferRetransferInvalidState: 'api.transfer.retransfer_invalid_state',
  payoutNotFound: 'api.payout.not_found',
  payoutNotPending: 'api.payout.not_pending',
  payoutTestModeBlocked: 'api.payout.test_mode_blocked',
  payoutDryRunBlocked: 'api.payout.dry_run_blocked',
  payoutBookingUnsupported: 'api.payout.booking_unsupported',
  payoutBankMatchMissing: 'api.payout.bank_match_missing',
  creditInvalidInput: 'api.credit.invalid_input',
  creditRowsSumMismatch: 'api.credit.rows_sum_mismatch',
  creditCapExceeded: 'api.credit.cap_exceeded',
  creditCapExceededGeneric: 'api.credit.cap_exceeded_generic',
  creditUnknownLine: 'api.credit.unknown_line',
  creditLineCapExceeded: 'api.credit.line_cap_exceeded',
  creditVatRateMismatch: 'api.credit.vat_rate_mismatch',
} as const

export type ApiMessageCode = typeof API_MESSAGE_CODES[keyof typeof API_MESSAGE_CODES]

export interface ApiMessageFields {
  message_code: ApiMessageCode
  message_params?: Record<string, MessageParamValue>
}

function cleanParams(params?: MessageParams): Record<string, MessageParamValue> | undefined {
  if (!params) return undefined
  const entries = Object.entries(params).filter((entry): entry is [string, MessageParamValue] => entry[1] !== null && entry[1] !== undefined)
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

export function apiMessage(code: ApiMessageCode, params?: MessageParams): ApiMessageFields {
  const cleaned = cleanParams(params)
  return cleaned ? { message_code: code, message_params: cleaned } : { message_code: code }
}

export function withApiMessage<T extends object>(payload: T, code: ApiMessageCode, params?: MessageParams): T & ApiMessageFields {
  return { ...payload, ...apiMessage(code, params) }
}

interface RepoMessageRule {
  re: RegExp
  code: ApiMessageCode
  params?: (match: RegExpMatchArray) => MessageParams
}

const REPO_MESSAGE_RULES: RepoMessageRule[] = [
  { re: /^store not found$|^butiken finns inte$/, code: API_MESSAGE_CODES.commonStoreNotFound },
  { re: /^no known fields in body$|^no fields to update$|^inget att uppdatera$/, code: API_MESSAGE_CODES.commonNoFields },
  { re: /^ogiltigt butiks-id "([^"]*)"/, code: API_MESSAGE_CODES.commonInvalidStoreId, params: (m) => ({ id: m[1] ?? '' }) },
  { re: /^ogiltig butiksyckel "([^"]*)"/, code: API_MESSAGE_CODES.storeKeyInvalid, params: (m) => ({ key: m[1] ?? '' }) },
  { re: /^name required$/, code: API_MESSAGE_CODES.storeNameRequired },
  { re: /^ps_url:/, code: API_MESSAGE_CODES.storeUrlInvalid },
  { re: /^test_mode must be true or false$/, code: API_MESSAGE_CODES.storeTestModeInvalid },
  { re: /^customer_type_mode must be b2c_only or b2c_b2b$/, code: API_MESSAGE_CODES.storeCustomerTypeInvalid },
  { re: /^(\w+): invalid date "([^"]*)"/, code: API_MESSAGE_CODES.storeDateInvalid, params: (m) => ({ field: m[1] ?? '', value: m[2] ?? '' }) },
  { re: /^(\w+): (?:invalid env name|sensitive env name)/, code: API_MESSAGE_CODES.storeEnvNameInvalid, params: (m) => ({ field: m[1] ?? '' }) },
  { re: /^(\w+): window end \(([^)]+)\) is before start \(([^)]+)\)/, code: API_MESSAGE_CODES.storeWindowOrderInvalid, params: (m) => ({ field: m[1] ?? '', end: m[2] ?? '', start: m[3] ?? '' }) },
  { re: /^butiken "([^"]*)" finns redan$/, code: API_MESSAGE_CODES.storeDuplicate, params: (m) => ({ key: m[1] ?? '' }) },
  { re: /^DB-fel: (.+)$/, code: API_MESSAGE_CODES.storeDbError, params: (m) => ({ detail: (m[1] ?? '').slice(0, 240) }) },
  { re: /^OB_ACC_URL: required$/, code: API_MESSAGE_CODES.accountedUrlRequired },
  { re: /^OB_ACC_URL:/, code: API_MESSAGE_CODES.accountedUrlInvalid },
  { re: /^OB_ACC_CID:/, code: API_MESSAGE_CODES.accountedCidInvalid },
  { re: /masked placeholder cannot be saved$/, code: API_MESSAGE_CODES.accountedKeyMasked },
  { re: /^OB_ACC_KEY:/, code: API_MESSAGE_CODES.accountedKeyInvalid },
  // validateEnvKeyWrite prefixar securityValidation-reason med "invalid name —".
  // Dessa måste matchas före den generiska ^invalid name —-regeln längre ned.
  { re: /^invalid name — sensitive env name "([^"]*)"/, code: API_MESSAGE_CODES.envKeySensitive, params: (m) => ({ name: m[1] ?? '' }) },
  { re: /^invalid name — invalid env name "([^"]*)"/, code: API_MESSAGE_CODES.envKeyInvalidName, params: (m) => ({ name: m[1] ?? '' }) },
  { re: /^invalid name — only API keys/, code: API_MESSAGE_CODES.envKeyNotAllowed },
  { re: /^invalid key name "([^"]*)"/, code: API_MESSAGE_CODES.envKeyInvalidName, params: (m) => ({ name: m[1] ?? '' }) },
  { re: /^sensitive env name "([^"]*)"/, code: API_MESSAGE_CODES.envKeySensitive, params: (m) => ({ name: m[1] ?? '' }) },
  { re: /invalid value \(at least 8 characters\)$/, code: API_MESSAGE_CODES.envKeyValueTooShort },
  { re: /invalid value \(whitespace is not allowed\)$|invalid value \(shell metacharacters are not allowed\)$/, code: API_MESSAGE_CODES.envKeyValueInvalid },
  { re: /^\.env-skrivning misslyckades: (.+)$/, code: API_MESSAGE_CODES.envFileWriteFailed, params: (m) => ({ detail: (m[1] ?? '').slice(0, 240) }) },
  { re: /^invalid IANA timezone/, code: API_MESSAGE_CODES.timezoneInvalid },
  { re: /^transfer not found$/, code: API_MESSAGE_CODES.transferNotFound },
  { re: /^not blocked$/, code: API_MESSAGE_CODES.transferNotBlocked },
  { re: /^(\d+) unresolved red discrepancies/, code: API_MESSAGE_CODES.transferUnresolvedRed, params: (m) => ({ count: Number(m[1] ?? 0) }) },
  { re: /^already marked manual$/, code: API_MESSAGE_CODES.transferAlreadyManual },
  { re: /^not manual$/, code: API_MESSAGE_CODES.transferNotManual },
  { re: /^manual_from_state (\S+) cannot be restored$/, code: API_MESSAGE_CODES.transferManualStateUnrestorable, params: (m) => ({ state: m[1] ?? '' }) },
  { re: /^manual state unknown/, code: API_MESSAGE_CODES.transferManualStateUnknown },
  { re: /^no rows selected$/, code: API_MESSAGE_CODES.transferNoPaymentsSelected },
  { re: /^duplicate payment id (.+?)(?: \(\d+ rows\))?$/, code: API_MESSAGE_CODES.transferDuplicatePayment, params: (m) => ({ id: m[1] ?? '' }) },
  { re: /^(\d+)\/(\d+) selected rows belong to this transfer$/, code: API_MESSAGE_CODES.transferPaymentScopeMismatch, params: (m) => ({ selected: Number(m[1] ?? 0), requested: Number(m[2] ?? 0) }) },
  { re: /^selected rows sum to (\d+) öre ≠ order total (\d+) öre$/, code: API_MESSAGE_CODES.transferPaymentSumMismatch, params: (m) => ({ sum: Number(m[1] ?? 0), total: Number(m[2] ?? 0) }) },
  { re: /^payment (\S+) currency /, code: API_MESSAGE_CODES.transferPaymentCurrencyMismatch, params: (m) => ({ id: m[1] ?? '' }) },
  { re: /^payment (\S+) amount .* must be a positive integer$/, code: API_MESSAGE_CODES.transferPaymentAmountInvalid, params: (m) => ({ id: m[1] ?? '' }) },
  { re: /^payment (\S+) amount (\d+) öre exceeds order total (\d+) öre$/, code: API_MESSAGE_CODES.transferPaymentExceedsTotal, params: (m) => ({ id: m[1] ?? '', amount: Number(m[2] ?? 0), total: Number(m[3] ?? 0) }) },
  { re: /^selected payment ([^ ]+) is not part of/, code: API_MESSAGE_CODES.transferPaymentNotFound, params: (m) => ({ id: m[1] ?? '' }) },
  { re: /^order total missing$/, code: API_MESSAGE_CODES.transferPaymentSumMismatch },
  { re: /^no VAT snapshot/, code: API_MESSAGE_CODES.transferNoVatSnapshot },
  { re: /^manual booking — export refused$/, code: API_MESSAGE_CODES.transferManualCannotBook },
  { re: /^transfer is not awaiting approval \(state=([^,)]+)/, code: API_MESSAGE_CODES.transferNotAwaitingApproval, params: (m) => ({ state: m[1] ?? '' }) },
  { re: /^(\d+) open discrepancies\/warnings/, code: API_MESSAGE_CODES.transferOpenDiscrepancies, params: (m) => ({ count: Number(m[1] ?? 0) }) },
  { re: /^store test_mode: transfer booking blocked/, code: API_MESSAGE_CODES.transferTestModeBlocked },
  { re: /^dry-run\/test_mode: transfer booking blocked|^dry-run mode: transfer booking blocked/, code: API_MESSAGE_CODES.transferDryRunBlocked },
  { re: /^already booked$/, code: API_MESSAGE_CODES.transferAlreadyBooked },
  { re: /^open classification warning: (.+)$/, code: API_MESSAGE_CODES.transferWarningOpen, params: (m) => ({ warning: m[1] ?? '' }) },
  { re: /^dry-run: no invoice booked$/, code: API_MESSAGE_CODES.transferDryRunBlocked },
  { re: /^export returned no invoice id$/, code: API_MESSAGE_CODES.transferExportNoInvoiceId },
  { re: /^invoice not found in Accounted$/, code: API_MESSAGE_CODES.transferInvoiceNotFound },
  { re: /^transfer state changed during booking — retry$/, code: API_MESSAGE_CODES.transferStateChanged },
  { re: /^The invoice is already in Accounted \(([^)]+)\)/, code: API_MESSAGE_CODES.transferInvoiceExists, params: (m) => ({ id: m[1] ?? '' }) },
  { re: /^Export failed: ([\s\S]+)$/, code: API_MESSAGE_CODES.transferExportFailed, params: (m) => ({ output: (m[1] ?? '').slice(0, 300) }) },
  { re: /^retransfer not needed\/allowed in state (\S+)$/, code: API_MESSAGE_CODES.transferRetransferInvalidState, params: (m) => ({ state: m[1] ?? '' }) },
  { re: /^payout not found$/, code: API_MESSAGE_CODES.payoutNotFound },
  { re: /^payout is not pending \(state=([^)]+)\)$/, code: API_MESSAGE_CODES.payoutNotPending, params: (m) => ({ state: m[1] ?? '' }) },
  { re: /^store test_mode: payout booking blocked/, code: API_MESSAGE_CODES.payoutTestModeBlocked },
  { re: /^dry-run\/test_mode: payout booking blocked|^dry-run mode: payout booking blocked/, code: API_MESSAGE_CODES.payoutDryRunBlocked },
  { re: /^no matching unbooked bank transaction found/, code: API_MESSAGE_CODES.payoutBankMatchMissing },
  { re: /^ambiguous bank match for payout/, code: API_MESSAGE_CODES.payoutBankMatchMissing },
  { re: /^no account mappings in patch$/, code: API_MESSAGE_CODES.accountMappingEmpty },
  { re: /^unknown account mapping key "([^"]*)"$/, code: API_MESSAGE_CODES.accountMappingUnknownKey, params: (m) => ({ key: m[1] ?? '' }) },
  { re: /^([a-z0-9_]+): account must be exactly 4 digits \(got "([^"]*)"\)$/, code: API_MESSAGE_CODES.accountMappingInvalidAccount, params: (m) => ({ key: m[1] ?? '', account: m[2] ?? '' }) },
  { re: /^invalid credit note/, code: API_MESSAGE_CODES.creditInvalidInput },
  { re: /^rows sum to (\d+) öre ≠ total_credited_ore (\d+) öre$/, code: API_MESSAGE_CODES.creditRowsSumMismatch, params: (m) => ({ sum: Number(m[1] ?? 0), total: Number(m[2] ?? 0) }) },
  { re: /^cap: previous (\d+) \+ new (\d+) öre > invoice (\d+) öre$/, code: API_MESSAGE_CODES.creditCapExceeded, params: (m) => ({ previous: Number(m[1] ?? 0), requested: Number(m[2] ?? 0), invoice: Number(m[3] ?? 0) }) },
  { re: /^cap: credited amount exceeds the invoice/, code: API_MESSAGE_CODES.creditCapExceededGeneric },
  { re: /^unknown line: (.+)$/, code: API_MESSAGE_CODES.creditUnknownLine, params: (m) => ({ description: m[1] ?? '' }) },
  { re: /^line-cap: (.+?) — credited amount exceeds/, code: API_MESSAGE_CODES.creditLineCapExceeded, params: (m) => ({ description: m[1] ?? '' }) },
  { re: /^VAT rate (\d+) ≠ the line's (\d+)/, code: API_MESSAGE_CODES.creditVatRateMismatch, params: (m) => ({ actual: Number(m[1] ?? 0), expected: Number(m[2] ?? 0) }) },
]

/** Översätt en legacy-reason till en stabil kod utan att ändra själva reason-texten. */
export function repoFailureMessage(reason: string | undefined): ApiMessageFields | null {
  if (!reason) return null
  for (const rule of REPO_MESSAGE_RULES) {
    const match = reason.match(rule.re)
    if (match) return apiMessage(rule.code, rule.params?.(match))
  }
  return null
}

/** Lägg på message_code/message_params på ett repo-fel där en känd reason matchar. */
export function withRepoMessage<T extends object>(payload: T): T & Partial<ApiMessageFields> {
  if ('message_code' in payload) return payload as T & Partial<ApiMessageFields>
  const reason = 'reason' in payload && typeof payload.reason === 'string' ? payload.reason : undefined
  const fields = repoFailureMessage(reason)
  return fields ? { ...payload, ...fields } : payload
}

export const ALL_API_MESSAGE_CODES = [...new Set(Object.values(API_MESSAGE_CODES))]
