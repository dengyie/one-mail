import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
import { DatabaseSync } from "node:sqlite";

const listQueryUrl = new URL("../core/list_query.ts", import.meta.url).href;
const commonUrl = new URL("../common.ts", import.meta.url).href;
const utilsUrl = new URL("../utils.ts", import.meta.url).href;
const accountsUrl = new URL("../user_api/mail_accounts.ts", import.meta.url).href;
const commonSource = readFileSync(new URL(listQueryUrl), "utf8");
const listSource = commonSource.slice(commonSource.indexOf("export const handleListQuery = async"), commonSource.indexOf("export const hideObjectFields"));

const hooks = registerHooks({
    resolve(specifier, context, next) {
        try { return next(specifier, context); } catch (error) {
            if (!specifier.startsWith(".")) throw error;
            for (const suffix of [".ts", "/index.ts"]) {
                const url = new URL(specifier + suffix, context.parentURL);
                if (existsSync(url)) return next(url.href, context);
            }
            throw error;
        }
    },
    load(url, context, next) {
        let source;
        if (url === commonUrl) source = `const i18n = { getMessagesbyContext: () => ({InvalidLimitMsg:'invalid limit',InvalidOffsetMsg:'invalid offset'}) }; const hideObjectFields=x=>x; export const commonGetUserRole=async()=>null; ${listSource}`;
        if (url === utilsUrl) source = "export const checkIsAdmin=async()=>false;";
        if (url === accountsUrl) source = "export default {};";
        if (source === undefined) return next(url, context);
        return { format: "module", source: ts.transpile(source, { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext }), shortCircuit: true };
    },
});

export const { Hono } = await import("hono");
export const federation = await import("./federation.ts");
export const { default: unified } = await import("./index.ts");
export const { resetShardMapCacheForTests } = await import("./shard_map.ts");
export const { executeCursorList, executeUnboundedOffsetList } = await import("./unified_list.ts");
export const { boundedEmailFilter } = await import("./unified_sql.ts");
export const { buildEmailFilters } = await import("./unified_query.ts");
export const { default: shardRoutes } = await import("./shard_routes.ts");
export const { initializeShardSchema } = await import("./shard_schema.ts");
export const { hashKey } = await import("./api_keys.ts");
hooks.deregister();

export const map = { v: 1, shards: [{ id: "s1", base_url: "https://shard.invalid", token: "t".repeat(32) }], accounts: { mine: "s1", other: "s1" } };
export const fleetMap = {
    v: 1,
    shards: Array.from({ length: 12 }, (_, index) => ({ id: `s${index}`, base_url: `https://s${index}.invalid`, token: "t".repeat(32) })),
    accounts: Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`mail${index}`, `s${index}`])),
};
export const user = { userPayload: { user_id: 1, exp: 9999999999 }, isAdmin: false, userRole: null };
export const readonly = { role: "readonly", allowed_accounts: '["mine"]', allowed_sources: '["imap_gmail"]' };
export const headers = { "x-user-token": "verified-at-test-boundary" };

export function db({ trace = [], rows = [], email = null, owned = ["mine"] } = {}) {
    return {
        prepare(sql) {
            let params = [];
            return {
                bind(...values) { params = values; trace.push({ sql, params }); return this; },
                async all() { return { results: sql.includes("SELECT id FROM user_mail_accounts") ? owned.map(id => ({ id })) : rows }; },
                async first(column) {
                    if (sql.includes("FROM emails WHERE id")) {
                        const excluded = sql.includes("json_each") && email?.source !== "cf_routing" && JSON.parse(params.at(-1)).includes(email?.account_id);
                        return excluded ? null : email;
                    }
                    if (sql.includes("SELECT CASE WHEN")) return email?.account_id === "mine" ? 1 : 0;
                    if (sql.includes("FROM mail_mutation_jobs WHERE id")) return null;
                    return column ? 0 : { count: 0, unread: 0 };
                },
                async run() { return { success: true }; },
            };
        },
        async batch() { return []; },
    };
}

export function context(key = null, options = {}, query = {}) {
    return { env: { DB: db(options) }, get: name => name === "apiKey" ? key : name === "unifiedUserAuth" ? (key ? undefined : user) : undefined,
        req: { query: name => name === undefined ? query : query[name] }, json: (body, status = 200) => Response.json(body, { status }) };
}

export function gateway(database, registry = map) {
    resetShardMapCacheForTests();
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("userPayload", user.userPayload); await next(); });
    app.route("/", unified);
    return { app, env: { DB: database, KV: { get: async () => JSON.stringify(registry) } } };
}

export async function withFetch(impl, run) {
    const original = globalThis.fetch;
    globalThis.fetch = impl;
    try { return await run(); } finally { globalThis.fetch = original; }
}

export const applyRoute = (path, init) => {
    const { app, env } = gateway(db());
    return app.request(`https://gateway.invalid${path.replace("/shard/", "/api/unified/")}`, { ...init, headers }, env);
};

