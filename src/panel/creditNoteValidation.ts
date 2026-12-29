import { z } from 'zod'

export const CREDIT_NOTE_REASON_MAX_LENGTH = 500
export const CREDIT_NOTE_DESCRIPTION_MAX_LENGTH = 255

const positiveSafeInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)

const creditNoteRowSchema = z.object({
  description: z.string().trim().min(1).max(CREDIT_NOTE_DESCRIPTION_MAX_LENGTH),
  quantity: positiveSafeInteger,
  amountInclOre: positiveSafeInteger,
  vatBps: z.number().int().min(0).max(10000),
})

export const creditNoteInputSchema = z.object({
  reason: z.string().trim().min(1).max(CREDIT_NOTE_REASON_MAX_LENGTH),
  rows: z.array(creditNoteRowSchema).min(1),
  total_credited_ore: positiveSafeInteger.optional(),
  totalCreditedOre: positiveSafeInteger.optional(),
}).superRefine((value, ctx) => {
  const seen = new Set<string>()
  value.rows.forEach((row, index) => {
    if (seen.has(row.description)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rows', index, 'description'],
        message: `duplicate row: ${row.description}`,
      })
    }
    seen.add(row.description)
  })

  const rowSum = value.rows.reduce((sum, row) => sum + row.amountInclOre, 0)
  if (!Number.isSafeInteger(rowSum)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rows'], message: 'row sum exceeds safe integer range' })
    return
  }

  if (value.total_credited_ore !== undefined
    && value.totalCreditedOre !== undefined
    && value.total_credited_ore !== value.totalCreditedOre) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['total_credited_ore'],
      message: 'total_credited_ore and totalCreditedOre must match',
    })
    return
  }

  const declaredTotal = value.total_credited_ore ?? value.totalCreditedOre
  if (declaredTotal !== undefined && declaredTotal !== rowSum) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['total_credited_ore'],
      message: `rows sum to ${rowSum} öre ≠ total_credited_ore ${declaredTotal} öre`,
    })
  }
})

export type CreditNoteInput = z.input<typeof creditNoteInputSchema>

export interface ParsedCreditNoteInput {
  reason: string
  rows: Array<{ description: string; quantity: number; amountInclOre: number; vatBps: number }>
  totalCreditedOre: number
}

export function parseCreditNoteInput(input: unknown):
  | { ok: true; input: ParsedCreditNoteInput }
  | { ok: false; reason: string } {
  const parsed = creditNoteInputSchema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue?.path.length ? issue.path.join('.') : 'body'
    return { ok: false, reason: `invalid credit note (${path}): ${issue?.message ?? 'invalid input'}` }
  }

  const rowSum = parsed.data.rows.reduce((sum, row) => sum + row.amountInclOre, 0)
  return {
    ok: true,
    input: {
      reason: parsed.data.reason,
      rows: parsed.data.rows,
      totalCreditedOre: parsed.data.total_credited_ore ?? parsed.data.totalCreditedOre ?? rowSum,
    },
  }
}
