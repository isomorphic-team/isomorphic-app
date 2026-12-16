-- Revisit existing shard candidates once, even on a warm page index.
ALTER TABLE brain_index_meta ADD COLUMN records_pending INTEGER NOT NULL DEFAULT 0;
UPDATE brain_index_meta SET records_pending=1
WHERE brain_id IN (SELECT brain_id FROM brain_pages WHERE '/' || path GLOB '*/records/*/????-??.md');
