-- 017_failed_from_state.sql — F13: retry() ska aldrig härleda föregående state
-- ur event_log (som kan innehålla felaktiga state_transition-rader, F2).
--
-- failed_from_state spåras på transfers-raden i SAMMA UPDATE som sätter
-- state='failed' (old.state), och rensas när raden lämnar failed. Panelens
-- retry() läser kolumnen i stället för att gräva i event_log. Rader som
-- redan är failed vid migrationen får NULL → retry faller tillbaka på
-- 'imported' (samma säkra default som tidigare när inget event fanns).
--
-- Idempotent: ADD COLUMN IF NOT EXISTS. Ingen data raderas.
ALTER TABLE orderbridge.transfers
  ADD COLUMN IF NOT EXISTS failed_from_state text;

COMMENT ON COLUMN orderbridge.transfers.failed_from_state IS
  'F13: state före failed (satt/rensat i samma UPDATE som state-övergången); retry() återställer hit';
