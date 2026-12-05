import type { Context } from "hono";
import { SHARD_DETAIL_MAX_BYTES, fanOutShardRequests } from "./shard_client.ts";
import { SHARD_FETCH_TIMEOUT_MS } from "./shard_merge.ts";
import { hasRemoteShards, loadShardMap } from "./shard_map.ts";

/**
 * Historical alias backfill.
 *
 * Rows written before alias exposure carry only headers_json. This module
 * re-derives recipient_addrs_json / delivered_to / alias_addr from those
 * headers, strictly idempotent (only rows whose recipient_addrs_json IS NULL
 * are touched) and batchable/resumable through an `id > cursor` page.
 *
 * `to_addr` is never rewritten: it stays the connected mailbox address. Alias
 * fields are additive metadata used by the read APIs only.
 */

export type AliasFields = {
    recipient_addrs_json: string;
    delivered_to: string | null;
    alias_addr: string | null;
};

export type AliasBackfillBatch = {
    processed: number;
    updated: number;
    alias_hits: number;
    next_cursor: string | null;
    has_more: boolean;
};

export type AliasBackfillResponse = AliasBackfillBatch & {
    done: boolean;
    local: AliasBackfillBatch;
    shards: Record<string, AliasBackfillBatch>;
    degraded: string[];
};

export const ALIAS_BACKFILL_MAX_LIMIT = 100;

/** Split an address header on top-level commas, honouring quotes and comments. */
const splitHeaderValue = (raw: string): string[] => {
    const out: string[] = [];
    let current = "";
    let quoted = false;
    let inAngle = false;
    let parens = 0;
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (quoted) {
            current += ch;
            if (ch === "\\" && i + 1 < raw.length) {
                current += raw[i + 1];
                i += 1;
            } else if (ch === '"') {
                quoted = false;
            }
            continue;
        }
        if (ch === '"') { quoted = true; current += ch; continue; }
        if (ch === "<") inAngle = true;
        if (ch === ">") inAngle = false;
        if (!inAngle) {
            if (ch === "(") parens += 1;
            else if (ch === ")" && parens > 0) parens -= 1;
            else if (ch === "," && parens === 0) { out.push(current); current = ""; continue; }
        }
        current += ch;
    }
    out.push(current);
    return out;
};

const extractAddress = (token: string): string | null => {
    const bracketed = token.match(/<\s*([^<>]*?)\s*>/);
    let addr = bracketed ? bracketed[1] : token.replace(/\([^()]*\)/g, " ");
    addr = addr.trim().replace(/^["']+|["']+$/g, "").trim().toLowerCase();
    if (!addr || addr.length > 254 || /\s/.test(addr) || !/^[^\s@]+@[^\s@]+$/.test(addr)) return null;
    return addr;
};

const uniqueAddresses = (rawValues: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawValues) {
        if (typeof raw !== "string") continue;
        for (const token of splitHeaderValue(raw)) {
            const addr = extractAddress(token);
            if (!addr || seen.has(addr)) continue;
            seen.add(addr);
            out.push(addr);
        }
    }
    return out;
};

const headerValues = (headers: Record<string, unknown>, name: string): string[] => {
    const values: string[] = [];
    for (const [key, value] of Object.entries(headers)) {
        if (key.trim().toLowerCase() !== name) continue;
        if (typeof value === "string") values.push(value);
        else if (Array.isArray(value)) {
            for (const item of value) if (typeof item === "string") values.push(item);
        }
    }
    return values;
};

/**
 * Derive the alias layer from stored headers.
 *
 * Priority: Delivered-To, then X-Original-To. Alias is the delivered address
 * when it differs from the mailbox address, otherwise the first To/Cc address
 * that is not the mailbox itself. Malformed/empty headers degrade to
 * recipients=[to_addr] with no delivered/alias value; they never throw.
 */
export const computeAliasFields = (headersJson: string | null, toAddr: string | null): AliasFields => {
    const accountAddr = (toAddr ?? "").trim().toLowerCase();
    let recipients: string[] = [];
    let delivered: string | null = null;
    try {
        const parsed: unknown = headersJson ? JSON.parse(headersJson) : null;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const headers = parsed as Record<string, unknown>;
            recipients = uniqueAddresses([
                ...headerValues(headers, "to"),
                ...headerValues(headers, "cc"),
            ]);
            delivered = uniqueAddresses(headerValues(headers, "delivered-to"))[0]
                ?? uniqueAddresses(headerValues(headers, "x-original-to"))[0]
                ?? null;
        }
    } catch {
        recipients = [];
        delivered = null;
    }
    if (!recipients.length && accountAddr) recipients = [accountAddr];
    let alias: string | null = null;
    if (delivered && delivered !== accountAddr) alias = delivered;
    else alias = recipients.find((addr) => addr !== accountAddr) ?? null;
    return {
        recipient_addrs_json: JSON.stringify(recipients),
        delivered_to: delivered,
        alias_addr: alias,
    };
};

