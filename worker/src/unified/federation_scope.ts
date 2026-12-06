import type { Context } from "hono";
import {
    createShardResponseBudget,
    type ShardFetchOptions,
} from "./shard_client.ts";
import { hasRemoteShards, loadShardMap, type ShardEndpoint, type ShardMap } from "./shard_map.ts";
import { SHARD_FETCH_TIMEOUT_MS, uniqueStrings } from "./shard_merge.ts";
import { resolveScopedEmailFilter } from "./auth_scope.ts";
import { scopeQuery } from "./api_keys.ts";
import { boundedEmailFilter } from "./unified_sql.ts";

export { hasRemoteShards, loadShardMap };

export type FederationScope = { account_ids: string[] | null; sources: string[] | null };
export type ScopedTarget = { shard: ShardEndpoint; scope: FederationScope };

export const remoteAccountIds = (map: ShardMap): string[] => uniqueStrings(Object.keys(map.accounts));

export const excludeRemoteSql = (map: ShardMap): { sql: string; params: string[] } => {
    const ids = remoteAccountIds(map);
    if (ids.length === 0) return { sql: "1=1", params: [] };
    return {
        sql: `(source = 'cf_routing' OR account_id IS NULL OR account_id NOT IN (SELECT value FROM json_each(?)))`,
        params: [JSON.stringify(ids)],
    };
};

export const skipRemoteForFilter = (rest: Record<string, string | undefined>): boolean => {
    if (rest.domain) return true;
    return (rest.source || "").trim().toLowerCase() === "cf_routing";
};

const requestedAccounts = (rest: Record<string, string | undefined>): string[] | null => {
    if (!rest.account_id) return null;
    return uniqueStrings(rest.account_id.split(","));
};

export const scopedRest = (
    c: Context<HonoCustomType>,
    rest: Record<string, string | undefined>,
): Record<string, string | undefined> => {
    const key = c.get("apiKey");
    return key && !c.get("unifiedUserAuth") ? scopeQuery(key, rest) : rest;
};

export const listOwnedAccountIds = async (c: Context<HonoCustomType>): Promise<string[] | null> => {
    const userAuth = c.get("unifiedUserAuth");
    if (userAuth?.isAdmin) return null;
    const userId = userAuth?.userPayload?.user_id;
    if (userId) {
        const { results } = await c.env.DB.prepare(
            `SELECT id FROM user_mail_accounts WHERE user_id = ?`,
        ).bind(userId).all<{ id: string }>();
        return (results || []).map((row) => row.id);
    }
    const key = c.get("apiKey");
    if (!key) return [];
    if (key.role === "admin") return null;
    const accounts = scopeQuery(key, {}).account_id;
    return accounts ? uniqueStrings(accounts.split(",")) : null;
};

export const scopedTargets = (
    map: ShardMap, rest: Record<string, string | undefined>, owned: string[] | null,
): ScopedTarget[] => {
    const requested = requestedAccounts(rest);
    const requestedSet = requested ? new Set(requested) : null;
    const candidates = owned ?? requested ?? Object.keys(map.accounts);
    const grouped = new Map<string, string[]>();
    for (const id of candidates) {
        if (!Object.hasOwn(map.accounts, id) || (requestedSet && !requestedSet.has(id))) continue;
        const owner = map.accounts[id];
        const ids = grouped.get(owner);
        if (ids) ids.push(id);
        else grouped.set(owner, [id]);
    }
    const sources = rest.source ? uniqueStrings(rest.source.split(",")) : null;
    const targets: ScopedTarget[] = [];
    for (const shard of map.shards) {
        const ids = grouped.get(shard.id);
        if (ids?.length) targets.push({ shard, scope: { account_ids: ids, sources } });
    }
    return targets;
};

export const requestLimits = (c: Context<HonoCustomType>, maxBodyBytes: number): ShardFetchOptions => ({
    deadlineAtMs: performance.now() + SHARD_FETCH_TIMEOUT_MS,
    signal: c.req.raw?.signal,
    responseBudget: createShardResponseBudget(),
    maxBodyBytes,
});

export const localScopedWhere = async (
    c: Context<HonoCustomType>,
    map: ShardMap,
    rest: Record<string, string | undefined>,
) => {
    const scoped = boundedEmailFilter(await resolveScopedEmailFilter(c, rest));
    const exclude = excludeRemoteSql(map);
    return {
        where: `(${scoped.where}) AND ${exclude.sql}`,
        params: [...scoped.params, ...exclude.params],
    };
};

export const withDegraded = (body: Record<string, unknown>, degraded: string[]): Record<string, unknown> => {
    if (degraded.length) body.degraded = degraded;
    return body;
};

/**
 * Keep migrated primary email copies out of the existing apply-if-exists handlers.
 */
export const primaryOnlyContext = (
    c: Context<HonoCustomType>,
    map: ShardMap,
): Context<HonoCustomType> => {
    const exclude = excludeRemoteSql(map);
    const db = new Proxy(c.env.DB, {
        get(target, property) {
            if (property === "prepare") return (sql: string) => {
                if (/^\s*SELECT\b/i.test(sql)
                    && /\bFROM\s+emails\s+WHERE\s+id\s*=\s*\?\s*$/i.test(sql)) {
                    const statement = target.prepare(`${sql} AND ${exclude.sql}`);
                    return new Proxy(statement, {
                        get(stmt, key) {
                            if (key === "bind") return (...values: unknown[]) => stmt.bind(...values, ...exclude.params);
                            const value = Reflect.get(stmt, key);
                            return typeof value === "function" ? value.bind(stmt) : value;
                        },
                    });
                }
                return target.prepare(sql);
            };
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
    return new Proxy(c, {
        get(target, property) {
            if (property === "env") return { ...target.env, DB: db };
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
};
