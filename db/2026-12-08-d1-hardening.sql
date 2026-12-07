-- D1 hardening & storage hygiene (2026-12-08).
-- 1. Drop redundant/unused email indexes and unused backup_runs index.
-- 2. Rebuild idx_emails_read_received as a partial index (WHERE is_read = 1).
-- 3. Restore compact partial index idx_emails_has_attachments_cursor (WHERE has_attachments = 1).
-- 4. Drop orphaned 2026-11-17 case-normalization backup tables.

DROP INDEX IF EXISTS idx_emails_is_starred;
DROP INDEX IF EXISTS idx_emails_received;
DROP INDEX IF EXISTS idx_emails_source_received;
DROP INDEX IF EXISTS idx_emails_read_received;
CREATE INDEX IF NOT EXISTS idx_emails_read_received
    ON emails(received_at DESC)
    WHERE is_read = 1;
CREATE INDEX IF NOT EXISTS idx_emails_has_attachments_cursor
    ON emails(COALESCE(internal_date, received_at) DESC, id DESC)
    WHERE has_attachments = 1;
DROP INDEX IF EXISTS idx_backup_runs_status;

DROP TABLE IF EXISTS _to_addr_case_backup_20261117;
DROP TABLE IF EXISTS _address_case_backup_20261117;
DROP TABLE IF EXISTS _address_sender_case_backup_20261117;
