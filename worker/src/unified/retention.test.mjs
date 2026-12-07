import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanupMirroredRawMails,
  cleanupOldPurgedEmails,
  cleanupReadEmails,
  cleanupSpamTrashEmails,
  compressLegacyHtmlBodies,
  cutoffMs,
  purgeLegacyEmailHeaders,
  purgeOldEmailBodies,
} from "./retention.ts";

const storageConfig = { ATTACHMENT_STORAGE_URL: "https://storage.example", ATTACHMENT_STORAGE_TOKEN: "t".repeat(32) };
let deleteSink = null;
let deleteError = null;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  if (init.method === "DELETE") {
    if (deleteError) throw deleteError;
    deleteSink?.push(String(url).split("/").pop());
  }
  return new Response(null, { status: 204 });
};
test.afterEach(() => { deleteSink = null; deleteError = null; });
test.after(() => { globalThis.fetch = originalFetch; });
const storageEnv = DB => ({ DB, ...storageConfig });
const key = suffix => `unified/${String(suffix).padEnd(43, "a").slice(0, 43)}`;

test("cutoffMs subtracts N days in ms", () => {
  const now = 1700000000000;
  assert.equal(cutoffMs(90, now), now - 90 * 24 * 60 * 60 * 1000);
  assert.equal(cutoffMs(30, now), now - 30 * 24 * 60 * 60 * 1000);
  assert.equal(cutoffMs(0, now), now);
});

function fakeDb({ rows = [], changes = 0 } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            all: async () => ({ results: rows }),
            first: async () => null,
            run: async () => ({ meta: { changes } }),
          };
        },
      };
    },
    batch: async statements => statements.map(statement => ({ meta: { changes } })),
  };
}

test("retention cleanup is bounded and preserves starred rows", async () => {
  const db = fakeDb({
    rows: [{ id: "mail-1", attachments_json: "[]" }],
    changes: 1,
  });
  const result = await cleanupReadEmails({ DB: db }, 90, 1, 1);
  assert.deepEqual(result, { deleted: 1, limited: true });
  assert.equal(db.calls.length, 2);
  assert.match(db.calls[0].sql, /is_starred\s+IS NULL OR is_starred = 0/);
  assert.match(db.calls[1].sql, /is_starred\s+IS NULL OR is_starred = 0/);
});

test("body purge stops after the configured batch budget", async () => {
  const db = fakeDb({ changes: 1 });
  const result = await purgeOldEmailBodies({ DB: db }, 30, 1, 2);
  assert.deepEqual(result, { purged: 2, limited: true });
  assert.equal(db.calls.length, 2);
});

test("retention commits DB deletion before storage cleanup and keeps failed GC rows", async () => {
  const db = fakeDb({
    rows: [{ id: "mail-1", attachments_json: JSON.stringify([{ storage_key: key("1") }]) }],
    changes: 1,
  });
  deleteError = new Error("temporary storage outage");
  const result = await cleanupReadEmails(storageEnv(db), 90, 1, 1);
  assert.deepEqual(result, { deleted: 1, limited: true });
  assert.ok(db.calls.some(call => /json_each/.test(call.sql)));
  assert.ok(db.calls.some(call => /attachment_gc/.test(call.sql)));
  assert.equal(db.calls.filter(call => /DELETE FROM emails/.test(call.sql)).length, 1);
});

test("retention binds email IDs as one JSON value instead of one parameter per ID", async () => {
  const db = fakeDb({
    rows: Array.from({ length: 101 }, (_, i) => ({ id: `mail-${i}`, attachments_json: "[]" })),
    changes: 101,
  });
  await cleanupReadEmails({ DB: db }, 90, 101, 1);
  const deletion = db.calls.find(call => /DELETE FROM emails/.test(call.sql));
  assert.ok(deletion);
  assert.match(deletion.sql, /json_each\(\?\)/);
  assert.equal(deletion.params.length, 2);
  assert.equal(JSON.parse(deletion.params[1]).length, 101);
});

