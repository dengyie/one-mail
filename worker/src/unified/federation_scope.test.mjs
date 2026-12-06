import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers";
import { DatabaseSync } from "node:sqlite";
import {
    applyRoute,
    boundedEmailFilter,
    buildEmailFilters,
    context,
    db,
    executeCursorList,
    executeUnboundedOffsetList,
    federation,
    gateway,
    headers,
    initializeShardSchema,
    map,
    mutationCases,
    mutationRequest,
    readonly,
    shardRoutes,
    topology,
    withFetch,
} from "./federation_test_harness.mjs";

test("remote single-row reads, mutations and status carry fail-closed ownership scope", async () => {
    const seen = [];
    await withFetch(async (_url, init) => {
        const scope = JSON.parse(decodeURIComponent(init.headers["x-one-mail-shard-scope"]));
        seen.push(scope);
        return Response.json({ error: "forbidden" }, { status: 403 });
    }, async () => {
        for (const [path, init] of [["/shard/emails/other", {}], ["/shard/emails/other/read", { method: "POST" }], ["/shard/mutations/other", {}]]) {
            const response = init.method ? await applyRoute(path, init) : await federation.fanOutGet(context(), map, path);
            assert.equal(response.status, 403);
        }
    });
    assert.equal(seen.length, 3);
    for (const scope of seen) assert.deepEqual(scope, { account_ids: ["mine"], sources: null });
});

test("readonly source and account scope reaches list and every extra endpoint", async () => {
    const calls = [];
    await withFetch(async (url, init) => {
        calls.push({ url, init });
        return Response.json({ results: [], count: 0, unread: 0, sources: [], accounts: [], to_addrs: [] });
    }, async () => {
        await federation.federatedListEmails(context(readonly), map, { rest: {}, limit: 1, withCount: false });
        for (const endpoint of [federation.federatedCount, federation.federatedStats, federation.federatedVerifCodes, federation.federatedMeta, federation.federatedFolders]) await endpoint(context(readonly), map);
    });
    const business = calls.filter(call => !String(call.url).includes("/shard/quota"));
    const list = JSON.parse(business[0].init.body);
    assert.equal(list.source, "imap_gmail");
    assert.deepEqual(list.account_ids, ["mine"]);
    for (const call of business.slice(1)) {
        const query = new URL(call.url).searchParams; assert.equal(query.get("source"), "imap_gmail");
        assert.deepEqual(JSON.parse(decodeURIComponent(call.init.headers["x-one-mail-shard-scope"])), { account_ids: ["mine"], sources: ["imap_gmail"] });
    }
});

test("unrestricted readonly accounts read every active owner but not orphan shard copies", async () => {
    let accountIds;
    await withFetch(async (_url, init) => {
        accountIds = JSON.parse(init.body).account_ids;
        return Response.json({ results: [], count: 0 });
    }, () => federation.federatedListEmails(context({ ...readonly, allowed_accounts: null }), map, { rest: {}, limit: 1, withCount: false }));
    assert.deepEqual(accountIds, ["mine", "other"]);
});

test("negative limit and invalid/deep offsets reject before DB/fetch", async () => {
    const trace = [];
    await withFetch(() => { throw Error("must not fetch"); }, async () => {
        for (const input of [{ limit: -3 }, { limit: 1, offset: -1 }, { limit: 1, offset: 1.5 }, { limit: 1, offset: NaN }, { limit: 1, offset: 501 }]) {
            const response = await federation.federatedListEmails(context(null, { trace }), map, { rest: {}, withCount: false, ...input });
            assert.equal(response.status, 400);
        }
        const { app, env } = gateway(db({ trace }));
        for (const query of ["limit=-3", "limit=1&offset=NaN", "limit=1&offset=-1"]) assert.equal((await app.request("https://gateway.invalid/api/unified/emails?" + query, { headers }, env)).status, 400);
    });
    assert.equal(trace.length, 0);
    for (const execute of [executeCursorList, executeUnboundedOffsetList]) await assert.rejects(() => execute(context(), { where: "1=1", params: [], limit: -1, withCount: false }), /invalid limit/);
});

test("global remote exclusion uses one binding even for thousands of accounts", () => {
    const large = { ...map, accounts: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => ["a" + i, "s1"])) };
    const excluded = federation.excludeRemoteSql(large);
    assert.match(excluded.sql, /json_each\(\?\)/);
    assert.equal(excluded.params.length, 1);
    assert.equal(JSON.parse(excluded.params[0]).length, 1000);
});

