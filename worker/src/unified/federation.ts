import type { Context } from "hono";
import { planListShards, persistListSnapshots, serveStalePages } from "./shard_breaker.ts";
import { remoteListPages } from "./shard_list_pages.ts";
import {
    fanOutShardRequests,
    fetchShardJson,
    fetchShardStream,
    SHARD_ATTACHMENT_MAX_BYTES,
    SHARD_DETAIL_MAX_BYTES,
    SHARD_LIST_MAX_BYTES,
    type ShardCallResult,
    type ShardFetchOptions,
    type ShardRequest,
} from "./shard_client.ts";
import {
    hasRemoteShards,
    loadShardMap,
    type ShardEndpoint,
    type ShardMap,
} from "./shard_map.ts";
import {
    MAX_UNIFIED_OFFSET,
    mergeCounts,
    mergeSortedEmailPages,
    type MergeEmailRow,
} from "./shard_merge.ts";
import { resolveScopedEmailFilter } from "./auth_scope.ts";
import { encodeEmailCursor } from "./cursor";
import { executeCursorList, executeUnboundedOffsetList } from "./unified_list.ts";
import { UNIFIED_EMAIL_ORDER, boundedEmailFilter } from "./unified_sql.ts";
import { safeAttachmentId } from "./attachments.ts";
import {
    excludeRemoteSql,
    listOwnedAccountIds,
    primaryOnlyContext,
    requestLimits,
    scopedRest,
    scopedTargets,
    skipRemoteForFilter,
    withDegraded,
    type FederationScope,
    type ScopedTarget,
} from "./federation_scope.ts";
import {
    federatedCount,
    federatedFolders,
    federatedMeta,
    federatedStats,
    federatedVerifCodes,
    purgeShardAccounts,
} from "./federation_aggregates.ts";

export {
    excludeRemoteSql,
    federatedCount,
    federatedFolders,
    federatedMeta,
    federatedStats,
    federatedVerifCodes,
    hasRemoteShards,
    loadShardMap,
    primaryOnlyContext,
    purgeShardAccounts,
};
export type { FederationScope, ScopedTarget };

export type FederatedListInput = {
    rest: Record<string, string | undefined>;
    limit: number;
    offset?: number;
    cursor?: string;
    withCount: boolean;
};

const localList = async (
    c: Context<HonoCustomType>,
    map: ShardMap,
    input: FederatedListInput,
    fetchLimit: number,
) => {
    const scoped = boundedEmailFilter(await resolveScopedEmailFilter(c, input.rest));
    const exclude = excludeRemoteSql(map);
    const where = `(${scoped.where}) AND ${exclude.sql}`;
    const params = [...scoped.params, ...exclude.params];
    if (input.offset !== undefined) {
        return executeUnboundedOffsetList(c, {
            where,
            params,
            limit: fetchLimit,
            offset: 0,
            withCount: input.withCount,
            orderBy: UNIFIED_EMAIL_ORDER,
        });
    }
    return executeCursorList(c, {
        where,
        params,
        limit: fetchLimit,
        cursor: input.cursor,
        withCount: input.withCount,
    });
};

