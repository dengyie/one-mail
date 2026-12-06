import {
    ATTACHMENT_GC_GRACE_MS,
    attachmentGcInsert,
    safeAttachmentKey,
} from "./attachments.ts";
import { OUTBOUND_ATTACHMENT_ORPHAN_MS } from "./outbound_attachment_store.ts";
import { AttachmentStorageError, deleteAttachmentObject } from "./storage_client.ts";

const changesOf = (result: D1Result<unknown> | undefined): number =>
    Number((result?.meta as { changes?: number } | undefined)?.changes ?? 0);

/**
 * Retire an attachment row and its provisional GC row once the object is gone.
 */
export const retireAttachmentRows = async (
    env: Bindings,
    id: string,
    key: string,
): Promise<void> => {
    await env.DB.batch([
        env.DB.prepare(`DELETE FROM outbound_attachments WHERE id = ?`).bind(id),
        env.DB.prepare(`DELETE FROM attachment_gc WHERE storage_key = ?`).bind(key),
    ]);
};

/**
 * Terminal cleanup for a job's attachments. Called from every terminal branch
 * of reportOutboundResult, never from retry.
 */
export const cleanupJobAttachments = async (env: Bindings, jobId: string): Promise<void> => {
    const now = Date.now();
    const { results } = await env.DB.prepare(
        `SELECT id, storage_key FROM outbound_attachments WHERE job_id = ?`,
    ).bind(jobId).all<{ id: string; storage_key: string }>();
    for (const row of results ?? []) {
        const key = row?.storage_key;
        if (typeof row?.id !== "string" || !safeAttachmentKey(key)) continue;
        let gcClaimed: boolean;
        try {
            gcClaimed = await attachmentGcInsert(env, key);
        } catch (error) {
            console.error("outbound attachment GC insert failed; deferring cleanup", error);
            continue;
        }
        if (!gcClaimed) {
            console.error("outbound attachment GC is leased; deferring cleanup", row.id);
            continue;
        }
        await env.DB.prepare(
            `UPDATE outbound_attachments SET consumed_at = COALESCE(consumed_at, ?) WHERE id = ?`,
        ).bind(now, row.id).run();
        try {
            await deleteAttachmentObject(env, key);
        } catch (error) {
            if (error instanceof AttachmentStorageError && error.status === 404) {
                await retireAttachmentRows(env, row.id, key);
                continue;
            }
            console.error("outbound attachment storage cleanup failed; leaving it to GC", error);
            continue;
        }
        await retireAttachmentRows(env, row.id, key);
    }
};

/**
 * Retention pass over abandoned uploads and consumed rows whose cleanup was interrupted.
 */
export const cleanupOrphanOutboundAttachments = async (
    env: Bindings,
    nowMs: number = Date.now(),
    batchLimit = 100,
): Promise<{ scanned: number; deleted: number; failed: number }> => {
    if (!env.ATTACHMENT_STORAGE_URL || !env.ATTACHMENT_STORAGE_TOKEN) {
        return { scanned: 0, deleted: 0, failed: 0 };
    }
    const clampedLimit = Math.min(Math.max(1, Math.floor(batchLimit)), 500);
    const { results } = await env.DB.prepare(
        `SELECT id, storage_key, job_id FROM outbound_attachments
          WHERE created_at < ? AND consumed_at IS NULL AND (
                job_id IS NULL
             OR NOT EXISTS (SELECT 1 FROM outbound_mail_jobs j
                             WHERE j.id = outbound_attachments.job_id)
             OR EXISTS (SELECT 1 FROM outbound_mail_jobs j
                         WHERE j.id = outbound_attachments.job_id
                           AND j.status IN ('succeeded', 'failed', 'unsupported'))
          )
          ORDER BY created_at ASC
          LIMIT ?`,
    ).bind(nowMs - OUTBOUND_ATTACHMENT_ORPHAN_MS, clampedLimit)
        .all<{ id: string; storage_key: string; job_id: string | null }>();
    const rows = results ?? [];
    let deleted = 0;
    let failed = 0;
    for (const row of rows) {
        const key = row?.storage_key;
        if (typeof row?.id !== "string" || !safeAttachmentKey(key)) continue;
        try {
            if (!(await attachmentGcInsert(env, key))) continue;
        } catch (error) {
            failed += 1;
            console.error("orphan outbound attachment GC insert failed", error);
            continue;
        }
        const removal = await env.DB.prepare(
            `DELETE FROM outbound_attachments
              WHERE id = ? AND consumed_at IS NULL AND job_id IS ?
                AND (job_id IS NULL
                  OR NOT EXISTS (SELECT 1 FROM outbound_mail_jobs j WHERE j.id = outbound_attachments.job_id)
                  OR EXISTS (SELECT 1 FROM outbound_mail_jobs j WHERE j.id = outbound_attachments.job_id
                              AND j.status IN ('succeeded', 'failed', 'unsupported')))`,
        ).bind(row.id, row.job_id ?? null).run();
        if (changesOf(removal as D1Result<unknown>) !== 1) continue;
        try {
            await deleteAttachmentObject(env, key);
            await env.DB.prepare(`DELETE FROM attachment_gc WHERE storage_key = ?`).bind(key).run();
            deleted += 1;
        } catch (error) {
            if (error instanceof AttachmentStorageError && error.status === 404) {
                await env.DB.prepare(`DELETE FROM attachment_gc WHERE storage_key = ?`).bind(key).run()
                    .catch(() => undefined);
                deleted += 1;
                continue;
            }
            failed += 1;
            await env.DB.prepare(
                `UPDATE attachment_gc SET updated_at = ?, last_error = NULL
                  WHERE storage_key = ? AND last_error IS NOT 'gc_in_progress'`,
            ).bind(nowMs, key).run().catch(() => undefined);
            console.error("orphan outbound attachment cleanup failed; retained for GC", error);
        }
    }

    const consumedRows = await env.DB.prepare(
        `SELECT id, storage_key FROM outbound_attachments
          WHERE consumed_at IS NOT NULL AND consumed_at <= ?
          ORDER BY consumed_at ASC
          LIMIT ?`,
    ).bind(nowMs - ATTACHMENT_GC_GRACE_MS, clampedLimit)
        .all<{ id: string; storage_key: string }>();
    for (const row of consumedRows.results ?? []) {
        const key = row?.storage_key;
        if (typeof row?.id !== "string") continue;
        if (typeof key !== "string" || !safeAttachmentKey(key)) {
            await env.DB.prepare(`DELETE FROM outbound_attachments WHERE id = ?`).bind(row.id).run();
            continue;
        }
        try {
            await deleteAttachmentObject(env, key);
        } catch (error) {
            if (!(error instanceof AttachmentStorageError && error.status === 404)) {
                failed += 1;
                continue;
            }
        }
        await retireAttachmentRows(env, row.id, key);
        deleted += 1;
    }
    return { scanned: rows.length + (consumedRows.results?.length ?? 0), deleted, failed };
};
