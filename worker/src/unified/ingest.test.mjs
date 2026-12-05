import assert from "node:assert/strict";
import test from "node:test";
import { toEmailInsertParams } from "./ingest.ts";

test("toEmailInsertParams fills defaults and keeps legacy imap_uid as source_key", () => {
  const p = toEmailInsertParams({
    source: "imap_qq", account_id: "qq", from_addr: "a@b.com", to_addr: "me@qq.com",
    subject: "s", imap_uid: "h:INBOX:1:5",
  }, "uuid-1", 1700000000000);
  assert.equal(p[0], "uuid-1");           // id
  assert.equal(p[1], "imap_qq");          // source
  assert.equal(p[8], 1700000000000);      // received_at default = now
  assert.equal(p[11], 0);                 // is_read default
  assert.equal(p[15], "h:INBOX:1:5");     // legacy imap_uid
  assert.equal(p[26], "h:INBOX:1:5");     // rolling-deploy source_key fallback
  assert.equal(p.length, 32);
  assert.equal(p[28], 0);                 // is_starred default
  assert.equal(p[29], "[]");              // recipient_addrs_json default
  assert.equal(p[30], null);              // delivered_to default
  assert.equal(p[31], null);              // alias_addr default
});

test("toEmailInsertParams persists provider identity without promoting unknown fields", () => {
  const p = toEmailInsertParams({
    source: "graph_outlook",
    account_id: "acc-1",
    from_addr: "a@b.com",
    to_addr: "me@outlook.com",
    provider: "graph",
    source_folder: "INBOX",
    source_folder_id: "folder-immutable",
    provider_message_id: "msg-immutable",
    provider_thread_id: "conv-1",
    message_id_header: "<rfc@example.com>",
    in_reply_to: "<parent@example.com>",
    references_json: ["<root@example.com>", "<parent@example.com>"],
    attachments_json: [{ name: "x.txt" }],
    source_key: "graph:acc-1:msg-immutable",
    sync_version: 1,
  }, "uuid-2", 2);

  assert.equal(p[17], "graph");
  assert.equal(p[18], "INBOX");
  assert.equal(p[19], "folder-immutable");
  assert.equal(p[20], "msg-immutable");
  assert.equal(p[21], "conv-1");
  assert.equal(p[22], "<rfc@example.com>");
  assert.equal(p[23], "<parent@example.com>");
  assert.equal(p[24], JSON.stringify(["<root@example.com>", "<parent@example.com>"]));
  assert.equal(p[25], 1);
  assert.equal(p[26], "graph:acc-1:msg-immutable");
  assert.equal(p[27], 1);
});

test("new inserts preserve supplied archive state and timestamp", async () => {
  const { insertEmails } = await import("./ingest.ts");
  const statements = [];
  const row = { id: "original-id", source: "imap_qq", account_id: "qq", from_addr: "a@b", to_addr: "c@d", is_read: 1, is_starred: 1, received_at: 12, updated_at: 34 };
  const db = { prepare: sql => ({ bind: (...params) => ({ sql, params }) }), batch: async rows => {
    statements.push(...rows); return rows.map(() => ({ meta: { changes: 1 } }));
  } };
  await insertEmails({ env: { DB: db } }, [row]);
  assert.equal(statements[0].params[0], row.id);
  assert.equal(statements[0].params[8], 12);
  assert.equal(statements[0].params[11], 1);
  assert.equal(statements[0].params[16], 34);
  assert.equal(statements[0].params[28], 1);
});

test("provider_message_id without provider fails closed", () => {
  assert.throws(() => toEmailInsertParams({
    source: "graph_outlook", account_id: "a", from_addr: "x@y", to_addr: "m@n",
    provider_message_id: "stable-but-unscoped",
  }, "id", 1), /provider required/);
});

test("toEmailInsertParams throws when from/to missing", () => {
  assert.throws(() => toEmailInsertParams({ source: "imap_qq" }, "id", 1));
});

test("C1: toEmailInsertParams rejects missing account_id (fail-closed)", () => {
  assert.throws(
    () => toEmailInsertParams({ source: "imap_qq", from_addr: "a@b.com", to_addr: "me@qq.com" }, "id", 1),
    /account_id required/,
  );
  const ok = toEmailInsertParams({
    source: "imap_qq", account_id: "qq", from_addr: "a@b.com", to_addr: "me@qq.com",
  }, "id", 1);
  assert.equal(ok[2], "qq");
});

