import { Context } from "hono";
import { isShardMode, unwrapD1 } from "../core/d1_quota.ts";
import { resolveScopedEmailFilter } from "./auth_scope.ts";
import { buildVerifAddrClause, escapeSqlLike, mapVerifCodeRows, stripHtmlToText } from "./verifcode.ts";
import { boundedEmailFilter } from "./unified_sql.ts";

export { stripHtmlToText };

const META_OPTIONS_TTL_MS = 60_000;
const META_CACHE_MAX_ENTRIES = 32;
const metaOptionsCache = new WeakMap<object, Map<string, { expiresAt: number; payload: unknown }>>();

export const clearMetaOptionsCache = (db?: D1Database): void => {
    if (!db) return;
    metaOptionsCache.delete(unwrapD1(db));
};

const metaAuthScopeKey = (c: Context<HonoCustomType>): string => {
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

/** 校验参数为十进制整数，失败抛 400 响应。 */
const intOr400 = (c: Context<HonoCustomType>, v: string | undefined, fallback: number): number => {
    if (v === undefined) return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) {
        c.status(400);
        throw new Error("invalid numeric param");
    }
    return n;
};

export const countEmails = async (c: Context<HonoCustomType>) => {
    const { where, params } = boundedEmailFilter(await resolveScopedEmailFilter(c, c.req.query()));
    const count = await c.env.DB.prepare(`SELECT count(*) as count FROM emails WHERE ${where}`)
        .bind(...params).first("count");
    return c.json({ count });
};

export const statsEmails = async (c: Context<HonoCustomType>) => {
    const { where, params } = boundedEmailFilter(await resolveScopedEmailFilter(c, c.req.query()));
    const row = await c.env.DB.prepare(
        `SELECT count(*) as count,
                COALESCE(SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END), 0) as unread
         FROM emails WHERE ${where}`
    ).bind(...params).first() as { count?: number | string; unread?: number | string } | null;
    return c.json({
        count: Number(row?.count || 0),
        unread: Number(row?.unread || 0),
    });
};

/**
 * 获取指定邮箱近期的验证码列表。
 *
 * Query 参数说明：
 * - addr: 目标收件地址（可选，指定单地址过滤）
 * - domain: 域名邮箱全域模式（可选，如 domain=mangoqwq.com，取该域名下任意收件地址的验证码）
 * - 若 addr 与 domain 均未指定，则在当前鉴权租户范围内聚合全部可用邮箱的近期验证码（统一收件箱全量模式）
 * - fresh: 新鲜度窗口。支持毫秒（>=10000）或分钟（1~9999 自适应乘 60000，如 fresh=10 表示 10 分钟，fresh=1440 表示 24 小时）。默认 10 分钟。
 */
