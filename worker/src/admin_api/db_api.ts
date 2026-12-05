import type { Context } from "hono";
import type { DatabaseStatus } from "@one-mail/shared";
import { CONSTANTS } from "../constants";
import { getSettingStrict, saveSetting } from "../core/settings.ts";
import { ensureTableColumns } from "../core/db_schema.ts";
import { ensureSendMailLimitReservationSchema } from "../mails_api/send_mail_limit_utils";
import { ensureProviderIdentitySchema, PROVIDER_IDENTITY_INDEX_STATEMENTS } from "../unified/schema";
import { isShardMode, viewD1Quota } from "../core/d1_quota.ts";
import { initializeShardSchema } from "../unified/shard_schema.ts";
import { ensureAccountLifecycleTable } from "../unified/account_lifecycle_schema.ts";
import { ensureOutboundSendSchema } from "../unified/outbound_schema.ts";

const DB_INIT_QUERIES = `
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
CREATE INDEX IF NOT EXISTS idx_emails_source ON emails(source);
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
    payload_json TEXT,
    request_hash TEXT NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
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
CREATE INDEX IF NOT EXISTS idx_outbound_pending
    ON outbound_mail_jobs (status, next_attempt_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_outbound_request_hash
    ON outbound_mail_jobs (account_id, request_hash);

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
`

const UNIFIED_USAGE_INDEXES = [
    ['idx_emails_order_received', 'emails(COALESCE(internal_date, received_at) DESC)'],
    ['idx_emails_read_received', 'emails(is_read, received_at DESC)'],
    ['idx_emails_star_received', 'emails(is_starred, received_at DESC)'],
    ['idx_emails_to_order_received', 'emails(to_addr, COALESCE(internal_date, received_at) DESC)'],
    ['idx_emails_to_read_received', 'emails(to_addr, is_read, received_at DESC)'],
    ['idx_emails_to_star_received', 'emails(to_addr, is_starred, received_at DESC)'],
    // to_addr 是地址语义，读路径用 COLLATE NOCASE 比较。没有这个索引，
    // 大小写不敏感的查询会退化成 emails 全表扫描，而 D1 按 rows_read 计费。
    ['idx_emails_to_addr_nocase', 'emails(to_addr COLLATE NOCASE, received_at DESC)'],
] as const;
const UNIFIED_USAGE_INDEX_STATEMENTS = UNIFIED_USAGE_INDEXES.map(([name, expression]) =>
    'CREATE INDEX IF NOT EXISTS ' + name + ' ON ' + expression);
