import assert from "node:assert/strict";
import test from "node:test";
import { verifCodes, getMetaOptions } from "./extra_endpoints.ts";

// 端点级回归：verifCodes 的 addr / domain 双模式与 fail-closed 行为。
// domain 子句经 buildEmailFilters 注入，这里重点锁 SQL 形状与 bind 顺序。

const makeCtx = (query, rows = [], auth = { isAdmin: true }) => {
    let captured = null;
    const db = {
        prepare(sql) {
            const stmt = {
                bind(...args) { captured = { sql, binds: args }; return stmt; },
                async all() { return { results: rows }; },
            };
            return stmt;
        },
    };
    const c = {
        req: { query: () => query },
        env: { DB: db },
        // resolveScopedEmailFilter 读 c.get("unifiedUserAuth") / c.get("apiKey")；
        // 默认注入管理员用户通道；也可传入普通用户 auth 测试租户隔离边界。
        get: (key) => (key === "unifiedUserAuth" ? auth : undefined),
        json: (body, status) => ({ body, status }),
    };
    return { c, captured: () => captured };
};

const CODE_ROW = {
    subject: "Your verification code is 123456",
    text_body: "Use 123456 to sign in.",
    html_body: "",
    from_addr: "noreply@example.com",
    to_addr: "user@mangoqwq.com",
    source: "cf_routing",
    received_at: Date.now() - 1000,
};

test("verifCodes domain mode suffix-matches whole domain and returns source", async () => {
    const { c, captured } = makeCtx({ domain: "Mangoqwq.com", fresh: "1440" }, [CODE_ROW]);
    const res = await verifCodes(c);
    assert.deepEqual(res.body.results.map((r) => r.code), ["123456"]);
    assert.equal(res.body.results[0].to_addr, "user@mangoqwq.com");
    assert.equal(res.body.results[0].source, "cf_routing");
    const { sql, binds } = captured();
    assert.ok(sql.includes("source = 'cf_routing'"), "domain mode must pin cf_routing");
    assert.ok(sql.includes("to_addr COLLATE NOCASE LIKE ?"), "domain mode must suffix-match to_addr");
    assert.ok(!sql.includes("to_addr COLLATE NOCASE = ?"), "domain mode must not pin a single to_addr");
    assert.equal(binds[0], "%@mangoqwq.com");
    assert.equal(typeof binds[binds.length - 1], "number", "last bind is the fresh-window since");
});

test("verifCodes addr mode handles @domain and naked domain patterns with ESCAPE", async () => {
    // 1. @dengyie.tech
    const ctxAt = makeCtx({ addr: "@dengyie.tech" }, [CODE_ROW]);
    await verifCodes(ctxAt.c);
    const capAt = ctxAt.captured();
    assert.ok(capAt.sql.includes("to_addr COLLATE NOCASE LIKE ? ESCAPE '\\'"));
    assert.equal(capAt.binds[0], "%@dengyie.tech");

    // 2. dengyie.tech
    const ctxDomain = makeCtx({ addr: "dengyie.tech" }, [CODE_ROW]);
    await verifCodes(ctxDomain.c);
    const capDomain = ctxDomain.captured();
    assert.ok(capDomain.sql.includes("(to_addr COLLATE NOCASE = ? OR to_addr COLLATE NOCASE LIKE ? ESCAPE '\\')"));
    assert.equal(capDomain.binds[0], "dengyie.tech");
    assert.equal(capDomain.binds[1], "%@dengyie.tech");

    // 3. 通配符转义与 * 转换
    const ctxWildcard = makeCtx({ addr: "user_test*@dengyie.tech" }, [CODE_ROW]);
    await verifCodes(ctxWildcard.c);
    const capWildcard = ctxWildcard.captured();
    assert.ok(capWildcard.sql.includes("to_addr COLLATE NOCASE LIKE ? ESCAPE '\\'"));
    assert.equal(capWildcard.binds[0], "user\\_test%@dengyie.tech");
});

test("verifCodes addr mode keeps exact to_addr pin", async () => {
    const { c, captured } = makeCtx({ addr: "user@mangoqwq.com" }, [CODE_ROW]);
    const res = await verifCodes(c);
    assert.deepEqual(res.body.results.map((r) => r.code), ["123456"]);
    assert.equal(res.body.results[0].to_addr, "user@mangoqwq.com");
    const { sql, binds } = captured();
    assert.ok(sql.includes("AND to_addr COLLATE NOCASE = ?"), "addr mode must pin to_addr");
    assert.equal(binds[0], "user@mangoqwq.com");
});

