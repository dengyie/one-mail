-- Durable account lifecycle/tombstone state shared by the gateway and thin shards.
-- Mirrors worker/src/unified/account_lifecycle_schema.ts.

CREATE TABLE IF NOT EXISTS mail_account_lifecycle (
    account_id TEXT PRIMARY KEY,
    user_id INTEGER,
    username TEXT,
    state TEXT NOT NULL CHECK (state IN ('deleting', 'purged')),
    deleting_at INTEGER NOT NULL,
    purged_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mail_account_lifecycle_user ON mail_account_lifecycle(user_id);
CREATE INDEX IF NOT EXISTS idx_mail_account_lifecycle_state ON mail_account_lifecycle(state);