test("retention drains a durable GC row even when no email is newly eligible", async () => {
  const calls = [];
  let deletedGc = false;
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            all: async () => /SELECT storage_key, updated_at FROM attachment_gc/.test(sql)
              ? { results: deletedGc ? [] : [{ storage_key: key("retry"), updated_at: Date.now() - 2 * 60 * 60 * 1000 }] }
              : { results: [] },
            first: async () => null,
            run: async () => {
              if (/DELETE FROM attachment_gc/.test(sql)) deletedGc = true;
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
    batch: async () => [],
  };
  const deleted = [];
  deleteSink = deleted;
  await cleanupReadEmails(storageEnv(db), 90, 1, 1);
  assert.deepEqual(deleted, [key("retry").slice(8)]);
  assert.ok(calls.some(call => /SELECT storage_key, updated_at FROM attachment_gc/.test(call.sql)));
  assert.equal(calls.find(call => /SELECT storage_key, updated_at FROM attachment_gc/.test(call.sql)).params[0] < Date.now(), true);
  assert.match(calls.find(call => /SELECT storage_key, updated_at FROM attachment_gc/.test(call.sql)).sql, /updated_at <= \?/);
});

/**
 * The attachment reference check is one full `emails` scan per invocation, so it
 * must be issued once per drain batch rather than once per GC row — otherwise a
 * full GC batch alone burns 100 table scans of rows_read.
 */
function gcDb({ gcKeys, referencedKeys }) {
  const calls = [];
  const deletedGc = [];
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            all: async () => {
              if (/FROM attachment_gc/.test(sql)) {
                return { results: gcKeys.map(storage_key => ({ storage_key, updated_at: Date.now() - 2 * 60 * 60 * 1000 })) };
              }
              if (/json_each/.test(sql)) {
                return { results: referencedKeys.map(storage_key => ({ storage_key })) };
              }
              return { results: [] };
            },
            first: async () => null,
            run: async () => {
              if (/DELETE FROM attachment_gc/.test(sql)) deletedGc.push(params[0]);
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
    batch: async () => [],
  };
  return { db, calls, deletedGc };
}

test("attachment GC checks email references once per batch, not once per row", async () => {
  const gcKeys = Array.from({ length: 120 }, (_, i) => key(String(i)));
  const { db, calls } = gcDb({ gcKeys, referencedKeys: [] });
  const deleted = [];
  deleteSink = deleted;
  await cleanupReadEmails(
    storageEnv(db),
    90, 1, 1,
  );
  const referenceScans = calls.filter(call => /json_each/.test(call.sql));
  assert.equal(referenceScans.length, 3, "120 keys should chunk into 50 + 50 + 20");
  // Every reference scan carries a whole chunk of keys, never a single key.
  assert.ok(referenceScans.every(call => call.params.length > 1));
  assert.equal(deleted.length, gcKeys.length);
});

test("attachment GC keeps referenced storage objects", async () => {
  const { db, deletedGc } = gcDb({
    gcKeys: [key("1"), key("2"), key("3")],
    referencedKeys: [key("2")],
  });
  const deleted = [];
  deleteSink = deleted;
  await cleanupReadEmails(
    storageEnv(db),
    90, 1, 1,
  );
  assert.deepEqual(deleted, [key("1").slice(8), key("3").slice(8)]);
  // Every GC row is retired either way: a live object makes the request stale,
  // a deleted object has nothing left to clean up.
  assert.deepEqual(deletedGc, [key("1"), key("2"), key("3")]);
});

function outboundDb({ gcRows = [], pendingKeys = [], orphanRows = [] } = {}) {
  const calls = [];
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            all: async () => {
              if (/FROM attachment_gc/.test(sql)) return { results: gcRows };
              if (/created_at < \?/.test(sql)) return { results: orphanRows };
              if (/consumed_at IS NULL/.test(sql)) {
                return { results: pendingKeys.map(storage_key => ({ storage_key })) };
              }
              if (/json_each/.test(sql)) return { results: [] };
              return { results: [] };
            },
            first: async () => null,
            run: async () => ({ meta: { changes: 1 } }),
          };
        },
      };
    },
    batch: async () => [],
  };
  return { db, calls };
}

