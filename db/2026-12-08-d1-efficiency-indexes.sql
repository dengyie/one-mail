-- Systemic D1 index hygiene & partial query indexes (2026-12-08).
-- 1. Drop 8 dead/mismatched secondary indexes on emails (~40% write-amp & storage savings).
-- 2. Drop 8 exact/prefix duplicate indexes on other tables.
-- 3. Create 8 compact/partial indexes for spam folder export, body purge,
--    starred/attachment list queries, alias metadata aggregation, backup ledger,
--    and terminal job pruning.

DROP INDEX IF EXISTS idx_emails_account;
DROP INDEX IF EXISTS idx_emails_to_addr;
DROP INDEX IF EXISTS idx_emails_to_order_cursor;
DROP INDEX IF EXISTS idx_emails_to_read_received;
DROP INDEX IF EXISTS idx_emails_to_star_received;
DROP INDEX IF EXISTS idx_emails_star_received;
DROP INDEX IF EXISTS idx_emails_account_folder_order_cursor;
DROP INDEX IF EXISTS idx_emails_provider_thread;

DROP INDEX IF EXISTS idx_address_name;
DROP INDEX IF EXISTS idx_auto_reply_mails_address;
DROP INDEX IF EXISTS idx_address_sender_address;
DROP INDEX IF EXISTS idx_users_user_email;
DROP INDEX IF EXISTS idx_users_address_address_id;
DROP INDEX IF EXISTS idx_user_roles_user_id;
DROP INDEX IF EXISTS idx_sendbox_address;
DROP INDEX IF EXISTS idx_user_passkeys_user_id;

CREATE INDEX IF NOT EXISTS idx_mail_account_folders_spam
    ON mail_account_folders(mail_account_id, canonical_name)
    WHERE folder_type = 'spam';

CREATE INDEX IF NOT EXISTS idx_emails_unpurged_body
    ON emails(COALESCE(internal_date, received_at))
    WHERE (is_starred IS NULL OR is_starred = 0)
      AND (html_body IS NOT NULL OR text_body != '[Body purged for retention]');

CREATE INDEX IF NOT EXISTS idx_emails_starred_order_cursor
    ON emails(COALESCE(internal_date, received_at) DESC, id DESC)
    WHERE is_starred = 1;

CREATE INDEX IF NOT EXISTS idx_emails_attachments_order_cursor
    ON emails(COALESCE(internal_date, received_at) DESC, id DESC)
    WHERE has_attachments = 1;

CREATE INDEX IF NOT EXISTS idx_emails_alias_meta
    ON emails(account_id, alias_addr COLLATE NOCASE)
    WHERE alias_addr IS NOT NULL AND alias_addr != '';

CREATE INDEX IF NOT EXISTS idx_backup_runs_status_finished
    ON backup_runs(status, finished_at DESC);

CREATE INDEX IF NOT EXISTS idx_mail_mutation_jobs_terminal
    ON mail_mutation_jobs(COALESCE(completed_at, updated_at))
    WHERE status IN ('succeeded', 'failed', 'unsupported', 'superseded');

CREATE INDEX IF NOT EXISTS idx_outbound_mail_jobs_terminal
    ON outbound_mail_jobs(COALESCE(completed_at, updated_at))
    WHERE status IN ('succeeded', 'failed', 'unsupported', 'superseded');
