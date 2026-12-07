import type { Context } from "hono";
import { planListShards } from "./shard_breaker.ts";
import {
    fanOutShardRequests,
    SHARD_LIST_MAX_BYTES,
    type ShardFetchOptions,
    type ShardRequest,
} from "./shard_client.ts";
import { groupAccountsByShard, shardById, type ShardMap } from "./shard_map.ts";
import { mergeCounts, mergeStringSets } from "./shard_merge.ts";
import { listFolders } from "./folders.ts";
import { buildVerifAddrClause, escapeSqlLike, mapVerifCodeRows, type VerifRow } from "./verifcode.ts";
import {
    stripHtmlToText,
    applyConfiguredAliases,
    buildMailboxOptions,
    collectMailboxAliases,
    mergeAliasLists,
    type MailboxOption,
} from "./extra_endpoints.ts";
import {
    metaAuthScopeKey,
    readMetaCache,
    readShortStatsCache,
    sortedQueryKey,
    writeMetaCache,
    writeShortStatsCache,
} from "./meta_cache.ts";
import {
    listOwnedAccountIds,
    localScopedWhere,
    remoteAccountIds,
    requestLimits,
    scopedRest,
    scopedTargets,
    skipRemoteForFilter,
    withDegraded,
} from "./federation_scope.ts";

const queryStringForShard = (
    rest: Record<string, string | undefined>,
    accountIds: string[] | null,
): string => {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(rest)) {
        if (value == null || value === "" || key === "account_id") continue;
        qs.set(key, value);
    }
    if (accountIds) qs.set("account_id", accountIds.join(","));
    const encoded = qs.toString();
    return encoded ? `?${encoded}` : "";
};

type FanOutOk<T> = { ok: true; shard_id: string; data: T };

const fanOutExtra = async <T>(
    c: Context<HonoCustomType>,
    map: ShardMap,
    path: string,
    rest: Record<string, string | undefined>,
    limits: ShardFetchOptions,
    options: { breaker?: boolean } = {},
): Promise<{ results: FanOutOk<T>[]; degraded: string[] }> => {
    const degraded: string[] = [];
    const results: FanOutOk<T>[] = [];
    rest = scopedRest(c, rest);
    if (skipRemoteForFilter(rest)) return { results, degraded };
    const owned = await listOwnedAccountIds(c);
    let targets = scopedTargets(map, rest, owned);
    if (options.breaker && targets.length) {
        const plan = await planListShards(c.env, targets, rest, 0, Date.now(), limits.signal);
        const skipIds = new Set<string>([...plan.countDisabled, ...plan.stale.map(target => target.shard.id)]);
        if (skipIds.size) {
            degraded.push(...targets.filter(target => skipIds.has(target.shard.id)).map(target => target.shard.id));
            targets = targets.filter(target => !skipIds.has(target.shard.id));
        }
    }
    const remote = await fanOutShardRequests<T>(targets.map(target => ({
        shard: target.shard, path: `${path}${queryStringForShard(rest, null)}`, init: { scope: target.scope },
    })), limits);
    for (const result of remote) {
        if (!result.ok) {
            degraded.push(result.shard_id);
            continue;
        }
        if (result.data == null) continue;
        results.push(result as FanOutOk<T>);
    }
    return { results, degraded };
};

const mergeMailboxSets = (sets: MailboxOption[][]): MailboxOption[] => {
    const merged = new Map<string, MailboxOption>();
    for (const set of sets) {
        for (const row of set) {
            if (!row || typeof row.account_id !== "string" || !row.account_id) continue;
            const existing = merged.get(row.account_id);
            if (!existing) {
                merged.set(row.account_id, {
                    account_id: row.account_id,
                    source: row.source ?? null,
                    to_addr: row.to_addr ?? null,
                    count: Number(row.count) || 0,
                    aliases: mergeAliasLists(row.aliases),
                });
                continue;
            }
            existing.count += Number(row.count) || 0;
            existing.source ??= row.source ?? null;
            existing.to_addr ??= row.to_addr ?? null;
            existing.aliases = mergeAliasLists(existing.aliases, row.aliases);
        }
    }
    return [...merged.values()]
        .sort((a, b) => b.count - a.count || a.account_id.localeCompare(b.account_id))
        .slice(0, 100);
};

