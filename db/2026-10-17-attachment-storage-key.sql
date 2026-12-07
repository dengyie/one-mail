-- Rename the provisional legacy GC key column before VPS storage is enabled.
-- Drop delete triggers that may already reference `storage_key` before renaming
-- `r2_key`, otherwise SQLite aborts ALTER TABLE with a trigger validation error.
DROP TRIGGER IF EXISTS trg_emails_attachment_gc_after_delete;
DROP TRIGGER IF EXISTS trg_emails_attachment_gc_after_delete_vps;
ALTER TABLE attachment_gc RENAME COLUMN r2_key TO storage_key;
