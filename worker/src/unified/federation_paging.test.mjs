import assert from "node:assert/strict";
import test from "node:test";
import { Buffer } from "node:buffer";
import { setImmediate } from "node:timers";
import { encodeEmailCursor } from "./cursor.ts";
import {
    context,
    db,
    federation,
    fleetMap,
    gateway,
    headers,
    initializeShardSchema,
    map,
    mutationCases,
    mutationRequest,
    shardRoutes,
    sqliteD1,
    topology,
    withFetch,
} from "./federation_test_harness.mjs";

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("main+shard SQLite topology merges lists/cursors/counts/codes and excludes primary copies", async () => {
    const t = await topology();
    try {
        await withFetch(t.fetchRemote, async () => {
            const first = await (await t.request("emails?limit=2&with_count=1")).json();
            assert.deepEqual(first.results.map(row => row.id), ["native", "migrated"]);
            assert.equal(first.count, 5);
            assert.equal(first.has_more, true);
            const uncounted = await (await t.request("emails?limit=2")).json();
            assert.equal(uncounted.count, null);
            const second = await (await t.request(`emails?limit=10&cursor=${encodeURIComponent(first.next_cursor)}`)).json();
            assert.deepEqual(second.results.map(row => row.id), ["local", "remote-older", "source-denied"]);
            assert.equal(second.count, null);
            assert.equal(second.has_more, false);
            const offset = await (await t.request("emails?limit=2&offset=1&with_count=1")).json();
            assert.deepEqual(offset.results.map(row => row.id), ["migrated", "local"]);
            assert.equal(offset.count, null);
            assert.deepEqual(await (await t.request("count")).json(), { count: 5 });
            assert.deepEqual(await (await t.request("stats")).json(), { count: 5, unread: 5 });
            const codes = await (await t.request("verifcodes?addr=mine%40test&fresh=10")).json();
            assert.deepEqual(codes.results.map(row => row.code).sort(), ["111111", "222222", "333333", "444444", "666666"]);
            assert.deepEqual(await (await t.request("verifcodes?addr=missing%40test&fresh=10")).json(), { results: [] });
            const detail = await (await t.request("emails/migrated")).json();
            assert.equal(detail.text_body, "Verification code: 222222");
            assert.equal((await t.request("emails/primary-only-copy")).status, 404);
            assert.equal((await t.request("emails/missing")).status, 404);
            const before = t.calls.length;
            assert.equal((await t.request("emails/native")).status, 200);
            assert.equal(t.calls.length, before);
            assert.equal((await t.request("verifcodes?fresh=NaN")).status, 400);
        });
    } finally { t.close(); }
});

for (const [action, method, body, operation, desired] of mutationCases) {
    test(`main+shard SQLite ${action || "delete"} locates then queues only on the owning shard`, async () => {
        const t = await topology();
        try {
            await withFetch(t.fetchRemote, async () => {
                const response = await t.request(...mutationRequest("migrated", action, method, body));
                assert.equal(response.status, 202);
                const result = await response.json();
                assert.equal(result.operation, operation);
                assert.equal(result.desired_value, desired);
                assert.equal(t.main.sqlite.prepare("SELECT count(*) n FROM mail_mutation_jobs").get().n, 0);
                const job = t.remote.sqlite.prepare("SELECT * FROM mail_mutation_jobs WHERE id=?").get(result.job_id);
                assert.equal(job.email_id, "migrated");
                assert.equal(job.account_id, "mine");
                assert.equal(job.operation, operation);
                assert.equal(job.desired_value, desired);
                if (operation === "move") {
                    assert.equal(job.target_folder, "Archive");
                    assert.equal(job.target_folder_id, "archive-id");
                }
                assert.equal(t.calls.length, 2);
                assert.equal(t.calls[0].method, "GET");
                assert.equal(t.calls[0].url.pathname, "/shard/emails/migrated");
                assert.equal(t.calls[1].method, method);
                assert.equal(t.calls[1].url.pathname, `/shard/emails/migrated${action ? "/" + action : ""}`);
                const lookups = t.main.trace.filter(({ sql }) => /FROM emails WHERE id = \?/i.test(sql));
                assert.equal(lookups.length, 1);
                assert.match(lookups[0].sql, /json_each\(\?\)/);
                assert.strictEqual(t.env.DB, t.main.database);
                const readAfterQueue = operation === "set_read" ? desired : 0;
                const starredAfterQueue = operation === "set_starred" ? desired : 0;
                for (const store of [t.main, t.remote]) {
                    const row = store.sqlite.prepare("SELECT is_read,is_starred,source_folder FROM emails WHERE id='migrated'").get();
                    const owns = store === t.remote;
                    assert.equal(row.is_read, owns ? readAfterQueue : 0);
                    assert.equal(row.is_starred, owns ? starredAfterQueue : 0);
                    assert.equal(row.source_folder, "INBOX");
                }
                assert.equal((await t.request(`mutations/${result.job_id}`)).status, 200);
            });
        } finally { t.close(); }
    });
}

