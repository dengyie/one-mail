import { Context } from 'hono';
import i18n from '../i18n';
import type { RawMailRow } from '../models';

export const handleListQuery = async (
    c: Context<HonoCustomType>,
    query: string,
    countQuery: string,
    params: string[],
    limit: string | number | undefined | null,
    offset: string | number | undefined | null,
    /** Must be pre-validated (e.g. whitelist), NOT raw user input. Interpolated directly into SQL. */
    orderBy?: string,
    hiddenFields: string[] = [],
    options: { skipCount?: boolean; mapRows?: (rows: Record<string, unknown>[]) => Record<string, unknown>[] } = {},
): Promise<Response> => {
    const msgs = i18n.getMessagesbyContext(c);
    if (typeof limit === 'string') {
        limit = parseInt(limit);
    }
    if (typeof offset === 'string') {
        offset = parseInt(offset);
    }
    if (!limit || limit < 0 || limit > 100) {
        return c.text(msgs.InvalidLimitMsg, 400);
    }
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
        return c.text(msgs.InvalidOffsetMsg, 400);
    }
    const orderClause = orderBy || 'id desc';
    const resultsQuery = `${query} order by ${orderClause} limit ? offset ?`;
    const { results } = await c.env.DB.prepare(resultsQuery).bind(
        ...params, limit, offset,
    ).all();
    // skipCount 让调用方（如轮询探测）跳过 COUNT(*)：计数随过滤集线性放大 rows_read。
    const count = offset == 0
        ? (options.skipCount ? null : await c.env.DB.prepare(countQuery).bind(...params).first('count'))
        : 0;
    const mappedResults = options.mapRows
        ? options.mapRows(results as Record<string, unknown>[])
        : (results as Record<string, unknown>[]);
    if (hiddenFields.length === 0) {
        return c.json({ results: mappedResults, count });
    }

    const filteredResults = mappedResults.map((row) => hideObjectFields(row, hiddenFields));
    return c.json({ results: filteredResults, count });
};

export const hideObjectFields = <T extends Record<string, unknown>>(
    row: T,
    fields: string[],
): T => {
    const filteredRow = { ...row };
    for (const field of fields) {
        delete filteredRow[field];
    }
    return filteredRow;
};

/**
 * handleListQuery variant for raw_mails: resolves raw_blob → raw after query.
 */
export const handleMailListQuery = async (
    c: Context<HonoCustomType>,
    query: string,
    countQuery: string,
    params: string[],
    limit: string | number | undefined | null,
    offset: string | number | undefined | null,
    orderBy?: string,
    options: { skipCount?: boolean } = {},
): Promise<Response> => {
    const { resolveRawEmailList } = await import('../gzip');
    const msgs = i18n.getMessagesbyContext(c);
    if (typeof limit === 'string') limit = parseInt(limit);
    if (typeof offset === 'string') offset = parseInt(offset);
    if (!limit || limit < 0 || limit > 100) return c.text(msgs.InvalidLimitMsg, 400);
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) return c.text(msgs.InvalidOffsetMsg, 400);
    const orderClause = orderBy || 'id desc';
    const resultsQuery = `${query} order by ${orderClause} limit ? offset ?`;
    const { results } = await c.env.DB.prepare(resultsQuery).bind(
        ...params, limit, offset,
    ).all<RawMailRow>();
    const resolvedResults = await resolveRawEmailList(results);
    // skipCount 让调用方（如后台轮询）跳过 COUNT(*)；与 handleListQuery 一致，
    // 跳过的计数返回 null 而不是 0——0 会被读成「邮箱是空的」，事实是「没算」。
    const count = options.skipCount ? null : offset == 0 ? await c.env.DB.prepare(
        countQuery,
    ).bind(...params).first('count') : 0;
    return c.json({ results: resolvedResults, count });
};
