-- 018_manual_booking.sql — manuell bokföring (owner 2026-12-16).
--
-- BAKGRUND: en order kan bokföras MANUELLT i Accounted utanför OrderBridge
-- (t.ex. demo_eu order 9: vat_unclear som bokförs manuellt med 25 % moms).
-- Utan en markering ligger ordern kvar och syns i evighet; kvitterar man den
-- röda avvikelsen släpper F4-logiken igenom den och workern exporterar den
-- ⇒ DUBBELBOKFÖRING.
--
-- Semantik:
--   manual      BOOLEAN NOT NULL DEFAULT false — true = workern hoppar över
--               ordern HELT (ingen validering, ingen avvikelseomräkning,
--               ingen export, ingen mark-paid). Sätts/rensas av panelen i
--               SAMMA state-övergång som state='manual' / tillbaka till
--               'validated' (transitionTransfer, state_transition-event).
--   manual_note TEXT NULL — valfri anteckning, t.ex. "bokförd manuell 25% moms".
--
-- state-CHECK: 'manual' läggs till som ett giltigt state. 0001_init.sql skapade
-- den namnlösa CHECK-constrainten på transfers.state (Postgres döper den till
-- transfers_state_check); den måste bytas ut för att state='manual' ska kunna
-- sättas. Idempotent: DROP IF EXISTS + ADD (samma definition varje gång).
--
-- Idempotent: ADD COLUMN IF NOT EXISTS. Ingen data raderas; befintliga rader
-- får manual=false (oförändrat beteende — ingen automatisk flaggning av data).

ALTER TABLE orderbridge.transfers
  ADD COLUMN IF NOT EXISTS manual boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS manual_note text;

COMMENT ON COLUMN orderbridge.transfers.manual IS
  'Manuell bokföring (owner): true = workern hoppar över ordern helt (state=manual); sätts/rensas atomärt via panelen';
COMMENT ON COLUMN orderbridge.transfers.manual_note IS
  'Valfri anteckning till manuell-flaggan, t.ex. "bokförd manuell 25% moms"';

ALTER TABLE orderbridge.transfers DROP CONSTRAINT IF EXISTS transfers_state_check;
ALTER TABLE orderbridge.transfers ADD CONSTRAINT transfers_state_check
  CHECK (state IN ('imported','validated','classified','accounted_created','synced','blocked','failed','manual'));