test("verifCodes non-admin user domain filter stays scoped to tenant ownership without 0=1 breaker", async () => {
    const nonAdminAuth = { isAdmin: false, userPayload: { user_id: "u_tenant_42" } };
    const { c, captured } = makeCtx({ domain: "dengyie.tech" }, [CODE_ROW], nonAdminAuth);
    const res = await verifCodes(c);
    assert.deepEqual(res.body.results.map((r) => r.code), ["123456"]);
    const { sql, binds } = captured();
    assert.ok(!sql.includes("0=1"), "must not trigger 0=1 fail-closed breaker for valid domain query");
    assert.ok(sql.includes("e_ext.account_id IN"), "must contain tenant ownership clause");
    assert.ok(sql.includes("emails.source = 'cf_routing' AND emails.to_addr COLLATE NOCASE LIKE ? ESCAPE '\\'"));
    assert.ok(binds.includes("%@dengyie.tech"), "must bind domain suffix parameter");
    assert.ok(binds.includes("u_tenant_42"), "must bind tenant user_id");
});

test("verifCodes unified mode allows query without addr or domain, returning to_addr", async () => {
    const { c, captured } = makeCtx({}, [CODE_ROW]);
    const res = await verifCodes(c);
    assert.equal(res.status, undefined);
    assert.deepEqual(res.body.results.map((r) => r.code), ["123456"]);
    assert.equal(res.body.results[0].to_addr, "user@mangoqwq.com");
    const { sql, binds } = captured();
    assert.ok(!sql.includes("AND to_addr COLLATE NOCASE = ?"), "unified mode must not pin to_addr");
    assert.ok(!sql.includes("to_addr COLLATE NOCASE LIKE ?"), "unified mode must not filter by domain pattern");
    assert.equal(typeof binds[binds.length - 1], "number", "last bind is the fresh-window since");
});

test("verifCodes domain wildcard injection fails closed", async () => {
    const { c, captured } = makeCtx({ domain: "%.com", fresh: "1440" });
    const res = await verifCodes(c);
    assert.deepEqual(res.body.results, []);
    assert.ok(captured().sql.includes("1=0"), "invalid domain must compile to 1=0");
});

test("getMetaOptions returns labeled mailboxes ordered by volume", async () => {
    const capturedSqls = [];
    const db = {
        prepare(sql) {
            capturedSqls.push(sql);
            const stmt = {
                bind(...args) { return stmt; },
                async all() {
                    if (sql.includes("DISTINCT source")) {
                        return { results: [{ source: "cf_routing" }, { source: "imap_qq" }] };
                    }
                    if (sql.includes("lower(alias_addr)")) {
                        return { results: [] };
                    }
                    if (sql.includes("GROUP BY account_id")) {
                        return {
                            results: [
                                { account_id: "qq-main", source: "imap_qq", to_addr: "601560588@qq.com", total: 812 },
                                { account_id: "acc_2", source: "imap_163", to_addr: "mango9502@163.com", total: 3 },
                            ],
                        };
                    }
                    if (sql.includes("DISTINCT to_addr")) {
                        return { results: [{ to_addr: "u1@example.com" }] };
                    }
                    return { results: [] };
                },
            };
            return stmt;
        },
    };
    const c = {
        req: { query: () => ({}) },
        env: { DB: db },
        get: (key) => (key === "unifiedUserAuth" ? { isAdmin: true } : undefined),
        json: (body, status) => ({ body, status }),
    };

    const res = await getMetaOptions(c);
    assert.deepEqual(res.body.sources, ["cf_routing", "imap_qq"]);
    // accounts 保持字符串数组契约，内容与 mailboxes 一一对应
    assert.deepEqual(res.body.accounts, ["qq-main", "acc_2"]);
    assert.deepEqual(res.body.mailboxes, [
        { account_id: "qq-main", source: "imap_qq", to_addr: "601560588@qq.com", count: 812, aliases: [] },
        { account_id: "acc_2", source: "imap_163", to_addr: "mango9502@163.com", count: 3, aliases: [] },
    ]);
    assert.deepEqual(res.body.to_addrs, ["u1@example.com"]);
    assert.deepEqual(res.body.aliases, []);

    // 邮箱列表必须由 account_id 聚合得出，且按邮件量倒序；cf_routing 地址不进这一组，
    // 否则一次性收件地址会把静止账号挤出 LIMIT。
    const mailboxSql = capturedSqls.find(sql => sql.includes("GROUP BY account_id"));
    assert.ok(mailboxSql, "meta must aggregate mailboxes by account_id");
    assert.ok(mailboxSql.includes("count(*) AS total"));
    assert.ok(mailboxSql.includes("source != 'cf_routing'"));
    assert.ok(mailboxSql.includes("ORDER BY total DESC"));
    assert.equal(capturedSqls.filter(sql => sql.includes("DISTINCT account_id")).length, 0,
        "the truncated DISTINCT account_id query must be gone");
    // 4 scoped SELECTs (source/mailbox/to_addr/alias) + 1 configured-alias lookup.
    assert.equal(capturedSqls.length, 5);
});