const EMAIL_MIGRATION_INDEXES = new Set([
    ...DB_INIT_QUERIES.split(';'), ...UNIFIED_USAGE_INDEX_STATEMENTS, ...PROVIDER_IDENTITY_INDEX_STATEMENTS,
].flatMap(sql => {
    const match = sql.match(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+([a-z_]+)\s+ON\s+emails\s*\(/i);
    return match ? [match[1]] : [];
}));

// Maintenance must leave room for ingestion. This is a conservative guard for
// bulk email-index creation, not an authoritative account-wide quota ledger.
const MIGRATION_WRITE_CEILING = 70_000;

async function checkIndexWriteBudget(c: Context<HonoCustomType>): Promise<Response | null> {
    const { results } = await c.env.DB.prepare(
        `SELECT type, name FROM sqlite_schema WHERE tbl_name = 'emails'
         AND type IN ('table', 'index') LIMIT 128`,
    ).all<{ type: string; name: string }>();
    if (!results.some(row => row.type === 'table')) return null;
    const existing = new Set(results.map(row => row.name));
    const pending = [...EMAIL_MIGRATION_INDEXES].filter(name => !existing.has(name));
    if (!pending.length) return null;

    const quota = await viewD1Quota(c.env);
    const available = Math.max(0, MIGRATION_WRITE_CEILING - quota.rows_written);
    // Count only far enough to prove that the index build exceeds the budget.
    // Budget every sampled row for every index, including partial indexes.
    // This conservative model is not an exact D1 billed-row count.
    const limit = Math.max(1, Math.floor(available / pending.length) - 1);
    const row = await c.env.DB.prepare(
        'SELECT COUNT(*) AS count FROM (SELECT 1 FROM emails LIMIT ?)',
    ).bind(limit).first<{ count: number }>();
    if (!row || !Number.isSafeInteger(row.count) || row.count < 0) {
        throw new Error('Invalid email count during migration preflight');
    }
    const estimated = (row.count + 2) * pending.length;
    if (estimated <= available) return null;
    return c.json({
        error: 'Email index repair exceeds the remaining maintenance write budget. Build the pending indexes in budgeted maintenance steps, then retry migration.',
        code: 'D1_MIGRATION_WRITE_BUDGET',
        pending_indexes: pending,
        index_write_estimate: estimated,
        estimate_capped: row.count === limit,
        available_write_rows: available,
        quota_confidence: quota.confidence,
    }, 409);
}

// Keep the set of application tables tied to the initialization contract. The
// metadata query has a fixed bound and never reads mail or account rows.
const DB_APPLICATION_TABLES = Array.from(
    DB_INIT_QUERIES.matchAll(/CREATE TABLE IF NOT EXISTS ([a-z_]+)/g),
    ([, name]) => name,
);
const DB_TABLE_STATUS_QUERY = `SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name IN (${DB_APPLICATION_TABLES.map(() => '?').join(',')})
    LIMIT ${DB_APPLICATION_TABLES.length}`;

async function readDatabaseStatus(c: Context<HonoCustomType>): Promise<DatabaseStatus> {
    let tables: Set<string>;
    try {
        const { results } = await c.env.DB.prepare(DB_TABLE_STATUS_QUERY)
            .bind(...DB_APPLICATION_TABLES).all<{ name: string }>();
        tables = new Set(results.map(row => row.name));
    } catch (cause) {
        throw new Error("Failed to inspect database schema", { cause });
    }
    const version = tables.has('settings')
        ? await getSettingStrict(c, CONSTANTS.DB_VERSION_KEY) || null
        : null;
    return {
        need_initialization: tables.size === 0,
        need_migration: tables.size > 0 && version !== CONSTANTS.DB_VERSION,
        current_db_version: version,
        code_db_version: CONSTANTS.DB_VERSION,
    };
}

async function ensureLegacyColumns(db: D1Database): Promise<void> {
    // Version settings can be absent after an interrupted/old deployment. Use
    // the actual table shape rather than assuming the version is authoritative.
    await ensureTableColumns(db, 'address', [['password', 'TEXT'], ['source_meta', 'TEXT']]);
    await ensureTableColumns(db, 'raw_mails', [['metadata', 'TEXT'], ['raw_blob', 'BLOB'], ['unified_id', 'TEXT']]);
    await db.batch([
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_address_source_meta ON address(source_meta)`),
        // 归属作用域按地址名大小写不敏感匹配（address.name 保留原始大小写）。
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_address_name_nocase ON address(name COLLATE NOCASE)`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_raw_mails_message_id ON raw_mails(message_id)`),
    ]);
    await ensureTableColumns(db, 'raw_mails', [['mirror_pending', 'INTEGER NOT NULL DEFAULT 0']]);
    await db.batch([
        db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_raw_mails_unified_id_uq
            ON raw_mails(unified_id) WHERE unified_id IS NOT NULL`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_raw_mails_mirror_pending
            ON raw_mails(id) WHERE mirror_pending = 1`),
    ]);
}

async function ensureSendboxSourceSchema(db: D1Database): Promise<void> {
    await ensureTableColumns(db, 'sendbox', [['source', 'TEXT'], ['channel', 'TEXT'], ['provider_message_id', 'TEXT']]);
    await db.batch([
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_sendbox_source ON sendbox(source)`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_sendbox_address_source ON sendbox(address, source)`),
    ]);
}

async function ensurePasskeySchema(db: D1Database): Promise<void> {
    const duplicates = await db.prepare(
        `SELECT passkey_id, COUNT(*) AS duplicate_count
         FROM user_passkeys
         GROUP BY passkey_id
         HAVING COUNT(*) > 1
         LIMIT 1`
    ).all<{ passkey_id: string; duplicate_count: number }>();
    const duplicate = duplicates.results?.[0];
    if (duplicate) {
        throw new Error(
            `passkey_id uniqueness migration blocked by duplicate credential ${duplicate.passkey_id}`,
        );
    }
    await db.prepare(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_user_passkeys_passkey_id
         ON user_passkeys(passkey_id)`,
    ).run();
}

async function ensurePop3Columns(db: D1Database): Promise<string[]> {
    const changes = await ensureTableColumns(db, 'user_mail_accounts', [
        ['use_ssl', 'INTEGER DEFAULT 1'],
        ['pop3_host', 'TEXT'],
        ['pop3_port', 'INTEGER'],
        ['pop3_ssl', 'INTEGER'],
        ['pop3_use_stls', 'INTEGER DEFAULT 0'],
        ['smtp_host', 'TEXT'],
        ['smtp_port', 'INTEGER'],
        ['smtp_ssl', 'INTEGER DEFAULT 1'],
        ['proxy_policy', "TEXT DEFAULT 'auto'"],
        ['aliases_json', 'TEXT'],
    ]);
    await db.batch([
        db.prepare(`UPDATE user_mail_accounts SET use_ssl = 1 WHERE use_ssl IS NULL`),
        db.prepare(`UPDATE user_mail_accounts SET pop3_use_stls = 0 WHERE pop3_use_stls IS NULL`),
    ]);
    return changes.map(name => `user_mail_accounts.${name}`);
}

async function ensureUnifiedColumns(db: D1Database): Promise<string[]> {
    const changes = await ensureTableColumns(db, 'emails', [['is_starred', 'INTEGER DEFAULT 0']]);
    await db.batch(UNIFIED_USAGE_INDEX_STATEMENTS.map(sql => db.prepare(sql)));
    return changes.map(name => `emails.${name}`);
}

function initQuery() {
    return DB_INIT_QUERIES.replace(/[\r\n]/g, "")
        .split(";")
        .map((query) => query.trim())
        .join(";\n");
}

/**
 * Brings the actual table shape up to date and reports the column additions that
 * drive the version-bump decision.
 *
 * Initialize and migrate must run the exact same ordered repairs: a deployment
 * can be interrupted at any point, and CREATE TABLE never adds columns to a
 * table that already exists, so both entry points repair the real schema rather
 * than trusting the version marker. Sharing one sequence keeps the two paths
 * from drifting apart; column-dependent indexes are created by the repair that
 * adds their column, after the column.
 *
 * The returned list is deliberately partial: it reports only the repairs that
 * yield an additive column set (pop3 / unified / provider-identity / outbound),
 * which is what `migrate` uses to decide whether to re-stamp the version. The
 * remaining repairs (legacy columns, table-shape and index repairs) run
 * unconditionally and report nothing — they are idempotent and must not by
 * themselves force a version bump.
 */
async function repairSchema(db: D1Database): Promise<string[]> {
    // CREATE IF NOT EXISTS is safe for both a fresh and an existing D1.
    await db.exec(initQuery());
    await ensureLegacyColumns(db);
    await ensureSendboxSourceSchema(db);
    await ensurePasskeySchema(db);
    await ensureAccountLifecycleTable(db);
    const changes = await ensurePop3Columns(db);
    changes.push(...await ensureUnifiedColumns(db));
    changes.push(...await ensureProviderIdentitySchema(db));
    await ensureSendMailLimitReservationSchema(db);
    changes.push(...await ensureOutboundSendSchema(db));
    return changes;
}

export default {
    initialize: async (c: Context<HonoCustomType>) => {
        if (isShardMode(c.env)) {
            await initializeShardSchema(c.env.DB);
            return c.json({ message: "Shard database initialized" });
        }
        const { current_db_version: version } = await readDatabaseStatus(c);
        const budgetError = await checkIndexWriteBudget(c);
        if (budgetError) return budgetError;
        await repairSchema(c.env.DB);
        if (version) {
            return c.json({ message: "Database already initialized" });
        }
        await saveSetting(c, CONSTANTS.DB_VERSION_KEY, CONSTANTS.DB_VERSION);
        return c.json({ message: "Database initialized" });
    },
    migrate: async (c: Context<HonoCustomType>) => {
        if (isShardMode(c.env)) {
            await initializeShardSchema(c.env.DB);
            return c.json({ success: true, message: "Shard database migrated" });
        }
        const { current_db_version: version } = await readDatabaseStatus(c);
        const budgetError = await checkIndexWriteBudget(c);
        if (budgetError) return budgetError;
        const changes = await repairSchema(c.env.DB);
        if (version != CONSTANTS.DB_VERSION || changes.length > 0) {
            await saveSetting(c, CONSTANTS.DB_VERSION_KEY, CONSTANTS.DB_VERSION);
            return c.json({
                success: true,
                message: "Database migrated"
            });
        }
        return c.json({
            success: true,
            message: "Database does not need migration"
        });
    },
    getVersion: async (c: Context<HonoCustomType>) => {
        if (isShardMode(c.env)) {
            return c.json({
                need_initialization: false,
                need_migration: false,
                current_db_version: "shard",
                code_db_version: CONSTANTS.DB_VERSION,
            });
        }
        return c.json(await readDatabaseStatus(c));
    },
}