export const clampBackfillLimit = (value: unknown): number => {
    const n = Number(value ?? 50);
    if (!Number.isFinite(n)) return 50;
    return Math.max(1, Math.min(ALIAS_BACKFILL_MAX_LIMIT, Math.trunc(n)));
};

/** One idempotent page of the local DB. */
export const backfillAliasBatch = async (
    c: Context<HonoCustomType>,
    limit: number,
    cursor: string,
): Promise<AliasBackfillBatch> => {
    const { results } = await c.env.DB.prepare(
        `SELECT id, to_addr, headers_json FROM emails
          WHERE recipient_addrs_json IS NULL AND id > ?
          ORDER BY id LIMIT ?`,
    ).bind(cursor, limit).all<{ id: string; to_addr: string | null; headers_json: string | null }>();
    const rows = results ?? [];
    const computed = rows.map((row) => computeAliasFields(row.headers_json, row.to_addr));
    const statements = rows.map((row, index) => c.env.DB.prepare(
        `UPDATE emails
            SET recipient_addrs_json = ?, delivered_to = ?, alias_addr = ?
          WHERE id = ? AND recipient_addrs_json IS NULL`,
    ).bind(
        computed[index].recipient_addrs_json,
        computed[index].delivered_to,
        computed[index].alias_addr,
        row.id,
    ));
    const outcomes = statements.length ? await c.env.DB.batch(statements) : [];
    let updated = 0;
    let aliasHits = 0;
    for (let index = 0; index < rows.length; index += 1) {
        const changes = Number((outcomes[index]?.meta as { changes?: number } | undefined)?.changes ?? 0);
        if (changes <= 0) continue;
        updated += 1;
        if (computed[index].alias_addr) aliasHits += 1;
    }
    return {
        processed: rows.length,
        updated,
        alias_hits: aliasHits,
        next_cursor: rows.length ? rows[rows.length - 1].id : null,
        has_more: rows.length === limit,
    };
};

const readBackfillBody = async (c: Context<HonoCustomType>): Promise<{ limit: number; cursor: string; shards: Record<string, string> }> => {
    const body = await c.req.json().catch(() => ({})) as {
        limit?: unknown;
        cursor?: unknown;
        shards?: unknown;
    };
    const cursor = typeof body.cursor === "string" ? body.cursor : "";
    const shards: Record<string, string> = {};
    if (body.shards && typeof body.shards === "object" && !Array.isArray(body.shards)) {
        for (const [id, value] of Object.entries(body.shards as Record<string, unknown>)) {
            if (typeof value === "string") shards[id] = value;
        }
    }
    return { limit: clampBackfillLimit(body.limit), cursor, shards };
};

/** Shard-side handler (`POST /shard/backfill/alias`), shard-token protected. */
export const shardAliasBackfill = async (c: Context<HonoCustomType>) => {
    const { limit, cursor } = await readBackfillBody(c);
    return c.json(await backfillAliasBatch(c, limit, cursor));
};

/**
 * Admin handler (`POST /admin/unified/backfill/alias`).
 *
 * Runs the local page and one page per remote shard, returning per-target
 * cursors so the operator can resume. Repeated runs are no-ops: rows already
 * carrying recipient_addrs_json are never selected again.
 */
export const aliasBackfill = async (c: Context<HonoCustomType>) => {
    const { limit, cursor, shards: shardCursors } = await readBackfillBody(c);
    const local = await backfillAliasBatch(c, limit, cursor);
    const map = await loadShardMap(c.env);
    if (!hasRemoteShards(map)) {
        return c.json({
            ...local,
            done: !local.has_more,
            local,
            shards: {},
            degraded: [],
        } satisfies AliasBackfillResponse);
    }
    const shards = map.shards.filter((shard) => shard.base_url);
    const outcomes = await fanOutShardRequests<AliasBackfillBatch>(
        shards.map((shard) => ({
            shard,
            path: "/shard/backfill/alias",
            init: { method: "POST", body: { limit, cursor: shardCursors[shard.id] ?? "" } },
        })),
        { maxBodyBytes: SHARD_DETAIL_MAX_BYTES, timeoutMs: SHARD_FETCH_TIMEOUT_MS },
    );
    const perShard: Record<string, AliasBackfillBatch> = {};
    const degraded: string[] = [];
    outcomes.forEach((outcome, index) => {
        const id = shards[index].id;
        if (outcome.ok && outcome.data) {
            perShard[id] = outcome.data;
        } else {
            degraded.push(id);
        }
    });
    const batches = [local, ...Object.values(perShard)];
    const sum = (key: "processed" | "updated" | "alias_hits") =>
        batches.reduce((total, batch) => total + (Number(batch[key]) || 0), 0);
    return c.json({
        processed: sum("processed"),
        updated: sum("updated"),
        alias_hits: sum("alias_hits"),
        next_cursor: local.next_cursor,
        has_more: local.has_more || Object.values(perShard).some((batch) => batch.has_more),
        done: !local.has_more && degraded.length === 0
            && Object.values(perShard).every((batch) => !batch.has_more),
        local,
        shards: perShard,
        degraded,
    } satisfies AliasBackfillResponse);
};