test("main+shard SQLite authorization rejects tenants, sources, readonly writes, and wrong-account moves", async () => {
    const t = await topology();
    try {
        await withFetch(t.fetchRemote, async () => {
            for (const id of ["victim", "victim-local", "null-account"]) {
                assert.equal((await t.request(`emails/${id}`)).status, 403);
                for (const [action, method, body] of mutationCases) {
                    assert.equal((await t.request(...mutationRequest(id, action, method, body))).status, 403);
                }
            }
            assert.equal((await t.request(...mutationRequest("migrated", "move", "POST", { folder_id: 20 }))).status, 400);
            assert.equal((await t.request(...mutationRequest("migrated", "move", "POST", { folder_id: "bad" }))).status, 400);
            const keyRequest = (path, init = {}) => t.request(path, { ...init, headers: t.keyHeaders });
            const list = await (await keyRequest("emails?limit=10&with_count=1")).json();
            assert.deepEqual(list.results.map(row => row.id), ["migrated", "remote-older"]);
            assert.equal(list.count, 2);
            assert.equal((await keyRequest("emails/migrated")).status, 200);
            for (const id of ["source-denied", "victim", "native", "local", "null-account"]) {
                assert.equal((await keyRequest(`emails/${id}`)).status, 403);
            }
            assert.equal((await keyRequest("emails?limit=10&account_id=other")).status, 403);
            assert.equal((await keyRequest("emails?limit=10&source=imap_qq")).status, 403);
            const codes = await (await keyRequest("verifcodes?fresh=10")).json();
            assert.deepEqual(codes.results.map(row => row.code), ["222222", "333333"]);
            for (const [action, method, body] of mutationCases) {
                const [path, init] = mutationRequest("migrated", action, method, body);
                const before = t.calls.length;
                assert.equal((await keyRequest(path, init)).status, 403);
                assert.equal(t.calls.length, before);
            }
            for (const store of [t.main, t.remote]) assert.equal(store.sqlite.prepare("SELECT count(*) n FROM mail_mutation_jobs").get().n, 0);
        });
    } finally { t.close(); }
});

