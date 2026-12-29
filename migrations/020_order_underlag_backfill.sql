-- 020_order_underlag_backfill.sql — F26/V2: orderunderlagets backfill.
--
-- Mark-paid sätter ordern till synced och verifikatet är därmed bokfört.
-- Underlaget (BFL 5-7 kap) laddas upp/länkas därefter. Om det steget misslyckas
-- måste nästa sync kunna göra om ENDAST underlaget — utan att boka ordern igen.
-- journal_entry_id + document_id gör den statusen explicit, samma mönster som
-- orderbridge.stripe_payouts (journal_entry_id, document_id).
--
-- Idempotent: ADD COLUMN IF NOT EXISTS. Ingen data raderas.
ALTER TABLE orderbridge.transfers
  ADD COLUMN IF NOT EXISTS journal_entry_id uuid,
  ADD COLUMN IF NOT EXISTS document_id uuid;

COMMENT ON COLUMN orderbridge.transfers.journal_entry_id IS
  'Mark-paid-verifikatet i Accounted; sparas vid synced för underlagsbackfill';
COMMENT ON COLUMN orderbridge.transfers.document_id IS
  'Underlags-PDF i WORM-arkivet; NULL tills uppladdning + länk lyckats';
