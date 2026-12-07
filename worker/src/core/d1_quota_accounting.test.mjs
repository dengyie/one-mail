import assert from "node:assert/strict";
import test from "node:test";
import {
    addQuotaDelta,
    attachD1Quota,
    d1QuotaKvKey,
    isShardMode,
    metaDelta,
    peekD1QuotaPendingForTests,
    percentOf,
    recordD1Quota,
    resetD1QuotaStateForTests,
    resolveShardId,
    utcDateOf,
    viewD1Quota,
    wrapD1,
} from "./d1_quota.ts";
import { makeClock, makeKv, makeStmt } from "./d1_quota_test_helpers.mjs";

test("utcDateOf is always the UTC calendar day", () => {
    assert.equal(utcDateOf(Date.UTC(2026, 9, 4, 23, 30, 0)), "2026-10-04");
    assert.equal(utcDateOf(Date.UTC(2026, 9, 5, 0, 0, 0)), "2026-10-05");
    assert.equal(d1QuotaKvKey("2026-10-04"), "one-mail:d1quota:2026-10-04");
});

test("metaDelta keeps numeric shape while invalid meta is excluded and flagged", () => {
    assert.deepEqual(metaDelta(undefined), { rows_read: 0, rows_written: 0 });
    assert.deepEqual(metaDelta({ rows_read: 12.9, rows_written: -3 }), { rows_read: 0, rows_written: 0 });
});

test("percentOf clamps to 0..100 at one decimal", () => {
    assert.equal(percentOf(0, 5_000_000), 0);
    assert.equal(percentOf(2_500_000, 5_000_000), 50);
    assert.equal(percentOf(9_000_000, 5_000_000), 100);
    assert.equal(percentOf(1, 0), 0);
});

test("isShardMode accepts 1/true and resolveShardId defaults to primary", () => {
    assert.equal(isShardMode({ SHARD_MODE: "1" }), true);
    assert.equal(isShardMode({ SHARD_MODE: "true" }), true);
    assert.equal(isShardMode({ SHARD_MODE: true }), true);
    assert.equal(isShardMode({}), false);
    assert.equal(resolveShardId({}), "primary");
    assert.equal(resolveShardId({ SHARD_ID: " shard1 " }), "shard1");
});

test("wrapD1 records all()/run()/first() via all() so COUNT paths keep meta", async () => {
    resetD1QuotaStateForTests();
    const innerStmt = makeStmt({
        rows: [{ count: 7, id: "a" }],
        meta: { rows_read: 91, rows_written: 0 },
    });
    innerStmt.run = async () => ({ success: true, meta: { rows_read: 91, rows_written: 1 } });
    const db = wrapD1({
        prepare() { return innerStmt; },
        async batch() { return []; },
        async exec() { return { count: 0, duration: 0 }; },
        async dump() { return new ArrayBuffer(0); },
    });

    const count = await db.prepare("SELECT count(*) as count FROM emails").first("count");
    assert.equal(count, 7);
    assert.deepEqual(peekD1QuotaPendingForTests(), { rows_read: 91, rows_written: 0 });

    await db.prepare("SELECT 1").all();
    await db.prepare("UPDATE emails SET is_read = 1").run();
    assert.equal(peekD1QuotaPendingForTests().rows_read, 91 + 91 + 91);
    assert.equal(peekD1QuotaPendingForTests().rows_written, 1);
});

test("wrapD1 batch unwraps statements and sums each result meta", async () => {
    resetD1QuotaStateForTests();
    const innerA = makeStmt({ meta: { rows_read: 2, rows_written: 1 } });
    const innerB = makeStmt({ meta: { rows_read: 3, rows_written: 4 } });
    const originals = [innerA, innerB];
    let received = null;
    const db = wrapD1({
        prepare() { return originals.shift(); },
        async batch(statements) {
            received = statements;
            return [
                { success: true, meta: { rows_read: 2, rows_written: 1 } },
                { success: true, meta: { rows_read: 3, rows_written: 4 } },
            ];
        },
        async exec() { return { count: 0, duration: 0 }; },
        async dump() { return new ArrayBuffer(0); },
    });
    const a = db.prepare("A").bind(1);
    const b = db.prepare("B").bind(2);
    await db.batch([a, b]);
    assert.equal(received[0], innerA);
    assert.equal(received[1], innerB);
    assert.deepEqual(peekD1QuotaPendingForTests(), { rows_read: 5, rows_written: 5 });
});

test("attachD1Quota leaves env unchanged when DB is missing", () => {
    const env = { KV: makeKv() };
    assert.equal(attachD1Quota(env), env);
});

test("addQuotaDelta mutates the target in place", () => {
    const target = { rows_read: 1, rows_written: 2 };
    addQuotaDelta(target, { rows_read: 3, rows_written: 4 });
    assert.deepEqual(target, { rows_read: 4, rows_written: 6 });
});

test("first preserves null, falsy values, rows, and D1 missing-column errors without extra queries", async () => {
    resetD1QuotaStateForTests();
    const rows = [{ nullable: null, zero: 0, empty: "", bool: false }];
    const stmt = makeStmt({ rows });
    let queries = 0;
    const all = stmt.all;
    stmt.all = function () { queries++; return all.call(this); };
    stmt.first = () => assert.fail("native first must not run a second query");
    const wrapped = wrapD1({ prepare: () => stmt }).prepare("SELECT ...").bind(1);
    assert.equal(await wrapped.first(), rows[0]);
    for (const col of Object.keys(rows[0])) assert.equal(await wrapped.first(col), rows[0][col]);
    for (const col of ["missing", "", null]) {
        await assert.rejects(wrapped.first(col), (error) => {
            assert.equal(error.message, `D1_COLUMN_NOTFOUND: Column not found (${col})`);
            assert.equal(error.cause.message, "Column not found");
            return true;
        });
    }
    assert.equal(queries, 8);
    assert.deepEqual(peekD1QuotaPendingForTests(), { rows_read: 32, rows_written: 8 });
    rows.length = 0;
    assert.equal(await wrapped.first("missing"), null);
    assert.equal(queries, 9);
});