test("main+shard SQLite preserves pre-cutover primary queue origin and authorizes completed remote jobs", async () => {
    const t = await topology();
    try {
        const addJob = (store, id, account, source, status) => store.sqlite.prepare(`
            INSERT INTO mail_mutation_jobs(id,email_id,account_id,source,to_addr,provider,operation,
                status,attempts,next_attempt_at,created_at,updated_at)
            VALUES (?, 'deleted-message', ?, ?, 'mine@test', 'graph', 'delete', ?, 1, 0, 1, 2)
        `).run(id, account, source, status);
        addJob(t.main, "old-primary-job", "mine", "imap_gmail", "pending");
        addJob(t.main, "victim-primary-job", "other", "imap_qq", "succeeded");
        addJob(t.remote, "remote-job", "mine", "imap_gmail", "succeeded");
        addJob(t.remote, "victim-job", "other", "imap_qq", "succeeded");
        addJob(t.remote, "source-job", "mine", "imap_qq", "succeeded");
        await withFetch(t.fetchRemote, async () => {
            const before = t.calls.length;
            const primaryStatus = await t.request("mutations/old-primary-job");
            assert.equal(primaryStatus.status, 200);
            assert.equal((await primaryStatus.json()).status, "pending");
            assert.equal(t.calls.length, before);
            assert.equal((await t.request("mutations/victim-primary-job")).status, 403);
            const status = await t.request("mutations/remote-job");
            assert.equal(status.status, 200);
            assert.equal((await status.json()).status, "succeeded");
            assert.equal((await t.request("mutations/victim-job")).status, 403);
            assert.equal((await t.request("mutations/source-job", { headers: t.keyHeaders })).status, 403);
            assert.equal((await t.request("mutations/missing")).status, 404);
            const adminRequest = (path, body) => t.app.request("https://gateway.invalid/admin/unified/" + path,
                { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }, t.env);
            const claim = await adminRequest("mutations/v2/claim", { lease_token: "primary-lease", limit: 10 });
            assert.equal(claim.status, 200);
            assert.deepEqual((await claim.json()).jobs.map(job => job.id), ["old-primary-job"]);
            const completed = await adminRequest("mutations/old-primary-job/result", { lease_token: "primary-lease", status: "succeeded" });
            assert.equal(completed.status, 200);
            assert.equal((await (await t.request("mutations/old-primary-job")).json()).status, "succeeded");
            assert.equal(t.remote.sqlite.prepare("SELECT count(*) n FROM mail_mutation_jobs WHERE id='old-primary-job'").get().n, 0);
        });
        await withFetch(async () => { throw Error("offline"); }, async () => {
            assert.equal((await t.request("mutations/old-primary-job")).status, 200);
            const status = await t.request("mutations/remote-job");
            assert.equal(status.status, 503);
            assert.deepEqual((await status.json()).degraded, ["s1"]);
        });
    } finally { t.close(); }
});

test("main+shard SQLite remote failures preserve local success and expose degraded without stale fallback", async () => {
    const t = await topology();
    try {
        for (const failure of [async () => { throw Error("offline"); }, async () => Response.json({ error: "quota exhausted" }, { status: 503 })]) {
            await withFetch(failure, async () => {
                const list = await (await t.request("emails?limit=10")).json();
                assert.deepEqual(list.results.map(row => row.id), ["native", "local"]);
                assert.equal(list.count, null);
                assert.equal(list.has_more, true);
                assert.equal(list.next_cursor, null);
                assert.deepEqual(list.degraded, ["s1"]);
                const codes = await (await t.request("verifcodes?fresh=10")).json();
                assert.deepEqual(codes.results.map(row => row.code).sort(), ["111111", "444444"]);
                assert.deepEqual(codes.degraded, ["s1"]);
                for (const id of ["migrated", "primary-only-copy", "missing"]) {
                    const detail = await t.request(`emails/${id}`);
                    assert.equal(detail.status, 503);
                    assert.deepEqual((await detail.json()).degraded, ["s1"]);
                }
                for (const [action, method, body] of mutationCases) {
                    const response = await t.request(...mutationRequest("migrated", action, method, body));
                    assert.equal(response.status, 503);
                    assert.deepEqual((await response.json()).degraded, ["s1"]);
                }
                assert.equal(t.main.sqlite.prepare("SELECT count(*) n FROM mail_mutation_jobs").get().n, 0);
                const native = await t.request(...mutationRequest("native", "read", "POST"));
                assert.equal(native.status, 200);
                assert.deepEqual(await native.json(), { ok: true, status: "succeeded", operation: "set_read", desired_value: 1, is_read: 1 });
                assert.equal(t.main.sqlite.prepare("SELECT is_read FROM emails WHERE id='native'").get().is_read, 1);
                const local = await t.request(...mutationRequest("local", "star", "POST", { is_starred: 1 }));
                assert.equal(local.status, 202);
                const queued = await local.json();
                assert.equal(queued.degraded, undefined);
                assert.equal(t.main.sqlite.prepare("SELECT account_id FROM mail_mutation_jobs WHERE id=?").get(queued.job_id).account_id, "local-account");
                t.main.sqlite.exec("DELETE FROM mail_mutation_jobs");
            });
        }
        assert.equal(t.remote.sqlite.prepare("SELECT count(*) n FROM mail_mutation_jobs").get().n, 0);
    } finally { t.close(); }
});

