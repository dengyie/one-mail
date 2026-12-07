import { ensureMailMutationSchema } from "./mutation_schema";
import { ensureTableColumns } from "../core/db_schema.ts";
import {
    ATTACHMENT_DELETE_GC_TRIGGER_SQL,
    ATTACHMENT_DELETE_GC_TRIGGER_NAME,
    ensureAttachmentGcStorageKeySchema,
} from "./attachment_gc_schema.ts";

const PROVIDER_IDENTITY_COLUMNS: Array<[string, string]> = [
    ["provider", "TEXT"],
    ["source_folder", "TEXT"],
    ["source_folder_id", "TEXT"],
    ["provider_message_id", "TEXT"],
    ["provider_thread_id", "TEXT"],
    ["message_id_header", "TEXT"],
    ["in_reply_to", "TEXT"],
    ["references_json", "TEXT"],
    ["has_attachments", "INTEGER"],
    ["source_key", "TEXT"],
    ["sync_version", "INTEGER"],
    // Recipient/alias exposure: to_addr stays the connected mailbox address;
    // these columns record who the message was actually addressed to.
    ["recipient_addrs_json", "TEXT"],
    ["delivered_to", "TEXT"],
    ["alias_addr", "TEXT"],
];

export const PROVIDER_IDENTITY_INDEX_STATEMENTS = [
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_source_key_uq
        ON emails(source_key) WHERE source_key IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_provider_message_uq
        ON emails(account_id, provider, provider_message_id)
        WHERE account_id IS NOT NULL
          AND provider IS NOT NULL
          AND provider_message_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_emails_order_cursor
        ON emails(COALESCE(internal_date, received_at) DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_emails_account_order_cursor
        ON emails(account_id, COALESCE(internal_date, received_at) DESC, id DESC)`,
    // to_addr 是地址语义，读路径用 COLLATE NOCASE 比较。没有这个索引，
    // 大小写不敏感的查询会退化成 emails 全表扫描，而 D1 按 rows_read 计费。
    `CREATE INDEX IF NOT EXISTS idx_emails_to_addr_nocase
        ON emails(to_addr COLLATE NOCASE, received_at DESC)`,
    // Alias lookups are address semantics too. The partial index keeps the
    // common NULL-alias rows out and supports NOCASE equality lookups.
    `CREATE INDEX IF NOT EXISTS idx_emails_alias_addr_nocase
        ON emails(alias_addr COLLATE NOCASE, received_at DESC)
        WHERE alias_addr IS NOT NULL`,
    // 与上面的 order_cursor 家族同形：source 单列索引无法提供 ORDER BY 有序性，
    // 任何 source 过滤的列表查询都会退化成全表扫描 + 排序。
    `CREATE INDEX IF NOT EXISTS idx_emails_source_order_cursor
        ON emails(source, COALESCE(internal_date, received_at) DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_emails_unpurged_body
        ON emails(COALESCE(internal_date, received_at))
        WHERE (is_starred IS NULL OR is_starred = 0)
          AND (html_body IS NOT NULL OR text_body != '[Body purged for retention]')`,
    `CREATE INDEX IF NOT EXISTS idx_emails_starred_order_cursor
        ON emails(COALESCE(internal_date, received_at) DESC, id DESC)
        WHERE is_starred = 1`,
    `CREATE INDEX IF NOT EXISTS idx_emails_attachments_order_cursor
        ON emails(COALESCE(internal_date, received_at) DESC, id DESC)
        WHERE has_attachments = 1`,
    `CREATE INDEX IF NOT EXISTS idx_emails_alias_meta
        ON emails(account_id, alias_addr COLLATE NOCASE)
        WHERE alias_addr IS NOT NULL AND alias_addr != ''`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_account_folders_provider_id_uq
        ON mail_account_folders(mail_account_id, provider, provider_folder_id)
        WHERE provider_folder_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_account_folders_canonical_uq
        ON mail_account_folders(mail_account_id, provider, canonical_name)
        WHERE provider_folder_id IS NULL`,
    `CREATE INDEX IF NOT EXISTS idx_mail_account_folders_account_type
        ON mail_account_folders(mail_account_id, folder_type, canonical_name)`,
    `CREATE INDEX IF NOT EXISTS idx_mail_account_folders_spam
        ON mail_account_folders(mail_account_id, canonical_name)
        WHERE folder_type = 'spam'`,
];

const runStatement = async (db: D1Database, sql: string): Promise<void> => {
    await db.prepare(sql).run();
};

/**
 * Bring both fresh and legacy D1 databases to the provider identity schema.
 *
 * This helper is intentionally shape-driven rather than version-driven. A stale
 * or prematurely bumped db_version must never make the Worker assume columns or
 * indexes exist when they do not.
 */
export async function ensureProviderIdentitySchema(db: D1Database): Promise<string[]> {
    const columns = await ensureTableColumns(db, 'emails', PROVIDER_IDENTITY_COLUMNS);
    const changes = columns.map(name => `emails.${name}`);

    // Only run full-table backfills when upgrading an older table that just
    // received new provider identity columns (avoids 90k+ rows_read on every migrate).
    if (columns.length > 0) {
        const backfills = [
            `UPDATE emails
                SET source_key = imap_uid
              WHERE source_key IS NULL AND imap_uid IS NOT NULL`,
            `UPDATE emails
                SET provider = CASE
                    WHEN source = 'cf_routing' THEN 'native'
                    WHEN imap_uid LIKE 'graph:%' THEN 'graph'
                    WHEN imap_uid LIKE 'pop3:%' THEN 'pop3'
                    WHEN imap_uid IS NOT NULL THEN 'imap'
                    ELSE provider
                END
              WHERE provider IS NULL AND (source = 'cf_routing' OR imap_uid IS NOT NULL)`,
            `UPDATE emails
                SET source_folder = 'INBOX', sync_version = COALESCE(sync_version, 1)
              WHERE source = 'cf_routing' AND source_folder IS NULL`,
        ];
        await db.batch(backfills.map(sql => db.prepare(sql)));
    }

    const existingTables = await db.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('mail_account_folders', 'attachment_gc')`,
    ).all<{ name: string }>();
    const tableNames = new Set(existingTables.results.map(row => row.name));
    if (!tableNames.has("mail_account_folders")) changes.push("mail_account_folders");

    // Folder names are metadata. Provider folders (Graph today, future Gmail
    // adapters) key by provider_folder_id so renames do not create a new row.
    // IMAP/POP3 have no provider folder id and key by canonical mailbox name.
    await runStatement(db, `CREATE TABLE IF NOT EXISTS mail_account_folders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mail_account_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_folder_id TEXT,
        canonical_name TEXT NOT NULL,
        display_name TEXT,
        folder_type TEXT NOT NULL CHECK (
            folder_type IN ('inbox', 'sent', 'drafts', 'archive', 'trash', 'spam', 'custom')
        ),
        uidvalidity INTEGER,
        last_cursor TEXT,
        last_sync_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    )`);

    await db.batch(PROVIDER_IDENTITY_INDEX_STATEMENTS.map(sql => db.prepare(sql)));

    // Mutation jobs are part of the same unified-mail schema lifecycle. Keep
    // admin initialize/migrate shape-driven even if the deploy migration was
    // skipped in a custom installation.
    await ensureMailMutationSchema(db);
    // Inspect before CREATE so fresh/current tables do not pay for a
    // no-op CREATE followed by a second shape query. Legacy tables are
    // repaired before any dependent index or trigger is created.
    await ensureAttachmentGcStorageKeySchema(db, tableNames.has("attachment_gc"));
    await db.batch([db.prepare(`CREATE TABLE IF NOT EXISTS attachment_gc (
        storage_key TEXT PRIMARY KEY,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    )`), db.prepare(`CREATE INDEX IF NOT EXISTS idx_attachment_gc_updated ON attachment_gc(updated_at, storage_key)`),
        db.prepare("DROP TRIGGER IF EXISTS trg_emails_attachment_gc_after_delete"),
        db.prepare(`DROP TRIGGER IF EXISTS ${ATTACHMENT_DELETE_GC_TRIGGER_NAME}`),
        db.prepare(ATTACHMENT_DELETE_GC_TRIGGER_SQL)]);

    return changes;
}
