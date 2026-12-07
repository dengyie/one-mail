import type { Context } from "hono";
import {
    changesOf,
    isLocationOperation,
    LEASE_MS,
    MAX_ATTEMPTS,
    MAX_CLAIM,
    MAX_RETRY_MS,
    normalizedMoveProjection,
    staleLeaseResponse,
    terminalJobStatement,
    type MailMutationOperation,
    type MutationJobRow,
    type MutationProjection,
} from "./mutation_policy.ts";

type ClaimBody = { lease_token?: string; limit?: number };
type MutationResultBody = {
    lease_token?: string;
    status?: "succeeded" | "retry" | "failed" | "unsupported";
    error?: string;
    retry_after_ms?: number;
    projection?: MutationProjection;
};

const collapseDuplicatePendingIntents = (
    c: Context<HonoCustomType>, now: number,
): D1PreparedStatement[] => [
    c.env.DB.prepare(
        `UPDATE mail_mutation_jobs AS current
            SET status = 'superseded', completed_at = ?, updated_at = ?
          WHERE current.status = 'pending'
            AND current.operation IN ('set_read', 'set_starred')
            AND EXISTS (
                SELECT 1 FROM mail_mutation_jobs newer
                 WHERE newer.email_id = current.email_id
                   AND newer.operation = current.operation
                   AND newer.status = 'pending'
                   AND newer.rowid > current.rowid
            )`,
    ).bind(now, now),
    c.env.DB.prepare(
        `UPDATE mail_mutation_jobs AS current
            SET status = 'superseded', completed_at = ?, updated_at = ?
          WHERE current.status = 'pending'
            AND current.operation IN ('move', 'delete')
            AND current.attempts = 0
            AND EXISTS (
                SELECT 1 FROM mail_mutation_jobs newer
                 WHERE newer.email_id = current.email_id
                   AND newer.operation IN ('move', 'delete')
                   AND newer.status = 'pending'
                   AND newer.rowid > current.rowid
            )`,
    ).bind(now, now),
];

export const claimMutationJobs = async (c: Context<HonoCustomType>) => {
    const body = await c.req.json<ClaimBody>().catch((): ClaimBody => ({}));
    const leaseToken = typeof body.lease_token === "string" ? body.lease_token.trim() : "";
    const requested = Number(body.limit ?? 20);
    if (!leaseToken || leaseToken.length > 200 || !Number.isInteger(requested) || requested < 1 || requested > MAX_CLAIM) {
        return c.json({ error: "invalid claim request" }, 400);
    }

    const now = Date.now();
    const leaseUntil = now + LEASE_MS;

    const activeProbe = await c.env.DB.prepare(
        `SELECT 1 AS active FROM mail_mutation_jobs WHERE status IN ('pending', 'processing') LIMIT 1`,
    ).all<{ active: number }>();
    if (!activeProbe.results?.length) {
        return c.json({ jobs: [], lease_until: leaseUntil });
    }

    await c.env.DB.batch([
        c.env.DB.prepare(
            `UPDATE mail_mutation_jobs
                SET status = 'failed', lease_token = NULL, lease_until = NULL,
                    last_error = COALESCE(last_error, 'lease expired after max attempts'),
                    completed_at = ?, updated_at = ?
              WHERE status = 'processing'
                AND operation IN ('set_read', 'set_starred')
                AND attempts >= ?
                AND lease_until IS NOT NULL AND lease_until <= ?`,
        ).bind(now, now, MAX_ATTEMPTS, now),
        c.env.DB.prepare(
            `UPDATE mail_mutation_jobs
                SET status = 'pending', lease_token = NULL, lease_until = NULL, updated_at = ?
              WHERE status = 'processing' AND lease_until IS NOT NULL AND lease_until <= ?`,
        ).bind(now, now),
        ...collapseDuplicatePendingIntents(c, now),
    ]);

    const { results } = await c.env.DB.prepare(
        `SELECT id, email_id, operation FROM mail_mutation_jobs j
          WHERE j.status = 'pending'
            AND j.next_attempt_at <= ?
            AND NOT EXISTS (
                SELECT 1 FROM mail_mutation_jobs p
                 WHERE p.email_id = j.email_id AND p.status = 'processing'
            )
            AND NOT EXISTS (
                SELECT 1 FROM mail_mutation_jobs earlier
                 WHERE earlier.email_id = j.email_id
                   AND earlier.status = 'pending'
                   AND earlier.rowid < j.rowid
            )
          ORDER BY j.created_at ASC, j.rowid ASC
          LIMIT ?`,
    ).bind(now, requested).all<{ id: string; email_id: string; operation: MailMutationOperation }>();

    const claimStatements = (results || []).map((candidate) => c.env.DB.prepare(
        `UPDATE mail_mutation_jobs
            SET status = 'processing', attempts = attempts + 1,
                lease_token = ?, lease_until = ?, updated_at = ?
          WHERE id = ? AND status = 'pending' AND next_attempt_at <= ?
            AND NOT EXISTS (
                SELECT 1 FROM mail_mutation_jobs p
                 WHERE p.email_id = ? AND p.status = 'processing'
            )`,
    ).bind(leaseToken, leaseUntil, now, candidate.id, now, candidate.email_id));
    if (!claimStatements.length) {
        return c.json({ jobs: [], lease_until: leaseUntil });
    }
    await c.env.DB.batch(claimStatements);

    const claimed = await c.env.DB.prepare(
        `SELECT id, email_id, account_id, source, to_addr, provider, operation, desired_value,
                source_folder, source_folder_id, target_folder, target_folder_id,
                provider_message_id, source_key, message_id_header,
                status, attempts, lease_token, lease_until, created_at
           FROM mail_mutation_jobs
          WHERE status = 'processing' AND lease_token = ?
          ORDER BY created_at ASC, rowid ASC`,
    ).bind(leaseToken).all<MutationJobRow>();

    return c.json({ jobs: claimed.results || [], lease_until: leaseUntil });
};