test("pending outbound attachments are referenced and survive the GC grace window", async () => {
  const liveKey = key("pending");
  const { db, calls } = outboundDb({
    gcRows: [{ storage_key: liveKey, updated_at: Date.now() - 2 * 60 * 60 * 1000 }],
    pendingKeys: [liveKey],
  });
  const deleted = [];
  deleteSink = deleted;
  await cleanupReadEmails(storageEnv(db), 90, 1, 1);
  assert.deepEqual(deleted, []);
  const referenceScan = calls.find(call => /FROM outbound_attachments\s/.test(call.sql) && /consumed_at IS NULL/.test(call.sql));
  assert.ok(referenceScan, "the reference scan must exclude consumed rows");
  assert.deepEqual(referenceScan.params, [liveKey]);
});

test("unbound outbound attachments older than 48h are removed with their objects", async () => {
  const oldKey = key("orphan");
  const orphan = { id: "att-orphan", storage_key: oldKey };
  const { db, calls } = outboundDb({ orphanRows: [orphan] });
  const deleted = [];
  deleteSink = deleted;
  await cleanupReadEmails(storageEnv(db), 90, 1, 1);
  assert.deepEqual(deleted, [oldKey.slice(8)]);
  const scan = calls.find(call => /FROM outbound_attachments/.test(call.sql)
    && /created_at < \?/.test(call.sql));
  assert.ok(scan);
  // Rows bound to a missing job (legacy pre-atomic states) are as abandoned as
  // unbound uploads; terminal-job rows whose inline cleanup failed are swept too.
  assert.match(scan.sql, /NOT EXISTS \(SELECT 1 FROM outbound_mail_jobs/);
  assert.match(scan.sql, /j\.status IN \('succeeded', 'failed', 'unsupported'\)/);
  assert.ok(scan.params[0] <= Date.now() - 48 * 60 * 60 * 1000);
  assert.ok(calls.some(call => /DELETE FROM outbound_attachments/.test(call.sql) && call.params[0] === orphan.id));
});

function referenceScanDb({ referenceError, gcRows }) {
  const calls = [];
  const gcDeleted = [];
  const objectDeletes = [];
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            all: async () => {
              if (/FROM attachment_gc/.test(sql)) return { results: gcRows };
              // The outbound reference scan binds keys with `storage_key IN (...)`.
              if (/storage_key IN \(/.test(sql)) throw referenceError;
              return { results: [] };
            },
            first: async () => null,
            run: async () => {
              if (/DELETE FROM attachment_gc/.test(sql)) gcDeleted.push(params[0]);
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
    batch: async () => [],
  };
  return { db, calls, gcDeleted, objectDeletes };
}

test("a failing outbound reference scan skips the GC round and deletes nothing", async () => {
  const liveKey = key("live");
  const { db, gcDeleted } = referenceScanDb({
    referenceError: new Error("D1 read unavailable"),
    gcRows: [{ storage_key: liveKey, updated_at: Date.now() - 2 * 60 * 60 * 1000 }],
  });
  const deleted = [];
  deleteSink = deleted;
  await cleanupReadEmails(storageEnv(db), 90, 1, 1);
  // Fail closed: the reference set is unknown, so neither the object nor the
  // GC row that owns its cleanup may be removed.
  assert.deepEqual(deleted, []);
  assert.deepEqual(gcDeleted, []);
});

test("a shard without the outbound table keeps draining the primary GC set", async () => {
  const gcKey = key("shard");
  const { db, gcDeleted } = referenceScanDb({
    referenceError: new Error("D1_ERROR: no such table: outbound_attachments: SQLITE_ERROR"),
    gcRows: [{ storage_key: gcKey, updated_at: Date.now() - 2 * 60 * 60 * 1000 }],
  });
  const deleted = [];
  deleteSink = deleted;
  await cleanupReadEmails(storageEnv(db), 90, 1, 1);
  assert.deepEqual(deleted, [gcKey.slice(8)]);
  assert.deepEqual(gcDeleted, [gcKey]);
});

test("purgeOldEmailBodies handles NULL text_body and purgeLegacyEmailHeaders uses rowid cursor", async () => {
  const calls = [];
  const kvStore = new Map();
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            all: async () => ({ results: sql.includes("needs_clear") ? [{ rowid: 7, needs_clear: 1 }] : [] }),
            run: async () => ({ meta: { changes: 1 } }),
          };
        },
      };
    },
  };
  const kv = {
    get: async (k) => kvStore.get(k) ?? null,
    put: async (k, v) => { kvStore.set(k, v); },
  };
  const bodyRes = await purgeOldEmailBodies({ DB: db, KV: kv }, 30, 10, 2);
  assert.equal(bodyRes.purged, 1);
  assert.match(calls[0].sql, /headers_json = NULL/);
  assert.match(calls[0].sql, /COALESCE\(text_body, ''\) != '\[Body purged for retention\]'/);

  const first = await purgeLegacyEmailHeaders({ DB: db, KV: kv }, 10, 2);
  assert.deepEqual(first, { purged: 1, limited: false });
  assert.equal(kvStore.get("one-mail:retention:headers-cursor-rowid"), "7");
  assert.equal(kvStore.get("one-mail:retention:headers-backfill-done"), "1");

  const callsBeforeSecond = calls.length;
  const second = await purgeLegacyEmailHeaders({ DB: db, KV: kv }, 10, 2);
  assert.deepEqual(second, { purged: 0, limited: false, skipped: true });
  assert.equal(calls.length, callsBeforeSecond);
});