test("remote unsupported response survives; network and 5xx are not false misses", async () => {
    for (const status of [400, 403, 409]) await withFetch(async () => Response.json({ error: "provider mutation unsupported", status: "unsupported" }, { status }), async () => {
        const response = await applyRoute("/shard/emails/id", { method: "DELETE" });
        assert.equal(response.status, status);
        assert.equal((await response.json()).status, "unsupported");
    });
    for (const impl of [async () => { throw Error("network"); }, async () => new Response("down", { status: 503 })]) await withFetch(impl, async () => {
        const response = await federation.fanOutGet(context(), map, "/shard/emails/id");
        assert.equal(response.status, 503);
        assert.deepEqual((await response.json()).degraded, ["s1"]);
    });
});

test("federated attachment download streams the owning shard response and preserves safe headers", async () => {
    const { app, env } = gateway(db());
    const calls = [];
    await withFetch(async (url, init) => {
        calls.push({ url, init });
        if (url.endsWith("/shard/emails/mail-a")) {
            return Response.json({ id: "mail-a", account_id: "mine", source: "imap_gmail" });
        }
        return new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: {
                "content-type": "text/plain",
                "content-disposition": "attachment; filename*=UTF-8''report.txt",
                "content-length": "3",
                "cache-control": "private, no-store",
                "x-content-type-options": "nosniff",
            },
        });
    }, async () => {
        const response = await app.request(
            "https://gateway.invalid/api/unified/emails/mail-a/attachments/att-1",
            { headers }, env,
        );
        assert.equal(response.status, 200);
        assert.deepEqual(await response.bytes(), new Uint8Array([1, 2, 3]));
        assert.equal(response.headers.get("content-disposition"), "attachment; filename*=UTF-8''report.txt");
        assert.equal(response.headers.get("content-length"), "3");
        assert.equal(calls.length, 2);
        const scope = JSON.parse(decodeURIComponent(calls[1].init.headers["x-one-mail-shard-scope"]));
        assert.deepEqual(scope, { account_ids: ["mine"], sources: null });
    });
});

for (const [status, expected] of [[404, 404], [403, 403], [503, 503]]) test(
    `federated attachment download maps shard ${status} to gateway ${expected}`, async () => {
    const { app, env } = gateway(db());
    await withFetch(async url => url.endsWith("/shard/emails/mail-a")
        ? Response.json({ id: "mail-a", account_id: "mine", source: "imap_gmail" })
        : new Response("unavailable", { status }), async () => {
        const response = await app.request(
            "https://gateway.invalid/api/unified/emails/mail-a/attachments/att-1",
            { headers }, env,
        );
        assert.equal(response.status, expected);
        const body = await response.json();
        if (status === 404) assert.deepEqual(body, { error: "attachment not found" });
        if (status === 403) assert.deepEqual(body, { error: "forbidden" });
        if (status === 503) assert.deepEqual(body, { error: "shard unavailable", degraded: ["s1"] });
    });
});

test("duplicate remote attachment owners fail closed before fetching the object", async () => {
    const registry = {
        ...map,
        shards: [
            map.shards[0],
            { ...map.shards[0], id: "s2", base_url: "https://shard-2.invalid" },
        ],
        accounts: { mine: "s1", other: "s2" },
    };
    const { app, env } = gateway(db({ owned: ["mine", "other"] }), registry);
    let attachmentFetches = 0;
    await withFetch(async url => {
        if (url.includes("/attachments/")) attachmentFetches++;
        return Response.json({ id: "mail-a", account_id: url.includes("shard-2") ? "other" : "mine", source: "imap_gmail" });
    }, async () => {
        const response = await app.request(
            "https://gateway.invalid/api/unified/emails/mail-a/attachments/att-1",
            { headers }, env,
        );
        assert.equal(response.status, 409);
        assert.deepEqual(await response.json(), { error: "duplicate email owners" });
        assert.equal(attachmentFetches, 0);
    });
});

test("federated attachment download rejects an oversized shard body before streaming", async () => {
    const { app, env } = gateway(db());
    await withFetch(async url => url.endsWith("/shard/emails/mail-a")
        ? Response.json({ id: "mail-a", account_id: "mine", source: "imap_gmail" })
        : new Response(null, { status: 200, headers: { "content-length": String(32 * 1024 * 1024 + 1) } }), async () => {
        const response = await app.request(
            "https://gateway.invalid/api/unified/emails/mail-a/attachments/att-1",
            { headers }, env,
        );
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { error: "shard unavailable", degraded: ["s1"] });
    });
});

test("federated attachment download rejects an invalid attachment id before shard access", async () => {
    const { app, env } = gateway(db());
    let calls = 0;
    await withFetch(async () => {
        calls++;
        return Response.json({ id: "mail-a", account_id: "mine", source: "imap_gmail" });
    }, async () => {
        const response = await app.request(
            "https://gateway.invalid/api/unified/emails/mail-a/attachments/not%2Fsafe",
            { headers }, env,
        );
        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), { error: "invalid attachment identity" });
        assert.equal(calls, 0);
    });
});

