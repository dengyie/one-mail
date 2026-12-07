import type { Context } from "hono";
import { canAccessRow, scopeQuery } from "./api_keys.ts";
import { buildEmailFilters, type EmailFilter } from "./unified_query.ts";

/**
 * 普通用户的统一邮箱租户边界。
 *
 * SQLite/D1 不支持对 `col IN (SELECT ...) OR ...` 做 multi-index OR 规划，
 * 必须拆成两个独立已索引分支的 UNION（再经 emails.id PRIMARY KEY 回表），
 * 使普通用户的列表、计数、meta、verifcodes 全部走 account_id / to_addr 索引，
 * 避免跨租户全表扫描。
 */
const USER_OWNERSHIP_WHERE = `emails.id IN (
    SELECT e_ext.id FROM emails e_ext
    WHERE e_ext.account_id IN (
        SELECT uma.id FROM user_mail_accounts uma
        WHERE uma.user_id = ?
    )
    UNION
    SELECT e_nat.id FROM emails e_nat
    WHERE e_nat.source = 'cf_routing'
      AND e_nat.to_addr COLLATE NOCASE IN (
          SELECT a.name FROM users_address ua
          JOIN address a ON a.id = ua.address_id
          WHERE ua.user_id = ?
            AND (a.source_meta IS NULL OR a.source_meta != 'external')
      )
)`;

/**
 * 统一构造“业务查询条件 + 鉴权作用域”。
 *
 * 用户 JWT：管理员不加租户过滤；普通用户追加 account/address ownership 集合。
 * API key：保持原来的 source/account 白名单语义。
 * 没有任何已验证鉴权上下文时 fail-closed。
 */
export const resolveScopedEmailFilter = async (
    c: Context<HonoCustomType>,
    q: Record<string, string | undefined>,
): Promise<EmailFilter> => {
    const userAuth = c.get("unifiedUserAuth");
    if (userAuth) {
        // 全域域名邮箱查询(q.domain)仅限管理员使用，杜绝普通用户越权刺探全域 catch-all 邮件
        if (q.domain && !userAuth.isAdmin) {
            return { where: "0=1", params: [] };
        }
        const base = buildEmailFilters(q);
        if (userAuth.isAdmin) return base;
        const userId = userAuth.userPayload?.user_id;
        if (!userId) return { where: "0=1", params: [] };
        return {
            where: `(${base.where}) AND ${USER_OWNERSHIP_WHERE}`,
            params: [...base.params, userId, userId],
        };
    }

    const addressAuth = c.get("addressAuth");
    if (addressAuth) {
        // Address JWT 凭据严格隔离在其专属地址内，禁止跨域或跨地址刺探
        if (q.domain) {
            return { where: "0=1", params: [] };
        }
        if (q.addr && q.addr.trim().toLowerCase() !== addressAuth.address.toLowerCase()) {
            return { where: "0=1", params: [] };
        }
        const base = buildEmailFilters(q);
        return {
            where: `(${base.where}) AND emails.source = 'cf_routing' AND emails.to_addr COLLATE NOCASE = ?`,
            params: [...base.params, addressAuth.address.toLowerCase()],
        };
    }

    const key = c.get("apiKey");
    if (!key) return { where: "0=1", params: [] };
    if (q.domain && key.role !== "admin") {
        return { where: "0=1", params: [] };
    }
    return buildEmailFilters(scopeQuery(key, q));
};

/**
 * 单行访问校验。
 *
 * 用户通道优先按 account_id 所有权判断外部邮件；只有 cf_routing 本站邮件才允许
 * 回退到 users_address/address。API-key 通道维持原 canAccessRow 白名单语义。
 */
export const checkRowAccess = async (
    c: Context<HonoCustomType>,
    row: { source?: string | null; account_id?: string | null; to_addr?: string | null },
): Promise<boolean> => {
    const userAuth = c.get("unifiedUserAuth");
    if (userAuth) {
        if (userAuth.isAdmin) return true;
        const userId = userAuth.userPayload?.user_id;
        if (!userId) return false;

        const allowed = await c.env.DB.prepare(
            `SELECT CASE WHEN
                EXISTS (
                    SELECT 1 FROM user_mail_accounts uma
                    WHERE uma.id = ? AND uma.user_id = ?
                )
                OR (
                    ? = 'cf_routing'
                    AND EXISTS (
                        SELECT 1 FROM users_address ua
                        JOIN address a ON a.id = ua.address_id
                        WHERE ua.user_id = ?
                          AND a.name COLLATE NOCASE = ?
                          AND (a.source_meta IS NULL OR a.source_meta != 'external')
                    )
                )
                THEN 1 ELSE 0 END AS allowed`
        ).bind(
            row.account_id ?? "",
            userId,
            row.source ?? "",
            userId,
            row.to_addr ?? "",
        ).first<number>("allowed");
        return Number(allowed ?? 0) === 1;
    }

    const addressAuth = c.get("addressAuth");
    if (addressAuth) {
        return row.source === "cf_routing"
            && (row.to_addr ?? "").toLowerCase() === addressAuth.address.toLowerCase();
    }

    const key = c.get("apiKey");
    if (!key) return false;
    return canAccessRow(key, row.source, row.account_id);
};
