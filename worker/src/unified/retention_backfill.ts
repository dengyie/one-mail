/**
 * Resumable rowid-cursor retention backfills and bounded folder/emergency cleanup.
 * Split out from retention.ts to keep both modules concise and under line limits.
 */
import { isShardMode } from "../core/d1_quota.ts";
import { compressHtmlBody, HTML_GZ_PREFIX, MIN_HTML_COMPRESS_CHARS } from "./html_body_codec.ts";
import { stripHtmlToText } from "./verifcode.ts";

const HEADERS_BACKFILL_DONE_KEY = "one-mail:retention:headers-backfill-done";
const HEADERS_CURSOR_KEY = "one-mail:retention:headers-cursor-rowid";
const HTML_GZ_DONE_KEY = "one-mail:retention:html-gz-backfill-done";
const HTML_GZ_CURSOR_KEY = "one-mail:retention:html-gz-cursor-rowid";
const HTML_GZ_BATCH_CHUNK = 25;

const SPAM_TRASH_FOLDER_NAMES = [
    "trash",
    "deleted",
    "deleted items",
    "deleted messages",
    "spam",
    "junk",
    "junk mail",
    "junk e-mail",
    "junk email",
    "垃圾邮件",
    "垃圾信件",
    "垃圾郵件",
    "垃圾電郵",
    "[gmail]/trash",
    "[gmail]/spam",
] as const;

const positiveInt = (value: number, fallback: number): number =>
    Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

const resultChanges = (result: D1Result<unknown>): number =>
    Number((result.meta as { changes?: number } | undefined)?.changes ?? 0);

const cutoffEpochMs = (days: number, nowMs: number): number =>
    nowMs - positiveInt(days, 30) * 24 * 60 * 60 * 1000;

const parseCursor = (raw: string | null | undefined): number => {
    const parsed = Number(raw || 0);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
};

const isMissingFoldersTable = (error: unknown): boolean =>
    /no such table:\s*(?:[A-Za-z0-9_]+\.)?mail_account_folders\b/i.test(String(error));

export async function purgeLegacyEmailHeaders(
    env: Bindings,
    batchLimit: number = 1000,
    maxBatches: number = 5,
): Promise<{ purged: number; limited: boolean; skipped?: boolean }> {
    if (env.KV && await env.KV.get(HEADERS_BACKFILL_DONE_KEY) === "1") {
        return { purged: 0, limited: false, skipped: true };
    }
    const safeBatchLimit = positiveInt(batchLimit, 1000);
    const safeMaxBatches = positiveInt(maxBatches, 5);
    let cursor = parseCursor(env.KV ? await env.KV.get(HEADERS_CURSOR_KEY) : null);
    let totalPurged = 0;
    let batches = 0;
    let eof = false;

    while (batches < safeMaxBatches) {
        const { results } = await env.DB.prepare(
            `SELECT rowid, headers_json IS NOT NULL AS needs_clear
               FROM emails
              WHERE rowid > ?
              ORDER BY rowid ASC
              LIMIT ?`,
        ).bind(cursor, safeBatchLimit).all<{ rowid: number; needs_clear: number }>();
        const rows = results ?? [];
        if (rows.length === 0) {
            eof = true;
            break;
        }
        const clearIds = rows
            .filter((row) => Number(row.needs_clear) === 1 && Number.isSafeInteger(Number(row.rowid)))
            .map((row) => Number(row.rowid));
        if (clearIds.length > 0) {
            const { meta } = await env.DB.prepare(
                `UPDATE emails SET headers_json = NULL WHERE rowid IN (SELECT value FROM json_each(?))`,
            ).bind(JSON.stringify(clearIds)).run();
            totalPurged += resultChanges({ meta } as D1Result<unknown>);
        }
        cursor = Number(rows[rows.length - 1].rowid);
        batches += 1;
        if (rows.length < safeBatchLimit) {
            eof = true;
            break;
        }
    }

    if (env.KV) {
        if (cursor > 0) await env.KV.put(HEADERS_CURSOR_KEY, String(cursor));
        if (eof) await env.KV.put(HEADERS_BACKFILL_DONE_KEY, "1");
    }
    return {
        purged: totalPurged,
        limited: !eof && batches >= safeMaxBatches,
    };
}

