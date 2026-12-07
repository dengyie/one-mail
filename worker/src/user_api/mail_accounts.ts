import { Context } from "hono";

import i18n from "../i18n";
import {
    checkRegistrationRateLimit,
    getDomains,
    getMailDomain,
    getMaxMailAccountCount,
    includesDomain,
} from "../utils";
import { commonGetUserRole } from "../common";
import { encryptCredCtx as encryptCred } from "./cred_crypto";
import { unsupportedMailAccountAction } from "../unified/mail_account_actions";
import { hasRemoteShards, loadShardMap, purgeShardAccounts } from "../unified/federation.ts";
import { ensureAccountLifecycleTable, lifecycleState, lifecycleUpsert } from "../unified/account_lifecycle_schema.ts";
import { discoverMailConfig } from "../core/mail_auto_discovery";
import { safeFolders } from "./mail_folders";
import { validateMailAccountCreateTarget } from "./mail_target_policy";
import { MailAccountRow, safeRow } from "./mail_account_view";
import { normalizeRequestedAliases, setAliases } from "./mail_account_aliases";
import {
    ALLOWED_PROTOCOLS,
    ALLOWED_SOURCES,
    OAUTH_PROVIDERS,
    parseOptionalBoolean,
    parseOptionalPort,
    validatePop3Settings,
} from "./mail_account_validation";
import {
    exportForAggregator,
    reportRefreshToken,
    reportStatus,
    setCanSend,
} from "../admin_api/aggregator_accounts_api";

export { validatePop3Settings };

class ExternalBindingConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ExternalBindingConflictError";
    }
}

/**
 * 创建外部邮箱账号时，在 address 表写入一条「外部引用」记录并绑定到用户。
 * address.name = username（归集后邮件的 to_addr），source_meta='external'，
 * password=NULL（不参与本站建址/收信，仅作 users_address join 用）。
 * 本站地址记录绝不复用：若同名 address 已由本站建址，直接拒绝，避免
 * 外部归集邮件串入本站地址的用户作用域。跨用户绑定也在插入前后 fail-closed。
 */
const ensureExternalBinding = async (c: Context<HonoCustomType>, userId: number, username: string) => {
    const msgs = i18n.getMessagesbyContext(c);
    let addrId: number | null = null;
    let addressCreated = false;
    let bindingCreated = false;
    try {
        const existingAddress = await c.env.DB.prepare(
            "SELECT id, source_meta FROM address WHERE name COLLATE NOCASE = ?"
        ).bind(username).first<{ id: number; source_meta: string | null }>();
        if (existingAddress && existingAddress.source_meta !== "external") {
            throw new ExternalBindingConflictError(msgs.AddressAlreadyExistsMsg);
        }

        // address.name is globally unique. INSERT OR IGNORE keeps reconnecting
        // the same external account idempotent, while the final read closes the
        // race where a local address appears after the first SELECT.
        const insertedAddress = await c.env.DB.prepare(
            "INSERT OR IGNORE INTO address(name, source_meta) VALUES(?, 'external')"
        ).bind(username).run();
        const addressRow = await c.env.DB.prepare(
            "SELECT id, source_meta FROM address WHERE name COLLATE NOCASE = ?"
        ).bind(username).first<{ id: number; source_meta: string | null }>();
        if (!addressRow) throw new Error(msgs.FailedCreateAddressMsg);
        if (addressRow.source_meta !== "external") {
            throw new ExternalBindingConflictError(msgs.AddressAlreadyExistsMsg);
        }
        addrId = addressRow.id;
        addressCreated = !existingAddress
            && ((insertedAddress.meta as { changes?: number })?.changes ?? 0) > 0;

        const existingBinding = await c.env.DB.prepare(
            "SELECT 1 FROM users_address WHERE user_id = ? AND address_id = ?"
        ).bind(userId, addrId).first();
        const conflictingBinding = await c.env.DB.prepare(
            "SELECT 1 FROM users_address WHERE address_id = ? AND user_id != ?"
        ).bind(addrId, userId).first();
        if (conflictingBinding) {
            throw new ExternalBindingConflictError(msgs.AddressAlreadyExistsMsg);
        }

        const bindingResult = await c.env.DB.prepare(
            "INSERT OR IGNORE INTO users_address(user_id, address_id) VALUES(?, ?)"
        ).bind(userId, addrId).run();
        const bindingChanges = ((bindingResult.meta as { changes?: number })?.changes ?? 0);
        if (!existingBinding && bindingChanges === 0) {
            // A concurrent owner won the address_id UNIQUE constraint between
            // the check and INSERT. Treat it as a client conflict, not a 500.
            throw new ExternalBindingConflictError(msgs.AddressAlreadyExistsMsg);
        }
        bindingCreated = !existingBinding && bindingChanges > 0;
        return { addrId, bindingCreated, addressCreated };
    } catch (error) {
        // Binding is a multi-statement operation; undo partial ownership changes
        // here, while the caller removes the account row itself.
        if (bindingCreated && addrId != null) {
            await c.env.DB.prepare("DELETE FROM users_address WHERE user_id = ? AND address_id = ?")
                .bind(userId, addrId).run();
        }
        if (addressCreated && addrId != null) {
            await c.env.DB.prepare("DELETE FROM address WHERE id = ? AND name = ? AND source_meta = 'external'")
                .bind(addrId, username).run();
        }
        throw error;
    }
};

