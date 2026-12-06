/**
 * outbound_attachments: pending files for external-account sends.
 */
import type { Context } from "hono";
import {
    OUTBOUND_ATTACHMENT_ERROR_CODES,
    OUTBOUND_ATTACHMENT_LIMITS,
} from "@one-mail/shared";
import { AttachmentBodyLengthError, AttachmentTooLargeError, bodyStream } from "./attachment_routes.ts";
import {
    attachmentGcInsert,
    safeAttachmentKey,
    safeAttachmentName,
    safeMimeType,
} from "./attachments.ts";
import {
    MAX_OUTBOUND_ATTACHMENT_BYTES,
    MAX_PENDING_OUTBOUND_ATTACHMENTS,
    MAX_PENDING_OUTBOUND_ATTACHMENT_BYTES,
    OUTBOUND_ATTACHMENT_ORPHAN_MS,
    enqueueJobWithAttachments,
    resolveOutboundAttachments,
    type AttachmentResolution,
    type EnqueueJobOutcome,
    type OutboundJobInsert,
} from "./outbound_attachment_store.ts";
import {
    cleanupJobAttachments,
    cleanupOrphanOutboundAttachments,
    retireAttachmentRows,
} from "./outbound_attachment_gc.ts";
import { AttachmentStorageError, deleteAttachmentObject, uploadAttachmentObject } from "./storage_client.ts";

export {
    MAX_OUTBOUND_ATTACHMENT_BYTES,
    MAX_PENDING_OUTBOUND_ATTACHMENTS,
    MAX_PENDING_OUTBOUND_ATTACHMENT_BYTES,
    OUTBOUND_ATTACHMENT_ORPHAN_MS,
    cleanupJobAttachments,
    cleanupOrphanOutboundAttachments,
    enqueueJobWithAttachments,
    resolveOutboundAttachments,
};
export type { AttachmentResolution, EnqueueJobOutcome, OutboundJobInsert };

const changesOf = (result: D1Result<unknown> | undefined): number =>
    Number((result?.meta as { changes?: number } | undefined)?.changes ?? 0);

const decodeUploadName = (raw: string | null): string => {
    if (!raw) return "attachment";
    if (raw.length > OUTBOUND_ATTACHMENT_LIMITS.MAX_ENCODED_FILENAME_LEN) return raw;
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
};

/** Derive the opaque object key for a fresh upload. Never derived from client input. */
export const newOutboundAttachmentKey = (): string => {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const encoded = btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    const key = `unified/${encoded}`;
    if (!safeAttachmentKey(key)) throw new Error("generated attachment key is invalid");
    return key;
};

