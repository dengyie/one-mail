import type { Context } from "hono";
import { checkRowAccess } from "./auth_scope.ts";
import { clearMetaOptionsCache } from "./extra_endpoints.ts";
import { resolveMoveTarget, type UnifiedFolderRow } from "./folders.ts";
import {
    boundedText,
    desiredStateColumn,
    inferMutationProvider,
    isLocationOperation,
    mutationEmailSelect,
    providerMutationSupport,
    unsupportedResponse,
    type MailMutationOperation,
    type MailMutationTerminalStatus,
    type MutableEmailRow,
    type MutationJobRow,
} from "./mutation_policy.ts";
import { claimMutationJobs, reportMutationResult } from "./mutation_worker_api.ts";

export {
    claimMutationJobs,
    inferMutationProvider,
    providerMutationSupport,
    reportMutationResult,
};
export type {
    MailMutationOperation,
    MailMutationTerminalStatus,
    MutableEmailRow,
};

type StarBody = { is_starred?: number };
type MoveBody = { folder_id?: number | string };

const loadMutableEmail = async (c: Context<HonoCustomType>): Promise<MutableEmailRow | null> =>
    await c.env.DB.prepare(mutationEmailSelect).bind(c.req.param("id")).first<MutableEmailRow>();

const updateNativeState = async (
    c: Context<HonoCustomType>,
    row: MutableEmailRow,
    operation: "set_read" | "set_starred",
    desired: number,
) => {
    const column = operation === "set_read" ? "is_read" : "is_starred";
    await c.env.DB.prepare(`UPDATE emails SET ${column} = ?, updated_at = ? WHERE id = ?`)
        .bind(desired, Date.now(), row.id).run();
    return c.json({
        ok: true,
        status: "succeeded",
        operation,
        desired_value: desired,
        ...(operation === "set_read" ? { is_read: desired } : { is_starred: desired }),
    });
};

const supersedeOlderPendingIntent = async (
    c: Context<HonoCustomType>,
    row: MutableEmailRow,
    operation: MailMutationOperation,
    id: string,
    now: number,
) => {
    if (isLocationOperation(operation)) {
        await c.env.DB.prepare(
            `UPDATE mail_mutation_jobs
                SET status = 'superseded', completed_at = ?, updated_at = ?
              WHERE email_id = ? AND operation IN ('move', 'delete') AND status = 'pending'
                AND attempts = 0
                AND id != ?
                AND rowid < (SELECT rowid FROM mail_mutation_jobs WHERE id = ?)`,
        ).bind(now, now, row.id, id, id).run();
        return;
    }
    await c.env.DB.prepare(
        `UPDATE mail_mutation_jobs
            SET status = 'superseded', completed_at = ?, updated_at = ?
          WHERE email_id = ? AND operation = ? AND status = 'pending'
            AND id != ?
            AND rowid < (SELECT rowid FROM mail_mutation_jobs WHERE id = ?)`,
    ).bind(now, now, row.id, operation, id, id).run();
};

const queueExternalMutation = async (
    c: Context<HonoCustomType>,
    row: MutableEmailRow,
    provider: "imap" | "graph",
    operation: MailMutationOperation,
    desired: number | null,
    target?: UnifiedFolderRow | null,
) => {
    const now = Date.now();
    const id = crypto.randomUUID();

    await c.env.DB.prepare(
        `INSERT INTO mail_mutation_jobs (
            id, email_id, account_id, source, to_addr, provider, operation, desired_value,
            source_folder, source_folder_id, target_folder, target_folder_id,
            provider_message_id, source_key, message_id_header,
            status, attempts, next_attempt_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?)`,
    ).bind(
        id, row.id, row.account_id, row.source, row.to_addr, provider, operation, desired,
        row.source_folder, row.source_folder_id,
        target?.canonical_name ?? null, target?.provider_folder_id ?? null,
        row.provider_message_id, row.source_key || row.imap_uid, row.message_id_header, now, now,
    ).run();

    await supersedeOlderPendingIntent(c, row, operation, id, now);

    const column = desiredStateColumn(operation);
    if (column && (desired === 0 || desired === 1)) {
        await c.env.DB.prepare(`UPDATE emails SET ${column} = ?, updated_at = ? WHERE id = ?`)
            .bind(desired, now, row.id).run();
    }

    return c.json({
        ok: true,
        status: "queued",
        job_id: id,
        operation,
        desired_value: desired,
        ...(target ? {
            target_folder: target.canonical_name,
            target_folder_id: target.provider_folder_id,
        } : {}),
    }, 202);
};

const mutateMessageState = async (
    c: Context<HonoCustomType>,
    operation: "set_read" | "set_starred",
    explicitDesired?: number,
) => {
    const row = await loadMutableEmail(c);
    if (!row) return c.json({ error: "not found" }, 404);
    if (!(await checkRowAccess(c, row))) return c.json({ error: "forbidden" }, 403);

    let desired: number;
    if (explicitDesired === 0 || explicitDesired === 1) {
        desired = explicitDesired;
    } else if (operation === "set_read") {
        desired = row.is_read === 1 ? 0 : 1;
    } else {
        desired = row.is_starred === 1 ? 0 : 1;
    }

    const support = providerMutationSupport(row);
    if (!support.ok) return unsupportedResponse(c, support, operation);
    if (support.provider === "native") {
        return updateNativeState(c, row, operation, desired);
    }
    return queueExternalMutation(c, row, support.provider, operation, desired);
};