export const verifCodes = async (c: Context<HonoCustomType>) => {
    const q = c.req.query();
    const addr = typeof q.addr === "string" ? q.addr.trim().toLowerCase() : "";
    const rawDomain = typeof q.domain === "string" ? q.domain.trim().toLowerCase() : "";
    const hasValidDomain = Boolean(rawDomain && /^[a-z0-9.-]+$/.test(rawDomain) && rawDomain.includes("."));
    const isAdmin = Boolean(c.get("unifiedUserAuth")?.isAdmin || c.get("apiKey")?.role === "admin");

    // 鉴权作用域直接进入 SQL；addr 仍作为业务过滤条件单独绑定。
    // 非管理员指定域名时，避免 resolveScopedEmailFilter 直接熔断 0=1：
    // 剥离 domain 走租户身份所有权解析，再在业务层补充安全域名子句，将非管理员限定在其名下该域名的地址中。
    const scopedInput: Record<string, string | undefined> = { ...q, addr: undefined };
    if (!isAdmin && hasValidDomain) {
        scopedInput.domain = undefined;
    }
    const { where, params } = boundedEmailFilter(await resolveScopedEmailFilter(c, scopedInput));

    let nonAdminDomainClause = "";
    const nonAdminDomainParams: (string | number)[] = [];
    if (!isAdmin && hasValidDomain) {
        nonAdminDomainClause = " AND emails.source = 'cf_routing' AND emails.to_addr COLLATE NOCASE LIKE ? ESCAPE '\\'";
        nonAdminDomainParams.push(`%@${escapeSqlLike(rawDomain)}`);
    }

    let freshMs = 10 * 60 * 1000;                        // 默认 10 分钟内
    try { freshMs = intOr400(c, q.fresh, freshMs); } catch { return c.json({ error: "invalid fresh" }, 400); }
    // 兼容自适应：若用户通过 API 传入较小数值（如 fresh=10 或 fresh=60），自动识别为分钟并换算为毫秒
    if (freshMs > 0 && freshMs < 10000) {
        freshMs = freshMs * 60 * 1000;
    }
    const since = Date.now() - freshMs;

    const { clause: addrClause, params: addrParams } = buildVerifAddrClause(addr);

    // 优化投影：验证码仅出现在前几千字符中，将 text_body 与 html_body 截取前 3000 字符，避免大邮件全量传输造成 D1 吞吐浪费与内存抖动
    const { results } = await c.env.DB.prepare(
        `SELECT subject,
                CASE WHEN (text_body IS NOT NULL AND trim(text_body) != '')
                     THEN substr(text_body, 1, 3000)
                     ELSE '' END AS text_body,
                CASE WHEN (text_body IS NULL OR trim(text_body) = '')
                     THEN substr(html_body, 1, 3000)
                     ELSE '' END AS html_body,
                from_addr, to_addr, received_at, source FROM emails
         WHERE ${where}${nonAdminDomainClause}${addrClause} AND received_at >= ? ORDER BY received_at DESC LIMIT 50`
    ).bind(...params, ...nonAdminDomainParams, ...addrParams, since).all();

    const out = mapVerifCodeRows(results as Record<string, unknown>[], stripHtmlToText);
    return c.json({ results: out });
};

export interface MailboxAliasOption {
    addr: string;
    count: number;
    /** "observed" = seen on stored mail; "configured" = declared in user_mail_accounts.aliases_json. */
    source: "observed" | "configured";
}

export interface MailboxOption {
    account_id: string;
    source: string | null;
    to_addr: string | null;
    count: number;
    aliases: MailboxAliasOption[];
}

export type ObservedAliasRow = { account_id: string; addr: string; total: number | string };

/** Defensive parser for user_mail_accounts.aliases_json: bad rows must not break meta. */
export const parseConfiguredAliases = (raw: string | null | undefined): string[] => {
    if (!raw) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
        if (typeof item !== "string") continue;
        const addr = item.trim().toLowerCase();
        if (!addr || !addr.includes("@") || /\s/.test(addr) || seen.has(addr)) continue;
        seen.add(addr);
        out.push(addr);
    }
    return out;
};

const observedAliasMap = (rows: ObservedAliasRow[]): Map<string, Map<string, number>> => {
    const out = new Map<string, Map<string, number>>();
    for (const row of rows) {
        if (typeof row.account_id !== "string" || !row.account_id) continue;
        const addr = typeof row.addr === "string" ? row.addr.trim().toLowerCase() : "";
        if (!addr) continue;
        const counts = out.get(row.account_id) ?? new Map<string, number>();
        counts.set(addr, (counts.get(addr) ?? 0) + (Number(row.total) || 0));
        out.set(row.account_id, counts);
    }
    return out;
};

const buildMailboxAliases = (
    observed: Map<string, number> | undefined,
    configured: string[] = [],
): MailboxAliasOption[] => {
    const merged = new Map<string, MailboxAliasOption>();
    for (const [addr, count] of observed ?? []) {
        merged.set(addr, { addr, count, source: "observed" });
    }
    for (const addr of configured) {
        // An observed address stays observed (it carries a real message count).
        if (!merged.has(addr)) merged.set(addr, { addr, count: 0, source: "configured" });
    }
    return [...merged.values()]
        .sort((a, b) => b.count - a.count || a.addr.localeCompare(b.addr));
};

/**
 * 合并同一邮箱的多份别名统计（本地 + 各分片）：同地址累加邮件量。
 * 老分片没有 aliases 字段时视为空；配置层（source=configured, count=0）只在
 * 完全没有观测记录时保留，一旦有观测就升级为 observed。
 */
