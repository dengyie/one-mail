export const DB_INIT_QUERIES = `
CREATE TABLE IF NOT EXISTS raw_mails (
    id INTEGER PRIMARY KEY,
    message_id TEXT,
    source TEXT,
    address TEXT,
    raw TEXT,
    raw_blob BLOB,
    metadata TEXT,
    unified_id TEXT,
    mirror_pending INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_raw_mails_address ON raw_mails(address);

CREATE INDEX IF NOT EXISTS idx_raw_mails_created_at ON raw_mails(created_at);

CREATE INDEX IF NOT EXISTS idx_raw_mails_message_id ON raw_mails(message_id);

CREATE TABLE IF NOT EXISTS unified_mirror_jobs (
    unified_id TEXT PRIMARY KEY,
    raw_mail_id INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_unified_mirror_jobs_due
    ON unified_mirror_jobs(next_attempt_at, created_at);

CREATE TABLE IF NOT EXISTS address (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE,
    password TEXT,
    source_meta TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_address_name ON address(name);
CREATE INDEX IF NOT EXISTS idx_address_name_nocase ON address(name COLLATE NOCASE);

CREATE INDEX IF NOT EXISTS idx_address_created_at ON address(created_at);

CREATE INDEX IF NOT EXISTS idx_address_updated_at ON address(updated_at);

CREATE TABLE IF NOT EXISTS auto_reply_mails (
    id INTEGER PRIMARY KEY,
    source_prefix TEXT,
    name TEXT,
    address TEXT UNIQUE,
    subject TEXT,
    message TEXT,
    enabled INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_auto_reply_mails_address ON auto_reply_mails(address);

CREATE TABLE IF NOT EXISTS address_sender (
    id INTEGER PRIMARY KEY,
    address TEXT UNIQUE,
    balance INTEGER DEFAULT 0,
    enabled INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_address_sender_address ON address_sender(address);

CREATE TABLE IF NOT EXISTS sendbox (
    id INTEGER PRIMARY KEY,
    address TEXT,
    raw TEXT,
    source TEXT,
    channel TEXT,
    provider_message_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sendbox_address ON sendbox(address);
CREATE INDEX IF NOT EXISTS idx_sendbox_created_at ON sendbox(created_at);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS passkey_challenges (
    challenge_key TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_passkey_challenges_expires_at
    ON passkey_challenges(expires_at);

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    user_email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    user_info TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_users_user_email ON users(user_email);

CREATE TABLE IF NOT EXISTS users_address (
    id INTEGER PRIMARY KEY,
    user_id INTEGER,
    address_id INTEGER UNIQUE,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_users_address_user_id ON users_address(user_id);

CREATE INDEX IF NOT EXISTS idx_users_address_address_id ON users_address(address_id);

CREATE TABLE IF NOT EXISTS user_roles (
    id INTEGER PRIMARY KEY,
    user_id INTEGER UNIQUE NOT NULL,
    role_text TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_user_roles_user_id ON user_roles(user_id);

CREATE TABLE IF NOT EXISTS user_passkeys (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL,
    passkey_name TEXT NOT NULL,
    passkey_id TEXT NOT NULL,
    passkey TEXT NOT NULL,
    counter INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_user_passkeys_user_id ON user_passkeys(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_passkeys_user_id_passkey_id ON user_passkeys(user_id, passkey_id);

CREATE TABLE IF NOT EXISTS user_mail_accounts (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    label TEXT,
    source TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    username TEXT NOT NULL,
    cred_enc TEXT NOT NULL,
    protocol TEXT DEFAULT 'auto',
    folders_json TEXT,
    oauth_enc TEXT,
    use_ssl INTEGER DEFAULT 1,
    pop3_host TEXT,
    pop3_port INTEGER,
    pop3_ssl INTEGER,
    pop3_use_stls INTEGER DEFAULT 0,
    enabled INTEGER DEFAULT 1,
    can_send INTEGER NOT NULL DEFAULT 0,
    smtp_host TEXT,
    smtp_port INTEGER,
    smtp_ssl INTEGER DEFAULT 1,
    proxy_policy TEXT DEFAULT 'auto',
    aliases_json TEXT,
    last_sync_at INTEGER,
    last_error TEXT,
    created_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_user_mail_accounts_user ON user_mail_accounts(user_id);
CREATE INDEX IF NOT EXISTS idx_user_mail_accounts_username ON user_mail_accounts(username);
CREATE INDEX IF NOT EXISTS idx_user_mail_accounts_enabled ON user_mail_accounts(enabled);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_mail_accounts_username_uq ON user_mail_accounts(username) WHERE enabled = 1;

CREATE TABLE IF NOT EXISTS emails (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, account_id TEXT, from_addr TEXT NOT NULL,
    to_addr TEXT NOT NULL, subject TEXT, text_body TEXT, html_body TEXT,
    received_at INTEGER NOT NULL, internal_date INTEGER, headers_json TEXT,
    is_read INTEGER DEFAULT 0, is_starred INTEGER DEFAULT 0, flags_json TEXT, attachments_json TEXT, raw_ref TEXT,
    imap_uid TEXT, updated_at INTEGER, recipient_addrs_json TEXT, delivered_to TEXT, alias_addr TEXT
);
CREATE INDEX IF NOT EXISTS idx_emails_source_received ON emails(source, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_source_order_cursor
    ON emails(source, COALESCE(internal_date, received_at) DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_emails_account ON emails(account_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_to_addr ON emails(to_addr, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_to_addr_nocase
    ON emails(to_addr COLLATE NOCASE, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_received ON emails(received_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_imap_uid ON emails(imap_uid) WHERE imap_uid IS NOT NULL;

CREATE TABLE IF NOT EXISTS outbound_mail_jobs (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    from_addr TEXT NOT NULL,
    to_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    body_text TEXT,
    body_html TEXT,
    payload_json TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'processing', 'succeeded', 'failed', 'unsupported', 'superseded')
    ),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until INTEGER,
    provider_message_id TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbound_mail_jobs_ready
    ON outbound_mail_jobs (status, next_attempt_at, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_outbound_mail_jobs_request_hash
    ON outbound_mail_jobs (account_id, request_hash);
CREATE INDEX IF NOT EXISTS idx_outbound_mail_jobs_account
    ON outbound_mail_jobs (account_id, status, created_at);

CREATE TABLE IF NOT EXISTS outbound_attachments (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    storage_key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    job_id TEXT,
    consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbound_attachments_user
    ON outbound_attachments (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_outbound_attachments_job
    ON outbound_attachments (job_id);
CREATE INDEX IF NOT EXISTS idx_outbound_attachments_created
    ON outbound_attachments (created_at);
CREATE INDEX IF NOT EXISTS idx_outbound_attachments_consumed
    ON outbound_attachments (consumed_at) WHERE consumed_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS attachment_gc (
    storage_key TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachment_gc_updated ON attachment_gc(updated_at, storage_key);

CREATE TABLE IF NOT EXISTS gmail_reroute_idempotency (
    idempotency_key TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    job_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gmail_reroute_idempotency_pending
    ON gmail_reroute_idempotency (created_at) WHERE job_id = '';

CREATE TABLE IF NOT EXISTS aggregator_account_health (
    account_id TEXT PRIMARY KEY,
    label TEXT,
    source TEXT,
    username TEXT,
    user_managed INTEGER NOT NULL DEFAULT 0,
    last_sync_at INTEGER,
    last_error TEXT,
    error_kind TEXT,
    fail_count INTEGER NOT NULL DEFAULT 0,
    skip_until INTEGER,
    idle_alive INTEGER,
    poll_interval_seconds INTEGER,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS aggregator_daemon_heartbeat (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    started_at INTEGER,
    accounts_count INTEGER,
    socks5_egress TEXT,
    aggregator_version TEXT,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scheduled_locks (
    name TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    locked_until INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mail_accounts (
    id TEXT PRIMARY KEY, source_type TEXT NOT NULL, name TEXT, config_json TEXT,
    enabled INTEGER DEFAULT 1, last_sync_at INTEGER, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL DEFAULT 'readonly', allowed_sources TEXT, allowed_accounts TEXT,
    enabled INTEGER DEFAULT 1, created_at INTEGER, last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT,
    detail_json TEXT,
    ip TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs (actor, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs (action, created_at DESC);

CREATE TABLE IF NOT EXISTS backup_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'success', 'failed')),
    object_key TEXT,
    bytes INTEGER,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_backup_runs_started_at ON backup_runs (started_at DESC);
CREATE INDEX IF NOT EXISTS idx_backup_runs_status ON backup_runs (status, started_at DESC);
`;