test("downstream cancellation propagates to a federated attachment shard stream", async () => {
    const { app, env } = gateway(db());
    let cancelled = false;
    await withFetch(async url => url.endsWith("/shard/emails/mail-a")
        ? Response.json({ id: "mail-a", account_id: "mine", source: "imap_gmail" })
        : new Response(new ReadableStream({
            start(controller) { controller.enqueue(new Uint8Array([1])); },
            cancel() { cancelled = true; },
        })), async () => {
        const response = await app.request(
            "https://gateway.invalid/api/unified/emails/mail-a/attachments/att-1",
            { headers }, env,
        );
        await response.body.cancel("client disconnected");
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(cancelled, true);
    });
});

test("degraded pagination exposes incomplete results without count or cursor advancement", async () => {
    const registry = { ...map, accounts: { mine2: "s2" }, shards: [...map.shards, { ...map.shards[0], id: "s2", base_url: "https://failed.invalid" }] };
    await withFetch(async url => new URL(url).host === "failed.invalid" ? new Response("down", { status: 503 }) : Response.json({ results: [{ id: "a", received_at: 100 }], count: 1 }), async () => {
        const body = await (await federation.federatedListEmails(context(null, { rows: [{ id: "a", received_at: 100 }], owned: ["mine2"] }), registry, { rest: {}, limit: 1, withCount: true })).json();
        assert.equal(body.count, null);
        assert.equal(body.next_cursor, null);
        assert.equal(body.incomplete, true);
        assert.deepEqual(body.unavailable_mailbox_ids, ["mine2"]);
        assert.equal(body.has_more, true);
        assert.deepEqual(body.degraded, ["s2"]);
    });
});

test("one shard failure returns local+healthy results with degraded and ordered cursor", async () => {
    const registry = { ...map, accounts: { ...map.accounts, mine2: "s2" }, shards: [...map.shards, { ...map.shards[0], id: "s2", base_url: "https://failed.invalid" }] };
    await withFetch(async url => new URL(url).host === "failed.invalid" ? new Response("down", { status: 503 }) : Response.json({ results: [{ id: "b", received_at: 100 }], count: 1 }), async () => {
        const response = await federation.federatedListEmails(context(null, { rows: [{ id: "a", received_at: 100 }], owned: ["mine", "mine2"] }), registry, { rest: {}, limit: 1, withCount: false });
        const body = await response.json();
        assert.deepEqual(body.results.map(row => row.id), ["b"]);
        assert.equal(body.has_more, true);
        assert.equal(body.next_cursor, null);
        assert.equal(body.count, null);
        assert.deepEqual(body.degraded, ["s2"]);
    });
});

test("single-row deadline covers a response body stalled after headers", async () => {
    await withFetch(async () => new Response(new ReadableStream({ start() {} })), async () => {
        const started = Date.now();
        const response = await federation.fanOutGet(context(), map, "/shard/emails/id");
        assert.equal(response.status, 503);
        assert(Date.now() - started < 4500);
    });
});

test("mapped migration copies never return stale primary data or queue primary jobs", async () => {
    const trace = [];
    const email = { id: "copy", account_id: "mine", source: "imap_custom", provider: "graph", provider_message_id: "immutable", text_body: "stale primary" };
    const { app, env } = gateway(db({ trace, email }));
    await withFetch(async (_url, init) => Response.json(init.method === "DELETE" ? { ok: true, status: "queued", job_id: "remote-job" } : { ...email, text_body: "fresh shard" }, { status: init.method === "DELETE" ? 202 : 200 }), async () => {
        const detail = await app.request("https://gateway.invalid/api/unified/emails/copy", { headers }, env);
        assert.equal((await detail.json()).text_body, "fresh shard");
        const deleted = await app.request("https://gateway.invalid/api/unified/emails/copy", { headers, method: "DELETE" }, env);
        assert.equal(deleted.status, 202);
        assert.equal((await deleted.json()).job_id, "remote-job");
    });
    assert(!trace.some(({ sql }) => /INSERT INTO mail_mutation_jobs/.test(sql)));
});

test("empty map preserves legacy count bodies and never calls a shard", async () => {
    const { app, env } = gateway(db(), { v: 1, shards: [], accounts: {} });
    await withFetch(() => { throw Error("empty map must stay local"); }, async () => {
        const offset = await app.request("https://gateway.invalid/api/unified/emails?limit=1&offset=0&with_count=0", { headers }, env);
        assert.equal(await offset.text(), '{"results":[],"count":null}');
        const cursor = await app.request("https://gateway.invalid/api/unified/emails?limit=1&with_count=0", { headers }, env);
        assert.equal(await cursor.text(), '{"results":[],"count":null,"next_cursor":null,"has_more":false}');
        const counted = await app.request("https://gateway.invalid/api/unified/emails?limit=1&with_count=1", { headers }, env);
        assert.equal(await counted.text(), '{"results":[],"count":0,"next_cursor":null,"has_more":false}');
        const defaulted = await app.request("https://gateway.invalid/api/unified/emails?limit=1", { headers }, env);
        assert.equal(await defaulted.text(), '{"results":[],"count":null,"next_cursor":null,"has_more":false}');
        const missing = await app.request("https://gateway.invalid/api/unified/emails/missing", { headers }, env);
        assert.equal(missing.status, 404);
        assert.equal(await missing.text(), '{"error":"not found"}');
        assert.equal((await app.request("https://gateway.invalid/api/unified/emails/missing", { headers, method: "DELETE" }, env)).status, 404);
    });
});