export function sqliteD1() {
    const sqlite = new DatabaseSync(":memory:");
    const trace = [];
    const database = {
        async exec(sql) { sqlite.exec(sql); },
        prepare(sql) {
            let args = [];
            const record = () => trace.push({ sql, params: args });
            return {
                bind(...values) { args = values; assert(values.length <= 100); return this; },
                async all() { record(); return { results: sqlite.prepare(sql).all(...args) }; },
                async first(column) { record(); const row = sqlite.prepare(sql).get(...args) ?? null; return column ? row?.[column] ?? null : row; },
                async run() { record(); return { success: true, meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }; },
            };
        },
        async batch(statements) {
            sqlite.exec("BEGIN");
            try { const results = []; for (const statement of statements) results.push(await statement.run()); sqlite.exec("COMMIT"); return results; }
            catch (error) { sqlite.exec("ROLLBACK"); throw error; }
        },
    };
    return { sqlite, database, trace };
}

export async function topology() {
    const main = sqliteD1();
    const remote = sqliteD1();
    try {
        await initializeShardSchema(main.database);
        await initializeShardSchema(remote.database);
        main.sqlite.exec(`
            CREATE TABLE user_mail_accounts(id TEXT PRIMARY KEY, user_id INTEGER);
            INSERT INTO user_mail_accounts VALUES ('mine',1),('local-account',1),('other',2);
            CREATE TABLE address(id INTEGER PRIMARY KEY, name TEXT, source_meta TEXT);
            CREATE TABLE users_address(user_id INTEGER, address_id INTEGER);
            INSERT INTO address VALUES (1,'mine@test',NULL),(2,'external@test','external');
            INSERT INTO users_address VALUES (1,1),(1,2);
            CREATE TABLE api_keys(id TEXT PRIMARY KEY,name TEXT,key_hash TEXT,role TEXT,
                allowed_sources TEXT,allowed_accounts TEXT,enabled INTEGER,last_used_at INTEGER);
        `);
        const keyToken = "test-readonly-key";
        main.sqlite.prepare("INSERT INTO api_keys VALUES (?,?,?,?,?,?,1,NULL)").run(
            "read-key", "test", await hashKey(keyToken), "readonly", '["imap_gmail"]', '["mine"]');
        const now = Date.now();
        const insertEmail = (store, id, account, source, code, time, provider = "graph") => store.sqlite.prepare(`
            INSERT INTO emails(id,source,account_id,from_addr,to_addr,subject,text_body,received_at,
                internal_date,provider,provider_message_id,source_folder,source_folder_id)
            VALUES (?,?,?,'sender','mine@test','Verification code',?,?,NULL,?,?, 'INBOX','inbox-id')
        `).run(id, source, account, `Verification code: ${code}`, time, provider, "provider-" + id);
        insertEmail(main, "migrated", "mine", "imap_gmail", "999999", now + 1000);
        insertEmail(main, "primary-only-copy", "mine", "imap_gmail", "888888", now + 2000);
        insertEmail(remote, "migrated", "mine", "imap_gmail", "222222", now);
        insertEmail(remote, "remote-older", "mine", "imap_gmail", "333333", now - 2000);
        insertEmail(remote, "victim", "other", "imap_qq", "777777", now + 3000);
        insertEmail(remote, "source-denied", "mine", "imap_qq", "666666", now - 3000);
        insertEmail(main, "local", "local-account", "imap_gmail", "444444", now - 1000);
        insertEmail(main, "native", "mine", "cf_routing", "111111", now, "native");
        insertEmail(main, "victim-local", "unowned", "imap_gmail", "555555", now + 4000);
        insertEmail(main, "null-account", null, "imap_gmail", "121212", now + 5000);
        for (const store of [main, remote]) {
            store.sqlite.exec(`INSERT INTO mail_account_folders
                (id,mail_account_id,provider,provider_folder_id,canonical_name,folder_type,created_at,updated_at)
                VALUES (10,'mine','graph','archive-id','Archive','archive',1,1),
                       (20,'other','graph','victim-archive','Archive','archive',1,1),
                       (30,'local-account','graph','local-archive','Archive','archive',1,1)`);
            store.trace.length = 0;
        }
        const { app, env } = gateway(main.database);
        const calls = [];
        const fetchRemote = (url, init) => {
            calls.push({ url: new URL(url), method: init.method ?? "GET", body: init.body });
            return shardRoutes.fetch(new Request(url, init), { DB: remote.database, SHARD_TOKEN: map.shards[0].token });
        };
        const request = (path, init = {}) => app.request("https://gateway.invalid/api/unified/" + path,
            { ...init, headers: init.headers ?? headers }, env);
        return { main, remote, app, env, calls, fetchRemote, request, keyHeaders: { authorization: `Bearer ${keyToken}` },
            close() { main.sqlite.close(); remote.sqlite.close(); } };
    } catch (error) { main.sqlite.close(); remote.sqlite.close(); throw error; }
}

export const mutationCases = [
    ["read", "POST", undefined, "set_read", 1],
    ["unread", "POST", undefined, "set_read", 0],
    ["star", "POST", { is_starred: 1 }, "set_starred", 1],
    ["move", "POST", { folder_id: 10 }, "move", null],
    ["", "DELETE", undefined, "delete", null],
];

export const mutationRequest = (id, action, method, body) => [
    `emails/${id}${action ? "/" + action : ""}`,
    { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { ...headers, "content-type": "application/json" } }) },
];
