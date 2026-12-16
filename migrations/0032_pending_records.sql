-- Private derived fields awaiting review. Never part of the rebuildable index.
CREATE TABLE pending_records (
    brain_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    table_path TEXT NOT NULL,
    source TEXT NOT NULL,
    record_key TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    fields TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (brain_id, actor, table_path, source, record_key)
);
CREATE INDEX pending_records_expiry ON pending_records(expires_at);
