import { ensureProviderIdentitySchema } from "./schema.ts";
import { ACCOUNT_LIFECYCLE_INIT_SQL } from "./account_lifecycle_schema.ts";
import {
    ATTACHMENT_DELETE_GC_TRIGGER_SQL,
    ATTACHMENT_DELETE_GC_TRIGGER_NAME,
    ensureAttachmentGcStorageKeySchema,
} from "./attachment_gc_schema.ts";

/**
 * Thin-shard D1: emails + folders + mutation jobs + locks. No users/settings.
 * ingest has no settings dependency; retention uses scheduled_locks only.
 */
export const SHARD_INIT_SQL = `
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
CREATE INDEX IF NOT EXISTS idx_emails_to_addr_nocase ON emails(to_addr COLLATE NOCASE, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_read_received ON emails(received_at DESC) WHERE is_read = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_imap_uid ON emails(imap_uid) WHERE imap_uid IS NOT NULL;
CREATE TABLE IF NOT EXISTS attachment_gc (
    storage_key TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS scheduled_locks (
    name TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    locked_until INTEGER NOT NULL
);
${ACCOUNT_LIFECYCLE_INIT_SQL}
`;

const LEGACY_EMAIL_INDEXES = [
    "idx_emails_account_sortkey",
    "idx_emails_source",
    "idx_emails_order_received",
    "idx_emails_to_order_received",
    "idx_emails_account",
    "idx_emails_to_addr",
    "idx_emails_to_order_cursor",
    "idx_emails_to_read_received",
    "idx_emails_to_star_received",
    "idx_emails_star_received",
    "idx_emails_account_folder_order_cursor",
    "idx_emails_provider_thread",
    "idx_emails_attachments_order_cursor",
    "idx_emails_is_starred",
    "idx_emails_received",
    "idx_emails_source_received",
] as const;

const LEGACY_INDEX_SQL_LIST = [...LEGACY_EMAIL_INDEXES, "idx_emails_read_received"]
    .map((name) => `'${name}'`)
    .join(", ");

const toExecScript = (sql: string): string =>
    sql.replace(/[\r\n]/g, " ").split(";").map((part) => part.trim()).filter(Boolean).join(";\n");

export const initializeShardSchema = async (db: D1Database): Promise<void> => {
    try {
        await db.exec(toExecScript(SHARD_INIT_SQL));
        const { results: existingIndexes } = await db.prepare(
            `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'emails'
             AND name IN (${LEGACY_INDEX_SQL_LIST})`,
        ).all<{ name: string; sql: string | null }>();
        const idxMap = new Map((existingIndexes ?? []).map((r) => [r.name, (r.sql ?? "").toUpperCase()]));
        const shardDropStmts: D1PreparedStatement[] = [];
        for (const legacy of LEGACY_EMAIL_INDEXES) {
            if (idxMap.has(legacy)) shardDropStmts.push(db.prepare(`DROP INDEX IF EXISTS ${legacy}`));
        }
        const readIdxSql = idxMap.get("idx_emails_read_received") ?? "";
        if (idxMap.has("idx_emails_read_received") && !readIdxSql.includes("WHERE")) {
            shardDropStmts.push(
                db.prepare(`DROP INDEX IF EXISTS idx_emails_read_received`),
                db.prepare(`CREATE INDEX IF NOT EXISTS idx_emails_read_received ON emails(received_at DESC) WHERE is_read = 1`),
            );
        }
        if (shardDropStmts.length) await db.batch(shardDropStmts);
        await ensureAttachmentGcStorageKeySchema(db);
        // The legacy table may still use r2_key. Create dependent indexes and
        // triggers only after the locator column has been repaired. The trigger
        // SQL is multiline: db.exec() would split it at every newline, so these
        // must go through prepared statements in one batch (see
        // ensureProviderIdentitySchema for the same pattern).
        await db.batch([
            db.prepare(`CREATE INDEX IF NOT EXISTS idx_attachment_gc_updated ON attachment_gc(updated_at, storage_key)`),
            db.prepare(`DROP TRIGGER IF EXISTS trg_emails_attachment_gc_after_delete`),
            db.prepare(`DROP TRIGGER IF EXISTS ${ATTACHMENT_DELETE_GC_TRIGGER_NAME}`),
            db.prepare(ATTACHMENT_DELETE_GC_TRIGGER_SQL),
        ]);
        await ensureProviderIdentitySchema(db);
    } catch (cause) {
        throw new Error("Shard schema initialization failed", { cause });
    }
};