test("no count requested means null on every page; counted requests only count the first page", async () => {
    await withFetch(async () => Response.json({ results: [], count: null }), async () => {
        for (const offset of [0, 1, undefined]) {
            const response = await federation.federatedListEmails(context(), map, { rest: {}, limit: 1, offset, withCount: false });
            assert.equal((await response.json()).count, null);
        }
        const paged = await federation.federatedListEmails(
            context(), map, { rest: {}, limit: 1, cursor: encodeEmailCursor(1, "x"), withCount: false });
        assert.equal((await paged.json()).count, null);
        for (const firstPage of [{ offset: 0 }, { offset: undefined }]) {
            const response = await federation.federatedListEmails(
                context(), map, { rest: {}, limit: 1, ...firstPage, withCount: true });
            assert.equal((await response.json()).count, 0);
        }
        for (const paged of [{ offset: 1 }, { cursor: encodeEmailCursor(1, "x") }]) {
            const response = await federation.federatedListEmails(
                context(), map, { rest: {}, limit: 1, ...paged, withCount: true });
            assert.equal((await response.json()).count, null);
        }
    });
});

test("twelve-shard list has at most four active fetches and preserves global tie order", async () => {
    const pending = [];
    let active = 0, peak = 0;
    await withFetch(async (url) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => pending.push(resolve));
        active--;
        return Response.json({ results: [{ id: new URL(url).host, received_at: 100 }], count: 1 });
    }, async () => {
        const result = federation.federatedListEmails(context(null, { owned: Object.keys(fleetMap.accounts) }), fleetMap, { rest: {}, limit: 12, withCount: true });
        await nextTurn();
        const firstWave = pending.length;
        while (pending.length) {
            pending.splice(0).forEach(resolve => resolve());
            await nextTurn();
        }
        const body = await (await result).json();
        assert.equal(firstWave, 4);
        assert.equal(peak, 4);
        assert.equal(body.count, 12);
        assert.deepEqual(body.results.map(row => row.id), fleetMap.shards.map(shard => new URL(shard.base_url).host).sort().reverse());
    });
});

test("cancelled gateway requests do not start shard reads", async () => {
    const controller = new AbortController();
    controller.abort();
    const c = context(null, { owned: Object.keys(fleetMap.accounts) });
    c.req.raw = new Request("https://gateway.invalid/emails", { signal: controller.signal });
    let calls = 0;
    await withFetch(async () => { calls++; return Response.json({ results: [], count: 0 }); }, async () => {
        const result = await (await federation.federatedListEmails(c, fleetMap, { rest: {}, limit: 10, withCount: true })).json();
        assert.equal(calls, 0);
        assert.equal(result.incomplete, true);
        assert.equal(result.next_cursor, null);
        assert.equal(result.unavailable_mailbox_ids.length, 12);
    });
});

test("after a partial page the same cursor recovers missing higher-ranked mail", async () => {
    const c = () => context(null, { owned: ["mail0", "mail1"] });
    let outage = true;
    await withFetch(async (url) => {
        if (new URL(url).host === "s1.invalid") return outage ? new Response("offline", { status: 503 }) : Response.json({ results: [{ id: "newer", received_at: 200 }], count: 1 });
        return Response.json({ results: [{ id: "older", received_at: 100 }], count: 1 });
    }, async () => {
        const input = { rest: {}, limit: 1, withCount: true };
        const partial = await (await federation.federatedListEmails(c(), fleetMap, input)).json();
        assert.equal(partial.incomplete, true);
        assert.equal(partial.next_cursor, null);
        assert.deepEqual(partial.results.map(row => row.id), ["older"]);
        outage = false;
        const recovered = await (await federation.federatedListEmails(c(), fleetMap, input)).json();
        assert.equal(recovered.incomplete, false);
        assert.deepEqual(recovered.results.map(row => row.id), ["newer"]);
        assert.equal(typeof recovered.next_cursor, "string");
        assert.equal(recovered.count, 2);
    });
});

