/**
 * outbound_schema.ts — Shape-driven, idempotent schema repair for
 * external-account outbound sending (docs/send-mail-external-accounts.md).
 *
 * - Ensures the `can_send` column on `user_mail_accounts` (default 0).
 * - Creates `outbound_mail_jobs` with its indexes for the claim/execute/report
 *   pipeline shared by the Worker and the aggregator.
 *
 * Called from both db_api.initialize and db_api.migrate so fresh and existing
 * databases converge to the same shape regardless of deployment order.
 */

const OUTBOUND_MAIL_JOBS_DDL = `CREATE TABLE IF NOT EXISTS outbound_mail_jobs (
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
)`;

const OUTBOUND_MAIL_JOBS_INDEXES = [
    `CREATE INDEX IF NOT EXISTS idx_outbound_mail_jobs_ready
        ON outbound_mail_jobs (status, next_attempt_at, created_at)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_outbound_mail_jobs_request_hash
        ON outbound_mail_jobs (account_id, request_hash)`,
    `CREATE INDEX IF NOT EXISTS idx_outbound_mail_jobs_account
        ON outbound_mail_jobs (account_id, status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_outbound_mail_jobs_terminal
        ON outbound_mail_jobs (COALESCE(completed_at, updated_at))
        WHERE status IN ('succeeded', 'failed', 'unsupported', 'superseded')`,
];

const OUTBOUND_ATTACHMENTS_DDL = `CREATE TABLE IF NOT EXISTS outbound_attachments (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    storage_key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    job_id TEXT,
    consumed_at INTEGER
)`;

const OUTBOUND_ATTACHMENTS_INDEXES = [
    `CREATE INDEX IF NOT EXISTS idx_outbound_attachments_user
        ON outbound_attachments (user_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_outbound_attachments_job
        ON outbound_attachments (job_id)`,
    `CREATE INDEX IF NOT EXISTS idx_outbound_attachments_created
        ON outbound_attachments (created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_outbound_attachments_consumed
        ON outbound_attachments (consumed_at) WHERE consumed_at IS NOT NULL`,
];

/**
 * Shape-driven schema repair: adds `can_send` to `user_mail_accounts` and
 * creates `outbound_mail_jobs` + `outbound_attachments` (with their indexes) if
 * they do not yet exist. Returns the list of column/table names that were added
 * so the caller can decide whether to bump db_version.
 */
export async function ensureOutboundSendSchema(db: D1Database): Promise<string[]> {
    const changes: string[] = [];

    // Add can_send column to user_mail_accounts (design doc §4.2).
    {
        const tableInfo = await db.prepare(`PRAGMA table_info(user_mail_accounts)`).all<{ name: string }>();
        const columns = new Set((tableInfo.results || []).map((row: { name: string }) => row.name));
        if (!columns.has("can_send")) {
            try {
                await db.prepare(`ALTER TABLE user_mail_accounts ADD COLUMN can_send INTEGER NOT NULL DEFAULT 0`).run();
                changes.push("user_mail_accounts.can_send");
            } catch (error) {
                // Two admin requests may race; duplicate-column means the peer
                // already completed this repair.
                if (!String(error).toLowerCase().includes("duplicate column")) {
                    throw error;
                }
            }
        }
    }

    // Create the outbound tables (design doc §4.1 plus pending-send uploads).
    // One metadata read answers both existence checks, and one batch creates
    // every index, so the free-plan request budget is not spent per object.
    const existing = new Set(
        ((await db.prepare(
            `SELECT name FROM sqlite_master
              WHERE type = 'table' AND name IN ('outbound_mail_jobs', 'outbound_attachments')`,
        ).all<{ name: string }>()).results || []).map((row) => row.name),
    );
    if (!existing.has("outbound_mail_jobs")) {
        await db.prepare(OUTBOUND_MAIL_JOBS_DDL).run();
        changes.push("outbound_mail_jobs");
    }
    if (!existing.has("outbound_attachments")) {
        await db.prepare(OUTBOUND_ATTACHMENTS_DDL).run();
        changes.push("outbound_attachments");
    }

    const indexStatements = [...OUTBOUND_MAIL_JOBS_INDEXES, ...OUTBOUND_ATTACHMENTS_INDEXES]
        .map((sql) => db.prepare(sql));
    await db.batch(indexStatements);

    return changes;
}