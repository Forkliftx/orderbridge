-- 020_manual_from_state.sql — V5: clearManual återställer exakt state.
--
-- BAKGRUND: markManual sätter state='manual'. Tidigare satte clearManual alltid
-- tillbaka till 'validated', även för order som var blocked, accounted_created,
-- synced eller failed — en redan bokförd order kunde då exporteras/processas igen.
--
-- manual_from_state spårar vilket state raden hade innan den blev manual. clearManual
-- återställer dit (och nekar om källan saknas, t.ex. äldre rader). Ingen data raderas.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS.
ALTER TABLE orderbridge.transfers
  ADD COLUMN IF NOT EXISTS manual_from_state text;

COMMENT ON COLUMN orderbridge.transfers.manual_from_state IS
  'V5: state före manual; clearManual återställer hit. NULL = okänt/legacy (nekas säkert)';
