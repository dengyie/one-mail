import { TO_ADDR_NOCASE } from "./addr_case.ts";

export interface EmailFilter { where: string; params: (string | number)[]; }

export function buildEmailFilters(q: Record<string, string | undefined>): EmailFilter {
    const clauses = ["1=1"];
    const params: (string | number)[] = [];
    // source/account_id 支持逗号分隔多值（M4 readonly 多白名单注入），生成 IN 子句
    const inClause = (col: string, val: string) => {
        const parts = val.split(",").map((s) => s.trim()).filter(Boolean);
        if (parts.length === 1) { clauses.push(`${col} = ?`); params.push(parts[0]); }
        else if (parts.length > 1) { clauses.push(`${col} IN (${parts.map(() => "?").join(",")})`); params.push(...parts); }
    };
    // to_addr 是地址语义：大小写不敏感比较，多值形态同样适用。
    // source/account_id 是稳定标识（slug / UUID），绝不可折叠大小写。
    //
    // A to_addr filter also matches the alias layer: the mailbox address
    // (to_addr), the address that delivered into it (alias_addr), and any To/Cc
    // recipient. This only narrows an already-authorized tenant/account scope;
    // it never grants access by itself (see auth_scope.ts).
    const toAddrClause = (val: string) => {
        const parts = val.split(",").map((s) => s.trim()).filter(Boolean);
        if (!parts.length) return;
        const lowered = parts.map((part) => part.toLowerCase());
        // Keep bounded parameter count well under D1's 100-bind ceiling when
        // many addresses are passed (while preserving literal IN for small lists).
        if (parts.length > 25) {
            const rawJson = JSON.stringify(parts);
            const lowerJson = JSON.stringify(lowered);
            clauses.push(`(
                ${TO_ADDR_NOCASE} IN (SELECT value FROM json_each(?))
                OR alias_addr COLLATE NOCASE IN (SELECT value FROM json_each(?))
                OR EXISTS (
                    SELECT 1 FROM json_each(
                        CASE WHEN json_valid(recipient_addrs_json)
                                  AND json_type(recipient_addrs_json) = 'array'
                             THEN recipient_addrs_json ELSE '[]' END
                    ) AS recipient
                    WHERE recipient.type = 'text'
                      AND lower(recipient.value) IN (SELECT value FROM json_each(?))
                )
            )`);
            params.push(rawJson, rawJson, lowerJson);
            return;
        }
        const placeholders = parts.map(() => "?").join(",");
        clauses.push(`(
            ${TO_ADDR_NOCASE} IN (${placeholders})
            OR alias_addr COLLATE NOCASE IN (${placeholders})
            OR EXISTS (
                SELECT 1 FROM json_each(
                    CASE WHEN json_valid(recipient_addrs_json)
                              AND json_type(recipient_addrs_json) = 'array'
                         THEN recipient_addrs_json ELSE '[]' END
                ) AS recipient
                WHERE recipient.type = 'text'
                  AND lower(recipient.value) IN (${placeholders})
            )
        )`);
        params.push(...parts, ...parts, ...lowered);
    };
    if (q.source)      inClause("source", q.source);
    if (q.account_id)  inClause("account_id", q.account_id);
    // to_addr：用户登录后的收件人地址归属过滤（用户 JWT 通道注入），同多值模式
    if (q.to_addr)     toAddrClause(q.to_addr);
    // domain：域名邮箱全域视图（cf_routing 本站邮件，收件地址以 @domain 结尾）。
    // 全域 catch-all 仅限管理员（外层 resolveScopedEmailFilter 强制校验 isAdmin/role=admin，非管理员直接 0=1 拒绝）。
    // 域名值限定合法字符集，杜绝 %/_ 等 LIKE 通配符造成全表匹配。
    if (q.domain) {
        const d = q.domain.trim().toLowerCase();
        if (!/^[a-z0-9.-]+$/.test(d) || !d.includes(".")) {
            return { where: "1=0", params: [] };
        }
        clauses.push("source = 'cf_routing'");
        clauses.push(`${TO_ADDR_NOCASE} LIKE ?`);
        params.push(`%@${d}`);
    }
    if (q.unread === "1") { clauses.push("is_read = 0"); }
    else if (q.unread === "0") { clauses.push("is_read = 1"); }
    if (q.starred === "1") { clauses.push("is_starred = 1"); }
    else if (q.starred === "0") { clauses.push("(is_starred IS NULL OR is_starred = 0)"); }
    if (q.has_attachments === "1") {
        // Rows created before the attachment flag migration can still carry
        // attachment metadata while the nullable flag is absent.
        clauses.push(`(
            has_attachments = 1
            OR (
                has_attachments IS NULL
                AND CASE WHEN json_valid(attachments_json) THEN
                    CASE WHEN json_type(attachments_json) = 'array'
                        THEN json_array_length(attachments_json) > 0
                        ELSE 0
                    END
                ELSE 0 END
            )
        )`);
    }
    else if (q.has_attachments === "0") {
        clauses.push(`(
            has_attachments = 0
            OR (
                has_attachments IS NULL
                AND CASE WHEN json_valid(attachments_json) THEN
                    CASE WHEN json_type(attachments_json) = 'array'
                        THEN json_array_length(attachments_json) = 0
                        ELSE 1
                    END
                ELSE 1 END
            )
        )`);
    }
    if (q.since) {
        const since = Number(q.since);
        if (Number.isFinite(since)) {
            clauses.push("received_at >= ?");
            params.push(Math.trunc(since));
        } else {
            return { where: "1=0", params: [] };
        }
    }
    if (q.until) {
        const until = Number(q.until);
        if (Number.isFinite(until)) {
            clauses.push("received_at <= ?");
            params.push(Math.trunc(until));
        } else {
            return { where: "1=0", params: [] };
        }
    }
    if (q.q) {
        // Keyword search also covers the alias layer so "which address received
        // this?" can be answered from the standard q parameter. Escape LIKE wildcards.
        const escaped = q.q.replace(/[\\%_]/g, "\\$&");
        const like = `%${escaped}%`;
        clauses.push("(subject LIKE ? ESCAPE '\\' OR from_addr LIKE ? ESCAPE '\\' OR text_body LIKE ? ESCAPE '\\' OR alias_addr LIKE ? ESCAPE '\\' OR delivered_to LIKE ? ESCAPE '\\')");
        params.push(like, like, like, like, like);
    }
    return { where: clauses.join(" AND "), params };
}
