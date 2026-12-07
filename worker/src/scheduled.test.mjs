import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
// Isolate cron orchestration: retention SQL has its own unit tests. Use actual SQLite locking.
globalThis.shardCronScans = 0;
globalThis.shardCronFailure = false;
registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/scheduled.ts")) {
        const replacements = {
            "./common": "export const cleanup=async()=>{throw new Error('legacy forbidden')}",
            "./utils": "export const getJsonSettingStrict=async()=>{if(globalThis.shardCronSettingsFailure)throw new Error('settings unavailable');return globalThis.shardCronSetting ?? null}",
            "./models": "export const CleanupSettings={}",
            "./admin_api/cleanup_api": "export const executeCustomSqlCleanup=async()=>{}",
            "./mails_api/send_mail_limit_utils": "export const reconcileSendMailLimitReservations=async()=>{throw new Error('sendbox forbidden')};export const countUnknownSendMailReservations=async()=>0",
            "./unified/retention": "export const purgeOldEmailBodies=async(_e,days)=>{globalThis.shardCronScans++;globalThis.shardCronLastPolicy=globalThis.shardCronLastPolicy||{};globalThis.shardCronLastPolicy.bodyDays=days;if(globalThis.shardCronFailure)throw new Error('retention failed');return{purged:0}};export const purgeLegacyEmailHeaders=async()=>({purged:0,limited:false});export const compressLegacyHtmlBodies=async()=>({compressed:0,limited:false});export const cleanupSpamTrashEmails=async()=>({deleted:0,limited:false});export const cleanupOldPurgedEmails=async()=>{globalThis.shardCronEmergencyCalled=true;return{deleted:0,limited:false}};export const cleanupReadEmails=async(_e,days)=>{globalThis.shardCronScans++;globalThis.shardCronLastPolicy=globalThis.shardCronLastPolicy||{};globalThis.shardCronLastPolicy.readDays=days;return{deleted:0}};export const cleanupMirroredRawMails=async()=>({deleted:0,limited:false})",
            "./unified/mirror_jobs.ts": "export const reconcileUnifiedMirrorJobs=async()=>0;export const processUnifiedMirrorJobs=async()=>({succeeded:0,retried:0,dropped:0})",
        };
        if (replacements[specifier]) return { url: `data:text/javascript,${encodeURIComponent(replacements[specifier])}`, shortCircuit: true };
    }
    if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context);
    return next(specifier, context);
} });
const { scheduled } = await import("./scheduled.ts");
const { resetD1QuotaStateForTests } = await import("./core/d1_quota.ts");
function fixture({ shardMode = true } = {}) {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("CREATE TABLE scheduled_locks(name TEXT PRIMARY KEY,owner TEXT NOT NULL,locked_until INTEGER NOT NULL)");
    const store = new Map();
    const env = {
        SHARD_MODE: "1", SHARD_ID: "shard1",
        DB: { prepare(sql) { let args = []; return { bind(...values) { args = values; return this; }, async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }; } }; } },
        KV: { get: async key => store.get(key) ?? null, put: async (key, value) => { store.set(key, value); } },
    };
    globalThis.shardCronScans = 0;
    globalThis.shardCronFailure = false;
    globalThis.shardCronSettingsFailure = false;
    globalThis.shardCronSetting = null;
    globalThis.shardCronLastPolicy = {};
    globalThis.shardCronEmergencyCalled = false;
    if (!shardMode) delete env.SHARD_MODE;
    return { sqlite, env, store, lockCount: () => sqlite.prepare("SELECT count(*) n FROM scheduled_locks").get().n };
}
test("shard cron writes suffixed markers, skips legacy tables, and respects success cooldown", async () => {
    const f = fixture();
    await scheduled({}, f.env, {});
    assert.equal(globalThis.shardCronScans, 2);
    assert.ok(f.store.has("one-mail:retention:last-success:shard1"));
    assert.ok(f.store.has("one-mail:retention:last-attempt:shard1"));
    assert.equal(f.lockCount(), 0);
    await scheduled({}, f.env, {});
    assert.equal(globalThis.shardCronScans, 2);
    assert.equal(f.lockCount(), 0);
    f.sqlite.close();
});
test("failed retention preserves attempt cooldown and releases owner lock", async () => {
    const f = fixture();
    globalThis.shardCronFailure = true;
    await scheduled({}, f.env, {});
    assert.ok(f.store.has("one-mail:retention:last-attempt:shard1"));
    assert.ok(!f.store.has("one-mail:retention:last-success:shard1"));
    assert.equal(f.lockCount(), 0);
    await scheduled({}, f.env, {});
    assert.equal(globalThis.shardCronScans, 1);
    f.sqlite.close();
});
test("scheduled settings read failure does not write a success marker", async () => {
    const f = fixture({ shardMode: false });
    globalThis.shardCronSettingsFailure = true;
    await scheduled({}, f.env, {});
    assert.ok(f.store.has("one-mail:retention:last-attempt"));
    assert.ok(!f.store.has("one-mail:retention:last-success"));
    assert.equal(globalThis.shardCronScans, 2);
    assert.equal(f.lockCount(), 0);
    f.sqlite.close();
});
test("KV marker write failure prevents scans and still releases lock", async () => {
    const f = fixture();
    f.env.KV.put = async () => { throw new Error("KV unavailable"); };
    await scheduled({}, f.env, {});
    assert.equal(globalThis.shardCronScans, 0);
    assert.equal(f.lockCount(), 0);
    f.sqlite.close();
});
test("live peer lock prevents scans and is not deleted by this cron", async () => {
    const f = fixture();
    f.sqlite.prepare("INSERT INTO scheduled_locks VALUES(?,?,?)").run("one-mail:retention:shard1", "peer", Date.now() + 60000);
    await scheduled({}, f.env, {});
    assert.equal(globalThis.shardCronScans, 0);
    assert.equal(f.sqlite.prepare("SELECT owner FROM scheduled_locks").get().owner, "peer");
    f.sqlite.close();
});
test("cooldown exit never touches scheduled_locks", async () => {
    const f = fixture();
    await f.env.KV.put("one-mail:retention:last-success:shard1", String(Date.now()));
    let dbCalls = 0;
    const origPrepare = f.env.DB.prepare;
    f.env.DB.prepare = (sql) => {
        if (/scheduled_locks/i.test(sql)) dbCalls++;
        return origPrepare(sql);
    };
    await scheduled({}, f.env, {});
    assert.equal(dbCalls, 0);
    f.sqlite.close();
});
test("retention skips writes when daily rows_written reaches budget ceiling and escalates above 425MB", async () => {
    const today = new Date().toISOString().slice(0, 10);
    resetD1QuotaStateForTests();
    const f = fixture();
    await f.env.KV.put(`one-mail:d1quota:${today}`, JSON.stringify({
        v: 1, shard_id: "shard1", utc_date: today, rows_read: 1000, rows_written: 70_000,
        flushed_at: Date.now(), flush_count: 1, db_size_bytes: 100 * 1024 * 1024,
    }));
    await scheduled({}, f.env, {});
    assert.equal(globalThis.shardCronScans, 0);
    assert.ok(!f.store.has("one-mail:retention:last-success:shard1"));

    resetD1QuotaStateForTests();
    const f2 = fixture();
    await f2.env.KV.put(`one-mail:d1quota:${today}`, JSON.stringify({
        v: 1, shard_id: "shard1", utc_date: today, rows_read: 1000, rows_written: 1_000,
        flushed_at: Date.now(), flush_count: 1, db_size_bytes: 450 * 1024 * 1024,
    }));
    await scheduled({}, f2.env, {});
    assert.deepEqual(globalThis.shardCronLastPolicy, { bodyDays: 7, readDays: 30 });
    assert.equal(globalThis.shardCronEmergencyCalled, true);
    f.sqlite.close();
    f2.sqlite.close();
});