export async function compressLegacyHtmlBodies(
    env: Bindings,
    batchLimit: number = 100,
    maxBatches: number = 2,
): Promise<{ compressed: number; limited: boolean; skipped?: boolean }> {
    if (env.KV && await env.KV.get(HTML_GZ_DONE_KEY) === "1") {
        return { compressed: 0, limited: false, skipped: true };
    }
    const safeBatchLimit = Math.min(positiveInt(batchLimit, 100), 250);
    const safeMaxBatches = positiveInt(maxBatches, 2);
    let cursor = parseCursor(env.KV ? await env.KV.get(HTML_GZ_CURSOR_KEY) : null);
    let totalCompressed = 0;
    let batches = 0;
    let eof = false;

    while (batches < safeMaxBatches) {
        const { results } = await env.DB.prepare(
            `SELECT rowid, text_body, html_body
               FROM emails
              WHERE rowid > ?
              ORDER BY rowid ASC
              LIMIT ?`,
        ).bind(cursor, safeBatchLimit).all<{ rowid: number; text_body: string | null; html_body: string | null }>();
        const rows = results ?? [];
        if (rows.length === 0) {
            eof = true;
            break;
        }

        const updates: D1PreparedStatement[] = [];
        for (const row of rows) {
            const html = row.html_body;
            if (typeof html !== "string" || html.startsWith(HTML_GZ_PREFIX) || html.length < MIN_HTML_COMPRESS_CHARS) {
                continue;
            }
            const compressed = await compressHtmlBody(html);
            if (!compressed || !compressed.startsWith(HTML_GZ_PREFIX) || compressed.length >= html.length) {
                continue;
            }
            const fallbackText = !row.text_body || !row.text_body.trim()
                ? stripHtmlToText(html).slice(0, 65536)
                : null;
            updates.push(
                env.DB.prepare(
                    `UPDATE emails
                        SET html_body = ?,
                            text_body = COALESCE(NULLIF(trim(text_body), ''), ?)
                      WHERE rowid = ?`,
                ).bind(compressed, fallbackText, Number(row.rowid)),
            );
        }

        for (let i = 0; i < updates.length; i += HTML_GZ_BATCH_CHUNK) {
            const chunk = updates.slice(i, i + HTML_GZ_BATCH_CHUNK);
            const batchRes = await env.DB.batch(chunk);
            for (const item of batchRes) totalCompressed += resultChanges(item as D1Result<unknown>);
        }

        cursor = Number(rows[rows.length - 1].rowid);
        batches += 1;
        if (rows.length < safeBatchLimit) {
            eof = true;
            break;
        }
    }

    if (env.KV) {
        if (cursor > 0) await env.KV.put(HTML_GZ_CURSOR_KEY, String(cursor));
        if (eof) await env.KV.put(HTML_GZ_DONE_KEY, "1");
    }
    return {
        compressed: totalCompressed,
        limited: !eof && batches >= safeMaxBatches,
    };
}

export async function cleanupSpamTrashEmails(
    env: Bindings,
    days: number = 30,
    batchLimit: number = 500,
    maxBatches: number = 4,
): Promise<{ deleted: number; limited: boolean }> {
    const cutoff = cutoffEpochMs(days, Date.now());
    const safeBatchLimit = positiveInt(batchLimit, 500);
    const safeMaxBatches = positiveInt(maxBatches, 4);
    const namePlaceholders = SPAM_TRASH_FOLDER_NAMES.map(() => "?").join(", ");
    const nameOnlyPredicate = `lower(COALESCE(source_folder, '')) IN (${namePlaceholders})`;
    const withFoldersPredicate = `(EXISTS (
        SELECT 1 FROM mail_account_folders f
         WHERE f.mail_account_id = emails.account_id
           AND f.folder_type IN ('trash', 'spam')
           AND lower(f.canonical_name) = lower(COALESCE(emails.source_folder, ''))
    ) OR ${nameOnlyPredicate})`;

    let useFoldersTable = !isShardMode(env);
    let total = 0;
    let deleted = 0;
    let batches = 0;

    while (batches < safeMaxBatches) {
        const folderPredicate = useFoldersTable ? withFoldersPredicate : nameOnlyPredicate;
        const sql = `DELETE FROM emails
            WHERE rowid IN (
                SELECT rowid FROM emails
                 WHERE COALESCE(internal_date, received_at) < ?
                   AND (is_starred IS NULL OR is_starred = 0)
                   AND ${folderPredicate}
                 LIMIT ?
            )`;
        try {
            const { meta } = await env.DB.prepare(sql)
                .bind(cutoff, ...SPAM_TRASH_FOLDER_NAMES, safeBatchLimit)
                .run();
            deleted = resultChanges({ meta } as D1Result<unknown>);
        } catch (error) {
            if (useFoldersTable && isMissingFoldersTable(error)) {
                useFoldersTable = false;
                continue;
            }
            throw error;
        }
        total += deleted;
        batches += 1;
        if (deleted < safeBatchLimit) break;
    }

    return {
        deleted: total,
        limited: batches >= safeMaxBatches && deleted >= safeBatchLimit,
    };
}

export async function cleanupOldPurgedEmails(
    env: Bindings,
    days: number = 180,
    batchLimit: number = 500,
    maxBatches: number = 4,
): Promise<{ deleted: number; limited: boolean }> {
    const cutoff = cutoffEpochMs(days, Date.now());
    const safeBatchLimit = positiveInt(batchLimit, 500);
    const safeMaxBatches = positiveInt(maxBatches, 4);
    let total = 0;
    let deleted = 0;
    let batches = 0;

    do {
        if (batches >= safeMaxBatches) break;
        const { meta } = await env.DB.prepare(
            `DELETE FROM emails
              WHERE rowid IN (
                  SELECT rowid FROM emails
                   WHERE COALESCE(internal_date, received_at) < ?
                     AND (is_starred IS NULL OR is_starred = 0)
                     AND html_body IS NULL
                     AND text_body = '[Body purged for retention]'
                   LIMIT ?
              )`,
        ).bind(cutoff, safeBatchLimit).run();
        deleted = resultChanges({ meta } as D1Result<unknown>);
        total += deleted;
        batches += 1;
    } while (deleted >= safeBatchLimit);

    return {
        deleted: total,
        limited: batches >= safeMaxBatches && deleted >= safeBatchLimit,
    };
}