test("insertEmails prepares batch statements using INSERT_EMAIL_SQL", async () => {
  const { insertEmails } = await import("./ingest.ts");
  const calls = [];
  const fakeEnv = {
    DB: {
      prepare(sql) {
        calls.push(sql);
        return {
          bind(...params) {
            return { sql, params };
          },
        };
      },
      async batch(stmts) {
        return stmts.map(() => ({ meta: { changes: 1 } }));
      },
    },
  };
  const fakeContext = { env: fakeEnv };
  const res = await insertEmails(fakeContext, [
    { source: "imap_qq", account_id: "qq", from_addr: "a@b.com", to_addr: "me@qq.com" },
  ]);
  assert.equal(res.inserted, 1);
  const emailInsertCalls = calls.filter((sql) => /INSERT OR IGNORE INTO emails/.test(sql));
  const identityRefreshCalls = calls.filter((sql) => /UPDATE emails SET/.test(sql));
  assert.equal(emailInsertCalls.length, 1);
  assert.equal(identityRefreshCalls.length, 0);
});

test("provider identity replay refreshes folder metadata without counting a new email", async () => {
  const { insertEmails } = await import("./ingest.ts");
  const batches = [];
  const fakeEnv = {
    DB: {
      prepare(sql) {
        return {
          bind(...params) {
            return { sql, params };
          },
        };
      },
      async batch(stmts) {
        batches.push(stmts);
        return stmts.map((stmt) => ({
          meta: { changes: stmt.sql.includes("INSERT OR IGNORE INTO emails") ? 0 : 1 },
        }));
      },
    },
  };

  const res = await insertEmails({ env: fakeEnv }, [{
    source: "graph_outlook",
    account_id: "acc-1",
    from_addr: "a@b.com",
    to_addr: "me@outlook.com",
    provider: "graph",
    source_folder: "Archive",
    source_folder_id: "folder-2",
    provider_message_id: "immutable-1",
    provider_thread_id: "conv-1",
    source_key: "graph:acc-1:immutable-1",
    sync_version: 1,
  }]);

  assert.deepEqual(res, { inserted: 0, skipped: 1 });
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, 1);
  assert.match(batches[0][0].sql, /INSERT OR IGNORE INTO emails/);

  assert.equal(batches[1].length, 2);
  const refresh = batches[1].find((s) => s.sql.startsWith("UPDATE emails SET"));
  const folder = batches[1].find((s) => s.sql.includes("INSERT INTO mail_account_folders"));
  assert.ok(refresh);
  assert.ok(folder);
  assert.equal(refresh.params.at(-3), "acc-1");
  assert.equal(refresh.params.at(-2), "graph");
  assert.equal(refresh.params.at(-1), "immutable-1");
  assert.equal(folder.params[2], "folder-2");
  assert.equal(folder.params[3], "Archive");
});

test("folder-only catalog upsert registers empty IMAP folders", async () => {
  const { upsertFolders } = await import("./ingest.ts");
  const batches = [];
  const fakeEnv = {
    DB: {
      prepare(sql) {
        return {
          bind(...params) {
            return { sql, params };
          },
        };
      },
      async batch(stmts) {
        batches.push(stmts);
        return stmts.map(() => ({ meta: { changes: 1 } }));
      },
    },
  };

  const count = await upsertFolders({ env: fakeEnv }, [{
    account_id: "imap-1",
    provider: "imap",
    canonical_name: "Archive/Empty",
    display_name: "Archive/Empty",
    folder_type: "archive",
  }]);

  assert.equal(count, 1);
  assert.equal(batches.length, 1);
  const stmt = batches[0][0];
  assert.match(stmt.sql, /INSERT INTO mail_account_folders/);
  assert.match(stmt.sql, /COALESCE\(excluded\.uidvalidity, mail_account_folders\.uidvalidity\)/);
  assert.equal(stmt.params[0], "imap-1");
  assert.equal(stmt.params[1], "imap");
  assert.equal(stmt.params[2], "Archive/Empty");
  assert.equal(stmt.params[3], "Archive/Empty");
  assert.equal(stmt.params[4], "archive");
  assert.equal(stmt.params[5], null);
});

test("folder-only catalog uses Graph provider folder id as stable identity", async () => {
  const { upsertFolders } = await import("./ingest.ts");
  const batches = [];
  const fakeEnv = {
    DB: {
      prepare(sql) {
        return {
          bind(...params) {
            return { sql, params };
          },
        };
      },
      async batch(stmts) {
        batches.push(stmts);
        return stmts.map(() => ({ meta: { changes: 1 } }));
      },
    },
  };

  const count = await upsertFolders({ env: fakeEnv }, [{
    account_id: "graph-1",
    provider: "graph",
    provider_folder_id: "folder-stable-id",
    canonical_name: "Projects",
    display_name: "Projects",
  }]);

  assert.equal(count, 1);
  const stmt = batches[0][0];
  assert.match(stmt.sql, /ON CONFLICT\(mail_account_id, provider, provider_folder_id\)/);
  assert.equal(stmt.params[2], "folder-stable-id");
  assert.equal(stmt.params[3], "Projects");
});

