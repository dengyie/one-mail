-- Index hygiene and D1 free-tier write-amplification reduction.
-- 1. Drop exact-duplicate and strict-prefix indexes on emails and outbound_mail_jobs.
-- 2. Add partial pending index on gmail_reroute_idempotency so 6h cron pruning
--    does not full-scan permanently retained rows.

DROP INDEX IF EXISTS idx_emails_account_sortkey;
DROP INDEX IF EXISTS idx_emails_source;
DROP INDEX IF EXISTS idx_emails_order_received;
DROP INDEX IF EXISTS idx_emails_to_order_received;
DROP INDEX IF EXISTS idx_outbound_pending;
DROP INDEX IF EXISTS idx_outbound_request_hash;

DROP INDEX IF EXISTS idx_gmail_reroute_idempotency_pending;
CREATE INDEX IF NOT EXISTS idx_gmail_reroute_idempotency_pending
    ON gmail_reroute_idempotency(created_at)
    WHERE job_id = '';
