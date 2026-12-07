import { Context } from 'hono';
import { cleanup } from './common'
import { CONSTANTS } from './constants'
import { getJsonSettingStrict } from './utils';
import { CleanupSettings } from './models';
import { executeCustomSqlCleanup } from './admin_api/cleanup_api';
import {
    cleanupMirroredRawMails,
    cleanupOldPurgedEmails,
    cleanupReadEmails,
    cleanupSpamTrashEmails,
    compressLegacyHtmlBodies,
    purgeLegacyEmailHeaders,
    purgeOldEmailBodies,
} from './unified/retention';
import { pruneAuxiliaryLogs, pruneTerminalJobs } from './unified/job_pruning';
import { reconcileSendMailLimitReservations, countUnknownSendMailReservations } from './mails_api/send_mail_limit_utils';
import { isShardMode, resolveShardId, viewD1Quota } from './core/d1_quota.ts';
import { D1_RETENTION_WRITE_BUDGET_CEILING } from './core/d1_quota_limits.ts';
import { processUnifiedMirrorJobs, reconcileUnifiedMirrorJobs } from './unified/mirror_jobs.ts';
import { maybeRunScheduledBackup } from './backup/backup_service.ts';

const RETENTION_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const RETENTION_KEY = "one-mail:retention:last-success";
const RETENTION_ATTEMPT_KEY = "one-mail:retention:last-attempt";
const RETENTION_LOCK_NAME = "one-mail:retention";
const RETENTION_LOCK_TTL_MS = 30 * 60 * 1000;
const RETENTION_BATCH_LIMIT = 500;
const RETENTION_MAX_BATCHES = 4;
const MB = 1024 * 1024;
const STORAGE_WARNING_BYTES = 350 * MB;
const STORAGE_CRITICAL_BYTES = 425 * MB;

type RetentionPolicy = {
    tier: "normal" | "warning" | "critical";
    bodyDays: number;
    readDays: number;
    rawDays: number;
    spamTrashDays: number;
    emergencyPurgedDays: number | null;
};

function selectRetentionPolicy(dbSizeBytes: number | null): RetentionPolicy {
    if (dbSizeBytes !== null && dbSizeBytes >= STORAGE_CRITICAL_BYTES) {
        return { tier: "critical", bodyDays: 7, readDays: 30, rawDays: 1, spamTrashDays: 7, emergencyPurgedDays: 180 };
    }
    if (dbSizeBytes !== null && dbSizeBytes >= STORAGE_WARNING_BYTES) {
        return { tier: "warning", bodyDays: 14, readDays: 60, rawDays: 2, spamTrashDays: 14, emergencyPurgedDays: null };
    }
    return { tier: "normal", bodyDays: 30, readDays: 90, rawDays: 7, spamTrashDays: 30, emergencyPurgedDays: null };
}

function retentionNames(env: Bindings): { success: string; attempt: string; lock: string } {
    const suffix = isShardMode(env) ? `:${resolveShardId(env)}` : "";
    return {
        success: `${RETENTION_KEY}${suffix}`,
        attempt: `${RETENTION_ATTEMPT_KEY}${suffix}`,
        lock: `${RETENTION_LOCK_NAME}${suffix}`,
    };
}

function resultChanges(result: D1Result<unknown>): number {
    return Number((result.meta as { changes?: number } | undefined)?.changes ?? 0);
}

async function acquireRetentionLock(env: Bindings, lockName: string): Promise<string | null> {
    const owner = crypto.randomUUID();
    const now = Date.now();
    try {
        const result = await env.DB.prepare(`INSERT INTO scheduled_locks (name, owner, locked_until)
             VALUES (?, ?, ?)
             ON CONFLICT(name) DO UPDATE SET
                 owner = excluded.owner,
                 locked_until = excluded.locked_until
             WHERE scheduled_locks.locked_until <= ?`)
            .bind(lockName, owner, now + RETENTION_LOCK_TTL_MS, now).run();
        return resultChanges(result) === 1 ? owner : null;
    } catch (error) {
        console.error("retention lock unavailable; skipping scheduled cleanup", error);
        return null;
    }
}

async function releaseRetentionLock(env: Bindings, lockName: string, owner: string): Promise<void> {
    try {
        await env.DB.prepare(`DELETE FROM scheduled_locks WHERE name = ? AND owner = ?`)
            .bind(lockName, owner).run();
    } catch (error) {
        console.error("retention lock release failed", error);
    }
}

