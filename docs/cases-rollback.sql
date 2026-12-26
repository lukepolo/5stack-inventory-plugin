-- Rollback of the cases feature for an image older than it.
--
-- Run once, right after the old image is live (the cases code reads the kind
-- column this drops). Safe to run twice. Before any grant it changes nothing
-- but the schema.
--
-- What it does:
-- - Drops the Cases loadout guard (guard_cases_slots), so the old code can
--   equip anything again instead of failing with 500.
-- - Deletes every Cases preset that is not worn, with its parked slots.
-- - A worn Cases preset becomes an ordinary preset named "Cases", so the
--   player keeps what they wear. It counts toward the preset limit again.
-- - Drops the kind column and its index.
--
-- Case-won items stay owned with origin 'case', and guard_case_items stays, so
-- nobody can set a won skin to any wear or seed that the cases plugin would
-- later take as a genuine drop. An edit of a case item fails in the old code
-- (500); every other old-code path, deleting a case item included, works.
-- inventory.case_ops stays too, so a retried grant still replays after a roll
-- forward instead of minting twice. Rolling forward again needs no step: the
-- next grant makes a new Cases preset.
BEGIN;

DROP TRIGGER IF EXISTS guard_cases_slots ON inventory.loadout;
DROP TRIGGER IF EXISTS guard_cases_slots ON inventory.loadout_preset_slots;
DROP FUNCTION IF EXISTS inventory.guard_cases_slots();

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'inventory' AND table_name = 'loadout_presets' AND column_name = 'kind'
  ) THEN
    DELETE FROM inventory.loadout_presets WHERE kind = 'cases' AND NOT active;
  END IF;
END $$;

DROP INDEX IF EXISTS inventory.loadout_presets_cases_idx;
ALTER TABLE inventory.loadout_presets DROP COLUMN IF EXISTS kind;

COMMIT;