export const federatedListEmails = async (
    c: Context<HonoCustomType>,
    map: ShardMap,
    input: FederatedListInput,
): Promise<Response> => {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
        return c.json({ error: "invalid limit" }, 400);
    }
    if (input.offset !== undefined && (!Number.isInteger(input.offset) || input.offset < 0)) {
        return c.json({ error: "invalid offset" }, 400);
    }
    if (input.offset !== undefined && input.offset > MAX_UNIFIED_OFFSET) {
        return c.json({ error: "offset exceeds 500; use cursor pagination" }, 400);
    }
    const limits = requestLimits(c, SHARD_LIST_MAX_BYTES);
    input = { ...input, rest: scopedRest(c, input.rest) };

    const fetchLimit = input.offset !== undefined ? input.offset + input.limit : input.limit + 1;
    let local;
    try {
        local = await localList(c, map, input, fetchLimit);
    } catch (error) {
        if (error instanceof Error && error.message === "invalid cursor") {
            return c.json({ error: "invalid cursor" }, 400);
        }
        throw error;
    }

    const degraded: string[] = [];
    const pages: MergeEmailRow[][] = [local.results];
    const counts: (number | null)[] = [local.count];

    let unavailable: string[] = [];
    const staleShards: string[] = [];
    let countDisabled = false;
    if (!skipRemoteForFilter(input.rest)) {
        const owned = await listOwnedAccountIds(c);
        const pageSize = Math.min(100, fetchLimit);
        const plan = await planListShards(c.env, scopedTargets(map, input.rest, owned), input.rest, pageSize, Date.now(), limits.signal);
        countDisabled = plan.countDisabled.size > 0;
        const remote = await remoteListPages(plan.live, input, local.results, fetchLimit, limits, plan.countDisabled);
        pages.push(...remote.pages);
        counts.push(...remote.counts);
        degraded.push(...remote.degraded);
        unavailable = remote.unavailable;
        const paging = { cursor: input.cursor ?? null, offset: input.offset ?? null };
        await persistListSnapshots(c.env, plan.live, remote.pages, remote.degraded, input.rest, pageSize, Date.now(), paging);
        const stale = await serveStalePages(c.env, plan.stale, input.rest, pageSize, paging);
        pages.push(...stale.pages as MergeEmailRow[][]);
        counts.push(...stale.counts);
        staleShards.push(...stale.staleIds);
        degraded.push(...stale.degradedIds);
        unavailable.push(...stale.unavailableAccounts);
    }

    const keep = input.offset !== undefined ? input.limit : input.limit + 1;
    const merged = mergeSortedEmailPages(pages, keep, input.offset ?? 0);
    const hasMore = input.offset !== undefined ? merged.length >= input.limit : merged.length > input.limit;
    const page = merged.slice(0, input.limit);
    let nextCursor: string | null = null;
    if (input.offset === undefined && hasMore && page.length > 0) {
        const last = page[page.length - 1];
        nextCursor = encodeEmailCursor(Number(last.received_at), last.id);
    }

    const incomplete = degraded.length > 0 || staleShards.length > 0;
    const countIncomplete = incomplete || countDisabled;
    const pageCount = (): number | null => {
        if (!input.withCount) return null;
        const paged = Boolean(input.cursor) || (input.offset !== undefined && input.offset > 0);
        return paged ? null : mergeCounts(counts) ?? 0;
    };
    const count = countIncomplete ? null : pageCount();

    const body: Record<string, unknown> = { results: page, count, incomplete, unavailable_mailbox_ids: unavailable };
    if (input.offset === undefined) {
        body.next_cursor = incomplete ? null : nextCursor;
        body.has_more = incomplete ? true : hasMore;
    }
    if (incomplete) body.degraded = degraded;
    if (staleShards.length) body.stale = staleShards;
    return c.json(body);
};

type ScopedShardResult = {
    shard_id: string;
    status: number;
    data: Record<string, unknown> | null;
};

const scopedResult = (result: ShardCallResult<Record<string, unknown>>): ScopedShardResult => {
    if (!result.ok || Array.isArray(result.data)) return { shard_id: result.shard_id, status: 503, data: null };
    return { shard_id: result.shard_id, status: result.status ?? 200, data: result.data };
};
const scopedRequest = (
    target: ScopedTarget, path: string, init: { method?: string; body?: unknown },
): ShardRequest => ({
    shard: target.shard, path,
    init: { ...init, scope: target.scope, acceptedStatuses: [400, 403, 404, 409] },
});
const fetchScopedShards = async (
    targets: ScopedTarget[], path: string, init: { method?: string; body?: unknown }, limits: ShardFetchOptions,
): Promise<ScopedShardResult[]> => (await fanOutShardRequests<Record<string, unknown>>(
    targets.map(target => scopedRequest(target, path, init)), limits,
)).map(scopedResult);