export const markRead = (c: Context<HonoCustomType>) => mutateMessageState(c, "set_read", 1);
export const markUnread = (c: Context<HonoCustomType>) => mutateMessageState(c, "set_read", 0);

export const toggleStar = async (c: Context<HonoCustomType>) => {
    const body = await c.req.json<StarBody>().catch((): StarBody => ({}));
    const desired = typeof body?.is_starred === "number" ? (body.is_starred ? 1 : 0) : undefined;
    return mutateMessageState(c, "set_starred", desired);
};

export const moveEmail = async (c: Context<HonoCustomType>) => {
    const row = await loadMutableEmail(c);
    if (!row) return c.json({ error: "not found" }, 404);
    if (!(await checkRowAccess(c, row))) return c.json({ error: "forbidden" }, 403);

    const support = providerMutationSupport(row);
    if (!support.ok) return unsupportedResponse(c, support, "move");
    if (support.provider === "native") {
        return c.json({
            error: "provider mutation unsupported",
            status: "unsupported",
            code: "native_folder_move_unsupported",
            provider: "native",
            operation: "move",
        }, 409);
    }
    if (support.provider === "imap" && !boundedText(row.message_id_header, 4096)) {
        return unsupportedResponse(c, { provider: "imap", code: "missing_imap_message_id" }, "move");
    }

    const body = await c.req.json<MoveBody>().catch((): MoveBody => ({}));
    const folderId = Number(body.folder_id);
    if (!Number.isSafeInteger(folderId) || folderId <= 0 || !row.account_id) {
        return c.json({ error: "valid folder_id required" }, 400);
    }
    const target = await resolveMoveTarget(c, row.account_id, support.provider, folderId);
    if (!target) return c.json({ error: "target folder not found for this mail account" }, 400);
    if (support.provider === "graph" && !boundedText(target.provider_folder_id, 2048)) {
        return unsupportedResponse(c, { provider: "graph", code: "missing_provider_folder_identity" }, "move");
    }

    const sameFolder = target.provider_folder_id && row.source_folder_id
        ? target.provider_folder_id === row.source_folder_id
        : target.canonical_name === row.source_folder;
    if (sameFolder) {
        return c.json({
            ok: true,
            status: "succeeded",
            operation: "move",
            source_folder: row.source_folder,
            source_folder_id: row.source_folder_id,
        });
    }
    return queueExternalMutation(c, row, support.provider, "move", null, target);
};

export const deleteEmail = async (c: Context<HonoCustomType>) => {
    const row = await loadMutableEmail(c);
    if (!row) return c.json({ error: "not found" }, 404);
    if (!(await checkRowAccess(c, row))) return c.json({ error: "forbidden" }, 403);

    const support = providerMutationSupport(row);
    if (!support.ok) return unsupportedResponse(c, support, "delete");
    if (support.provider === "native") {
        await c.env.DB.prepare(`DELETE FROM emails WHERE id = ?`).bind(row.id).run();
        await c.env.DB.prepare(`DELETE FROM raw_mails WHERE unified_id = ? OR message_id = ?`)
            .bind(row.id, row.id).run()
            .catch((error) => {
                if (!/no such table:\s*raw_mails/i.test(String(error))) {
                    console.warn("failed to delete raw_mails row during native delete", error);
                }
            });
        clearMetaOptionsCache(c.env.DB);
        return c.json({ ok: true, status: "succeeded", operation: "delete", deleted: true });
    }
    return queueExternalMutation(c, row, support.provider, "delete", null);
};

const canReadMutationJob = async (c: Context<HonoCustomType>, job: MutationJobRow): Promise<boolean> => {
    const row = await c.env.DB.prepare(
        `SELECT source, account_id, to_addr FROM emails WHERE id = ?`,
    ).bind(job.email_id).first<{ source?: string | null; account_id?: string | null; to_addr?: string | null }>();
    if (row) return checkRowAccess(c, row);
    return checkRowAccess(c, { source: job.source, account_id: job.account_id, to_addr: job.to_addr });
};

export const getMutationStatus = async (c: Context<HonoCustomType>) => {
    const job = await c.env.DB.prepare(
        `SELECT id, email_id, account_id, source, to_addr, provider, operation,
                desired_value, source_folder, source_folder_id, target_folder,
                target_folder_id, provider_message_id, source_key, message_id_header,
                status, attempts, last_error, created_at, updated_at, completed_at
           FROM mail_mutation_jobs WHERE id = ?`,
    ).bind(c.req.param("id")).first<MutationJobRow>();
    if (!job) return c.json({ error: "not found" }, 404);
    if (!(await canReadMutationJob(c, job))) return c.json({ error: "forbidden" }, 403);

    return c.json({
        id: job.id,
        email_id: job.email_id,
        operation: job.operation,
        desired_value: job.desired_value,
        target_folder: job.target_folder,
        target_folder_id: job.target_folder_id,
        status: job.status,
        attempts: job.attempts,
        error: job.last_error,
        created_at: job.created_at,
        updated_at: job.updated_at,
        completed_at: job.completed_at,
    });
};