export const mergeAliasLists = (
    left: MailboxAliasOption[] = [],
    right: MailboxAliasOption[] = [],
): MailboxAliasOption[] => {
    const merged = new Map<string, MailboxAliasOption>();
    for (const alias of [...left, ...right]) {
        if (!alias || typeof alias.addr !== "string") continue;
        const addr = alias.addr.trim().toLowerCase();
        if (!addr) continue;
        const count = Number(alias.count) || 0;
        const source = alias.source === "configured" ? "configured" : "observed";
        const existing = merged.get(addr);
        if (!existing) {
            merged.set(addr, { addr, count, source });
            continue;
        }
        existing.count += count;
        if (source === "observed") existing.source = "observed";
    }
    return [...merged.values()].sort((a, b) => b.count - a.count || a.addr.localeCompare(b.addr));
};

export type MailboxRow = {
    account_id: string;
    source: string | null;
    to_addr: string | null;
    total: number | string;
};

/** Build mailbox options with their observed alias layer. */
export const buildMailboxOptions = (
    rows: MailboxRow[],
    aliasRows: ObservedAliasRow[],
): MailboxOption[] => {
    const observed = observedAliasMap(aliasRows);
    return rows
        .filter((r) => typeof r.account_id === "string" && r.account_id !== "")
        .map((r) => ({
            account_id: r.account_id,
            source: typeof r.source === "string" ? r.source : null,
            to_addr: typeof r.to_addr === "string" ? r.to_addr : null,
            count: Number(r.total) || 0,
            aliases: buildMailboxAliases(observed.get(r.account_id)),
        }));
};

/**
 * Merge configured aliases into the visible mailboxes.
 *
 * Only accounts already visible in `mailboxes` are queried, so this can never
 * widen the caller's scope. Thin shards do not carry user_mail_accounts; there
 * the configured layer is simply absent (observed aliases still work).
 */
export const applyConfiguredAliases = async (
    c: Context<HonoCustomType>,
    mailboxes: MailboxOption[],
): Promise<void> => {
    const accountIds = [...new Set(mailboxes.map((m) => m.account_id).filter(Boolean))];
    if (!accountIds.length || isShardMode(c.env)) return;
    const configuredByAccount = new Map<string, string[]>();
    try {
        const { results } = await c.env.DB.prepare(
            `SELECT id, aliases_json FROM user_mail_accounts
              WHERE id IN (SELECT value FROM json_each(?))`
        ).bind(JSON.stringify(accountIds)).all<{ id: string; aliases_json: string | null }>();
        for (const row of results || []) {
            configuredByAccount.set(row.id, parseConfiguredAliases(row.aliases_json));
        }
    } catch (error) {
        // Old schema without aliases_json (or a DB without the table, e.g. a
        // thin shard): keep the observed layer instead of failing the whole
        // meta response. Real failures still surface in logs.
        const message = error instanceof Error ? error.message : "";
        if (!/no such table|no such column/i.test(message)) {
            console.error("load configured mail aliases failed", error);
        }
    }
    for (const mailbox of mailboxes) {
        mailbox.aliases = buildMailboxAliases(
            new Map((mailbox.aliases ?? []).map((alias) => [alias.addr, alias.count])),
            configuredByAccount.get(mailbox.account_id) ?? [],
        );
    }
};

/** Top-level alias list: every alias exposed by the visible mailboxes, deduped. */
export const collectMailboxAliases = (mailboxes: MailboxOption[]): string[] => {
    const seen = new Set<string>();
    for (const mailbox of mailboxes) {
        for (const alias of mailbox.aliases ?? []) {
            if (alias && typeof alias.addr === "string" && alias.addr) seen.add(alias.addr);
        }
    }
    return [...seen].sort();
};

/**
 * 由邮件投影反推「可筛选的邮箱」。
 *
 * 外部邮箱的归属键是 account_id。静态 config 账号（如 qq-main）只存在于
 * aggregator 的 config.json，没有 user_mail_accounts 行，账户接口永远查不到，
 * 因此只能从 emails 聚合。cf_routing 本站地址由 /user_api/bind_address 提供，
 * 这里排除，避免与 to_addrs 重复并且用一堆一次性收件地址把主力邮箱挤出 LIMIT。
 *
 * 按邮件量倒序：长尾地址（临时/catch-all）排在真实邮箱之后，LIMIT 100 截断时
 * 先牺牲长尾。
 */