const scopedSingleFanOut = async (
    c: Context<HonoCustomType>,
    map: ShardMap,
    path: string,
    init: { method?: string; body?: unknown },
): Promise<Response> => {
    const limits = requestLimits(c, SHARD_DETAIL_MAX_BYTES);
    const owned = await listOwnedAccountIds(c);
    const rest = scopedRest(c, {});
    const results = await fetchScopedShards(scopedTargets(map, rest, owned), path, init, limits);
    const degraded = results.filter((result) =>
        result.status >= 500 || ![200, 202, 400, 403, 404, 409].includes(result.status))
        .map((result) => result.shard_id);
    for (const result of results) {
        if (result.status >= 200 && result.status < 300 && result.data) {
            return c.json(withDegraded(result.data, degraded), result.status === 202 ? 202 : 200);
        }
    }
    const rejected = results.find((result) => [400, 403, 409].includes(result.status));
    if (rejected?.data) {
        return c.json(withDegraded(rejected.data, degraded), rejected.status as 400 | 403 | 409);
    }
    if (degraded.length) return c.json({ error: "shard unavailable", degraded }, 503);
    return c.json({ error: "not found" }, 404);
};

export const fanOutGet = (
    c: Context<HonoCustomType>,
    map: ShardMap,
    path: string,
): Promise<Response> => scopedSingleFanOut(c, map, path, {});

export const downloadRemoteAttachment = async (
    c: Context<HonoCustomType>,
    _map: ShardMap,
    shard: ShardEndpoint,
    accountId: string,
    location: RemoteEmailLocation,
): Promise<Response> => {
    const attachmentId = c.req.param("attachmentId") || "";
    if (!safeAttachmentId(attachmentId)) return c.json({ error: "invalid attachment identity" }, 400);
    const emailId = location.emailId;
    const path = `/shard/emails/${encodeURIComponent(emailId)}/attachments/${encodeURIComponent(attachmentId)}`;
    const result = await fetchShardStream(shard, path, {
        scope: { account_ids: [accountId], sources: null },
        signal: c.req.raw.signal,
        maxBodyBytes: SHARD_ATTACHMENT_MAX_BYTES,
    });
    if (!result.ok) {
        if (result.error === "http_404") return c.json({ error: "attachment not found" }, 404);
        if (result.error === "http_403") return c.json({ error: "forbidden" }, 403);
        return c.json({ error: "shard unavailable", degraded: [shard.id] }, 503);
    }
    const headers = new Headers();
    for (const name of ["content-type", "content-disposition", "content-length", "cache-control", "x-content-type-options"] as const) {
        const value = result.headers.get(name);
        if (value) headers.set(name, value);
    }
    return new Response(result.body, { status: result.status, headers });
};

export type RemoteEmailLocation = {
    shard: ShardEndpoint | null;
    emailId: string;
    accountId: string | null;
    degraded: string[];
    duplicate: boolean;
    rejected: ScopedShardResult | null;
    primary: boolean;
    limits: ShardFetchOptions;
};

const authoritativeEmailResult = (
    result: ScopedShardResult, target: ScopedTarget, map: ShardMap, emailId: string,
): ScopedShardResult => {
    if (result.status < 200 || result.status >= 300) return result;
    const row = result.data;
    if (!row || row.id !== emailId || typeof row.account_id !== "string" || typeof row.source !== "string") {
        return { shard_id: result.shard_id, status: 503, data: null };
    }
    if (row.source === "cf_routing" || !Object.hasOwn(map.accounts, row.account_id)
        || map.accounts[row.account_id] !== target.shard.id) {
        return { shard_id: result.shard_id, status: 404, data: null };
    }
    const allowed = new Set(target.scope.account_ids);
    if (!allowed.has(row.account_id) || (target.scope.sources && !target.scope.sources.includes(row.source))) {
        return { shard_id: result.shard_id, status: 403, data: { error: "forbidden" } };
    }
    return result;
};

