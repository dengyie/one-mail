-- Thin-shard D1 (docs/unified-inbox-sharding.md §5).
-- Runtime apply path: worker/src/unified/shard_schema.ts initializeShardSchema().
-- That helper execs this emails + attachment_gc + scheduled_locks subset, then
-- ensureProviderIdentitySchema() which adds provider-identity columns,
-- mail_account_folders, mail_mutation_jobs, and the current indexes.
-- SHARD_MODE initialize/migrate in admin_api/db_api.ts uses that helper
-- and never creates users/settings/sendbox/raw_mails.

CREATE TABLE IF NOT EXISTS emails (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    account_id TEXT,
    from_addr TEXT NOT NULL,
    to_addr TEXT NOT NULL,
    subject TEXT,
    text_body TEXT,
    html_body TEXT,
    received_at INTEGER NOT NULL,
    internal_date INTEGER,
    headers_json TEXT,
    is_read INTEGER DEFAULT 0,
    is_starred INTEGER DEFAULT 0,
    flags_json TEXT,
    attachments_json TEXT,
    raw_ref TEXT,
    imap_uid TEXT,
    updated_at INTEGER,
    provider TEXT,
    source_folder TEXT,
    source_folder_id TEXT,
    provider_message_id TEXT,
    provider_thread_id TEXT,
    message_id_header TEXT,
    in_reply_to TEXT,
    references_json TEXT,
    has_attachments INTEGER,
    source_key TEXT,
    sync_version INTEGER,
    recipient_addrs_json TEXT,
    delivered_to TEXT,
    alias_addr TEXT
);
CREATE INDEX IF NOT EXISTS idx_emails_source_received ON emails(source, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_account ON emails(account_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_to_addr ON emails(to_addr, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_to_addr_nocase
    ON emails(to_addr COLLATE NOCASE, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_alias_addr_nocase
    ON emails(alias_addr COLLATE NOCASE, received_at DESC)
    WHERE alias_addr IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_emails_received ON emails(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_read_received ON emails(is_read, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_star_received ON emails(is_starred, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_to_read_received ON emails(to_addr, is_read, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_to_star_received ON emails(to_addr, is_starred, received_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_imap_uid ON emails(imap_uid) WHERE imap_uid IS NOT NULL;
CREATE TABLE IF NOT EXISTS attachment_gc (
    storage_key TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachment_gc_updated ON attachment_gc(updated_at, storage_key);
DROP TRIGGER IF EXISTS trg_emails_attachment_gc_after_delete;
CREATE TRIGGER IF NOT EXISTS trg_emails_attachment_gc_after_delete_vps
AFTER DELETE ON emails
BEGIN
    INSERT INTO attachment_gc (storage_key, created_at, updated_at)
    SELECT json_extract(json_each.value, '$.storage_key'),
           CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
           CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
      FROM json_each(
          CASE WHEN json_valid(OLD.attachments_json)
                    AND json_type(OLD.attachments_json) = 'array'
               THEN OLD.attachments_json ELSE '[]' END
      )
     WHERE json_each.type = 'object'
       AND json_type(json_each.value, '$.storage_key') = 'text'
       AND length(json_extract(json_each.value, '$.storage_key')) = 51
       AND substr(json_extract(json_each.value, '$.storage_key'), 1, 8) = 'unified/'
       AND substr(json_extract(json_each.value, '$.storage_key'), 9) NOT GLOB '*[^A-Za-z0-9_-]*'
    ON CONFLICT(storage_key) DO UPDATE SET
        updated_at = MAX(excluded.updated_at, attachment_gc.updated_at + 1),
        attempts = 0,
        last_error = NULL
    WHERE attachment_gc.last_error IS NOT 'gc_in_progress'
       OR attachment_gc.updated_at <= excluded.updated_at - 600000;
END;
CREATE TABLE IF NOT EXISTS scheduled_locks (
    name TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    locked_until INTEGER NOT NULL
);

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