/** POST /api/outbound_attachments */
export const uploadOutboundAttachment = async (c: Context<HonoCustomType>) => {
    if (c.get("userTokenDbError")) {
        return c.json({ error: "database temporarily unavailable" }, 503);
    }
    const userPayload = c.get("userPayload");
    const userId = userPayload?.user_id;
    if (userId === undefined || userId === null) {
        return c.json({ error: "unauthorized" }, 401);
    }
    if (!c.env.ATTACHMENT_STORAGE_URL || !c.env.ATTACHMENT_STORAGE_TOKEN) {
        return c.json({ error: "attachment storage is not configured" }, 503);
    }
    if (c.req.raw.headers.get("content-length") === null) {
        return c.json({ error: "content-length required" }, 400);
    }
    const rawName = c.req.raw.headers.get("x-one-mail-name");
    if (rawName && rawName.length > OUTBOUND_ATTACHMENT_LIMITS.MAX_ENCODED_FILENAME_LEN) {
        return c.json({ error: "filename too long" }, 400);
    }
    const body = bodyStream(c, MAX_OUTBOUND_ATTACHMENT_BYTES);
    if (body instanceof Response) {
        if (body.status === 413) {
            return c.json({ error: "attachment too large", code: OUTBOUND_ATTACHMENT_ERROR_CODES.TOO_LARGE }, 413);
        }
        return body;
    }
    const preFailure = body.failure();
    if (preFailure instanceof AttachmentBodyLengthError) {
        return c.json({ error: "content-length mismatch" }, 400);
    }
    if (preFailure instanceof AttachmentTooLargeError) {
        return c.json({ error: "attachment too large", code: OUTBOUND_ATTACHMENT_ERROR_CODES.TOO_LARGE }, 413);
    }

    const pending = await c.env.DB.prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS total
           FROM outbound_attachments
          WHERE user_id = ? AND job_id IS NULL AND consumed_at IS NULL`,
    ).bind(userId).first<{ count: number; total: number }>();
    const pendingCount = Number(pending?.count ?? 0);
    const pendingBytes = Number(pending?.total ?? 0);
    if (pendingCount >= MAX_PENDING_OUTBOUND_ATTACHMENTS
        || pendingBytes + body.declared > MAX_PENDING_OUTBOUND_ATTACHMENT_BYTES) {
        return c.json({ error: "too many pending attachments", code: OUTBOUND_ATTACHMENT_ERROR_CODES.PENDING_QUOTA_EXCEEDED }, 429);
    }

    const id = crypto.randomUUID();
    const key = newOutboundAttachmentKey();
    const name = safeAttachmentName(decodeUploadName(rawName));
    const mimeType = safeMimeType(c.req.raw.headers.get("x-one-mail-mime-type"));
    const storageName = safeAttachmentName(
        rawName && /^[\x20-\x7e]+$/.test(rawName) ? rawName : encodeURIComponent(rawName ?? "attachment"));
    if (!(await attachmentGcInsert(c.env, key))) {
        return c.json({ error: "attachment cleanup in progress; retry upload" }, 503, { "retry-after": "10" });
    }
    try {
        await uploadAttachmentObject(c.env, key, body.stream, body.declared, mimeType, storageName, c.req.raw.signal);
    } catch (error) {
        const bodyFailure = body.failure();
        const tooLarge = { error: "attachment too large", code: OUTBOUND_ATTACHMENT_ERROR_CODES.TOO_LARGE } as const;
        if (bodyFailure instanceof AttachmentTooLargeError) return c.json(tooLarge, 413);
        if (bodyFailure instanceof AttachmentBodyLengthError) return c.json({ error: "content-length mismatch" }, 400);
        if (error instanceof AttachmentTooLargeError) return c.json(tooLarge, 413);
        if (error instanceof AttachmentBodyLengthError) return c.json({ error: "content-length mismatch" }, 400);
        if (error instanceof AttachmentStorageError && error.message === "attachment too large") {
            return c.json(tooLarge, 413);
        }
        if (error instanceof AttachmentStorageError) {
            return c.json({ error: "attachment storage unavailable" }, 503, { "retry-after": "30" });
        }
        throw error;
    }

    const size = body.size();
    try {
        const result = await c.env.DB.prepare(
            `INSERT INTO outbound_attachments (id, user_id, storage_key, name, mime_type, size, created_at)
             SELECT ?, ?, ?, ?, ?, ?, ?
              WHERE (SELECT COUNT(*) FROM outbound_attachments
                      WHERE user_id = ? AND job_id IS NULL AND consumed_at IS NULL) < ?
                AND (SELECT COALESCE(SUM(size), 0) FROM outbound_attachments
                      WHERE user_id = ? AND job_id IS NULL AND consumed_at IS NULL) + ? <= ?`,
        ).bind(
            id, userId, key, name, mimeType, size, Date.now(),
            userId, MAX_PENDING_OUTBOUND_ATTACHMENTS,
            userId, size, MAX_PENDING_OUTBOUND_ATTACHMENT_BYTES,
        ).run();
        if (changesOf(result as D1Result<unknown>) !== 1) {
            await deleteAttachmentObject(c.env, key).catch(() => undefined);
            return c.json({ error: "too many pending attachments", code: OUTBOUND_ATTACHMENT_ERROR_CODES.PENDING_QUOTA_EXCEEDED }, 429);
        }
    } catch (error) {
        await deleteAttachmentObject(c.env, key).catch(() => undefined);
        console.error("failed to record outbound attachment", error);
        return c.json({ error: "attachment storage unavailable" }, 503, { "retry-after": "30" });
    }

    await c.env.DB.prepare(
        `DELETE FROM attachment_gc WHERE storage_key = ? AND last_error IS NULL`,
    ).bind(key).run().catch(() => undefined);
    return c.json({ id, name, size, mime_type: mimeType });
};

/** DELETE /api/outbound_attachments/:id */
export const deleteOutboundAttachment = async (c: Context<HonoCustomType>) => {
    if (c.get("userTokenDbError")) {
        return c.json({ error: "database temporarily unavailable" }, 503);
    }
    const userPayload = c.get("userPayload");
    const userId = userPayload?.user_id;
    if (userId === undefined || userId === null) {
        return c.json({ error: "unauthorized" }, 401);
    }
    const noContent = () => c.body(null, 204);
    const id = c.req.param("id");
    if (!id) return noContent();

    let row: { storage_key: string } | null;
    try {
        row = await c.env.DB.prepare(
            `SELECT storage_key FROM outbound_attachments
              WHERE id = ? AND user_id = ? AND job_id IS NULL AND consumed_at IS NULL`,
        ).bind(id, userId).first<{ storage_key: string }>();
    } catch (error) {
        console.error("outbound attachment delete: lookup failed", error);
        return c.json({ error: "attachment storage unavailable" }, 503, { "retry-after": "30" });
    }
    if (!row || !safeAttachmentKey(row.storage_key)) return noContent();
    const key = row.storage_key;

    let gcClaimed: boolean;
    try {
        gcClaimed = await attachmentGcInsert(c.env, key);
    } catch (error) {
        console.error("outbound attachment delete: GC insert failed", error);
        return c.json({ error: "attachment storage unavailable" }, 503, { "retry-after": "30" });
    }
    if (!gcClaimed) {
        return c.json({ error: "attachment cleanup in progress; retry delete" }, 503, { "retry-after": "10" });
    }

    let claim: D1Result<unknown>;
    try {
        claim = await c.env.DB.prepare(
            `UPDATE outbound_attachments SET consumed_at = ?
              WHERE id = ? AND user_id = ? AND job_id IS NULL AND consumed_at IS NULL`,
        ).bind(Date.now(), id, userId).run();
    } catch (error) {
        console.error("outbound attachment delete: claim failed", error);
        return c.json({ error: "attachment storage unavailable" }, 503, { "retry-after": "30" });
    }
    if (changesOf(claim) !== 1) return noContent();

    try {
        await deleteAttachmentObject(c.env, key);
    } catch (error) {
        if (!(error instanceof AttachmentStorageError && error.status === 404)) {
            console.error("outbound attachment delete: storage cleanup failed; retained for GC", error);
            return c.json({ error: "attachment storage unavailable" }, 503, { "retry-after": "30" });
        }
    }
    try {
        await retireAttachmentRows(c.env, id, key);
    } catch (error) {
        console.error("outbound attachment delete: row cleanup failed; retained for GC", error);
        return c.json({ error: "attachment storage unavailable" }, 503, { "retry-after": "30" });
    }
    return noContent();
};