test("bounded filters preserve SQL results and parameter order around multiple IN lists", () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
        sqlite.exec("CREATE TABLE emails(source TEXT,account_id TEXT,to_addr TEXT,alias_addr TEXT,delivered_to TEXT,recipient_addrs_json TEXT,subject TEXT,from_addr TEXT,text_body TEXT,received_at INTEGER)");
        sqlite.prepare("INSERT INTO emails VALUES (?,?,?,?,?,?,?,?,?,?)").run("imap_gmail", "mine", "me@test", null, null, null, "code", "sender", "body", 5);
        const filter = buildEmailFilters({ source: "imap_gmail,imap_qq", account_id: "mine,other", to_addr: "me@test,you@test", since: "1", until: "10", q: "code" });
        const bounded = boundedEmailFilter(filter);
        assert.equal(bounded.params.length, 14);
        assert.deepEqual(sqlite.prepare(`SELECT * FROM emails WHERE ${bounded.where}`).all(...bounded.params), sqlite.prepare(`SELECT * FROM emails WHERE ${filter.where}`).all(...filter.params));
    } finally { sqlite.close(); }
});

test("gateway and real SQLite shard isolate detail/delete/status/meta for two tenants", async () => {
    const { sqlite, database } = await import("./federation_test_harness.mjs").then(m => m.sqliteD1());
    try {
        await initializeShardSchema(database);
        sqlite.exec(`INSERT INTO emails(id,source,account_id,from_addr,to_addr,received_at,provider,provider_message_id)
            VALUES ('owned','imap_gmail','mine','sender','mine@test',1,'graph','p1'),('victim','imap_qq','other','sender','victim@test',2,'graph','p2')`);
        const { app, env } = gateway(db());
        await withFetch((url, init) => shardRoutes.fetch(new Request(url, init), { DB: database, SHARD_TOKEN: map.shards[0].token }), async () => {
            assert.equal((await app.request("https://gateway.invalid/api/unified/emails/victim", { headers }, env)).status, 403);
            assert.equal((await app.request("https://gateway.invalid/api/unified/emails/victim", { headers, method: "DELETE" }, env)).status, 403);
            assert.equal(sqlite.prepare("SELECT count(*) n FROM mail_mutation_jobs").get().n, 0);
            const owned = await app.request("https://gateway.invalid/api/unified/emails/owned", { headers, method: "DELETE" }, env);
            assert.equal(owned.status, 202);
            const { job_id } = await owned.json();
            assert.equal((await app.request(`https://gateway.invalid/api/unified/mutations/${job_id}`, { headers }, env)).status, 200);
            const meta = await (await app.request("https://gateway.invalid/api/unified/meta", { headers }, env)).json();
            assert.deepEqual(meta.accounts, ["mine"]);
            assert.deepEqual(meta.mailboxes, [
                { account_id: "mine", source: "imap_gmail", to_addr: "mine@test", count: 1, aliases: [] },
            ]);
            assert.deepEqual(meta.to_addrs, ["mine@test"]);
            const list = await (await federation.federatedListEmails(context(readonly), map, { rest: {}, limit: 10, withCount: false })).json();
            assert.deepEqual(list.results.map(row => row.id), ["owned"]);
        });
    } finally { sqlite.close(); }
});

test("large tenant scope stays below D1 binding ceiling at final list/count/verifcode boundaries", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => "a" + i);
    const registry = { ...map, accounts: Object.fromEntries(ids.map(id => [id, "s1"])) };
    const trace = [];
    const boundDb = db({ trace });
    const c = context({ ...readonly, allowed_accounts: JSON.stringify(ids) }, { trace });
    await withFetch((url, init) => shardRoutes.fetch(new Request(url, init), { DB: boundDb, SHARD_TOKEN: map.shards[0].token }), async () => {
        await federation.federatedListEmails(c, registry, { rest: {}, limit: 1, withCount: false });
        await federation.federatedCount(c, registry);
        await federation.federatedStats(c, registry);
        await federation.federatedVerifCodes(c, registry);
    });
    assert(trace.length > 0);
    assert(trace.every(({ params }) => params.length <= 100));
});
