// storage_key is internal storage metadata used for retention and must never be
// returned by list APIs. Build the same JSON array with that property removed.
export const UNIFIED_EMAIL_SELECT = `SELECT id,source,account_id,from_addr,to_addr,subject,COALESCE(internal_date, received_at) as received_at,internal_date,is_read,is_starred,(SELECT json_group_array(CASE WHEN json_type(json_each.value, '$.storage_key') = 'text' AND length(json_extract(json_each.value, '$.storage_key')) = 51 AND substr(json_extract(json_each.value, '$.storage_key'), 1, 8) = 'unified/' AND substr(json_extract(json_each.value, '$.storage_key'), 9) NOT GLOB '*[^A-Za-z0-9_-]*' AND json_type(json_each.value, '$.id') = 'text' AND length(json_extract(json_each.value, '$.id')) BETWEEN 1 AND 160 AND json_extract(json_each.value, '$.id') NOT GLOB '*[^A-Za-z0-9._:-]*' AND json_type(json_each.value, '$.size') = 'integer' AND json_extract(json_each.value, '$.size') BETWEEN 0 AND 31457280 THEN json_set(json_remove(json_each.value, '$.storage_key'), '$.downloadable', json('true')) ELSE json_set(json_remove(json_each.value, '$.storage_key'), '$.downloadable', json('false')) END) FROM json_each(CASE WHEN json_valid(emails.attachments_json) AND json_type(emails.attachments_json) = 'array' THEN emails.attachments_json ELSE '[]' END) WHERE json_each.type = 'object') AS attachments_json,recipient_addrs_json,delivered_to,alias_addr FROM emails`;
export const UNIFIED_EMAIL_ORDER = `COALESCE(internal_date, received_at) DESC, id DESC`;

/**
 * Shape a stored email row into the public alias contract.
 *
 * `recipients` is a real array (not the stored JSON string), `delivered_to` and
 * `alias` are nullable strings. The raw column names are removed so internal
 * storage details do not leak. Idempotent: rows already shaped by a shard keep
 * their values.
 */
export function withUnifiedAliasFields<T extends Record<string, unknown>>(row: T): T {
    const shaped: Record<string, unknown> = { ...row };
    let recipients: string[] = [];
    if (Array.isArray(shaped.recipients)) {
        recipients = shaped.recipients.filter((value): value is string => typeof value === "string");
    } else if (Array.isArray(shaped.recipient_addrs_json)) {
        recipients = shaped.recipient_addrs_json.filter((value): value is string => typeof value === "string");
    } else if (typeof shaped.recipient_addrs_json === "string" && shaped.recipient_addrs_json) {
        try {
            const parsed: unknown = JSON.parse(shaped.recipient_addrs_json);
            if (Array.isArray(parsed)) {
                recipients = parsed.filter((value): value is string => typeof value === "string");
            }
        } catch {
            recipients = [];
        }
    }
    delete shaped.recipient_addrs_json;
    shaped.recipients = recipients;

    const delivered = shaped.delivered_to;
    shaped.delivered_to = typeof delivered === "string" && delivered ? delivered : null;

    const alias = typeof shaped.alias === "string" ? shaped.alias : shaped.alias_addr;
    shaped.alias = typeof alias === "string" && alias ? alias : null;
    delete shaped.alias_addr;
    return shaped as T;
}

export const withUnifiedAliasFieldsAll = <T extends Record<string, unknown>>(rows: T[]): T[] =>
    rows.map(withUnifiedAliasFields);

/**
 * Compact trusted filter-builder IN lists into one JSON binding per dimension.
 *
 * The optional COLLATE NOCASE group must survive the rewrite: `to_addr` is
 * compared case-insensitively (the stored value keeps its original case), and
 * SQLite ignores a COLLATE placed after a parenthesized IN list — so dropping
 * it here would silently restore the case-sensitive behaviour.
 */
export const boundedEmailFilter = (filter: {
    where: string;
    params: (string | number)[];
}): { where: string; params: (string | number)[] } => {
    let index = 0;
    const params: (string | number)[] = [];
    const where = filter.where.replace(
        /((?:\w+\.)?\b(?:source|account_id|to_addr))((?:\s+COLLATE\s+NOCASE)?)\s+IN\s+\((\?(?:,\?)+)\)|\?/g,
        (match: string, column?: string, collate?: string, placeholders?: string) => {
            if (!column || !placeholders) {
                params.push(filter.params[index++]);
                return match;
            }
            const length = placeholders.split(",").length;
            params.push(JSON.stringify(filter.params.slice(index, index + length)));
            index += length;
            return `${column}${collate ?? ""} IN (SELECT value FROM json_each(?))`;
        },
    );
    return { where, params };
};
