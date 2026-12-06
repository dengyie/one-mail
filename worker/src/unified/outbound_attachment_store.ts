import { OUTBOUND_ATTACHMENT_LIMITS } from "@one-mail/shared";
import {
    MAX_OUTBOUND_ATTACHMENT_TOTAL_BYTES,
    type ResolvedOutboundAttachment,
} from "../core/outbound_mail.ts";
import { safeAttachmentKey, safeAttachmentName, safeMimeType } from "./attachments.ts";

/** One pending file may be at most 10 MiB. */
export const MAX_OUTBOUND_ATTACHMENT_BYTES = OUTBOUND_ATTACHMENT_LIMITS.MAX_FILE_BYTES;
/** A user may hold at most this many unbound pending attachments. */
export const MAX_PENDING_OUTBOUND_ATTACHMENTS = OUTBOUND_ATTACHMENT_LIMITS.MAX_PENDING_COUNT;
/** ...and they must total at most this many bytes. */
export const MAX_PENDING_OUTBOUND_ATTACHMENT_BYTES = OUTBOUND_ATTACHMENT_LIMITS.MAX_PENDING_BYTES;
/** Unbound uploads older than this are removed by retention. */
export const OUTBOUND_ATTACHMENT_ORPHAN_MS = OUTBOUND_ATTACHMENT_LIMITS.ORPHAN_TTL_MS;

const changesOf = (result: D1Result<unknown> | undefined): number =>
    Number((result?.meta as { changes?: number } | undefined)?.changes ?? 0);

const isUniqueConstraintError = (error: unknown): boolean =>
    /unique constraint failed|sqlite_constraint/i.test(String(error));

type OutboundAttachmentRow = {
    id: string;
    storage_key: string;
    name: string;
    mime_type: string;
    size: number;
    job_id: string | null;
    consumed_at: number | null;
};

export type AttachmentResolution =
    | { ok: true; attachments: ResolvedOutboundAttachment[] }
    | { ok: false; reason: string };

/**
 * Authoritative lookup of the referenced attachment ids. Runs only when a new
 * job is about to be created: a replay of an already-queued request has its
 * rows bound to the original job (job_id = that job), which is exactly the
 * state this check rejects.
 */
export const resolveOutboundAttachments = async (
    db: D1Database,
    userId: number | string,
    refs: { id: string }[] | undefined,
): Promise<AttachmentResolution> => {
    if (!refs || refs.length === 0) return { ok: true, attachments: [] };
    const ids = [...new Set(refs.map((ref) => ref.id))];
    const placeholders = ids.map(() => "?").join(", ");
    // user_id is part of the query, not a post-filter: another user's pending
    // id must look exactly like a nonexistent one.
    const { results } = await db.prepare(
        `SELECT id, storage_key, name, mime_type, size, job_id, consumed_at
           FROM outbound_attachments
          WHERE user_id = ? AND id IN (${placeholders})`,
    ).bind(userId, ...ids).all<OutboundAttachmentRow>();
    const rows = new Map<string, OutboundAttachmentRow>();
    for (const row of results ?? []) {
        if (row && typeof row.id === "string") rows.set(row.id, row);
    }
    const attachments: ResolvedOutboundAttachment[] = [];
    let total = 0;
    for (const id of ids) {
        const row = rows.get(id);
        if (!row || row.job_id !== null || row.consumed_at !== null) {
            return { ok: false, reason: "attachment not found or already queued" };
        }
        if (!safeAttachmentKey(row.storage_key)) {
            return { ok: false, reason: "attachment unavailable" };
        }
        const size = Number(row.size);
        if (!Number.isSafeInteger(size) || size < 0 || size > MAX_OUTBOUND_ATTACHMENT_BYTES) {
            return { ok: false, reason: "attachment unavailable" };
        }
        total += size;
        attachments.push({
            id,
            name: safeAttachmentName(row.name),
            mime_type: safeMimeType(row.mime_type),
            size,
            storage_key: row.storage_key,
        });
    }
    if (total > MAX_OUTBOUND_ATTACHMENT_TOTAL_BYTES) {
        return { ok: false, reason: "attachments exceed the 15 MiB limit" };
    }
    return { ok: true, attachments };
};

/** Columns required to create an outbound job row. */
export type OutboundJobInsert = {
    id: string;
    accountId: string;
    fromAddr: string;
    toMail: string;
    subject: string;
    bodyText: string | null;
    bodyHtml: string | null;
    payloadJson: string;
    requestHash: string;
    provider: string;
    now: number;
};

export type EnqueueJobOutcome =
    | { status: "inserted" }
    /** The rows stopped being claimable before the insert could claim them. */
    | { status: "not_claimable" }
    /** A concurrent identical request won the unique index; the batch rolled back. */
    | { status: "conflict"; error: unknown };

const INSERT_JOB_SQL = `INSERT INTO outbound_mail_jobs (
    id, account_id, from_addr, to_addr, subject, body_text, body_html,
    payload_json, request_hash, provider, status, attempts, next_attempt_at,
    created_at, updated_at
)
SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?`;

/**
 * Create the job row and bind its attachments in one atomic D1 batch.
 */
export const enqueueJobWithAttachments = async (
    db: D1Database,
    userId: number | string,
    job: OutboundJobInsert,
    attachments: ResolvedOutboundAttachment[],
): Promise<EnqueueJobOutcome> => {
    const jobParams = [
        job.id, job.accountId, job.fromAddr, job.toMail, job.subject,
        job.bodyText, job.bodyHtml, job.payloadJson, job.requestHash, job.provider,
        job.now, job.now,
    ];
    if (!attachments.length) {
        try {
            await db.prepare(INSERT_JOB_SQL).bind(...jobParams).run();
            return { status: "inserted" };
        } catch (error) {
            if (isUniqueConstraintError(error)) return { status: "conflict", error };
            throw error;
        }
    }
    const ids = attachments.map((attachment) => attachment.id);
    const idsJson = JSON.stringify(ids);
    const insert = db.prepare(
        `${INSERT_JOB_SQL}
          WHERE (SELECT COUNT(*) FROM outbound_attachments
                  WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))
                    AND job_id IS NULL AND consumed_at IS NULL) = ?`,
    ).bind(...jobParams, userId, idsJson, ids.length);
    const bind = db.prepare(
        `UPDATE outbound_attachments SET job_id = ?
          WHERE id IN (SELECT value FROM json_each(?))
            AND user_id = ? AND job_id IS NULL AND consumed_at IS NULL
            AND EXISTS (SELECT 1 FROM outbound_mail_jobs WHERE id = ?)`,
    ).bind(job.id, idsJson, userId, job.id);

    let results: D1Result<unknown>[];
    try {
        const verify = db.prepare(
            `SELECT CASE WHEN EXISTS (SELECT 1 FROM outbound_mail_jobs WHERE id = ?)
                         AND (SELECT COUNT(*) FROM outbound_attachments
                               WHERE job_id = ? AND user_id = ?
                                 AND id IN (SELECT value FROM json_each(?))) != ?
                    THEN json('incomplete attachment binding') ELSE NULL END`,
        ).bind(job.id, job.id, userId, idsJson, ids.length);
        results = await db.batch([insert, bind, verify]);
    } catch (error) {
        if (isUniqueConstraintError(error)) return { status: "conflict", error };
        throw error;
    }
    if (changesOf(results[0]) !== 1) return { status: "not_claimable" };
    if (changesOf(results[1]) !== ids.length) {
        throw new Error("outbound attachment binding count mismatch");
    }
    return { status: "inserted" };
};