test("folder catalog rejects malformed provider or uidvalidity", async () => {
  const { upsertFolders } = await import("./ingest.ts");
  const fakeEnv = {
    DB: {
      prepare() {
        return { bind() { return {}; } };
      },
      async batch() { return []; },
    },
  };

  await assert.rejects(
    () => upsertFolders({ env: fakeEnv }, [{ account_id: "a", provider: "smtp", canonical_name: "X" }]),
    /invalid folder catalog entry/,
  );
  await assert.rejects(
    () => upsertFolders({ env: fakeEnv }, [{ account_id: "a", provider: "imap", canonical_name: "X", uidvalidity: 0 }]),
    /invalid folder catalog entry/,
  );
});

/**
 * Regression: the lifecycle gate used to be awaited once per email, so a batch
 * of 15 from one account issued 15 identical D1 queries (the aggregator's
 * chunk_size is 15). It is a correctness gate, so the memo must not change the
 * verdict — only how many times we ask.
 */
function lifecycleHarness(lifecycleRow) {
  const lifecycleQueries = [];
  const gcDeletes = [];
  const fakeEnv = {
    DB: {
      prepare(sql) {
        if (/FROM mail_account_lifecycle/.test(sql)) {
          return {
            bind(...params) {
              lifecycleQueries.push(params[0]);
              return { first: async () => lifecycleRow };
            },
          };
        }
        return {
          bind(...params) {
            return {
              sql,
              params,
              run: async () => {
                if (/DELETE FROM attachment_gc/.test(sql)) gcDeletes.push(params);
                return { meta: { changes: 1 } };
              },
              all: async () => ({ results: [] }),
            };
          },
        };
      },
      async batch(stmts) {
        return stmts.map(() => ({ meta: { changes: 1 } }));
      },
    },
  };
  return { fakeEnv, lifecycleQueries, gcDeletes };
}

const batchOf = (accountId, count) =>
  Array.from({ length: count }, (_, i) => ({
    source: "imap_qq",
    account_id: accountId,
    from_addr: "a@b.com",
    to_addr: `me+${i}@qq.com`,
  }));

test("insertEmails looks up account lifecycle once per account, not once per email", async () => {
  const { insertEmails } = await import("./ingest.ts");
  const { fakeEnv, lifecycleQueries } = lifecycleHarness(null);
  const res = await insertEmails({ env: fakeEnv }, batchOf("qq", 15));
  assert.equal(res.inserted, 15);
  assert.deepEqual(lifecycleQueries, ["qq"]);
});

test("lifecycle memoisation still skips every email of a deleting account", async () => {
  const { insertEmails } = await import("./ingest.ts");
  const { fakeEnv, lifecycleQueries } = lifecycleHarness({
    account_id: "qq",
    user_id: 1,
    username: "u",
    state: "deleting",
  });
  const res = await insertEmails({ env: fakeEnv }, batchOf("qq", 15));
  assert.equal(res.inserted, 0);
  assert.equal(res.skipped, 15);
  assert.deepEqual(lifecycleQueries, ["qq"], "one lookup, one verdict for the whole batch");
});