export const federatedCount = async (
    c: Context<HonoCustomType>,
    map: ShardMap,
): Promise<Response> => {
    const rest = c.req.query();
    const mapSig = `${map.shards.map((s) => s.id).join(",")}:${Object.keys(map.accounts).length}`;
    const cacheKey = `fed-count:${metaAuthScopeKey(c)}|${mapSig}|${sortedQueryKey(rest)}`;
    const cached = readShortStatsCache<{ count: number }>(c.env.DB, cacheKey);
    if (cached) return c.json(cached);

    const limits = requestLimits(c, SHARD_LIST_MAX_BYTES);
    const scoped = await localScopedWhere(c, map, rest);
    const localCount = await c.env.DB.prepare(`SELECT count(*) as count FROM emails WHERE ${scoped.where}`)
        .bind(...scoped.params).first("count");
    const { results, degraded } = await fanOutExtra<{ count?: number }>(c, map, "/shard/count", rest, limits, { breaker: true });
    const count = mergeCounts([
        Number(localCount || 0),
        ...results.map((result) => result.data.count ?? 0),
    ]) ?? 0;
    const body = withDegraded({ count }, degraded);
    if (degraded.length === 0) writeShortStatsCache(c.env.DB, cacheKey, body);
    return c.json(body);
};

export const federatedStats = async (
    c: Context<HonoCustomType>,
    map: ShardMap,
): Promise<Response> => {
    const rest = c.req.query();
    const mapSig = `${map.shards.map((s) => s.id).join(",")}:${Object.keys(map.accounts).length}`;
    const cacheKey = `fed-stats:${metaAuthScopeKey(c)}|${mapSig}|${sortedQueryKey(rest)}`;
    const cached = readShortStatsCache<{ count: number; unread: number }>(c.env.DB, cacheKey);
    if (cached) return c.json(cached);

    const limits = requestLimits(c, SHARD_LIST_MAX_BYTES);
    const scoped = await localScopedWhere(c, map, rest);
    const local = await c.env.DB.prepare(
        `SELECT count(*) as count,
                COALESCE(SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END), 0) as unread
         FROM emails WHERE ${scoped.where}`,
    ).bind(...scoped.params).first() as { count?: number | string; unread?: number | string } | null;
    const { results, degraded } = await fanOutExtra<{ count?: number; unread?: number }>(c, map, "/shard/stats", rest, limits, { breaker: true });
    let count = Number(local?.count || 0);
    let unread = Number(local?.unread || 0);
    for (const result of results) {
        count += Number(result.data.count || 0);
        unread += Number(result.data.unread || 0);
    }
    const body = withDegraded({ count, unread }, degraded);
    if (degraded.length === 0) writeShortStatsCache(c.env.DB, cacheKey, body);
    return c.json(body);
};

