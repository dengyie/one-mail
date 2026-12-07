import { Context } from 'hono';
import i18n from '../i18n';
import { getBooleanValue, getIntValue } from '../utils';
import { unbindTelegramByAddress } from '../telegram_api/common';

export const cleanup = async (
    c: Context<HonoCustomType>,
    cleanType: string | undefined | null,
    cleanDays: number | undefined | null,
): Promise<boolean> => {
    const msgs = i18n.getMessagesbyContext(c);
    if (!cleanType || typeof cleanDays !== 'number' || !Number.isFinite(cleanDays) || cleanDays < 0 || cleanDays > 1000) {
        throw new Error(msgs.InvalidCleanupConfigMsg);
    }
    let cleanupBatchSize = getIntValue(c.env.CLEANUP_BATCH_SIZE, 3000);
    if (!Number.isInteger(cleanupBatchSize) || cleanupBatchSize < 1 || cleanupBatchSize > 5000) {
        cleanupBatchSize = 3000;
    }
    console.log(`Cleanup ${cleanType} before ${cleanDays} days`);
    switch (cleanType) {
        case 'inactiveAddress':
            await batchDeleteAddressWithData(
                c,
                `id IN (`
                + `SELECT id FROM address WHERE (source_meta IS NULL OR source_meta != 'external') `
                + `AND updated_at < datetime('now', '-${cleanDays} day') `
                + `ORDER BY updated_at, id LIMIT ${cleanupBatchSize})`,
            );
            break;
        case 'addressCreated':
            await batchDeleteAddressWithData(
                c,
                `id IN (`
                + `SELECT id FROM address WHERE (source_meta IS NULL OR source_meta != 'external') `
                + `AND created_at < datetime('now', '-${cleanDays} day') `
                + `ORDER BY created_at, id LIMIT ${cleanupBatchSize})`,
            );
            break;
        case 'unboundAddress':
            await batchDeleteAddressWithData(
                c,
                `id IN (
                    SELECT id FROM address
                    WHERE (source_meta IS NULL OR source_meta != 'external')
                      AND NOT EXISTS (
                        SELECT 1 FROM users_address ua WHERE ua.address_id = address.id
                    )
                      AND created_at < datetime('now', '-${cleanDays} day')
                    ORDER BY created_at, id
                    LIMIT ${cleanupBatchSize})`,
            );
            break;
        case 'mails':
            await c.env.DB.prepare(`
                DELETE FROM raw_mails WHERE id IN (
                    SELECT id FROM raw_mails
                    WHERE created_at < datetime('now', ?)
                    ORDER BY created_at, id
                    LIMIT ?
                )`,
            ).bind(`-${cleanDays} day`, cleanupBatchSize).run();
            break;
        case 'mails_unknow':
            await c.env.DB.prepare(`
                DELETE FROM raw_mails WHERE id IN (
                    SELECT id FROM raw_mails
                    WHERE address COLLATE NOCASE NOT IN (SELECT name FROM address)
                      AND created_at < datetime('now', ?)
                    ORDER BY created_at, id
                    LIMIT ?
                )`,
            ).bind(`-${cleanDays} day`, cleanupBatchSize).run();
            break;
        case 'sendbox':
            await c.env.DB.prepare(`
                DELETE FROM sendbox WHERE id IN (
                    SELECT id FROM sendbox
                    WHERE created_at < datetime('now', ?)
                    ORDER BY created_at, id
                    LIMIT ?
                )`,
            ).bind(`-${cleanDays} day`, cleanupBatchSize).run();
            break;
        case 'emptyAddress':
            await batchDeleteAddressWithData(
                c,
                `id IN (
                    SELECT id FROM address
                    WHERE (source_meta IS NULL OR source_meta != 'external')
                      AND NOT EXISTS (
                          SELECT 1 FROM raw_mails rm
                           WHERE rm.address COLLATE NOCASE = address.name
                      )
                      AND NOT EXISTS (
                          SELECT 1 FROM emails e
                           WHERE e.source = 'cf_routing'
                             AND e.to_addr COLLATE NOCASE = address.name
                      )
                      AND created_at < datetime('now', '-${cleanDays} day')
                    ORDER BY created_at, id
                    LIMIT ${cleanupBatchSize})`,
            );
            break;
        default:
            throw new Error(msgs.InvalidCleanTypeMsg);
    }
    return true;
};