test("lifecycle-skipped emails keep provisional attachment GC records", async () => {
  const { insertEmails } = await import("./ingest.ts");
  const { fakeEnv, gcDeletes } = lifecycleHarness({
    account_id: "qq", user_id: 1, username: "u", state: "deleting",
  });
  const result = await insertEmails({ env: fakeEnv }, [{
    ...batchOf("qq", 1)[0],
    attachments_json: JSON.stringify([{ id: "att-1", name: "x.txt", size: 1, mimeType: "text/plain", storage_key: "unified/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
  }]);
  assert.deepEqual(result, { inserted: 0, skipped: 1 });
  assert.deepEqual(gcDeletes, [], "unreferenced objects remain queued for retention GC");
});

test("idempotent email replays do not release unreferenced newly uploaded attachment keys", async () => {
  const { insertEmails } = await import("./ingest.ts");
  const gcDeletes = [];
  const fakeEnv = {
    DB: {
      prepare(sql) {
        return {
          bind(...params) {
            return {
              sql,
              params,
              first: async () => null,
              run: async () => {
                if (/DELETE FROM attachment_gc/.test(sql)) gcDeletes.push({ sql, params });
                return { meta: { changes: 1 } };
              },
              all: async () => ({ results: [] }),
            };
          },
        };
      },
      async batch(statements) {
        return statements.map((statement) => ({
          // Simulate an INSERT OR IGNORE replay: the email row already exists,
          // and its stored attachment list may not include this upload.
          meta: { changes: /INSERT OR IGNORE INTO emails/.test(statement.sql) ? 0 : 1 },
        }));
      },
    },
  };
  const result = await insertEmails({ env: fakeEnv }, [{
    id: "mail-1", source: "imap_qq", account_id: "qq",
    from_addr: "a@b.com", to_addr: "me@qq.com",
    attachments_json: JSON.stringify([{ id: "att-new", name: "new.txt", size: 1, mimeType: "text/plain" }]),
  }]);
  assert.deepEqual(result, { inserted: 0, skipped: 1 });
  assert.equal(gcDeletes.length, 1);
  assert.match(gcDeletes[0].sql, /EXISTS\s*\(/);
});

test("distinct accounts in one batch each get their own lifecycle lookup", async () => {
  const { insertEmails } = await import("./ingest.ts");
  const { fakeEnv, lifecycleQueries } = lifecycleHarness(null);
  await insertEmails({ env: fakeEnv }, [...batchOf("qq", 3), ...batchOf("gmail", 2)]);
  assert.deepEqual(lifecycleQueries.sort(), ["gmail", "qq"]);
});

test("future-dated emails fall back to the Received header time", () => {
  const now = Date.UTC(2026, 10, 3, 4, 0, 0); // 2026-11-03T04:00:00Z
  const forged = Date.UTC(2026, 10, 23, 11, 47, 49); // sender Date header, +20d
  const received = Date.UTC(2026, 9, 23, 11, 47, 50); // QQ Received header
  const headers = JSON.stringify({
    Received: "from tintgate.com ([2001:df1:7880:100::1973])\r\n\tby mx.qq.com (NewMX) with SMTP id X\r\n\tfor <me@qq.com>; Fri, 23 Oct 2026 19:47:50 +0800",
    Date: "Mon, 23 Nov 2026 11:47:49 +0000",
  });
  const p = toEmailInsertParams({
    source: "imap_qq", account_id: "qq-main", from_addr: "a@b.com", to_addr: "me@qq.com",
    received_at: forged, internal_date: forged, headers_json: headers,
  }, "uuid-future", now);
  assert.equal(p[8], received, "received_at is pulled back to the receiving server time");
  assert.equal(p[9], null, "untrusted future internal_date is dropped so COALESCE uses received_at");
});

test("future-dated emails without a usable Received header fall back to ingest time", () => {
  const now = Date.UTC(2026, 10, 3, 4, 0, 0);
  const forged = now + 20 * 24 * 60 * 60 * 1000;
  const p = toEmailInsertParams({
    source: "imap_qq", account_id: "qq", from_addr: "a@b.com", to_addr: "me@qq.com",
    received_at: forged, internal_date: forged,
  }, "uuid-future-2", now);
  assert.equal(p[8], now);
  assert.equal(p[9], null);
});

test("timestamps within the clock-skew window and past timestamps are untouched", () => {
  const now = Date.UTC(2026, 10, 3, 4, 0, 0);
  const nearFuture = now + 60 * 60 * 1000; // +1h sender clock skew
  const past = Date.UTC(2025, 0, 1, 0, 0, 0);
  const a = toEmailInsertParams({
    source: "imap_qq", account_id: "qq", from_addr: "a@b.com", to_addr: "me@qq.com",
    received_at: nearFuture, internal_date: nearFuture,
  }, "uuid-skew", now);
  assert.equal(a[8], nearFuture);
  assert.equal(a[9], nearFuture);
  const b = toEmailInsertParams({
    source: "imap_qq", account_id: "qq", from_addr: "a@b.com", to_addr: "me@qq.com",
    received_at: past, internal_date: past,
  }, "uuid-past", now);
  assert.equal(b[8], past);
  assert.equal(b[9], past);
});

test("pre-write validation (nowMs = 0) never rewrites timestamps", () => {
  const future = Date.UTC(2030, 0, 1);
  const p = toEmailInsertParams({
    source: "imap_qq", account_id: "qq", from_addr: "a@b.com", to_addr: "me@qq.com",
    received_at: future, internal_date: future,
  }, "validation", 0);
  assert.equal(p[8], future);
  assert.equal(p[9], future);
});
