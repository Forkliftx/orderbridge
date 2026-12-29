import { describe, expect, it } from 'vitest'
import { DEFAULT_ACCOUNT_MAPPING, type AccountMapping } from '../src/domain/accountMapping.js'
import { buildStripePaidLines, type StripePaidInvoiceSource } from '../src/domain/stripePaid.js'

const invoice = (over: Partial<StripePaidInvoiceSource> = {}): StripePaidInvoiceSource => ({
  currency: 'SEK',
  vat_treatment: null,
  delivery_country: 'SE',
  subtotal: 0,
  vat_amount: 0,
  total: 0,
  ...over,
})

describe('K10: Stripe mark-paid med blandade momssatser', () => {
  it('använder exportbehandling och leveransland för alla blandade grupper', () => {
    const lines = buildStripePaidLines(invoice({
      vat_treatment: 'export',
      delivery_country: 'NO',
      subtotal: 300,
      vat_amount: 50,
      total: 350,
      items: [
        { vat_rate: 0, line_total: 100, vat_amount: 0, line_type: 'product' },
        { vat_rate: 25, line_total: 200, vat_amount: 50, line_type: 'product' },
      ],
    }), 'order #1')

    const revenue = lines.filter((line) => line.debit_amount === 0 && line.account_number !== '2611' && line.account_number !== '2621' && line.account_number !== '2631')
    expect(revenue).toHaveLength(2)
    expect(revenue.every((line) => line.account_number === '3105')).toBe(true)
    expect(lines.some((line) => ['3051', '3052', '3053'].includes(line.account_number))).toBe(false)
  })

  it('använder omvänd skattskyldighet (3108) även för blandade grupper', () => {
    const lines = buildStripePaidLines(invoice({
      vat_treatment: 'reverse_charge',
      delivery_country: 'DE',
      subtotal: 300,
      vat_amount: 0,
      total: 300,
      items: [
        { vat_rate: 0, line_total: 100, vat_amount: 0, line_type: 'product' },
        { vat_rate: 12, line_total: 200, vat_amount: 0, line_type: 'product' },
      ],
    }), 'order #2')

    const revenue = lines.filter((line) => line.credit_amount > 0 && line.account_number !== '2621')
    expect(revenue).toHaveLength(2)
    expect(revenue.every((line) => line.account_number === '3108')).toBe(true)
  })

  it('använder faktiska momsbelopp per sats i stället för rate * underlag', () => {
    const lines = buildStripePaidLines(invoice({
      subtotal: 150,
      vat_amount: 14.6,
      total: 164.6,
      items: [
        { vat_rate: 12, line_total: 100, vat_amount: 11.5, line_type: 'product' },
        { vat_rate: 6, line_total: 50, vat_amount: 3.1, line_type: 'product' },
      ],
    }), 'order #3')

    expect(lines.find((line) => line.account_number === '2621')?.credit_amount).toBe(11.5)
    expect(lines.find((line) => line.account_number === '2631')?.credit_amount).toBe(3.1)
    expect(lines.find((line) => line.account_number === '1962')?.debit_amount).toBe(164.6)
    const credits = lines.reduce((sum, line) => sum + line.credit_amount, 0)
    expect(credits).toBeCloseTo(164.6, 2)
  })

  it('kastar fail-closed när subtotal + moms inte stämmer med inv.total', () => {
    expect(() => buildStripePaidLines(invoice({
      subtotal: 100,
      vat_amount: 25,
      total: 126,
      items: [{ vat_rate: 25, line_total: 100, vat_amount: 25, line_type: 'product' }],
    }), 'order #4')).toThrow(/stämmer inte med total/)
  })

  it('kastar fail-closed när fakturaradernas summa inte stämmer med subtotal/moms', () => {
    expect(() => buildStripePaidLines(invoice({
      subtotal: 149,
      vat_amount: 15,
      total: 164,
      items: [
        { vat_rate: 12, line_total: 100, vat_amount: 12, line_type: 'product' },
        { vat_rate: 6, line_total: 50, vat_amount: 3, line_type: 'product' },
      ],
    }), 'order #5')).toThrow(/radsumma|radernas moms/)
  })

  it('kastar fail-closed när fakturaradernas moms inte stämmer med inv.vat_amount', () => {
    expect(() => buildStripePaidLines(invoice({
      subtotal: 150,
      vat_amount: 16,
      total: 166,
      items: [
        { vat_rate: 12, line_total: 100, vat_amount: 12, line_type: 'product' },
        { vat_rate: 6, line_total: 50, vat_amount: 3, line_type: 'product' },
      ],
    }), 'order #5b')).toThrow(/radernas moms/)
  })

  it('kastar fail-closed när blandad faktura saknar faktiskt momsbelopp per rad', () => {
    expect(() => buildStripePaidLines(invoice({
      subtotal: 300,
      vat_amount: 50,
      total: 350,
      items: [
        { vat_rate: 0, line_total: 100, vat_amount: 0, line_type: 'product' },
        { vat_rate: 25, line_total: 200, line_type: 'product' },
      ],
    }), 'order #6')).toThrow(/vat_amount/)
  })
})