test("compressLegacyHtmlBodies gzips large HTML rows via batch and backfills empty text_body", async () => {
  const kvStore = new Map();
  const batchCalls = [];
  const longHtml = `<html><body><p>${"Newsletter block content ".repeat(120)}</p></body></html>`;
  const rowsByCursor = new Map([
    [0, [
      { rowid: 1, text_body: "", html_body: longHtml },
      { rowid: 2, text_body: "short", html_body: "<p>small</p>" },
    ]],
  ]);
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          return {
            sql,
            params,
            all: async () => ({ results: rowsByCursor.get(params[0]) ?? [] }),
          };
        },
      };
    },
    async batch(stmts) {
      batchCalls.push(stmts.map((s) => ({ sql: s.sql, params: s.params })));
      return stmts.map(() => ({ meta: { changes: 1 } }));
    },
  };
  const kv = {
    get: async (k) => kvStore.get(k) ?? null,
    put: async (k, v) => { kvStore.set(k, v); },
  };
  const res = await compressLegacyHtmlBodies({ DB: db, KV: kv }, 10, 2);
  assert.deepEqual(res, { compressed: 1, limited: false });
  assert.equal(batchCalls.length, 1);
  assert.equal(batchCalls[0].length, 1);
  const [compressedHtml, fallbackText, rowid] = batchCalls[0][0].params;
  assert.ok(compressedHtml.startsWith("gz1:"));
  assert.ok(compressedHtml.length < longHtml.length);
  assert.ok(fallbackText.includes("Newsletter block content"));
  assert.equal(rowid, 1);
  assert.equal(kvStore.get("one-mail:retention:html-gz-cursor-rowid"), "2");
  assert.equal(kvStore.get("one-mail:retention:html-gz-backfill-done"), "1");
});

test("cleanupSpamTrashEmails falls back cleanly on shard without mail_account_folders and cleanupOldPurgedEmails deletes purged rows", async () => {
  const calls = [];
  let failFolders = true;
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            run: async () => {
              if (failFolders && sql.includes("mail_account_folders")) {
                failFolders = false;
                throw new Error("no such table: mail_account_folders");
              }
              return { meta: { changes: 2 } };
            },
          };
        },
      };
    },
  };
  const stRes = await cleanupSpamTrashEmails({ DB: db }, 30, 500, 1);
  assert.deepEqual(stRes, { deleted: 2, limited: false });
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1].sql, /mail_account_folders/);

  const epRes = await cleanupOldPurgedEmails({ DB: db }, 180, 500, 1);
  assert.deepEqual(epRes, { deleted: 2, limited: false });
  assert.match(calls[2].sql, /html_body IS NULL/);
  assert.match(calls[2].sql, /\[Body purged for retention\]/);
});

test("cleanupMirroredRawMails only deletes mirrored rows before cutoff", async () => {
  const calls = [];
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            run: async () => ({ meta: { changes: 3 } }),
          };
        },
      };
    },
  };
  const res = await cleanupMirroredRawMails({ DB: db }, 60, 500, 4);
  assert.deepEqual(res, { deleted: 3, limited: false });
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /unified_id IS NOT NULL/);
  assert.match(calls[0].sql, /mirror_pending IS NULL OR mirror_pending = 0/);
  assert.match(calls[0].params[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});
