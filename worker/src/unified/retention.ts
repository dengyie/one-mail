import { isShardMode } from "../core/d1_quota.ts";
import { ATTACHMENT_GC_GRACE_MS, ATTACHMENT_GC_LEASE_MS, safeAttachmentKey } from "./attachments.ts";
import { cleanupOrphanOutboundAttachments } from "./outbound_attachments.ts";
import { AttachmentStorageError, deleteAttachmentObject } from "./storage_client.ts";

export function cutoffMs(days: number, nowMs: number): number {
    return nowMs - days * 24 * 60 * 60 * 1000;
}

const RETENTION_DAYS = 90;
const BODY_RETENTION_DAYS = 30;
const DEFAULT_BATCH_LIMIT = 1000;
const DEFAULT_MAX_BATCHES = 5;
const ATTACHMENT_GC_BATCH_LIMIT = 20;
const MAX_ATTACHMENT_GC_ATTEMPTS = 20;

type AttachmentGcRow = {
    storage_key: string;
    updated_at: number;
};

function positiveInteger(value: number, fallback: number): number {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function resultChanges(result: D1Result<unknown>): number {
    return Number((result.meta as { changes?: number } | undefined)?.changes ?? 0);
}

function attachmentKeys(attachmentsJson: string | null | undefined): string[] {
    try {
        const attachments = JSON.parse(attachmentsJson || "[]") as unknown;
        if (!Array.isArray(attachments)) return [];
        return [...new Set(attachments
            .map((attachment) => (attachment && typeof attachment === "object"
                ? (attachment as { storage_key?: unknown }).storage_key
                : null))
            .filter((key): key is string => safeAttachmentKey(key)))];
    } catch (error) {
        console.error("invalid attachment metadata; skipping attachment GC enqueue", error);
        return [];
    }
}

/**
 * One full `emails` scan answers this for every key at once. Asking per key
 * meant one scan per GC row (up to ATTACHMENT_GC_BATCH_LIMIT scans per drain),
 * which on a large mailbox is enough rows_read to trip the free-tier quota on
 * its own.
 */
const ATTACHMENT_REF_CHUNK = 50;

/** Only a genuinely absent table may be treated as "no outbound uploads here". */
const isMissingOutboundTable = (error: unknown): boolean =>
    /no such table:\s*(?:[A-Za-z0-9_]+\.)?outbound_attachments\b/i.test(String(error));

async function findReferencedAttachmentKeys(
    env: Bindings,
    keys: string[],
): Promise<Set<string>> {
    const referenced = new Set<string>();
    if (keys.length === 0) return referenced;
    for (let offset = 0; offset < keys.length; offset += ATTACHMENT_REF_CHUNK) {
        const chunk = keys.slice(offset, offset + ATTACHMENT_REF_CHUNK);
        const placeholders = chunk.map(() => "?").join(", ");
        // A pending external-send upload is referenced by its outbound_attachments
        // row, not by any emails row. Check it first so pending drafts do not
        // trigger an unnecessary emails json_each scan when all keys match here.
        try {
            const pending = await env.DB.prepare(
                `SELECT DISTINCT storage_key FROM outbound_attachments
                  WHERE consumed_at IS NULL AND storage_key IN (${placeholders})`,
            ).bind(...chunk).all<{ storage_key: string }>();
            for (const row of pending.results ?? []) {
                if (typeof row?.storage_key === "string") referenced.add(row.storage_key);
            }
        } catch (error) {
            if (!isMissingOutboundTable(error)) throw error;
            console.error("outbound attachment reference scan skipped (table absent)", error);
        }
        const unmatched = chunk.filter((key) => !referenced.has(key));
        if (unmatched.length === 0) continue;
        const emailPlaceholders = unmatched.map(() => "?").join(", ");
        const { results } = await env.DB.prepare(
            `SELECT DISTINCT json_extract(json_each.value, '$.storage_key') AS storage_key
             FROM emails, json_each(
                CASE WHEN json_valid(emails.attachments_json)
                          AND json_type(emails.attachments_json) = 'array'
                     THEN emails.attachments_json ELSE '[]' END
             )
             WHERE (emails.has_attachments = 1 OR emails.has_attachments IS NULL)
               AND emails.attachments_json IS NOT NULL
               AND emails.attachments_json != '[]'
               AND json_extract(json_each.value, '$.storage_key') IN (${emailPlaceholders})`,
        ).bind(...unmatched).all<{ storage_key: string }>();
        for (const row of results ?? []) {
            if (typeof row?.storage_key === "string") referenced.add(row.storage_key);
        }
    }
    return referenced;
}

/**
 * Delete only objects that have no remaining email reference. The GC row is
 * durable, so a transient storage failure cannot make an already-committed DB
 * deletion lose its attachment permanently.
 */
async function drainAttachmentGc(env: Bindings): Promise<void> {
    if (!env.ATTACHMENT_STORAGE_URL || !env.ATTACHMENT_STORAGE_TOKEN) return;

    const { results } = await env.DB.prepare(
        `SELECT storage_key, updated_at FROM attachment_gc
         WHERE updated_at <= ? AND attempts < ?
         ORDER BY updated_at ASC
         LIMIT ?`,
    ).bind(Date.now() - ATTACHMENT_GC_GRACE_MS, MAX_ATTACHMENT_GC_ATTEMPTS, ATTACHMENT_GC_BATCH_LIMIT).all<AttachmentGcRow>();
    const rows = results ?? [];
    if (rows.length === 0) return;

    const keys = rows
        .map((row) => row?.storage_key)
        .filter((key): key is string => typeof key === "string" && key.length > 0);
    let referenced: Set<string>;
    try {
        referenced = await findReferencedAttachmentKeys(env, keys);
    } catch (error) {
        // Fail closed. Without a trustworthy reference set, "not referenced"
        // cannot be distinguished from "could not check", and both branches below
        // are destructive (delete the object, or drop the GC row that owns the
        // cleanup). Skip this round entirely; every row keeps its grace window.
        console.error("attachment reference scan unavailable; skipping this GC round", error);
        return;
    }

    for (const row of rows) {
        const key = row?.storage_key;
        if (typeof key !== "string" || key.length === 0) continue;
        const observedUpdatedAt = Number.isSafeInteger(row.updated_at)
            ? row.updated_at
            : Date.now() - ATTACHMENT_GC_GRACE_MS;
        if (referenced.has(key)) {
            await env.DB.prepare(
                `DELETE FROM attachment_gc WHERE storage_key = ? AND updated_at = ?`,
            ).bind(key, observedUpdatedAt).run();
            continue;
        }
        const leaseAt = Date.now();
        const lease = await env.DB.prepare(
            `UPDATE attachment_gc SET last_error = 'gc_in_progress', updated_at = ?
             WHERE storage_key = ? AND updated_at = ?`,
        ).bind(leaseAt, key, observedUpdatedAt).run();
        if (resultChanges(lease as D1Result<unknown>) === 0) continue;
        try {
            await deleteAttachmentObject(env, key);
        } catch (error) {
            if (error instanceof AttachmentStorageError && error.status === 404) {
                console.log("attachment object already absent; retiring GC row", key);
            } else {
                await env.DB.prepare(
                    `UPDATE attachment_gc
                        SET attempts = attempts + 1, last_error = ?, updated_at = ?
                      WHERE storage_key = ? AND last_error = 'gc_in_progress' AND updated_at = ?`,
                ).bind(String(error).slice(0, 500), Date.now(), key, leaseAt).run();
                console.error("attachment storage cleanup failed; retaining GC row", error);
                continue;
            }
        }
        await env.DB.prepare(
            `DELETE FROM attachment_gc WHERE storage_key = ?
             AND last_error = 'gc_in_progress' AND updated_at = ?`,
        ).bind(key, leaseAt).run();
    }
}

export async function purgeOldEmailBodies(
    env: Bindings,
    days: number = BODY_RETENTION_DAYS,
    batchLimit: number = DEFAULT_BATCH_LIMIT,
    maxBatches: number = DEFAULT_MAX_BATCHES,
): Promise<{ purged: number; limited: boolean }> {
    const cutoff = cutoffMs(days, Date.now());
    const safeBatchLimit = positiveInteger(batchLimit, DEFAULT_BATCH_LIMIT);
    const safeMaxBatches = positiveInteger(maxBatches, DEFAULT_MAX_BATCHES);
    let totalPurged = 0;
    let changes = 0;
    let batches = 0;
    do {
        if (batches >= safeMaxBatches) break;
        const { meta } = await env.DB.prepare(
            `UPDATE emails
             SET html_body = NULL,
                 text_body = '[Body purged for retention]',
                 headers_json = NULL
             WHERE COALESCE(internal_date, received_at) < ?
               AND (is_starred IS NULL OR is_starred = 0)
               AND (html_body IS NOT NULL OR text_body != '[Body purged for retention]')
             LIMIT ?`
        ).bind(cutoff, safeBatchLimit).run();
        changes = resultChanges({ meta } as D1Result<unknown>);
        totalPurged += changes;
        batches += 1;
    } while (changes >= safeBatchLimit);
    return {
        purged: totalPurged,
        limited: batches >= safeMaxBatches && changes >= safeBatchLimit,
    };
}

const HEADERS_BACKFILL_DONE_KEY = "one-mail:retention:headers-backfill-done";
const isMissingRawMailsTable = (error: unknown): boolean =>
    /no such table:\s*(?:[A-Za-z0-9_]+\.)?raw_mails\b/i.test(String(error));

export async function purgeLegacyEmailHeaders(
    env: Bindings,
    batchLimit: number = DEFAULT_BATCH_LIMIT,
    maxBatches: number = DEFAULT_MAX_BATCHES,
): Promise<{ purged: number; limited: boolean; skipped?: boolean }> {
    if (env.KV && await env.KV.get(HEADERS_BACKFILL_DONE_KEY) === "1") {
        return { purged: 0, limited: false, skipped: true };
    }
    const safeBatchLimit = positiveInteger(batchLimit, DEFAULT_BATCH_LIMIT);
    const safeMaxBatches = positiveInteger(maxBatches, DEFAULT_MAX_BATCHES);
    let totalPurged = 0;
    let changes = 0;
    let batches = 0;
    do {
        if (batches >= safeMaxBatches) break;
        const { meta } = await env.DB.prepare(
            `UPDATE emails
             SET headers_json = NULL
             WHERE html_body IS NULL
               AND text_body = '[Body purged for retention]'
               AND headers_json IS NOT NULL
               AND headers_json != '{}'
             LIMIT ?`,
        ).bind(safeBatchLimit).run();
        changes = resultChanges({ meta } as D1Result<unknown>);
        totalPurged += changes;
        batches += 1;
    } while (changes >= safeBatchLimit);
    if (changes < safeBatchLimit && env.KV) {
        await env.KV.put(HEADERS_BACKFILL_DONE_KEY, "1");
    }
    return {
        purged: totalPurged,
        limited: batches >= safeMaxBatches && changes >= safeBatchLimit,
    };
}

export async function cleanupMirroredRawMails(
    env: Bindings,
    days: number = 60,
    batchLimit: number = DEFAULT_BATCH_LIMIT,
    maxBatches: number = DEFAULT_MAX_BATCHES,
): Promise<{ deleted: number; limited: boolean }> {
    const cutoffIso = new Date(cutoffMs(days, Date.now())).toISOString().slice(0, 19).replace("T", " ");
    const safeBatchLimit = positiveInteger(batchLimit, DEFAULT_BATCH_LIMIT);
    const safeMaxBatches = positiveInteger(maxBatches, DEFAULT_MAX_BATCHES);
    let totalDeleted = 0;
    let deleted = 0;
    let batches = 0;
    try {
        do {
            if (batches >= safeMaxBatches) break;
            const { meta } = await env.DB.prepare(
                `DELETE FROM raw_mails
                  WHERE id IN (
                      SELECT id FROM raw_mails
                       WHERE created_at < ?
                         AND unified_id IS NOT NULL
                         AND (mirror_pending IS NULL OR mirror_pending = 0)
                       LIMIT ?
                  )`,
            ).bind(cutoffIso, safeBatchLimit).run();
            deleted = resultChanges({ meta } as D1Result<unknown>);
            totalDeleted += deleted;
            batches += 1;
        } while (deleted >= safeBatchLimit);
    } catch (error) {
        if (!isMissingRawMailsTable(error)) throw error;
    }
    return {
        deleted: totalDeleted,
        limited: batches >= safeMaxBatches && deleted >= safeBatchLimit,
    };
}

export async function cleanupReadEmails(
    env: Bindings,
    days: number = RETENTION_DAYS,
    batchLimit: number = DEFAULT_BATCH_LIMIT,
    maxBatches: number = DEFAULT_MAX_BATCHES,
): Promise<{ deleted: number; limited: boolean }> {
    const cutoff = cutoffMs(days, Date.now());
    const safeBatchLimit = positiveInteger(batchLimit, DEFAULT_BATCH_LIMIT);
    const safeMaxBatches = positiveInteger(maxBatches, DEFAULT_MAX_BATCHES);
    // Drain previously committed rows even when this run has no newly eligible
    // emails. Otherwise a queue created during a storage outage would remain stuck
    // forever once retention reaches an empty/fully retained mailbox.
    await drainAttachmentGc(env);
    // Unbound uploads older than 48h are abandoned drafts. Bounded and
    // non-fatal: a failure here must not abort mail retention. Outbound drafts
    // live only on the primary DB, not on thin shards.
    if (!isShardMode(env)) {
        try {
            const orphans = await cleanupOrphanOutboundAttachments(env);
            if (orphans.scanned > 0) {
                console.log("one-mail orphan outbound attachment cleanup:", JSON.stringify(orphans));
            }
        } catch (error) {
            console.error("one-mail orphan outbound attachment cleanup failed", error);
        }
    }
    let deleted = 0;
    let total = 0;
    let batches = 0;
    do {
        if (batches >= safeMaxBatches) break;
        const { results } = await env.DB.prepare(
            `SELECT id, attachments_json
             FROM emails
             WHERE is_read = 1
               AND received_at < ?
               AND (is_starred IS NULL OR is_starred = 0)
             LIMIT ?`
        ).bind(cutoff, safeBatchLimit).all<{ id: string; attachments_json: string | null }>();
        const rows = results ?? [];
        if (!rows.length) break;

        // Enqueue and delete in one D1 transaction. Object storage is deliberately not
        // touched until this final DB decision has committed.
        const keys = [...new Set(rows.flatMap((row) => attachmentKeys(row.attachments_json)))];
        const statements: D1PreparedStatement[] = [];
        if (keys.length) {
            statements.push(env.DB.prepare(
                `INSERT INTO attachment_gc (storage_key, created_at, updated_at)
                 SELECT value, ?, ? FROM json_each(?)
                 WHERE true
                 ON CONFLICT(storage_key) DO UPDATE SET
                   updated_at = excluded.updated_at,
                   attempts = 0,
                   last_error = NULL
                 WHERE attachment_gc.last_error IS NOT 'gc_in_progress'
                    OR attachment_gc.updated_at <= ?`,
            ).bind(Date.now(), Date.now(), JSON.stringify(keys), Date.now() - ATTACHMENT_GC_LEASE_MS));
        }
        statements.push(env.DB.prepare(
            `DELETE FROM emails
             WHERE is_read = 1
               AND received_at < ?
               AND (is_starred IS NULL OR is_starred = 0)
               AND id IN (SELECT value FROM json_each(?))`,
        ).bind(cutoff, JSON.stringify(rows.map((row) => row.id))));
        const batchResults = await env.DB.batch(statements);
        deleted = resultChanges(batchResults[batchResults.length - 1] as D1Result<unknown>);
        total += deleted;
        batches += 1;
    } while (deleted >= safeBatchLimit);
    if (total > 0) {
        await drainAttachmentGc(env);
    }
    return {
        deleted: total,
        limited: batches >= safeMaxBatches && deleted >= safeBatchLimit,
    };
}