test("legacy deep offsets use bounded remote pages without skipping the dominant shard", async () => {
    const rows = Array.from({ length: 700 }, (_, index) => ({ id: `id${String(index).padStart(4, "0")}`, received_at: 1000 - index }));
    const requests = [];
    await withFetch(async (_url, init) => {
        const query = JSON.parse(init.body);
        requests.push(query);
        const cursor = query.cursor ? JSON.parse(Buffer.from(query.cursor, "base64url").toString()) : null;
        const after = cursor ? rows.filter(row => row.received_at < cursor.sortKey) : rows;
        const page = after.slice(0, query.limit);
        const last = page.at(-1);
        return Response.json({ results: page, count: query.with_count ? rows.length : 0, has_more: after.length > page.length,
            next_cursor: after.length > page.length ? Buffer.from(JSON.stringify({ v: 1, sortKey: last.received_at, id: last.id })).toString("base64url") : null });
    }, async () => {
        const result = await (await federation.federatedListEmails(context(), map, { rest: {}, offset: 500, limit: 100, withCount: false })).json();
        assert.deepEqual(result.results, rows.slice(500, 600));
        assert.ok(requests.every(query => query.limit <= 100));
        assert.equal(requests.length, 6);
        assert.ok(requests.every(query => query.offset === undefined));
    });
});

test("oversized list and malformed order cannot advance the pagination boundary", async () => {
    const responses = [
        { results: [{ id: "large", received_at: 1, subject: "x".repeat(512 * 1024) }], count: 1 },
        { results: [{ id: "older", received_at: 1 }, { id: "newer", received_at: 2 }], count: 2 },
        { results: [{ id: "same", received_at: 1 }, { id: "same", received_at: 1 }], count: 2 },
    ];
    for (const response of responses) await withFetch(async () => Response.json(response), async () => {
        const body = await (await federation.federatedListEmails(context(), map, { rest: {}, limit: 10, withCount: true })).json();
        assert.equal(body.incomplete, true);
        assert.equal(body.count, null);
        assert.equal(body.next_cursor, null);
        assert.deepEqual(body.unavailable_mailbox_ids, ["mine"]);
        assert.deepEqual(body.results, []);
    });
});

test("all lookup and extra endpoint fanouts respect four active shards", async () => {
    for (const endpoint of [
        (c, registry) => federation.fanOutGet(c, registry, "/shard/emails/missing"),
        federation.federatedStats, federation.federatedCount, federation.federatedMeta,
    ]) {
        const pending = [];
        let active = 0, peak = 0;
        await withFetch(async (url) => {
            active++; peak = Math.max(peak, active);
            await new Promise(resolve => pending.push(resolve)); active--;
            return new URL(url).pathname.includes("emails")
                ? Response.json({ error: "not found" }, { status: 404 })
                : Response.json({ count: 1, unread: 0, sources: [], accounts: [], to_addrs: [] });
        }, async () => {
            const task = endpoint(context(null, { owned: Object.keys(fleetMap.accounts) }), fleetMap);
            await nextTurn();
            while (pending.length) { pending.splice(0).forEach(resolve => resolve()); await nextTurn(); }
            await task;
            assert.equal(peak, 4);
        });
    }
});

for (const [orphanAccount, expectedStatus] of [["mine", 202], ["spare", 409]]) test(
    `duplicate id with account ${orphanAccount} returns ${expectedStatus} and never writes two owners`, async () => {
    const t = await topology();
    const orphan = sqliteD1();
    try {
        await initializeShardSchema(orphan.database);
        orphan.sqlite.prepare(`INSERT INTO emails(id,source,account_id,from_addr,to_addr,received_at,provider,provider_message_id)
            VALUES ('migrated','imap_gmail',?,'sender','mine@test',1,'graph','old-provider-copy')`).run(orphanAccount);
        t.main.sqlite.exec("INSERT INTO user_mail_accounts VALUES ('spare',1)");
        const registry = { ...map, shards: [...map.shards, { ...map.shards[0], id: "s2", base_url: "https://orphan.invalid" }],
            accounts: { ...map.accounts, spare: "s2" } };
        const { app, env } = gateway(t.main.database, registry);
        const writes = [];
        await withFetch((url, init) => {
            if (init.method !== "GET") writes.push(new URL(url).host);
            const DB = new URL(url).host === "orphan.invalid" ? orphan.database : t.remote.database;
            return shardRoutes.fetch(new Request(url, init), { DB, SHARD_TOKEN: map.shards[0].token });
        }, async () => {
            const response = await app.request("https://gateway.invalid/api/unified/emails/migrated/read", { headers, method: "POST" }, env);
            assert.equal(response.status, expectedStatus);
            assert.deepEqual(writes, expectedStatus === 202 ? ["shard.invalid"] : []);
            assert.equal(orphan.sqlite.prepare("SELECT count(*) n FROM mail_mutation_jobs").get().n, 0);
            assert.equal(t.remote.sqlite.prepare("SELECT count(*) n FROM mail_mutation_jobs").get().n, expectedStatus === 202 ? 1 : 0);
        });
    } finally { orphan.sqlite.close(); t.close(); }
});