export const federatedVerifCodes = async (
    c: Context<HonoCustomType>,
    map: ShardMap,
): Promise<Response> => {
    const limits = requestLimits(c, SHARD_LIST_MAX_BYTES);
    const q = c.req.query();
    const addr = typeof q.addr === "string" ? q.addr.trim().toLowerCase() : "";
    const rawDomain = typeof q.domain === "string" ? q.domain.trim().toLowerCase() : "";
    const hasValidDomain = Boolean(rawDomain && /^[a-z0-9.-]+$/.test(rawDomain) && rawDomain.includes("."));
    const isAdmin = Boolean(c.get("unifiedUserAuth")?.isAdmin || c.get("apiKey")?.role === "admin");

    const scopedInput: Record<string, string | undefined> = { ...q, addr: undefined };
    if (!isAdmin && hasValidDomain) {
        scopedInput.domain = undefined;
    }
    const scoped = await localScopedWhere(c, map, scopedInput);

    let nonAdminDomainClause = "";
    const nonAdminDomainParams: (string | number)[] = [];
    if (!isAdmin && hasValidDomain) {
        nonAdminDomainClause = " AND emails.source = 'cf_routing' AND emails.to_addr COLLATE NOCASE LIKE ? ESCAPE '\\'";
        nonAdminDomainParams.push(`%@${escapeSqlLike(rawDomain)}`);
    }

    let freshMs = 10 * 60 * 1000;
    if (q.fresh !== undefined) {
        const n = Number(q.fresh);
        if (!Number.isFinite(n) || n < 0) return c.json({ error: "invalid fresh" }, 400);
        freshMs = n;
    }
    if (freshMs > 0 && freshMs < 10000) freshMs = freshMs * 60 * 1000;
    const since = Date.now() - freshMs;

    const { clause: addrClause, params: addrParams } = buildVerifAddrClause(addr);

    const { results: localRows } = await c.env.DB.prepare(
        `SELECT subject,
                CASE WHEN (text_body IS NOT NULL AND trim(text_body) != '')
                     THEN substr(text_body, 1, 3000)
                     ELSE '' END AS text_body,
                CASE WHEN (text_body IS NULL OR trim(text_body) = '')
                      AND (html_body IS NULL OR substr(html_body, 1, 4) != 'gz1:')
                     THEN substr(html_body, 1, 3000)
                     ELSE '' END AS html_body,
                from_addr, to_addr, received_at, source FROM emails
         WHERE ${scoped.where}${nonAdminDomainClause}${addrClause} AND COALESCE(internal_date, received_at) >= ? ORDER BY COALESCE(internal_date, received_at) DESC, id DESC LIMIT 50`,
    ).bind(...scoped.params, ...nonAdminDomainParams, ...addrParams, since).all();

    const localOut = mapVerifCodeRows(localRows as Record<string, unknown>[], stripHtmlToText);

    const { results, degraded } = await fanOutExtra<{ results?: VerifRow[] }>(c, map, "/shard/verifcodes", q, limits);
    const merged: VerifRow[] = [...localOut];
    for (const result of results) merged.push(...(result.data.results || []));
    merged.sort((a, b) => Number(b.received_at || 0) - Number(a.received_at || 0));
    const seen = new Set<string>();
    const out: VerifRow[] = [];
    for (const row of merged) {
        if (!row.code) continue;
        const key = `${row.to_addr}|${row.received_at}|${row.code}|${row.from_addr}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(row);
        if (out.length >= 50) break;
    }
    return c.json(withDegraded({ results: out }, degraded));
};

export const federatedMeta = async (
    c: Context<HonoCustomType>,
    map: ShardMap,
): Promise<Response> => {
    const mapSig = `${map.shards.map((s) => s.id).join(",")}:${Object.keys(map.accounts).length}`;
    const cacheKey = `fed:${metaAuthScopeKey(c)}|${mapSig}`;
    const hit = await readMetaCache(c.env.DB, c.env.KV, cacheKey);
    if (hit) return c.json(hit);

    const limits = requestLimits(c, SHARD_LIST_MAX_BYTES);
    const scoped = await localScopedWhere(c, map, {});
    const [sourceRes, mailboxRes, toAddrRes, aliasRes] = await Promise.all([
        c.env.DB.prepare(`SELECT DISTINCT source FROM emails WHERE ${scoped.where} AND source IS NOT NULL LIMIT 50`).bind(...scoped.params).all<{ source: string }>(),
        c.env.DB.prepare(
            `SELECT account_id, MAX(source) AS source, MAX(to_addr) AS to_addr, count(*) AS total
             FROM emails
             WHERE ${scoped.where} AND account_id IS NOT NULL AND account_id != '' AND (source IS NULL OR source != 'cf_routing')
             GROUP BY account_id ORDER BY total DESC, account_id LIMIT 100`,
        ).bind(...scoped.params).all<{ account_id: string; source: string | null; to_addr: string | null; total: number | string }>(),
        c.env.DB.prepare(`SELECT DISTINCT to_addr FROM emails WHERE ${scoped.where} AND to_addr IS NOT NULL LIMIT 200`).bind(...scoped.params).all<{ to_addr: string }>(),
        c.env.DB.prepare(
            `SELECT account_id, lower(alias_addr) AS addr, count(*) AS total
             FROM emails
             WHERE ${scoped.where} AND account_id IS NOT NULL AND account_id != ''
               AND alias_addr IS NOT NULL AND alias_addr != ''
             GROUP BY account_id, alias_addr COLLATE NOCASE
             ORDER BY total DESC, addr LIMIT 500`,
        ).bind(...scoped.params).all<{ account_id: string; addr: string; total: number | string }>(),
    ]);
    const { results, degraded } = await fanOutExtra<{
        sources?: string[];
        accounts?: string[];
        mailboxes?: MailboxOption[];
        to_addrs?: string[];
    }>(c, map, "/shard/meta", {}, limits, { breaker: true });
    const mailboxes = mergeMailboxSets([
        buildMailboxOptions(mailboxRes.results || [], aliasRes.results || []),
        ...results.map((result) => result.data.mailboxes || []),
    ]);
    await applyConfiguredAliases(c, mailboxes);
    const payload = withDegraded({
        sources: mergeStringSets([
            (sourceRes.results || []).map((row) => row.source),
            ...results.map((result) => result.data.sources),
        ], 50),
        accounts: mailboxes.map((row) => row.account_id),
        mailboxes,
        to_addrs: mergeStringSets([
            (toAddrRes.results || []).map((row) => row.to_addr),
            ...results.map((result) => result.data.to_addrs),
        ], 200),
        aliases: collectMailboxAliases(mailboxes),
    }, degraded);
    if (degraded.length === 0) {
        await writeMetaCache(c.env.DB, c.env.KV, cacheKey, payload);
    }
    return c.json(payload);
};

export const federatedFolders = async (
    c: Context<HonoCustomType>,
    map: ShardMap,
): Promise<Response> => {
    const limits = requestLimits(c, SHARD_LIST_MAX_BYTES);
    const localRes = await listFolders(c);
    const local = await localRes.json() as { results?: Array<{ account_id?: string }>; error?: string };
    if (localRes.status !== 200) return localRes;
    const remoteIds = new Set(remoteAccountIds(map));
    const localRows = (local.results || []).filter((row) => !row.account_id || !remoteIds.has(row.account_id));
    const rest = c.req.query();
    const { results, degraded } = await fanOutExtra<{ results?: unknown[] }>(c, map, "/shard/folders", rest, limits);
    const merged = [...localRows];
    for (const result of results) merged.push(...((result.data.results || []) as typeof localRows));
    return c.json(withDegraded({ results: merged }, degraded));
};

/** Shard-then-metadata cascade. Returns false if any mapped shard rejected the purge. */
export const purgeShardAccounts = async (
    map: ShardMap,
    accountIds: readonly string[],
): Promise<boolean> => {
    const grouped = groupAccountsByShard(map, accountIds);
    if (grouped.size === 0) return true;
    const requests: ShardRequest[] = [];
    for (const [shardId, ids] of grouped) {
        const shard = shardById(map, shardId);
        if (!shard) return false;
        requests.push({ shard, path: "/shard/accounts/purge", init: { method: "POST", body: { account_ids: ids } } });
    }
    const results = await fanOutShardRequests<{ ok?: boolean; account_ids?: unknown; deleted?: unknown }>(requests, { maxBodyBytes: SHARD_LIST_MAX_BYTES });
    return results.every((result) => {
        if (!result.ok || !result.data || result.data.ok !== true) return false;
        const ids = Array.isArray(result.data.account_ids)
            ? result.data.account_ids.filter((id): id is string => typeof id === "string")
            : [];
        const expected = grouped.get(result.shard_id) || [];
        if (ids.length !== expected.length || ids.some((id, index) => id !== expected[index])) return false;
        return Number.isSafeInteger(result.data.deleted) && Number(result.data.deleted) >= 0;
    });
};
