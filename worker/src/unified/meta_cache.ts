/**
 * Shared L1 (isolate WeakMap) + L2 (KV) cache for high-read metadata and short-window statistics.
 * Keyed by unwrapped D1 handle + auth scope + query parameters so cross-tenant data never mixes.
 */
import type { Context } from "hono";
import { unwrapD1 } from "../core/d1_quota.ts";

export const META_OPTIONS_TTL_MS = 300_000;
export const META_KV_TTL_SECONDS = 600;
export const SHORT_STATS_TTL_MS = 60_000;

const META_CACHE_MAX_ENTRIES = 32;
const SHORT_STATS_MAX_ENTRIES = 64;
const META_KV_PREFIX = "one-mail:meta-cache:v1:";

type CacheEntry = { expiresAt: number; payload: unknown };

const metaL1Cache = new WeakMap<object, Map<string, CacheEntry>>();
const shortStatsCache = new WeakMap<object, Map<string, CacheEntry>>();

const evictOldestIfFull = (bucket: Map<string, CacheEntry>, maxEntries: number): void => {
    if (bucket.size < maxEntries) return;
    const oldestKey = bucket.keys().next().value;
    if (oldestKey !== undefined) bucket.delete(oldestKey);
};

export const clearMetaOptionsCache = (db?: D1Database): void => {
    if (!db) return;
    const unwrapped = unwrapD1(db);
    metaL1Cache.delete(unwrapped);
    shortStatsCache.delete(unwrapped);
};

export const metaAuthScopeKey = (c: Context<HonoCustomType>): string => {
    const userAuth = c.get("unifiedUserAuth");
    if (userAuth) {
        return userAuth.isAdmin ? "admin" : `user:${userAuth.userPayload?.user_id ?? ""}`;
    }
    const addrAuth = c.get("addressAuth");
    if (addrAuth) return `addr:${addrAuth.address.toLowerCase()}`;
    const apiKey = c.get("apiKey");
    if (apiKey) return `key:${apiKey.id ?? apiKey.role}:${apiKey.allowed_sources ?? ""}:${apiKey.allowed_accounts ?? ""}`;
    return "anon";
};

export const sortedQueryKey = (query: Record<string, string | undefined> = {}): string =>
    Object.keys(query)
        .sort()
        .map((k) => `${k}=${query[k] ?? ""}`)
        .join("&");

export async function readMetaCache<T>(
    db: D1Database,
    kv: KVNamespace | undefined,
    key: string,
    now: number = Date.now(),
): Promise<T | null> {
    const cacheDb = unwrapD1(db);
    const bucket = metaL1Cache.get(cacheDb);
    const hit = bucket?.get(key);
    if (hit && hit.expiresAt > now) {
        return hit.payload as T;
    }
    if (!kv || typeof kv.get !== "function") return null;
    try {
        const raw = await kv.get(`${META_KV_PREFIX}${key}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as { payload?: T } | null;
        if (!parsed || parsed.payload === undefined) return null;
        const nextBucket = bucket ?? new Map<string, CacheEntry>();
        if (!bucket) metaL1Cache.set(cacheDb, nextBucket);
        evictOldestIfFull(nextBucket, META_CACHE_MAX_ENTRIES);
        nextBucket.set(key, { expiresAt: now + META_OPTIONS_TTL_MS, payload: parsed.payload });
        return parsed.payload;
    } catch {
        return null;
    }
}

export async function writeMetaCache(
    db: D1Database,
    kv: KVNamespace | undefined,
    key: string,
    payload: unknown,
    now: number = Date.now(),
): Promise<void> {
    const cacheDb = unwrapD1(db);
    const bucket = metaL1Cache.get(cacheDb) ?? new Map<string, CacheEntry>();
    if (!metaL1Cache.has(cacheDb)) metaL1Cache.set(cacheDb, bucket);
    evictOldestIfFull(bucket, META_CACHE_MAX_ENTRIES);
    bucket.set(key, { expiresAt: now + META_OPTIONS_TTL_MS, payload });

    if (!kv || typeof kv.put !== "function") return;
    try {
        await kv.put(
            `${META_KV_PREFIX}${key}`,
            JSON.stringify({ payload }),
            { expirationTtl: META_KV_TTL_SECONDS },
        );
    } catch {
        // Best-effort KV cache write; isolate L1 still holds the entry.
    }
}

export function readShortStatsCache<T>(
    db: D1Database,
    key: string,
    now: number = Date.now(),
): T | null {
    const bucket = shortStatsCache.get(unwrapD1(db));
    const hit = bucket?.get(key);
    if (hit && hit.expiresAt > now) return hit.payload as T;
    return null;
}

export function writeShortStatsCache(
    db: D1Database,
    key: string,
    payload: unknown,
    now: number = Date.now(),
): void {
    const cacheDb = unwrapD1(db);
    const bucket = shortStatsCache.get(cacheDb) ?? new Map<string, CacheEntry>();
    if (!shortStatsCache.has(cacheDb)) shortStatsCache.set(cacheDb, bucket);
    evictOldestIfFull(bucket, SHORT_STATS_MAX_ENTRIES);
    bucket.set(key, { expiresAt: now + SHORT_STATS_TTL_MS, payload });
}
