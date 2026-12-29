-- Stripe-payouts: en rad per utbetalning som OrderBridge hanterar.
-- Identifieras av Stripes balance_transaction-id (type=payout); vi behöver
-- inte /v1/payouts-objektet (kräver payout_read) — belopp och datum finns här.
CREATE TABLE IF NOT EXISTS orderbridge.stripe_payouts (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id             uuid NOT NULL REFERENCES orderbridge.stores(id),
    stripe_txn_id        text NOT NULL UNIQUE,   -- txn_… (balance_transaction, type=payout)
    amount_net           numeric(14,2) NOT NULL, -- som landar på 1930 (positivt tal)
    amount_fees          numeric(14,2) NOT NULL, -- totala Stripe-avgifter för ingående charges
    amount_gross         numeric(14,2) NOT NULL, -- summan av ingående charges brutto (= 1962-kvittning)
    fee_vat              numeric(14,2) NOT NULL DEFAULT 0, -- fiktiv moms på avgifterna (omvänd skatt. EU)
    payout_date          date NOT NULL,          -- ankomstdatum = txn.created
    -- Bokföringsstatus:
    state                text NOT NULL DEFAULT 'new',  -- new|booked|blocked|skipped
    journal_entry_id     uuid,                          -- payout-verifikatet i Accounted
    bank_transaction_id  uuid,                          -- konsumerad bankrad (1930)
    document_id          uuid,                          -- underlags-PDF i WORM-arkivet
    blocked_reason       text,
    raw                  jsonb NOT NULL,                 -- payout-txn + ingående transaktioner (underlag)
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stripe_payouts_state_idx ON orderbridge.stripe_payouts (state);
