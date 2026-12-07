import { ensureGmailRerouteIdempotencyTable } from "../core/gmail_reroute_idempotency.ts";

export class SendMailDeliveryUnknownError extends Error {
    readonly status = 503;
    readonly code = "delivery_unknown";
    constructor() {
        super("Mail delivery status is unknown; reuse the same idempotency key to query the result.");
        this.name = "SendMailDeliveryUnknownError";
    }
}

export class SendMailIdempotencyConflictError extends Error {
    readonly status = 409;
    readonly code = "idempotency_conflict";
    constructor() {
        super("The idempotency key was already used for a different request.");
        this.name = "SendMailIdempotencyConflictError";
    }
}

/**
 * Remember an x-idempotency-key for a Gmail reply or external-account job
 * that never enters send_mail_limit_reservations.
 */
export const lookupSendMailIdempotency = async (
    db: D1Database,
    idempotencyKey: string,
): Promise<{ request_hash: string; job_id: string } | null> => {
    await ensureGmailRerouteIdempotencyTable(db);
    return await db.prepare(
        "SELECT request_hash, job_id FROM gmail_reroute_idempotency WHERE idempotency_key = ?",
    ).bind(idempotencyKey).first<{ request_hash: string; job_id: string }>();
};

export type SendMailIdempotencyReservation =
    | { status: "reserved"; owned: boolean }
    | { status: "replay"; jobId: string }
    | { status: "conflict" };

export const reserveSendMailIdempotency = async (
    db: D1Database,
    idempotencyKey: string,
    requestHash: string,
): Promise<SendMailIdempotencyReservation> => {
    await ensureGmailRerouteIdempotencyTable(db);
    try {
        await db.prepare(
            "INSERT INTO gmail_reroute_idempotency (idempotency_key, request_hash, job_id, created_at) " +
            "VALUES (?, ?, '', ?)",
        ).bind(idempotencyKey, requestHash, Date.now()).run();
        return { status: "reserved", owned: true };
    } catch (error) {
        const prior = await lookupSendMailIdempotency(db, idempotencyKey);
        if (!prior) throw error;
        if (prior.request_hash !== requestHash) return { status: "conflict" };
        if (prior.job_id) return { status: "replay", jobId: prior.job_id };
        return { status: "reserved", owned: false };
    }
};

export const completeSendMailIdempotency = async (
    db: D1Database,
    idempotencyKey: string,
    jobId: string,
): Promise<void> => {
    await db.prepare(
        "UPDATE gmail_reroute_idempotency SET job_id = ? WHERE idempotency_key = ? " +
        "AND (job_id IS NULL OR job_id = '')",
    ).bind(jobId, idempotencyKey).run();
};

export const releaseSendMailIdempotency = async (
    db: D1Database,
    idempotencyKey: string,
): Promise<void> => {
    await db.prepare(
        "DELETE FROM gmail_reroute_idempotency WHERE idempotency_key = ? " +
        "AND (job_id IS NULL OR job_id = '')",
    ).bind(idempotencyKey).run();
};

export const scopeSendMailIdempotencyKey = (
    scope: "user" | "addr" | "admin",
    principal: string | number,
    rawKey: string,
): string => `${scope}:${String(principal).trim().toLowerCase()}:${rawKey}`;

export const hashSendMailRequest = async (value: unknown): Promise<string> => {
    const encoded = new TextEncoder().encode(JSON.stringify(value) ?? "");
    const digest = await crypto.subtle.digest("SHA-256", encoded);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};