describe('K10: kontomappning i mark-paid', () => {
  const customMapping: AccountMapping = {
    ...DEFAULT_ACCOUNT_MAPPING,
    revenue_se_25: '4001',
    revenue_se_12: '4002',
    revenue_se_6: '4003',
    revenue_export_goods: '4105',
    revenue_eu_goods: '4108',
    revenue_services_export: '4305',
    revenue_services_eu: '4308',
    vat_25: '4611',
    vat_12: '4621',
    vat_6: '4631',
    ar_stripe: '1969',
  }

  const scenarios = [
    {
      name: 'svensk varuförsäljning 25 %',
      source: invoice({
        vat_treatment: null,
        delivery_country: 'SE',
        subtotal: 100,
        vat_amount: 25,
        total: 125,
        items: [{ vat_rate: 25, line_total: 100, vat_amount: 25, line_type: 'product' }],
      }),
      accounts: [customMapping.revenue_se_25, customMapping.vat_25, customMapping.ar_stripe],
      amounts: [[0, 100], [0, 25], [125, 0]],
    },
    {
      name: 'svensk varuförsäljning 12 %',
      source: invoice({
        vat_treatment: null,
        delivery_country: 'SE',
        subtotal: 100,
        vat_amount: 12,
        total: 112,
        items: [{ vat_rate: 12, line_total: 100, vat_amount: 12, line_type: 'product' }],
      }),
      accounts: [customMapping.revenue_se_12, customMapping.vat_12, customMapping.ar_stripe],
      amounts: [[0, 100], [0, 12], [112, 0]],
    },
    {
      name: 'svensk varuförsäljning 6 %',
      source: invoice({
        vat_treatment: null,
        delivery_country: 'SE',
        subtotal: 100,
        vat_amount: 6,
        total: 106,
        items: [{ vat_rate: 6, line_total: 100, vat_amount: 6, line_type: 'product' }],
      }),
      accounts: [customMapping.revenue_se_6, customMapping.vat_6, customMapping.ar_stripe],
      amounts: [[0, 100], [0, 6], [106, 0]],
    },
    {
      name: 'export av varor med leveransland',
      source: invoice({
        vat_treatment: 'export',
        delivery_country: 'NO',
        subtotal: 100,
        vat_amount: 0,
        total: 100,
        items: [{ vat_rate: 0, line_total: 100, vat_amount: 0, line_type: 'product' }],
      }),
      accounts: [customMapping.revenue_export_goods, customMapping.ar_stripe],
      amounts: [[0, 100], [100, 0]],
    },
    {
      name: 'export av tjänster utan leveransland',
      source: invoice({
        vat_treatment: 'export',
        delivery_country: null,
        subtotal: 100,
        vat_amount: 0,
        total: 100,
        items: [{ vat_rate: 0, line_total: 100, vat_amount: 0, line_type: 'product' }],
      }),
      accounts: [customMapping.revenue_services_export, customMapping.ar_stripe],
      amounts: [[0, 100], [100, 0]],
    },
    {
      name: 'EU-varor med leveransland',
      source: invoice({
        vat_treatment: 'reverse_charge',
        delivery_country: 'DE',
        subtotal: 100,
        vat_amount: 0,
        total: 100,
        items: [{ vat_rate: 0, line_total: 100, vat_amount: 0, line_type: 'product' }],
      }),
      accounts: [customMapping.revenue_eu_goods, customMapping.ar_stripe],
      amounts: [[0, 100], [100, 0]],
    },
    {
      name: 'EU-tjänster utan leveransland',
      source: invoice({
        vat_treatment: 'reverse_charge',
        delivery_country: null,
        subtotal: 100,
        vat_amount: 0,
        total: 100,
        items: [{ vat_rate: 0, line_total: 100, vat_amount: 0, line_type: 'product' }],
      }),
      accounts: [customMapping.revenue_services_eu, customMapping.ar_stripe],
      amounts: [[0, 100], [100, 0]],
    },
  ]

  it.each(scenarios)('$name använder rätt anpassade konton', ({ source, accounts, amounts }) => {
    const lines = buildStripePaidLines(source, 'mapping', customMapping)
    expect(lines.map((line) => line.account_number)).toEqual(accounts)
    expect(lines.map((line) => [line.debit_amount, line.credit_amount])).toEqual(amounts)
  })

  it('standardmappning ger exakt samma rader som före kontomappningen', () => {
    const source = invoice({
      vat_treatment: null,
      delivery_country: 'SE',
      subtotal: 300,
      vat_amount: 43,
      total: 343,
      items: [
        { vat_rate: 25, line_total: 100, vat_amount: 25, line_type: 'product' },
        { vat_rate: 12, line_total: 100, vat_amount: 12, line_type: 'product' },
        { vat_rate: 6, line_total: 100, vat_amount: 6, line_type: 'product' },
      ],
    })

    const implicit = buildStripePaidLines(source, 'order #default')
    expect(implicit).toEqual(buildStripePaidLines(source, 'order #default', DEFAULT_ACCOUNT_MAPPING))
    expect(implicit).toEqual([
      { account_number: '3051', debit_amount: 0, credit_amount: 100, line_description: 'Försäljning 25 % order #default' },
      { account_number: '2611', debit_amount: 0, credit_amount: 25, line_description: 'Utgående moms 25 % order #default' },
      { account_number: '3052', debit_amount: 0, credit_amount: 100, line_description: 'Försäljning 12 % order #default' },
      { account_number: '2621', debit_amount: 0, credit_amount: 12, line_description: 'Utgående moms 12 % order #default' },
      { account_number: '3053', debit_amount: 0, credit_amount: 100, line_description: 'Försäljning 6 % order #default' },
      { account_number: '2631', debit_amount: 0, credit_amount: 6, line_description: 'Utgående moms 6 % order #default' },
      { account_number: '1962', debit_amount: 343, credit_amount: 0, line_description: 'Betalning Stripe order #default' },
    ])
  })
})