export const locateRemoteEmailOwner = async (
    c: Context<HonoCustomType>,
    map: ShardMap,
    emailPath: string,
): Promise<RemoteEmailLocation> => {
    const emailId = c.req.param("id") ?? "";
    const limits = requestLimits(c, SHARD_DETAIL_MAX_BYTES);
    if (!emailId || emailPath !== `/shard/emails/${encodeURIComponent(emailId)}`) {
        return { shard: null, emailId, accountId: null, limits, degraded: [], duplicate: false, primary: false,
            rejected: { shard_id: "primary", status: 400, data: { error: "invalid email id" } } };
    }
    const owned = await listOwnedAccountIds(c);
    const rest = scopedRest(c, {});
    const exclude = excludeRemoteSql(map);
    const primaryRow = await c.env.DB.prepare(
        `SELECT source, account_id, to_addr FROM emails WHERE id = ? AND ${exclude.sql}`,
    ).bind(emailId, ...exclude.params).first<{ source?: string | null; account_id?: string | null; to_addr?: string | null }>();
    if (primaryRow) return { shard: null, emailId, accountId: null, limits, degraded: [], duplicate: false, rejected: null, primary: true };
    const targets = scopedTargets(map, rest, owned);
    const fetched = await fetchScopedShards(targets, emailPath, {}, limits);
    const results = fetched.map((result, index) => ({
        shard: targets[index].shard,
        result: authoritativeEmailResult(result, targets[index], map, emailId),
    }));
    const degraded = results.filter(({ result }) => result.status >= 500).map(({ shard }) => shard.id);
    const hits = results.filter(({ result }) => result.status >= 200 && result.status < 300);
    const rejected = hits.length ? null : results.find(({ result }) => [400, 403, 409].includes(result.status))?.result ?? null;
    const hit = hits.length === 1 ? hits[0] : null;
    const accountId = hit?.result.data?.account_id;
    return { shard: hit?.shard ?? null, emailId, accountId: typeof accountId === "string" ? accountId : null,
        limits, degraded, duplicate: hits.length > 1, rejected, primary: false };
};

export const applyToShard = async (
    c: Context<HonoCustomType>,
    map: ShardMap,
    shard: ShardEndpoint,
    path: string,
    init: { method?: string; body?: unknown },
    location: RemoteEmailLocation,
): Promise<Response> => {
    const match = /^\/shard\/emails\/([^/]+)(?:\/(?:read|unread|star|move))?$/.exec(path);
    const expectedPath = `/shard/emails/${encodeURIComponent(location.emailId)}`;
    if (!match || (path !== expectedPath && !path.startsWith(`${expectedPath}/`))
        || location.shard?.id !== shard.id || !location.accountId || location.duplicate || location.degraded.length
        || map.accounts[location.accountId] !== shard.id) {
        return c.json({ error: "email owner changed" }, 409);
    }
    const limits = location.limits;
    const owned = await listOwnedAccountIds(c);
    const rest = scopedRest(c, {});
    const target = scopedTargets(map, rest, owned).find(target => target.shard.id === shard.id);
    if (!target || !target.scope.account_ids?.includes(location.accountId)) return c.json({ error: "forbidden" }, 403);
    const request = scopedRequest({ ...target, scope: { ...target.scope, account_ids: [location.accountId] } }, path, init);
    const result = scopedResult(await fetchShardJson<Record<string, unknown>>(shard, path, { ...limits, ...request.init }));
    if (result.status >= 200 && result.status < 300 && result.data) return c.json(result.data, result.status as 200 | 202);
    if ([400, 403, 404, 409].includes(result.status) && result.data) return c.json(result.data, result.status as 400 | 403 | 404 | 409);
    return c.json({ error: "shard unavailable", degraded: [shard.id] }, 503);
};