test("all/run bind their target even when detached and forward arguments", async () => {
    resetD1QuotaStateForTests();
    const stmt = makeStmt();
    stmt.all = async function (...args) {
        assert.equal(this, stmt);
        assert.deepEqual(args, ["all arg"]);
        return { meta: { rows_read: 3 }, results: [] };
    };
    stmt.run = async function (...args) {
        assert.equal(this, stmt);
        assert.deepEqual(args, ["run arg"]);
        return { meta: { rows_written: 2 } };
    };
    const wrapped = wrapD1({ prepare: () => stmt }).prepare("SQL");
    const { all, run } = wrapped;
    await all("all arg");
    await run("run arg");
    assert.deepEqual(peekD1QuotaPendingForTests(), { rows_read: 3, rows_written: 2 });
});

test("D1 query errors propagate unchanged and are not counted as successful queries", async () => {
    resetD1QuotaStateForTests();
    const cause = new Error("D1 unavailable");
    const stmt = makeStmt();
    stmt.all = stmt.run = async () => { throw cause; };
    const db = wrapD1({ prepare: () => stmt, batch: async () => { throw cause; } });
    const wrapped = db.prepare("SQL");
    for (const op of [() => wrapped.first(), () => wrapped.all(), () => wrapped.run(), () => db.batch([wrapped])]) {
        await assert.rejects(op(), (error) => error === cause);
    }
    assert.deepEqual(peekD1QuotaPendingForTests(), { rows_read: 0, rows_written: 0 });
});

test("unknown and malformed D1 meta remain visible as incomplete accounting", async () => {
    resetD1QuotaStateForTests(makeClock(Date.UTC(2026, 9, 4, 12)));
    const db = wrapD1({ prepare: () => makeStmt({ meta: { rows_read: Number.MAX_SAFE_INTEGER + 1, rows_written: -1 } }) });
    await db.prepare("SQL").run();
    const view = await viewD1Quota({ KV: makeKv() });
    assert.equal(view.confidence, "partial");
    assert.ok(view.accounting_issues.includes("INVALID_META"));
    assert.deepEqual(view.pending_unflushed, { rows_read: 0, rows_written: 0 });
});

test("counter addition refuses overflow without partially changing either field", () => {
    const target = { rows_read: 1, rows_written: Number.MAX_SAFE_INTEGER };
    assert.throws(() => addQuotaDelta(target, { rows_read: 1, rows_written: 1 }), RangeError);
    assert.deepEqual(target, { rows_read: 1, rows_written: Number.MAX_SAFE_INTEGER });
});

test("missing KV snapshot is distinguishable from observed zero", async () => {
    resetD1QuotaStateForTests(makeClock(Date.UTC(2026, 9, 4, 12)));
    const view = await viewD1Quota({ KV: makeKv() });
    assert.equal(view.confidence, "partial");
    assert.ok(view.accounting_issues.includes("MISSING_SNAPSHOT"));
});

test("viewD1Quota reports best-effort KV aggregation explicitly", async () => {
    const t0 = Date.UTC(2026, 9, 4, 8, 0, 0);
    resetD1QuotaStateForTests(makeClock(t0));
    const kv = makeKv();
    await kv.put(d1QuotaKvKey("2026-10-04"), JSON.stringify({
        v: 1,
        shard_id: "primary",
        utc_date: "2026-10-04",
        rows_read: 1_000,
        rows_written: 10,
        flushed_at: t0,
        flush_count: 2,
    }));
    recordD1Quota({ rows_read: 20, rows_written: 1 });
    const view = await viewD1Quota({ KV: kv });
    assert.equal(view.rows_read, 1_020);
    assert.equal(view.rows_written, 11);
    assert.equal(view.pending_unflushed.rows_read, 20);
    assert.equal(view.utc_date, "2026-10-04");
    assert.equal(view.rows_read_limit, 5_000_000);
    assert.equal(view.aggregation_mode, "best_effort_kv");
});

test("wrapD1 tracks meta.size_after into viewD1Quota and persisted KV snapshots", async () => {
    const t0 = Date.UTC(2026, 9, 4, 9, 0, 0);
    resetD1QuotaStateForTests(makeClock(t0));
    const kv = makeKv();
    const { wrapD1, flushD1Quota } = await import("./d1_quota.ts");
    const db = wrapD1({
        prepare() {
            return {
                bind() { return this; },
                async all() {
                    return { results: [{ cnt: 1 }], meta: { rows_read: 5, rows_written: 0, size_after: 157_286_400 } };
                },
            };
        },
        async batch() { return []; },
    }, { KV: kv });
    await db.prepare("SELECT 1").first("cnt");
    const immediate = await viewD1Quota({ KV: kv });
    assert.equal(immediate.db_size_bytes, 157_286_400);
    assert.equal(immediate.db_size_limit, 524_288_000);
    assert.equal(immediate.db_size_pct, 30);
    await flushD1Quota({ KV: kv });
    resetD1QuotaStateForTests(makeClock(t0 + 60_000));
    const reloaded = await viewD1Quota({ KV: kv });
    assert.equal(reloaded.db_size_bytes, 157_286_400);
});