test("locator rejects a successful response for another email id before any mutation", async () => {
    const { app, env } = gateway(db());
    let writes = 0;
    await withFetch(async (_url, init) => {
        if (init.method === "GET") return Response.json({ id: "other-id", account_id: "mine", source: "imap_gmail" });
        writes++;
        return Response.json({ ok: true, status: "queued" }, { status: 202 });
    }, async () => {
        const response = await app.request("https://gateway.invalid/api/unified/emails/expected-id/read", { headers, method: "POST" }, env);
        assert.equal(response.status, 503);
        assert.equal(writes, 0);
    });
});

test("locator and mutation share one deadline including time between both phases", async (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const c = context();
    c.req.param = () => "expected-id";
    let writes = 0;
    await withFetch(async (_url, init) => {
        if (init.method === "GET") return Response.json({ id: "expected-id", account_id: "mine", source: "imap_gmail" });
        writes++;
        return Response.json({ ok: true }, { status: 202 });
    }, async () => {
        const owner = await federation.locateRemoteEmailOwner(c, map, "/shard/emails/expected-id");
        assert.equal(owner.shard.id, "s1");
        now = 3001;
        const response = await federation.applyToShard(c, map, owner.shard, "/shard/emails/expected-id/read", { method: "POST" }, owner);
        assert.equal(response.status, 503);
        assert.equal(writes, 0);
    });
});

test("locator and mutation share the retained response budget", async () => {
    const c = context();
    c.req.param = () => "expected-id";
    await withFetch(async (_url, init) => init.method === "GET"
        ? Response.json({ id: "expected-id", account_id: "mine", source: "imap_gmail", text_body: "x".repeat(4 * 1024 * 1024) })
        : Response.json({ ok: true, provider_diagnostic: "x".repeat(5 * 1024 * 1024) }, { status: 202 }), async () => {
        const owner = await federation.locateRemoteEmailOwner(c, map, "/shard/emails/expected-id");
        const response = await federation.applyToShard(c, map, owner.shard, "/shard/emails/expected-id/read", { method: "POST" }, owner);
        assert.equal(response.status, 503);
    });
});

test("single owner mutation rechecks permissions and narrows its scope to the located mailbox", async () => {
    const owned = ["mine", "other"];
    const c = context(null, { owned });
    c.req.param = () => "id";
    const writeScopes = [];
    await withFetch(async (_url, init) => {
        if (init.method === "GET") return Response.json({ id: "id", account_id: "mine", source: "imap_gmail" });
        writeScopes.push(JSON.parse(decodeURIComponent(init.headers["x-one-mail-shard-scope"])));
        return Response.json({ ok: true }, { status: 202 });
    }, async () => {
        const owner = await federation.locateRemoteEmailOwner(c, map, "/shard/emails/id");
        const result = await federation.applyToShard(c, map, owner.shard, "/shard/emails/id/read", { method: "POST" }, owner);
        assert.equal(result.status, 202);
        assert.deepEqual(writeScopes, [{ account_ids: ["mine"], sources: null }]);
        owned.splice(0, 1);
        const denied = await federation.applyToShard(c, map, owner.shard, "/shard/emails/id/read", { method: "POST" }, owner);
        assert.equal(denied.status, 403);
        assert.equal(writeScopes.length, 1);
        const movedMap = { ...map, accounts: { ...map.accounts, mine: "s2" } };
        assert.equal((await federation.applyToShard(c, movedMap, owner.shard, "/shard/emails/id/read", { method: "POST" }, owner)).status, 409);
        assert.equal(writeScopes.length, 1);
    });
});