const executeCreateAccount = async (c: Context<HonoCustomType>, body: Record<string, unknown>) => {
    const msgs = i18n.getMessagesbyContext(c);
    const { user_id } = c.get("userPayload");

    if (!validateMailAccountCreateTarget(body)) {
        return c.text(msgs.InvalidInputMsg, 400);
    }

    const username = (typeof body.username === "string" ? body.username : "").trim().toLowerCase();
    const source = (typeof body.source === "string" ? body.source : "").trim();
    const cred = typeof body.cred === "string" ? body.cred : "";
    const protocol = (typeof body.protocol === "string" ? body.protocol : "auto").trim();
    const useSsl = parseOptionalBoolean(body.use_ssl, true);
    const requestedPop3Host = body.pop3_host == null ? null
        : typeof body.pop3_host === "string" ? body.pop3_host.trim() : undefined;
    const requestedPop3Port = parseOptionalPort(body.pop3_port);
    // POP3 requests may omit the IMAP-shaped host/port entirely. For old
    // requests, the top-level values remain the POP3 compatibility fields.
    const host = (typeof body.host === "string" ? body.host.trim() : "")
        || (protocol === "pop3" ? requestedPop3Host || "" : "");
    const port = parseOptionalPort(body.port)
        ?? (protocol === "pop3" ? requestedPop3Port : undefined);
    // Older clients used host/port for POP3 and did not send the POP3
    // fields. Normalize that shape before validating/storing it.
    const pop3Host = requestedPop3Host ?? (protocol === "pop3" ? host : null);
    const pop3Port = requestedPop3Port ?? (protocol === "pop3" ? port : null);
    // POP3's well-known ports are useful compatibility defaults: an omitted
    // SSL flag on 110 means plaintext, while 995 means POP3S. Other ports
    // remain nullable and are resolved by the aggregator's historical rules.
    const parsedPop3Ssl = parseOptionalBoolean(body.pop3_ssl,
        pop3Port === 110 ? false : pop3Port === 995 ? true : null);
    const pop3UseStls = parseOptionalBoolean(body.pop3_use_stls, false);
    // STLS is plaintext-first. Persist an explicit false rather than null
    // (which the aggregator interprets as inheriting IMAP use_ssl).
    const pop3Ssl = pop3UseStls === true ? false : parsedPop3Ssl;

    const requestedSmtpHost = body.smtp_host == null ? null
        : typeof body.smtp_host === "string" ? body.smtp_host.trim() : undefined;
    const requestedSmtpPort = parseOptionalPort(body.smtp_port);
    const smtpHost = requestedSmtpHost ?? null;
    const smtpPort = requestedSmtpPort ?? (smtpHost ? 465 : null);
    const smtpSsl = parseOptionalBoolean(
        body.smtp_ssl,
        smtpPort === 587 || smtpPort === 25 ? false : smtpPort === 465 ? true : null,
    );
    const rawProxyPolicy = typeof body.proxy_policy === "string" ? body.proxy_policy.trim().toLowerCase() : "auto";
    const proxyPolicy = ["auto", "always", "never"].includes(rawProxyPolicy) ? rawProxyPolicy : "auto";

    // label 防非 string 类型崩溃（Minor）：先 String() 再 trim/slice
    const label = String(body.label ?? "").trim().slice(0, 60);
    // folders 校验为数组（I3）：非数组/空 → 兜底 ["INBOX"]，避免 safeRow 读取时
    // JSON.parse 出字符串导致前端 v-for 类型混乱。
    const foldersRaw = Array.isArray(body.folders)
        ? body.folders.filter((f) => typeof f === "string" && f.trim()).map((f) => f.trim())
        : [];
    const aliasesInput = normalizeRequestedAliases(body.aliases);

    if (!username || !host || !source || !cred || typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535
        || useSsl === undefined || pop3Host === undefined || pop3Port === undefined
        || parsedPop3Ssl === undefined || pop3UseStls === undefined
        || requestedSmtpHost === undefined || requestedSmtpPort === undefined || smtpSsl === undefined
        || !aliasesInput.ok) {
        return c.text(msgs.RequiredFieldMsg, 400);
    }
    if (!ALLOWED_SOURCES.has(source)) return c.text(msgs.InvalidInputMsg, 400);
    if (!ALLOWED_PROTOCOLS.has(protocol)) return c.text(msgs.InvalidInputMsg, 400);
    const accountDomain = getMailDomain(username);
    if (accountDomain && includesDomain(getDomains(c), accountDomain)) {
        return c.text(msgs.InvalidDomainMsg, 400);
    }
    if (protocol === "pop3" && (!pop3Host || pop3Port == null
        || !validatePop3Settings(parsedPop3Ssl, pop3UseStls, useSsl === true))) {
        return c.text(msgs.InvalidInputMsg, 400);
    }

    // review W1-3：oauth 是可选的 provider 白名单校验。body.oauth 是 JSON 字符串
    // （聚合器 oauth_client_factory 直接 `account.oauth.get("provider")`）。
    // 未知 provider 让聚合器 `_TOKEN_FN[provider]` KeyError 冻结整轮同步，故这里
    // 在落库前先拒绝。带 oauth 但非字符串 / 畸形 JSON / 缺 provider / 未知
    // provider 一律 400（fail-closed）。
    if (body.oauth != null && (typeof body.oauth !== "string" || body.oauth.trim() !== "")) {
        let oauthObj: { provider?: unknown } | null;
        try {
            oauthObj = JSON.parse(body.oauth as string) as { provider?: unknown };
        } catch {
            oauthObj = null;
        }
        if (!oauthObj || typeof oauthObj.provider !== "string"
            || !OAUTH_PROVIDERS.has(oauthObj.provider)) {
            return c.text(msgs.InvalidInputMsg, 400);
        }
    }

    // 接入操作限流，防止刷凭据/占资源（与注册同源 KV 限流器）
    if (!(await checkRegistrationRateLimit(c, "mail_account_create", 5, 60))) {
        return c.text(msgs.RateLimitExceededMsg, 429);
    }

    // 每用户上限（按角色可配 role_address_config.maxMailAccountCount，缺失回退默认 5；
    // 返回 0 = 不限，与 maxAddressCount 同口径）
    const user_role = await commonGetUserRole(c, user_id);
    const maxMailAccounts = await getMaxMailAccountCount(c, user_role?.role);
    const { count } = await c.env.DB.prepare(
        `SELECT COUNT(*) as count FROM user_mail_accounts WHERE user_id = ?`
    ).bind(user_id).first<{ count: number }>() || { count: 0 };
    if (maxMailAccounts > 0 && count >= maxMailAccounts) {
        return c.text(msgs.MaxAddressCountReachedMsg, 400);
    }

    // C1 一址一户：跨用户接入同名外部邮箱直接拒绝（user_id != ?；禁用账号也计入，
    // 否则历史邮件会暴露给新用户；DB 唯一索引兜底，此处前置明确 400）。
    // username 是**凭据列**（聚合器 remote_accounts.py 原样映射进 IMAP 登录串），
    // 绝不为了查重而小写化存量数据——COLLATE NOCASE 吸收历史混合行，否则
    // 大小写变体可绕过本查重绑定同一真实邮箱。
    const dupRow = await c.env.DB.prepare(
        `SELECT COUNT(*) AS c FROM user_mail_accounts WHERE username COLLATE NOCASE = ? AND user_id != ?`
    ).bind(username, user_id).first<{ c: number }>();
    if (dupRow && dupRow.c > 0) {
        return c.text(msgs.AddressAlreadyExistsMsg, 400);
    }

    const credEnc = await encryptCred(c, cred);
    const oauthEnc = typeof body.oauth === "string" && body.oauth ? await encryptCred(c, body.oauth) : null;
    const foldersJson = JSON.stringify(foldersRaw.length ? foldersRaw : ["INBOX"]);
    const aliasesJson = aliasesInput.aliases.length ? JSON.stringify(aliasesInput.aliases) : null;
    const id = crypto.randomUUID();
    const now = Date.now();

    try {
        await c.env.DB.prepare(
            `INSERT INTO user_mail_accounts
             (id, user_id, label, source, host, port, username, cred_enc, protocol,
              folders_json, oauth_enc, use_ssl, pop3_host, pop3_port, pop3_ssl,
              pop3_use_stls, enabled, smtp_host, smtp_port, smtp_ssl, proxy_policy, aliases_json, created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)`
        ).bind(id, user_id, label || null, source, host, port, username, credEnc,
            protocol, foldersJson, oauthEnc, useSsl ? 1 : 0, pop3Host, pop3Port,
            pop3Ssl == null ? null : pop3Ssl ? 1 : 0, pop3UseStls ? 1 : 0,
            smtpHost, smtpPort, smtpSsl == null ? null : smtpSsl ? 1 : 0, proxyPolicy, aliasesJson, now).run();
    } catch (e) {
        const error = e as Error;
        if (error.message && error.message.includes("UNIQUE")) {
            return c.text(msgs.AddressAlreadyExistsMsg, 400);
        }
        throw e;
    }

    // I7e TOCTOU 补偿：前置配额检查（SELECT COUNT）与 INSERT 是两条独立 D1 语句，
    // 并发下两个请求可能都过检查都插入，超限 1 条。这里在 INSERT 成功、副作用
    // （ensureExternalBinding）之前重数——若超 max（max>0 非无限）则删除刚插的行并
    // 返回上限错误，使超限瞬态自纠。放在 ensureExternalBinding 之前，删除后不产生
    // 归属作用域副作用。
    if (maxMailAccounts > 0) {
        const { count: afterCount } = await c.env.DB.prepare(
            `SELECT COUNT(*) as count FROM user_mail_accounts WHERE user_id = ?`
        ).bind(user_id).first<{ count: number }>() || { count: 0 };
        if (afterCount > maxMailAccounts) {
            await c.env.DB.prepare(`DELETE FROM user_mail_accounts WHERE id = ?`).bind(id).run();
            return c.text(msgs.MaxAddressCountReachedMsg, 400);
        }
    }

    // 自动绑定：把 to_addr=username 纳入该用户的归属作用域。绑定失败时必须
    // 删除刚写入的 enabled account，否则聚合器会看到一个永远无法归属的孤儿账号。
    try {
        await ensureExternalBinding(c, user_id, username);
    } catch (error) {
        try {
            await c.env.DB.prepare(`DELETE FROM user_mail_accounts WHERE id = ? AND user_id = ?`)
                .bind(id, user_id).run();
        } catch (cleanupError) {
            console.error(`failed to compensate mail account ${id}`, cleanupError);
        }
        if (error instanceof ExternalBindingConflictError) {
            return c.text(error.message, 400);
        }
        throw error;
    }

    return c.json({ id, success: true });
};