test("getMetaOptions exposes observed and configured aliases without changing to_addrs", async () => {
    const captured = [];
    const db = {
        prepare(sql) {
            captured.push(sql);
            const stmt = {
                bind() { return stmt; },
                async all() {
                    if (sql.includes("DISTINCT source")) return { results: [{ source: "imap_gmail" }] };
                    if (sql.includes("lower(alias_addr)")) {
                        return { results: [{ account_id: "acc-1", addr: "mangguoqwq@gmail.com", total: 4 }] };
                    }
                    if (sql.includes("FROM user_mail_accounts")) {
                        return {
                            results: [{
                                id: "acc-1",
                                aliases_json: '["Configured@Example.com","mangguoqwq@gmail.com","bad value"]',
                            }],
                        };
                    }
                    if (sql.includes("GROUP BY account_id")) {
                        return {
                            results: [{
                                account_id: "acc-1", source: "imap_gmail",
                                to_addr: "dengyietech@gmail.com", total: 7,
                            }],
                        };
                    }
                    if (sql.includes("DISTINCT to_addr")) {
                        return { results: [{ to_addr: "dengyietech@gmail.com" }] };
                    }
                    return { results: [] };
                },
            };
            return stmt;
        },
    };
    const c = {
        req: { query: () => ({}) },
        env: { DB: db },
        get: (key) => (key === "unifiedUserAuth" ? { isAdmin: true } : undefined),
        json: (body, status) => ({ body, status }),
    };

    const res = await getMetaOptions(c);
    assert.deepEqual(res.body.mailboxes, [{
        account_id: "acc-1",
        source: "imap_gmail",
        to_addr: "dengyietech@gmail.com",
        count: 7,
        aliases: [
            { addr: "mangguoqwq@gmail.com", count: 4, source: "observed" },
            { addr: "configured@example.com", count: 0, source: "configured" },
        ],
    }]);
    // Top-level aliases are the deduped union of visible mailbox aliases.
    assert.deepEqual(res.body.aliases, ["configured@example.com", "mangguoqwq@gmail.com"]);
    // The account-address layer is unchanged.
    assert.deepEqual(res.body.to_addrs, ["dengyietech@gmail.com"]);
    // Configured aliases are looked up only for the already-visible accounts.
    const configuredSql = captured.find(sql => sql.includes("FROM user_mail_accounts"));
    assert.ok(configuredSql.includes("json_each(?)"));
});

test("verifCodes guards against gz1 html_body and uses COALESCE cursor sort; getMetaOptions caches via KV", async () => {
    const { c, captured } = makeCtx({}, [CODE_ROW]);
    await verifCodes(c);
    const { sql } = captured();
    assert.ok(sql.includes("substr(html_body, 1, 4) != 'gz1:'"));
    assert.ok(sql.includes("COALESCE(internal_date, received_at) >= ? ORDER BY COALESCE(internal_date, received_at) DESC, id DESC LIMIT 50"));

    const kvStore = new Map();
    const kv = {
        get: async (k) => kvStore.get(k) ?? null,
        put: async (k, v) => { kvStore.set(k, v); },
    };
    let dbQueries = 0;
    const makeDb = () => ({
        prepare() {
            dbQueries += 1;
            return { bind() { return this; }, async all() { return { results: [] }; } };
        },
    });
    const ctx1 = {
        req: { query: () => ({}) },
        env: { DB: makeDb(), KV: kv },
        get: (key) => (key === "unifiedUserAuth" ? { isAdmin: true } : undefined),
        json: (body, status) => ({ body, status }),
    };
    await getMetaOptions(ctx1);
    assert.equal(dbQueries, 4);
    const ctx2 = {
        ...ctx1,
        env: { DB: makeDb(), KV: kv },
    };
    await getMetaOptions(ctx2);
    assert.equal(dbQueries, 4, "KV cache should serve fresh meta across isolate DB handles without querying D1");
});