const MAILBOX_SELECT = (where: string) => `SELECT account_id, MAX(source) AS source, MAX(to_addr) AS to_addr, count(*) AS total
        FROM emails
        WHERE ${where} AND account_id IS NOT NULL AND account_id != '' AND (source IS NULL OR source != 'cf_routing')
        GROUP BY account_id
        ORDER BY total DESC, account_id
        LIMIT 100`;

/** Alias layer per mailbox: which addresses were actually delivered into it. */
const ALIAS_SELECT = (where: string) => `SELECT account_id, lower(alias_addr) AS addr, count(*) AS total
        FROM emails
        WHERE ${where} AND account_id IS NOT NULL AND account_id != ''
          AND alias_addr IS NOT NULL AND alias_addr != ''
        GROUP BY account_id, alias_addr COLLATE NOCASE
        ORDER BY total DESC, addr
        LIMIT 500`;

export const getMetaOptions = async (
    c: Context<HonoCustomType>,
    query: Record<string, string | undefined> = {},
) => {
    const cacheDb = unwrapD1(c.env.DB);
    const cacheKey = `${metaAuthScopeKey(c)}|${Object.keys(query).sort().map((k) => `${k}=${query[k] ?? ""}`).join("&")}`;
    const now = Date.now();
    const bucket = metaOptionsCache.get(cacheDb);
    const hit = bucket?.get(cacheKey);
    if (hit && hit.expiresAt > now) {
        return c.json(hit.payload);
    }

    const { where, params } = boundedEmailFilter(await resolveScopedEmailFilter(c, query));
    // 分别获取 source、mailbox 与 to_addr：
    // source 基数极小，独立 DISTINCT 避免被海量不同的 to_addr 挤出截断。
    const [sourceRes, mailboxRes, toAddrRes, aliasRes] = await Promise.all([
        c.env.DB.prepare(`SELECT DISTINCT source FROM emails WHERE ${where} AND source IS NOT NULL LIMIT 50`).bind(...params).all<{ source: string }>(),
        c.env.DB.prepare(MAILBOX_SELECT(where)).bind(...params)
            .all<{ account_id: string; source: string | null; to_addr: string | null; total: number | string }>(),
        c.env.DB.prepare(`SELECT DISTINCT to_addr FROM emails WHERE ${where} AND to_addr IS NOT NULL LIMIT 200`).bind(...params).all<{ to_addr: string }>(),
        c.env.DB.prepare(ALIAS_SELECT(where)).bind(...params).all<ObservedAliasRow>(),
    ]);
    const sources = (sourceRes.results || []).map((r) => r.source).filter(Boolean);
    const mailboxes = buildMailboxOptions(mailboxRes.results || [], aliasRes.results || []);
    await applyConfiguredAliases(c, mailboxes);
    // accounts 保持字符串数组以兼容旧调用方（含分片聚合）。
    const accounts = mailboxes.map((m) => m.account_id);
    const to_addrs = (toAddrRes.results || []).map((r) => r.to_addr).filter(Boolean);
    const payload = {
        sources,
        accounts,
        mailboxes,
        to_addrs,
        // Alias exposure never changes the authorization scope: this list is
        // derived from the same scoped row set as `mailboxes`.
        aliases: collectMailboxAliases(mailboxes),
    };
    const nextBucket = bucket ?? new Map<string, { expiresAt: number; payload: unknown }>();
    if (!bucket) metaOptionsCache.set(cacheDb, nextBucket);
    if (nextBucket.size >= META_CACHE_MAX_ENTRIES) {
        const oldestKey = nextBucket.keys().next().value;
        if (oldestKey !== undefined) nextBucket.delete(oldestKey);
    }
    nextBucket.set(cacheKey, { expiresAt: now + META_OPTIONS_TTL_MS, payload });
    return c.json(payload);
};