const newerIntentExists = async (c: Context<HonoCustomType>, job: MutationJobRow): Promise<boolean> => {
    const operationWhere = isLocationOperation(job.operation)
        ? `newer.operation IN ('move', 'delete')`
        : `newer.operation = ?`;
    const params = isLocationOperation(job.operation)
        ? [job.email_id, job.id]
        : [job.email_id, job.operation, job.id];
    const newer = await c.env.DB.prepare(
        `SELECT 1 FROM mail_mutation_jobs newer
          WHERE newer.email_id = ? AND ${operationWhere}
            AND newer.rowid > (SELECT rowid FROM mail_mutation_jobs WHERE id = ?)
            AND newer.status != 'superseded'
          LIMIT 1`,
    ).bind(...params).first();
    return !!newer;
};

export const reportMutationResult = async (c: Context<HonoCustomType>) => {
    const body = await c.req.json<MutationResultBody>().catch((): MutationResultBody => ({}));
    const leaseToken = typeof body.lease_token === "string" ? body.lease_token.trim() : "";
    const requestedStatus = body.status;
    if (!leaseToken || !["succeeded", "retry", "failed", "unsupported"].includes(String(requestedStatus))) {
        return c.json({ error: "invalid mutation result" }, 400);
    }

    const claimNow = Date.now();
    const job = await c.env.DB.prepare(
        `SELECT * FROM mail_mutation_jobs
          WHERE id = ? AND status = 'processing' AND lease_token = ?
            AND lease_until IS NOT NULL AND lease_until > ?`,
    ).bind(c.req.param("id"), leaseToken, claimNow).first<MutationJobRow>();
    if (!job) return staleLeaseResponse(c);

    const error = body.error ? String(body.error).slice(0, 500) : null;
    const newer = await newerIntentExists(c, job);
    const now = Date.now();

    if (requestedStatus === "retry") {
        if (newer && !isLocationOperation(job.operation)) {
            const result = await c.env.DB.prepare(
                `UPDATE mail_mutation_jobs
                    SET status = 'superseded', last_error = ?, lease_token = NULL,
                        lease_until = NULL, completed_at = ?, updated_at = ?
                  WHERE id = ? AND status = 'processing' AND lease_token = ?
                    AND lease_until IS NOT NULL AND lease_until > ?`,
            ).bind(error, now, now, job.id, leaseToken, now).run();
            if (changesOf(result) !== 1) return staleLeaseResponse(c);
            return c.json({ ok: true, status: "superseded" });
        }
        if (job.attempts >= MAX_ATTEMPTS && !isLocationOperation(job.operation)) {
            const result = await c.env.DB.prepare(
                `UPDATE mail_mutation_jobs
                    SET status = 'failed', last_error = ?, lease_token = NULL,
                        lease_until = NULL, completed_at = ?, updated_at = ?
                  WHERE id = ? AND status = 'processing' AND lease_token = ?
                    AND lease_until IS NOT NULL AND lease_until > ?`,
            ).bind(error || "retry limit exceeded", now, now, job.id, leaseToken, now).run();
            if (changesOf(result) !== 1) return staleLeaseResponse(c);
            return c.json({ ok: true, status: "failed" });
        }
        const requestedDelay = Number(body.retry_after_ms ?? 5000 * (2 ** Math.max(0, job.attempts - 1)));
        const retryAfter = Number.isFinite(requestedDelay)
            ? Math.max(1000, Math.min(MAX_RETRY_MS, Math.trunc(requestedDelay)))
            : 5000;
        const result = await c.env.DB.prepare(
            `UPDATE mail_mutation_jobs
                SET status = 'pending', next_attempt_at = ?, last_error = ?,
                    lease_token = NULL, lease_until = NULL, updated_at = ?
              WHERE id = ? AND status = 'processing' AND lease_token = ?
                AND lease_until IS NOT NULL AND lease_until > ?`,
        ).bind(now + retryAfter, error, now, job.id, leaseToken, now).run();
        if (changesOf(result) !== 1) return staleLeaseResponse(c);
        return c.json({ ok: true, status: "pending", retry_at: now + retryAfter });
    }

    const terminal = requestedStatus as "succeeded" | "failed" | "unsupported";
    if (terminal !== "succeeded") {
        const result = await terminalJobStatement(c, job, leaseToken, terminal, error, now).run();
        if (changesOf(result) !== 1) return staleLeaseResponse(c);
        return c.json({ ok: true, status: terminal });
    }

    if (job.operation === "move") {
        const projection = normalizedMoveProjection(job, body.projection);
        if (!projection) return c.json({ error: "invalid move projection" }, 400);
        const leaseGuard = `EXISTS (
            SELECT 1 FROM mail_mutation_jobs lease
             WHERE lease.id = ? AND lease.status = 'processing' AND lease.lease_token = ?
               AND lease.lease_until IS NOT NULL AND lease.lease_until > ${now}
        )`;
        const results = await c.env.DB.batch([
            c.env.DB.prepare(
                `DELETE FROM emails
                  WHERE id != ?
                    AND account_id = ?
                    AND (source_key = ? OR (provider = 'imap' AND imap_uid = ?))
                    AND ${leaseGuard}`,
            ).bind(
                job.email_id, job.account_id, projection.sourceKey, projection.sourceKey,
                job.id, leaseToken,
            ),
            c.env.DB.prepare(
                `UPDATE emails
                    SET source_folder = ?, source_folder_id = ?, source_key = ?,
                        provider_message_id = ?,
                        imap_uid = CASE WHEN provider = 'imap' THEN ? ELSE imap_uid END,
                        updated_at = ?
                  WHERE id = ? AND ${leaseGuard}`,
            ).bind(
                projection.sourceFolder, projection.sourceFolderId, projection.sourceKey,
                projection.providerMessageId, projection.sourceKey, now, job.email_id,
                job.id, leaseToken,
            ),
            c.env.DB.prepare(
                `UPDATE mail_mutation_jobs
                    SET source_folder = ?, source_folder_id = ?, source_key = ?,
                        provider_message_id = ?, updated_at = ?
                  WHERE email_id = ? AND status = 'pending'
                    AND rowid > (SELECT rowid FROM mail_mutation_jobs WHERE id = ?)
                    AND ${leaseGuard}`,
            ).bind(
                projection.sourceFolder, projection.sourceFolderId, projection.sourceKey,
                projection.providerMessageId, now, job.email_id, job.id, job.id, leaseToken,
            ),
            terminalJobStatement(c, job, leaseToken, "succeeded", error, now),
        ]);
        if (changesOf(results[results.length - 1] as D1Result<unknown>) !== 1) return staleLeaseResponse(c);
        return c.json({
            ok: true,
            status: "succeeded",
            source_folder: projection.sourceFolder,
            source_folder_id: projection.sourceFolderId,
        });
    }

    if (job.operation === "delete") {
        const leaseGuard = `EXISTS (
            SELECT 1 FROM mail_mutation_jobs lease
             WHERE lease.id = ? AND lease.status = 'processing' AND lease.lease_token = ?
               AND lease.lease_until IS NOT NULL AND lease.lease_until > ${now}
        )`;
        const results = await c.env.DB.batch([
            c.env.DB.prepare(
                `UPDATE mail_mutation_jobs
                    SET status = 'superseded', completed_at = ?, updated_at = ?,
                        last_error = COALESCE(last_error, 'message deleted by earlier provider mutation')
                  WHERE email_id = ? AND status = 'pending'
                    AND rowid > (SELECT rowid FROM mail_mutation_jobs WHERE id = ?)
                    AND ${leaseGuard}`,
            ).bind(now, now, job.email_id, job.id, job.id, leaseToken),
            c.env.DB.prepare(`DELETE FROM emails WHERE id = ? AND ${leaseGuard}`).bind(job.email_id, job.id, leaseToken),
            terminalJobStatement(c, job, leaseToken, "succeeded", error, now),
        ]);
        if (changesOf(results[results.length - 1] as D1Result<unknown>) !== 1) return staleLeaseResponse(c);
        return c.json({ ok: true, status: "succeeded", deleted: true });
    }

    const statements = [];
    if (!newer) {
        const column = job.operation === "set_read" ? "is_read" : "is_starred";
        statements.push(
            c.env.DB.prepare(`UPDATE emails SET ${column} = ?, updated_at = ? WHERE id = ? AND EXISTS (
                SELECT 1 FROM mail_mutation_jobs lease
                 WHERE lease.id = ? AND lease.status = 'processing' AND lease.lease_token = ?
                   AND lease.lease_until IS NOT NULL AND lease.lease_until > ?
            )`).bind(job.desired_value ? 1 : 0, now, job.email_id, job.id, leaseToken, now),
        );
    }
    statements.push(terminalJobStatement(c, job, leaseToken, "succeeded", error, now));
    const results = await c.env.DB.batch(statements);
    if (changesOf(results[results.length - 1] as D1Result<unknown>) !== 1) return staleLeaseResponse(c);
    return c.json({ ok: true, status: "succeeded" });
};
