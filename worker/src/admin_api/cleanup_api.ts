import { Context } from 'hono';

import { cleanup } from '../common';
import { CONSTANTS } from '../constants';
import { auditSqlFingerprint, resolveAuditActor, resolveAuditIp, writeAudit } from '../core/audit_log.ts';
import { getJsonSetting, saveSetting } from '../utils';
import { CleanupSettings, CustomSqlCleanup } from '../models';
import i18n from '../i18n';
import type { LocaleMessages } from '../i18n/type';
import {
    normalizeCustomSql as normalizeSql,
    validateCustomSql,
    type SqlValidationError,
} from './cleanup_sql_policy.ts';
export { validateCustomSql };

// Get error message from error type
const getValidationErrorMsg = (errorType: SqlValidationError, msgs: LocaleMessages): string => {
    switch (errorType) {
        case 'empty': return msgs.SqlEmptyMsg;
        case 'too_long': return msgs.SqlTooLongMsg;
        case 'not_delete': return msgs.SqlOnlyDeleteMsg;
        case 'multiple_statements': return msgs.SqlSingleStatementMsg;
        case 'has_comments': return msgs.SqlNoCommentsMsg;
        default: {
            const _never: never = errorType;
            return _never;
        }
    }
};

// Execute custom SQL cleanup
export const executeCustomSqlCleanup = async (
    c: Context<HonoCustomType>,
    customSql: CustomSqlCleanup
): Promise<{ success: boolean; rowsAffected?: number; error?: string }> => {
    const msgs = i18n.getMessagesbyContext(c);
    if (!customSql || !customSql.sql) {
        return { success: false, error: msgs.InvalidCleanupConfigMsg };
    }

    const validation = validateCustomSql(customSql.sql);
    if (!validation.valid) {
        return { success: false, error: getValidationErrorMsg(validation.errorType!, msgs) };
    }

    const sql = normalizeSql(customSql.sql);

    try {
        console.log(`Executing custom SQL cleanup [${customSql.name}]: ${sql}`);
        const result = await c.env.DB.prepare(sql).run();
        const rowsAffected = result.meta?.changes ?? 0;
        console.log(`Custom SQL cleanup [${customSql.name}] completed, rows affected: ${rowsAffected}`);
        await writeAudit(c.env, {
            actor: resolveAuditActor(c),
            action: "cleanup.custom_sql",
            targetType: "cleanup",
            targetId: customSql.name ?? null,
            detail: {
                sql_fingerprint: await auditSqlFingerprint(sql),
                sql_length: sql.length,
                rows_affected: rowsAffected,
            },
            ip: resolveAuditIp(c),
        });
        return { success: true, rowsAffected };
    } catch (error) {
        const errorMessage = (error as Error).message || "Unknown error";
        console.error(`Custom SQL cleanup [${customSql.name}] failed:`, errorMessage);
        await writeAudit(c.env, {
            actor: resolveAuditActor(c),
            action: "cleanup.custom_sql.failed",
            targetType: "cleanup",
            targetId: customSql.name ?? null,
            // Deliberately omit the driver error text: SQLite can echo the
            // statement (including operator filter values) back in it.
            detail: { sql_fingerprint: await auditSqlFingerprint(sql), sql_length: sql.length },
            ip: resolveAuditIp(c),
        });
        return { success: false, error: errorMessage };
    }
};

export default {
    cleanup: async (c: Context<HonoCustomType>) => {
        const msgs = i18n.getMessagesbyContext(c);
        const { cleanType, cleanDays } = await c.req.json();
        try {
            await cleanup(c, cleanType, cleanDays);
        } catch (error) {
            console.error(error);
            return c.text(`${msgs.OperationFailedMsg}: ${(error as Error).message}`, 500)
        }
        return c.json({ success: true })
    },
    getCleanup: async (c: Context<HonoCustomType>) => {
        const cleanupSetting = await getJsonSetting<CleanupSettings>(c, CONSTANTS.AUTO_CLEANUP_KEY);
        return c.json(cleanupSetting)
    },
    saveCleanup: async (c: Context<HonoCustomType>) => {
        const msgs = i18n.getMessagesbyContext(c);
        const cleanupSetting = await c.req.json<CleanupSettings>();

        // Validate custom SQL cleanup list
        if (cleanupSetting.customSqlCleanupList && cleanupSetting.customSqlCleanupList.length > 0) {
            for (const customSql of cleanupSetting.customSqlCleanupList) {
                if (customSql.sql) {
                    const validation = validateCustomSql(customSql.sql);
                    if (!validation.valid) {
                        const errorMsg = getValidationErrorMsg(validation.errorType!, msgs);
                        return c.text(`[${customSql.name || 'unnamed'}]: ${errorMsg}`, 400);
                    }
                }
            }
        }

        await saveSetting(c, CONSTANTS.AUTO_CLEANUP_KEY, JSON.stringify(cleanupSetting));
        return c.json({ success: true })
    }
}
