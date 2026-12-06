import type { Context } from "hono";

export type MailMutationOperation = "set_read" | "set_starred" | "move" | "delete";
export type MailMutationTerminalStatus = "succeeded" | "failed" | "unsupported" | "superseded";

export const MAX_ATTEMPTS = 5;
export const MAX_CLAIM = 50;
export const LEASE_MS = 60_000;
export const MAX_RETRY_MS = 5 * 60_000;

export type MutableEmailRow = {
    id: string;
    source: string | null;
    account_id: string | null;
    to_addr: string | null;
    is_read: number | null;
    is_starred: number | null;
    provider: string | null;
    source_folder: string | null;
    source_folder_id: string | null;
    provider_message_id: string | null;
    source_key: string | null;
    imap_uid: string | null;
    message_id_header: string | null;
};

export type MutationJobRow = {
    id: string;
    email_id: string;
    account_id: string;
    source: string | null;
    to_addr: string | null;
    provider: string;
    operation: MailMutationOperation;
    desired_value: number | null;
    source_folder: string | null;
    source_folder_id: string | null;
    target_folder: string | null;
    target_folder_id: string | null;
    provider_message_id: string | null;
    source_key: string | null;
    message_id_header: string | null;
    status: string;
    attempts: number;
    next_attempt_at: number;
    lease_token: string | null;
    lease_until: number | null;
    last_error: string | null;
    created_at: number;
    updated_at: number;
    completed_at: number | null;
};

export type MutationProjection = {
    source_folder?: unknown;
    source_folder_id?: unknown;
    source_key?: unknown;
    provider_message_id?: unknown;
};

export const mutationEmailSelect = `SELECT id, source, account_id, to_addr, is_read, is_starred,
    provider, source_folder, source_folder_id, provider_message_id, source_key, imap_uid,
    message_id_header
    FROM emails WHERE id = ?`;

export const isLocationOperation = (operation: MailMutationOperation): boolean =>
    operation === "move" || operation === "delete";

export const desiredStateColumn = (operation: MailMutationOperation): "is_read" | "is_starred" | null =>
    operation === "set_read" ? "is_read" : operation === "set_starred" ? "is_starred" : null;

export const boundedText = (value: unknown, max = 2048): string | null => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > max) return null;
    return trimmed;
};

export const unsupportedResponse = (
    c: Context<HonoCustomType>,
    support: { provider: string; code: string },
    operation: MailMutationOperation,
) => c.json({
    error: "provider mutation unsupported",
    status: "unsupported",
    code: support.code,
    provider: support.provider,
    operation,
}, 409);

export const inferMutationProvider = (row: Pick<MutableEmailRow, "provider" | "source" | "source_key" | "imap_uid">): string => {
    const explicit = String(row.provider || "").trim().toLowerCase();
    if (explicit) return explicit;
    const key = String(row.source_key || row.imap_uid || "").toLowerCase();
    if (key.startsWith("graph:")) return "graph";
    if (key.startsWith("pop3:")) return "pop3";
    if (key) return "imap";
    const source = String(row.source || "").toLowerCase();
    if (source === "cf_routing" || source === "cloudflare") return "native";
    if (source === "graph_outlook") return "graph";
    if (source.startsWith("imap_")) return "imap";
    return "unknown";
};

export const providerMutationSupport = (
    row: MutableEmailRow,
): { ok: true; provider: "native" | "imap" | "graph" } | { ok: false; provider: string; code: string } => {
    const provider = inferMutationProvider(row);
    if (provider === "native") return { ok: true, provider };
    if (!row.account_id) return { ok: false, provider, code: "missing_mail_account_identity" };
    if (provider === "pop3") return { ok: false, provider, code: "provider_write_unsupported" };
    if (provider === "graph") {
        return row.provider_message_id
            ? { ok: true, provider }
            : { ok: false, provider, code: "missing_provider_message_identity" };
    }
    if (provider === "imap") {
        return (row.source_folder && (row.source_key || row.imap_uid))
            ? { ok: true, provider }
            : { ok: false, provider, code: "missing_imap_message_identity" };
    }
    return { ok: false, provider, code: "provider_write_unsupported" };
};

export const changesOf = (result: D1Result<unknown> | undefined): number =>
    Number((result?.meta as { changes?: number } | undefined)?.changes ?? 0);

export const terminalJobStatement = (
    c: Context<HonoCustomType>,
    job: MutationJobRow,
    leaseToken: string,
    terminal: "succeeded" | "failed" | "unsupported",
    error: string | null,
    now: number,
) => c.env.DB.prepare(
    `UPDATE mail_mutation_jobs
        SET status = ?, last_error = ?, lease_token = NULL, lease_until = NULL,
            completed_at = ?, updated_at = ?
      WHERE id = ? AND status = 'processing' AND lease_token = ?
        AND lease_until IS NOT NULL AND lease_until > ?`,
).bind(terminal, error, now, now, job.id, leaseToken, now);

export const staleLeaseResponse = (c: Context<HonoCustomType>) =>
    c.json({ error: "stale or unknown lease" }, 409);

export const normalizedMoveProjection = (
    job: MutationJobRow,
    projection: MutationProjection | undefined,
): { sourceFolder: string; sourceFolderId: string | null; sourceKey: string; providerMessageId: string | null } | null => {
    const sourceFolder = boundedText(projection?.source_folder, 1024);
    if (!sourceFolder || !job.target_folder || sourceFolder !== job.target_folder) return null;

    const projectedSourceKey = boundedText(projection?.source_key, 4096);
    if (!projectedSourceKey) return null;

    if (job.provider === "imap") {
        if (projectedSourceKey === job.source_key) return null;
        return {
            sourceFolder,
            sourceFolderId: null,
            sourceKey: projectedSourceKey,
            providerMessageId: job.provider_message_id,
        };
    }

    if (job.provider === "graph") {
        const sourceFolderId = boundedText(projection?.source_folder_id, 2048);
        const providerMessageId = boundedText(projection?.provider_message_id, 4096);
        if (!job.target_folder_id || sourceFolderId !== job.target_folder_id) return null;
        if (!job.provider_message_id || providerMessageId !== job.provider_message_id) return null;
        return {
            sourceFolder,
            sourceFolderId,
            sourceKey: projectedSourceKey,
            providerMessageId,
        };
    }

    return null;
};