export async function scheduled(event: ScheduledEvent, env: Bindings, ctx: any) {
    console.log("Scheduled event: ", event);
    const names = retentionNames(env);
    const shardMode = isShardMode(env);
    // Unified mirror recovery is independent of the retention lock and KV
    // marker. Keep it outside that gate so a retention contention or missing
    // KV binding cannot leave native messages permanently out of the inbox.
    if (!shardMode) {
        try {
            const recovered = await reconcileUnifiedMirrorJobs(env);
            const mirrors = await processUnifiedMirrorJobs(env);
            if (recovered || mirrors.succeeded || mirrors.retried || mirrors.dropped) {
                console.log("one-mail unified mirror retries:", JSON.stringify({ recovered, ...mirrors }));
            }
        } catch (error) {
            console.error("one-mail unified mirror retry failed", error);
        }
    }
    // D1 snapshot is independent of the retention lock: it has its own 20h
    // cooldown in the ledger and must not be skipped because cleanup is busy.
    if (!shardMode) {
        try {
            const backup = await maybeRunScheduledBackup(env);
            if (backup.skipped === "ledger_unavailable") {
                console.warn("one-mail d1 backup skipped: backup_runs missing (apply 2026-11-07-backup-runs.sql)");
            } else if (!backup.skipped) {
                console.log("one-mail d1 backup:", JSON.stringify(backup));
            }
        } catch (error) {
            console.error("one-mail d1 backup failed", error);
        }
    }
    if (!shardMode) {
        try {
            const quota = await reconcileSendMailLimitReservations(env);
            const unknown = await countUnknownSendMailReservations(env.DB);
            if (quota.released > 0 || quota.purged > 0 || unknown > 0) {
                console.log("one-mail send quota reconciliation:", JSON.stringify({ ...quota, unknown }));
            }
            if (unknown > 0) {
                console.warn("one-mail has provider delivery outcomes requiring confirmation", { unknown });
            }
        } catch (error) {
            console.error("one-mail send quota reconciliation failed", error);
        }
    }

    // Check KV + 6h cooldown BEFORE acquiring scheduled_locks so 35/36 cron
    // ticks do not spend D1 rows_written locking and unlocking only to exit on cooldown.
    if (!env.KV) {
        console.error("one-mail retention skipped (KV binding is required)");
        return;
    }
    const now = Date.now();
    const lastSuccess = Number(await env.KV.get(names.success) || 0);
    const lastAttempt = Number(await env.KV.get(names.attempt) || 0);
    const lastRun = Math.max(
        Number.isFinite(lastSuccess) && lastSuccess > 0 ? lastSuccess : 0,
        Number.isFinite(lastAttempt) && lastAttempt > 0 ? lastAttempt : 0,
    );
    if (lastRun > 0 && now - lastRun < RETENTION_COOLDOWN_MS) {
        console.log("one-mail retention skipped (cooldown)");
        return;
    }

    const owner = await acquireRetentionLock(env, names.lock);
    if (!owner) {
        console.log("one-mail retention skipped (lock held or migration pending)");
        return;
    }
    try {
        // Record the attempt before any expensive work. If a cleanup path
        // fails, the marker remains and prevents a ten-minute cron from
        // repeatedly consuming D1 quota until the next retry window.
        await env.KV.put(names.attempt, String(now), { expirationTtl: 24 * 60 * 60 });

        let quota = null;
        try {
            quota = await viewD1Quota(env);
        } catch (error) {
            console.warn("one-mail d1 quota check unavailable; continuing with normal retention policy", error);
        }
        if (quota && quota.rows_written >= D1_RETENTION_WRITE_BUDGET_CEILING) {
            console.log("one-mail retention skipped (daily rows_written budget ceiling)", JSON.stringify({
                rows_written: quota.rows_written,
                ceiling: D1_RETENTION_WRITE_BUDGET_CEILING,
            }));
            return;
        }
        const policy = selectRetentionPolicy(quota?.db_size_bytes ?? null);
        if (policy.tier !== "normal") {
            console.log("one-mail retention escalated policy:", JSON.stringify(policy));
        }

        const p = await purgeOldEmailBodies(env, policy.bodyDays, RETENTION_BATCH_LIMIT, RETENTION_MAX_BATCHES);
        console.log("one-mail body retention purge:", JSON.stringify(p));
        const lh = await purgeLegacyEmailHeaders(env, RETENTION_BATCH_LIMIT, RETENTION_MAX_BATCHES);
        if (lh.purged > 0) {
            console.log("one-mail legacy header purge:", JSON.stringify(lh));
        }
        const gz = await compressLegacyHtmlBodies(env, 100, 2);
        if (gz.compressed > 0) {
            console.log("one-mail html gzip backfill:", JSON.stringify(gz));
        }
        const st = await cleanupSpamTrashEmails(env, policy.spamTrashDays, RETENTION_BATCH_LIMIT, RETENTION_MAX_BATCHES);
        if (st.deleted > 0) {
            console.log("one-mail spam/trash retention cleanup:", JSON.stringify(st));
        }
        const r = await cleanupReadEmails(env, policy.readDays, RETENTION_BATCH_LIMIT, RETENTION_MAX_BATCHES);
        console.log("one-mail retention cleanup:", JSON.stringify(r));
        if (policy.emergencyPurgedDays !== null) {
            const ep = await cleanupOldPurgedEmails(env, policy.emergencyPurgedDays, RETENTION_BATCH_LIMIT, RETENTION_MAX_BATCHES);
            if (ep.deleted > 0) {
                console.log("one-mail emergency purged-row cleanup:", JSON.stringify(ep));
            }
        }
        if (!shardMode) {
            const rm = await cleanupMirroredRawMails(env, policy.rawDays, RETENTION_BATCH_LIMIT, RETENTION_MAX_BATCHES);
            if (rm.deleted > 0) {
                console.log("one-mail raw_mails retention cleanup:", JSON.stringify(rm));
            }
        }

        // Terminal job rows used to accumulate forever. Same bounded six-hour
        // window as the mail retention above, so a cron tick can never turn into
        // an unbounded delete pass.
        try {
            const pruned = await pruneTerminalJobs(env, 14, RETENTION_BATCH_LIMIT);
            const aux = shardMode ? { auditLogs: 0, backupRuns: 0, accountLifecycle: 0 } : await pruneAuxiliaryLogs(env, RETENTION_BATCH_LIMIT);
            if (pruned.mutation > 0 || pruned.outbound > 0 || pruned.idempotency > 0
                || aux.auditLogs > 0 || aux.backupRuns > 0 || aux.accountLifecycle > 0) {
                console.log("one-mail terminal job pruning:", JSON.stringify({ ...pruned, ...aux }));
            }
        } catch (error) {
            console.error("one-mail terminal job pruning failed", error);
        }

        // Legacy cleanup is intentionally in the same bounded six-hour window;
        // otherwise auto_cleanup would bypass the retention quota guard.
        // SHARD_MODE D1 has no sendbox/address/raw_mails/settings; skip those paths.
        if (!shardMode) {
            const autoCleanupSetting = await getJsonSettingStrict<CleanupSettings>(
                { env: env, } as Context<HonoCustomType>,
                CONSTANTS.AUTO_CLEANUP_KEY
            );
            if (autoCleanupSetting) {
                console.log("autoCleanupSetting:", JSON.stringify(autoCleanupSetting));
                if (autoCleanupSetting.enableMailsAutoCleanup) {
                    await cleanup({ env: env, } as Context<HonoCustomType>, "mails", autoCleanupSetting.cleanMailsDays);
                }
                if (autoCleanupSetting.enableUnknowMailsAutoCleanup) {
                    await cleanup({ env: env, } as Context<HonoCustomType>, "mails_unknow", autoCleanupSetting.cleanUnknowMailsDays);
                }
                if (autoCleanupSetting.enableSendBoxAutoCleanup) {
                    await cleanup({ env: env, } as Context<HonoCustomType>, "sendbox", autoCleanupSetting.cleanSendBoxDays);
                }
                if (autoCleanupSetting.enableInactiveAddressAutoCleanup) {
                    await cleanup({ env: env, } as Context<HonoCustomType>, "inactiveAddress", autoCleanupSetting.cleanInactiveAddressDays);
                }
                if (autoCleanupSetting.enableAddressAutoCleanup) {
                    await cleanup({ env: env, } as Context<HonoCustomType>, "addressCreated", autoCleanupSetting.cleanAddressDays);
                }
                if (autoCleanupSetting.enableUnboundAddressAutoCleanup) {
                    await cleanup({ env: env, } as Context<HonoCustomType>, "unboundAddress", autoCleanupSetting.cleanUnboundAddressDays);
                }
                if (autoCleanupSetting.enableEmptyAddressAutoCleanup) {
                    await cleanup({ env: env, } as Context<HonoCustomType>, "emptyAddress", autoCleanupSetting.cleanEmptyAddressDays);
                }
                if (autoCleanupSetting.customSqlCleanupList && autoCleanupSetting.customSqlCleanupList.length > 0) {
                    for (const customSql of autoCleanupSetting.customSqlCleanupList) {
                        if (customSql.enabled && customSql.sql) {
                            const result = await executeCustomSqlCleanup(
                                { env: env, } as Context<HonoCustomType>,
                                customSql
                            );
                            if (!result.success) {
                                throw new Error(`Custom SQL cleanup [${customSql.name}] failed: ${result.error}`);
                            }
                        }
                    }
                }
            } else {
                console.log("No auto cleanup settings found, skipping cleanup.");
            }
        }

        // Record success only after every bounded cleanup path completed.
        await env.KV.put(names.success, String(Date.now()), { expirationTtl: 24 * 60 * 60 });
    } catch (error) {
        console.error("one-mail scheduled cleanup failed; next run may retry", error);
    } finally {
        await releaseRetentionLock(env, names.lock, owner);
    }
}
