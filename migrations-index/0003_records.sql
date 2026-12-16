-- Derived only. Keep source positions so conflicting keys remain detectable.
CREATE TABLE brain_record_shards (
  brain_id TEXT NOT NULL,
  path TEXT NOT NULL,
  period TEXT NOT NULL,
  blob_sha TEXT NOT NULL,
  invalid INTEGER NOT NULL,
  PRIMARY KEY (brain_id, path)
);
CREATE INDEX record_month ON brain_record_shards(brain_id, period);

CREATE TABLE brain_records (
  brain_id TEXT NOT NULL,
  path TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  table_path TEXT NOT NULL,
  record_key TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  fields TEXT NOT NULL,
  prose TEXT NOT NULL,
  PRIMARY KEY (brain_id, path, ordinal)
);
CREATE INDEX record_dates ON brain_records(brain_id, occurred_at);
CREATE INDEX record_identity ON brain_records(brain_id, table_path, record_key);

CREATE TABLE brain_record_links (
  brain_id TEXT NOT NULL,
  path TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL,
  raw_target TEXT NOT NULL,
  cnt INTEGER NOT NULL,
  PRIMARY KEY (brain_id, path, ordinal, kind, raw_target)
);
CREATE INDEX record_targets ON brain_record_links(brain_id, kind, raw_target);
