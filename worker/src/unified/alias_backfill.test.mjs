import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { backfillAliasBatch, computeAliasFields } from "./alias_backfill.ts";

const sqliteD1 = () => {
  const sqlite = new DatabaseSync(":memory:");
  const db = {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...values) { args = values; return stmt; },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first(column) {
          const row = sqlite.prepare(sql).get(...args) ?? null;
          return column ? row?.[column] ?? null : row;
        },
        async run() {
          return { success: true, meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } };
        },
      };
      return stmt;
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { sqlite, db };
};

const ctx = (db) => ({ env: { DB: db } });

test("computeAliasFields prefers Delivered-To over To and keeps To+Cc order", () => {
  const fields = computeAliasFields(JSON.stringify({
    To: '"Doe, John" <owner@example.com>, jane@example.com',
    Cc: ["cc@example.com", "owner@example.com"],
    "Delivered-To": "alias-primary@example.com",
    "X-Original-To": "alias-secondary@example.com",
  }), "owner@example.com");
  assert.deepEqual(JSON.parse(fields.recipient_addrs_json), [
    "owner@example.com", "jane@example.com", "cc@example.com",
  ]);
  assert.equal(fields.delivered_to, "alias-primary@example.com");
  assert.equal(fields.alias_addr, "alias-primary@example.com");
});

test("computeAliasFields falls back to X-Original-To and then to a non-account recipient", () => {
  const original = computeAliasFields(JSON.stringify({
    To: "owner@example.com",
    "X-Original-To": "alias@example.com",
  }), "owner@example.com");
  assert.equal(original.delivered_to, "alias@example.com");
  assert.equal(original.alias_addr, "alias@example.com");

  const recipientOnly = computeAliasFields(JSON.stringify({
    To: "owner@example.com, second@example.com",
  }), "owner@example.com");
  assert.equal(recipientOnly.delivered_to, null);
  assert.equal(recipientOnly.alias_addr, "second@example.com");

  const noAlias = computeAliasFields(JSON.stringify({ To: "Owner <owner@example.com>" }), "owner@example.com");
  assert.equal(noAlias.alias_addr, null);
});

test("computeAliasFields degrades safely on empty or malformed headers", () => {
  for (const headers of ["{}", "", null, "not-json", "[]", '{"To": 42}']) {
    const fields = computeAliasFields(headers, "owner@example.com");
    assert.deepEqual(JSON.parse(fields.recipient_addrs_json), ["owner@example.com"]);
    assert.equal(fields.delivered_to, null);
    assert.equal(fields.alias_addr, null);
  }
});

test("backfillAliasBatch is idempotent, resumable and never rewrites to_addr", async () => {
  const { sqlite, db } = sqliteD1();
  sqlite.exec(`CREATE TABLE emails (
    id TEXT PRIMARY KEY, to_addr TEXT, headers_json TEXT,
    recipient_addrs_json TEXT, delivered_to TEXT, alias_addr TEXT)`);
  sqlite.prepare("INSERT INTO emails VALUES (?,?,?,?,?,?)").run(
    "m1", "dengyietech@gmail.com",
    JSON.stringify({ To: "mangguoqwq@gmail.com", "Delivered-To": "mangguoqwq@gmail.com" }),
    null, null, null,
  );
  sqlite.prepare("INSERT INTO emails VALUES (?,?,?,?,?,?)").run(
    "m2", "dengyietech@gmail.com", "{}", null, null, null,
  );
  sqlite.prepare("INSERT INTO emails VALUES (?,?,?,?,?,?)").run(
    "m3", "already@example.com", JSON.stringify({ To: "x@example.com" }),
    '["x@example.com"]', "x@example.com", "x@example.com",
  );

  const first = await backfillAliasBatch(ctx(db), 2, "");
  assert.deepEqual(first, { processed: 2, updated: 2, alias_hits: 1, next_cursor: "m2", has_more: true });

  const m1 = sqlite.prepare("SELECT * FROM emails WHERE id = 'm1'").get();
  assert.deepEqual(JSON.parse(m1.recipient_addrs_json), ["mangguoqwq@gmail.com"]);
  assert.equal(m1.delivered_to, "mangguoqwq@gmail.com");
  assert.equal(m1.alias_addr, "mangguoqwq@gmail.com");
  assert.equal(m1.to_addr, "dengyietech@gmail.com", "to_addr keeps the connected mailbox address");

  const m2 = sqlite.prepare("SELECT * FROM emails WHERE id = 'm2'").get();
  assert.deepEqual(JSON.parse(m2.recipient_addrs_json), ["dengyietech@gmail.com"]);
  assert.equal(m2.alias_addr, null);

  // m3 was already backfilled: it is never selected or overwritten.
  const m3 = sqlite.prepare("SELECT * FROM emails WHERE id = 'm3'").get();
  assert.equal(m3.alias_addr, "x@example.com");

  const second = await backfillAliasBatch(ctx(db), 2, first.next_cursor);
  assert.deepEqual(second, { processed: 0, updated: 0, alias_hits: 0, next_cursor: null, has_more: false });

  // Repeated runs are no-ops.
  const rerun = await backfillAliasBatch(ctx(db), 2, "");
  assert.deepEqual(rerun, { processed: 0, updated: 0, alias_hits: 0, next_cursor: null, has_more: false });
  sqlite.close();
});
