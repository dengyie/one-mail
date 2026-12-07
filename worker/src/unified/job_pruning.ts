/**
 * Terminal job rows were never deleted: `mail_mutation_jobs` and
 * `outbound_mail_jobs` only grew. That is not a direct rows_read cost — every
 * lookup is served by a `status`-leading index — but it inflates the table and
 * the index that every claim tick has to walk, and it quietly burns the free
 * tier's row-write budget forever.
 *
 * Pruning is bounded per run and only touches rows that have been terminal long
 * enough to be past any realistic debugging window, so it can never race a live
 * job: pending and processing rows are excluded by the status filter.
 *
 * Idempotency reservations are pruned on a different rule. A row whose job id is
 * filled in is what stops the same x-idempotency-key from sending twice, so it is
 * kept for good. A row with an empty job id is a reservation whose owner died
 * before writing its job; nothing it protects is still in flight, so it is
 * reclaimed once it is past the same window.
 */

import { isShardMode } from "../core/d1_quota.ts";
import { ensureGmailRerouteIdempotencyTable } from "../core/gmail_reroute_idempotency.ts";

const DEFAULT_TERMINAL_RETENTION_DAYS = 30;
const DEFAULT_PRUNE_BATCH = 500;

const MUTATION_TERMINAL_STATUSES = "('succeeded', 'failed', 'unsupported', 'superseded')";
const OUTBOUND_TERMINAL_STATUSES = "('succeeded', 'failed', 'unsupported', 'superseded')";

function deletedRows(result: D1Result<unknown>): number {
    return Number((result.meta as { changes?: number } | undefined)?.changes ?? 0);
}

function boundedDays(value: number): number {
    if (!Number.isFinite(value) || value < 1) return DEFAULT_TERMINAL_RETENTION_DAYS;
    return Math.floor(value);
}

function boundedBatch(value: number): number {
    if (!Number.isFinite(value) || value < 1) return DEFAULT_PRUNE_BATCH;
    return Math.min(Math.floor(value), 5000);
}

export async function pruneTerminalJobs(
    env: Bindings,
    days: number = DEFAULT_TERMINAL_RETENTION_DAYS,
    batchLimit: number = DEFAULT_PRUNE_BATCH,
): Promise<{ mutation: number; outbound: number; idempotency: number }> {
    const cutoff = Date.now() - boundedDays(days) * 24 * 60 * 60 * 1000;
    const limit = boundedBatch(batchLimit);

    // rowid subquery keeps the delete bounded without needing (status, age)
    // to be indexable across two tables with different column sets.
    const mutation = await env.DB.prepare(
        `DELETE FROM mail_mutation_jobs
          WHERE rowid IN (
              SELECT rowid FROM mail_mutation_jobs
               WHERE status IN ${MUTATION_TERMINAL_STATUSES}
                 AND COALESCE(completed_at, updated_at) < ?
               LIMIT ?
          )`,
    ).bind(cutoff, limit).run();

    if (isShardMode(env)) {
        return {
            mutation: deletedRows(mutation),
            outbound: 0,
            idempotency: 0,
        };
    }

    const outbound = await env.DB.prepare(
        `DELETE FROM outbound_mail_jobs
          WHERE rowid IN (
              SELECT rowid FROM outbound_mail_jobs
               WHERE status IN ${OUTBOUND_TERMINAL_STATUSES}
                 AND COALESCE(completed_at, updated_at) < ?
               LIMIT ?
          )`,
    ).bind(cutoff, limit).run();

    await ensureGmailRerouteIdempotencyTable(env.DB);
    const idempotency = await env.DB.prepare(
        `DELETE FROM gmail_reroute_idempotency
          WHERE rowid IN (
              SELECT rowid FROM gmail_reroute_idempotency
               WHERE job_id = ''
                 AND created_at < ?
               LIMIT ?
          )`,
    ).bind(cutoff, limit).run();

    return {
        mutation: deletedRows(mutation),
        outbound: deletedRows(outbound),
        idempotency: deletedRows(idempotency),
    };
}

const isMissingAuxiliaryTable = (error: unknown, table: string): boolean =>
    new RegExp(`no such table:\\s*(?:[A-Za-z0-9_]+\\.)?${table}\\b`, "i").test(String(error));

const sqliteIsoCutoff = (days: number, nowMs: number): string =>
    new Date(nowMs - boundedDays(days) * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");

export async function pruneAuxiliaryLogs(
    env: Bindings,
    batchLimit: number = DEFAULT_PRUNE_BATCH,
): Promise<{ auditLogs: number; backupRuns: number; accountLifecycle: number }> {
    if (isShardMode(env)) {
        return { auditLogs: 0, backupRuns: 0, accountLifecycle: 0 };
    }
    const now = Date.now();
    const limit = boundedBatch(batchLimit);
    const ms90d = now - 90 * 24 * 60 * 60 * 1000;
    const ms30d = now - 30 * 24 * 60 * 60 * 1000;
    const iso90d = sqliteIsoCutoff(90, now);

    let auditLogs = 0;
    try {
        auditLogs = deletedRows(await env.DB.prepare(
            `DELETE FROM audit_logs
              WHERE rowid IN (
                  SELECT rowid FROM audit_logs WHERE created_at < ? LIMIT ?
              )`,
        ).bind(iso90d, limit).run());
    } catch (error) {
        if (!isMissingAuxiliaryTable(error, "audit_logs")) throw error;
    }

    let backupRuns = 0;
    try {
        backupRuns = deletedRows(await env.DB.prepare(
            `DELETE FROM backup_runs
              WHERE rowid IN (
                  SELECT rowid FROM backup_runs
                   WHERE status != 'running' AND started_at < ? LIMIT ?
              )`,
        ).bind(ms90d, limit).run());
    } catch (error) {
        if (!isMissingAuxiliaryTable(error, "backup_runs")) throw error;
    }

    let accountLifecycle = 0;
    try {
        accountLifecycle = deletedRows(await env.DB.prepare(
            `DELETE FROM mail_account_lifecycle
              WHERE rowid IN (
                  SELECT rowid FROM mail_account_lifecycle
                   WHERE state = 'purged' AND purged_at IS NOT NULL AND purged_at < ? LIMIT ?
              )`,
        ).bind(ms30d, limit).run());
    } catch (error) {
        if (!isMissingAuxiliaryTable(error, "mail_account_lifecycle")) throw error;
    }

    return { auditLogs, backupRuns, accountLifecycle };
}