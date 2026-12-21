-- 0034_tool_calls: one row per tool call, for the people CODE_MODE_USERS names only.
--
-- It answers whether work done with run_script takes fewer calls and less model context than
-- work done without it, which the per-day counters in usage_daily cannot. Sizes, times and
-- counts only: no arguments, script, page text or path. Written only while usage analytics
-- is on (src/lib/call-log.ts), and summarized by `pnpm code-mode:report`.
--
-- The last four columns are NULL except on run_script. `pulled_chars` is what the script read
-- from the brain, against `out_chars`, what reached the model.
--
-- Additive: a new, empty table. Writes no existing rows.

CREATE TABLE IF NOT EXISTS tool_calls (
  id            INTEGER PRIMARY KEY,
  at            INTEGER NOT NULL,      -- when the call started, ms since the epoch
  org_id        TEXT NOT NULL,
  brain_id      TEXT NOT NULL,         -- '' for a call that resolved no brain
  user_id       TEXT NOT NULL,
  tool          TEXT NOT NULL,
  ok            INTEGER NOT NULL,
  ms            INTEGER NOT NULL,
  in_chars      INTEGER NOT NULL,      -- the arguments the model wrote
  out_chars     INTEGER NOT NULL,      -- the reply text the model read
  brain_calls   INTEGER,
  pulled_chars  INTEGER,
  writes        INTEGER,
  failed_writes INTEGER
);
