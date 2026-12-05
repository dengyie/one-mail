-- Recipient / alias exposure for the unified inbox.
--
-- Background: emails.to_addr has always been the connected mailbox address
-- (account.username), so a message delivered to an alias of that mailbox showed
-- only the account address. These additive columns keep the real recipients:
--
--   recipient_addrs_json  To+Cc addresses (lowercase, deduped, order preserved)
--   delivered_to          Delivered-To, else X-Original-To (first valid address)
--   alias_addr            the address that delivered into this mailbox when it
--                         differs from to_addr; else NULL
--
-- to_addr, its indexes and every authorization scope are deliberately
-- unchanged. alias_addr only narrows lookups inside an already-authorized
-- tenant/account scope.
--
-- Apply on the primary database before (or together with) the Worker deploy.
-- Thin shards receive the same email columns through
-- POST /shard/schema/initialize / initializeShardSchema (see
-- db/shard-schema.sql), and do not have user_mail_accounts.

ALTER TABLE emails ADD COLUMN recipient_addrs_json TEXT;
ALTER TABLE emails ADD COLUMN delivered_to TEXT;
ALTER TABLE emails ADD COLUMN alias_addr TEXT;

CREATE INDEX IF NOT EXISTS idx_emails_alias_addr_nocase
    ON emails(alias_addr COLLATE NOCASE, received_at DESC)
    WHERE alias_addr IS NOT NULL;

-- Optional user-configured aliases for mail accounts that have not synced yet.
-- Observed aliases continue to come from emails.alias_addr.
ALTER TABLE user_mail_accounts ADD COLUMN aliases_json TEXT;