const batchDeleteAddressWithData = async (
    c: Context<HonoCustomType>,
    addressQueryCondition: string,
): Promise<boolean> => {
    const { results } = await c.env.DB.prepare(
        `SELECT id, name FROM address WHERE (source_meta IS NULL OR source_meta != 'external') AND (${addressQueryCondition})`,
    ).all<{ id: number; name: string }>();
    const targets = results ?? [];
    if (targets.length === 0) {
        return true;
    }
    const idsJson = JSON.stringify(targets.map((row) => row.id));
    const namesJson = JSON.stringify(targets.map((row) => row.name));
    await c.env.DB.batch([
        c.env.DB.prepare(
            `DELETE FROM raw_mails WHERE address COLLATE NOCASE IN (SELECT value FROM json_each(?))`,
        ).bind(namesJson),
        c.env.DB.prepare(
            `DELETE FROM emails WHERE source = 'cf_routing' AND to_addr COLLATE NOCASE IN (SELECT value FROM json_each(?))`,
        ).bind(namesJson),
        c.env.DB.prepare(
            `DELETE FROM sendbox WHERE address COLLATE NOCASE IN (SELECT value FROM json_each(?))`,
        ).bind(namesJson),
        c.env.DB.prepare(
            `DELETE FROM auto_reply_mails WHERE address COLLATE NOCASE IN (SELECT value FROM json_each(?))`,
        ).bind(namesJson),
        c.env.DB.prepare(
            `DELETE FROM address_sender WHERE address COLLATE NOCASE IN (SELECT value FROM json_each(?))`,
        ).bind(namesJson),
        c.env.DB.prepare(
            `DELETE FROM users_address WHERE address_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
        ).bind(idsJson),
        c.env.DB.prepare(
            `DELETE FROM address WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
        ).bind(idsJson),
    ]);
    return true;
};

export const deleteAddressWithData = async (
    c: Context<HonoCustomType>,
    address: string | undefined | null,
    address_id: number | undefined | null,
): Promise<boolean> => {
    const msgs = i18n.getMessagesbyContext(c);
    if (!getBooleanValue(c.env.ENABLE_USER_DELETE_EMAIL)) {
        throw new Error(msgs.UserDeleteEmailDisabledMsg);
    }
    if (!address && !address_id) {
        throw new Error(msgs.RequiredFieldMsg);
    }
    if (!address_id) {
        address_id = await c.env.DB.prepare(
            `SELECT id FROM address where name = ?`,
        ).bind(address).first<number>('id');
    } else if (!address) {
        address = await c.env.DB.prepare(
            `SELECT name FROM address where id = ?`,
        ).bind(address_id).first<string>('name');
    }
    if (!address || !address_id) {
        throw new Error(msgs.AddressNotFoundMsg);
    }
    await unbindTelegramByAddress(c, address);
    const batchResults = await c.env.DB.batch([
        c.env.DB.prepare(`DELETE FROM raw_mails WHERE address COLLATE NOCASE = ?`).bind(address),
        c.env.DB.prepare(`DELETE FROM emails WHERE source = 'cf_routing' AND to_addr COLLATE NOCASE = ?`).bind(address),
        c.env.DB.prepare(`DELETE FROM address_sender WHERE address COLLATE NOCASE = ?`).bind(address),
        c.env.DB.prepare(`DELETE FROM sendbox WHERE address COLLATE NOCASE = ?`).bind(address),
        c.env.DB.prepare(`DELETE FROM users_address WHERE address_id = ?`).bind(address_id),
        c.env.DB.prepare(`DELETE FROM auto_reply_mails WHERE address COLLATE NOCASE = ?`).bind(address),
        c.env.DB.prepare(`DELETE FROM address WHERE id = ?`).bind(address_id),
    ]);
    if (!batchResults.every((res) => res.success)) {
        throw new Error(msgs.OperationFailedMsg);
    }
    return true;
};