const UserMailAccountsModule = {
    list: async (c: Context<HonoCustomType>) => {
        const { user_id } = c.get("userPayload");
        const { results } = await c.env.DB.prepare(
            `SELECT * FROM user_mail_accounts WHERE user_id = ? ORDER BY created_at DESC`
        ).bind(user_id).all<MailAccountRow>();
        return c.json({ results: (results || []).map(safeRow) });
    },

    create: async (c: Context<HonoCustomType>) => {
        const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
        return executeCreateAccount(c, body);
    },

    discover: async (c: Context<HonoCustomType>) => {
        const body = await c.req.json().catch(() => ({})) as { email?: string };
        const email = typeof body.email === "string" ? body.email.trim() : "";
        if (!email) {
            return c.text("email is required", 400);
        }
        try {
            const config = await discoverMailConfig(email);
            return c.json({ success: true, config });
        } catch (e) {
            return c.text((e as Error).message || "discovery failed", 400);
        }
    },

    smartConnect: async (c: Context<HonoCustomType>) => {
        const msgs = i18n.getMessagesbyContext(c);
        const body = await c.req.json().catch(() => ({})) as {
            email?: string;
            cred?: string;
            label?: string;
            proxy_policy?: string;
        };
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const cred = typeof body.cred === "string" ? body.cred : "";
        if (!email || !cred) {
            return c.text(msgs.RequiredFieldMsg, 400);
        }

        let discovered;
        try {
            discovered = await discoverMailConfig(email);
        } catch {
            return c.text(msgs.InvalidInputMsg, 400);
        }

        const createPayload: Record<string, unknown> = {
            username: email,
            source: discovered.source,
            host: discovered.host,
            port: discovered.port,
            use_ssl: discovered.use_ssl,
            protocol: discovered.protocol || "auto",
            cred,
            label: typeof body.label === "string" && body.label.trim() ? body.label.trim() : (discovered.display_name || ""),
            smtp_host: discovered.smtp_host || null,
            smtp_port: discovered.smtp_port ?? null,
            smtp_ssl: discovered.smtp_ssl ?? true,
            proxy_policy: typeof body.proxy_policy === "string" && ["auto", "always", "never"].includes(body.proxy_policy)
                ? body.proxy_policy
                : (discovered.proxy_policy || "auto"),
        };

        return executeCreateAccount(c, createPayload);
    },

    remove: async (c: Context<HonoCustomType>) => {
        const msgs = i18n.getMessagesbyContext(c);
        const { user_id } = c.get("userPayload");
        const { id } = c.req.param();
        // WHERE user_id 防越权删除他人账号；deleting 允许重入以完成中断的清理
        const row = await c.env.DB.prepare(
            `SELECT username FROM user_mail_accounts WHERE id = ? AND user_id = ?`
        ).bind(id, user_id).first<{ username: string }>();
        if (!row) return c.text(msgs.AddressNotFoundMsg, 404);
        await ensureAccountLifecycleTable(c.env.DB);
        await lifecycleUpsert(c.env.DB, { accountId: id, userId: user_id, username: row.username, state: "deleting", now: Date.now() }).run();
        // Disable exports before any remote call. Retries observe the deleting
        // tombstone and can resume purge without exposing stale ingest.
        await c.env.DB.prepare(`UPDATE user_mail_accounts SET enabled = 0 WHERE id = ? AND user_id = ?`)
            .bind(id, user_id).run();

        // Emails are scoped by to_addr at read time, so leaving rows behind after an
        // external account is removed would expose the old owner's history to a later
        // account using the same address. Keep cleanup and ownership changes atomic.
        // Thin-shard: purge the owning shard before dropping metadata.
        const map = await loadShardMap(c.env);
        if (hasRemoteShards(map) && !(await purgeShardAccounts(map, [id]))) {
            return c.text(msgs.OperationFailedMsg, 500);
        }
        await c.env.DB.batch([
            c.env.DB.prepare(
                `DELETE FROM mail_mutation_jobs WHERE account_id = ?`
            ).bind(id),
            c.env.DB.prepare(
                `DELETE FROM outbound_mail_jobs WHERE account_id = ?`
            ).bind(id),
            c.env.DB.prepare(
                `DELETE FROM mail_account_folders WHERE mail_account_id = ?`
            ).bind(id),
            c.env.DB.prepare(
                `DELETE FROM emails WHERE account_id = ?`
            ).bind(id),
            c.env.DB.prepare(
                `DELETE FROM user_mail_accounts WHERE id = ? AND user_id = ?`
            ).bind(id, user_id),
            c.env.DB.prepare(
                `DELETE FROM users_address WHERE user_id = ? AND address_id IN
                 (SELECT id FROM address WHERE name = ?)`
            ).bind(user_id, row.username),
        ]);
        await lifecycleUpsert(c.env.DB, { accountId: id, userId: user_id, username: row.username, state: "purged", now: Date.now() }).run();

        return c.json({ success: true });
    },

    toggle: async (c: Context<HonoCustomType>) => {
        const msgs = i18n.getMessagesbyContext(c);
        const { user_id } = c.get("userPayload");
        const { id } = c.req.param();
        const row = await c.env.DB.prepare(
            `SELECT enabled FROM user_mail_accounts WHERE id = ? AND user_id = ?`
        ).bind(id, user_id).first<{ enabled: number }>();
        if (!row) return c.text(msgs.AddressNotFoundMsg, 404);
        await ensureAccountLifecycleTable(c.env.DB);
        const state = await lifecycleState(c.env.DB, id);
        if (state === "deleting" || state === "purged") {
            return c.json({ error: "account is being deleted" }, 409);
        }
        const result = await c.env.DB.prepare(
            `UPDATE user_mail_accounts SET enabled = ?
              WHERE id = ? AND user_id = ?
                AND NOT EXISTS (
                    SELECT 1 FROM mail_account_lifecycle l
                     WHERE l.account_id = user_mail_accounts.id
                       AND l.state IN ('deleting', 'purged')
                )`
        ).bind(row.enabled === 1 ? 0 : 1, id, user_id).run();
        if (((result.meta as { changes?: number })?.changes ?? 0) !== 1) {
            return c.json({ error: "account is being deleted" }, 409);
        }
        return c.json({ success: true, enabled: row.enabled !== 1 });
    },

    setAliases,

    /**
     * Validate that an account belongs to the current user before attempting a
     * connection test. The Worker has no IMAP/POP3 client (and must not pretend
     * that a test succeeded), so this is an explicit unsupported contract for
     * now. Keeping the ownership lookup here also makes a future async
     * implementation safe by construction.
     */
    testConnection: async (c: Context<HonoCustomType>) => {
        const { user_id } = c.get("userPayload");
        const { id } = c.req.param();
        const row = await c.env.DB.prepare(
            `SELECT id FROM user_mail_accounts WHERE id = ? AND user_id = ?`
        ).bind(id, user_id).first<{ id: string }>();
        if (!row) return c.json({ error: "mail account not found" }, 404);
        return c.json(unsupportedMailAccountAction("connection_test", row.id), 501);
    },

    /**
     * Request an immediate sync. There is currently no queue/VPS dispatch
     * binding in the Worker, therefore never return queued/success falsely.
     * The account is still ownership-checked so this endpoint cannot be used
     * to probe or enqueue another user's account.
     */
    syncNow: async (c: Context<HonoCustomType>) => {
        const { user_id } = c.get("userPayload");
        const { id } = c.req.param();
        const row = await c.env.DB.prepare(
            `SELECT id FROM user_mail_accounts WHERE id = ? AND user_id = ?`
        ).bind(id, user_id).first<{ id: string }>();
        if (!row) return c.json({ error: "mail account not found" }, 404);
        return c.json(unsupportedMailAccountAction("sync", row.id), 501);
    },

    exportForAggregator,
    reportStatus,
    reportRefreshToken,
    setCanSend,
};

export default UserMailAccountsModule;
