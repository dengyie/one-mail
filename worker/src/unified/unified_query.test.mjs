import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { buildEmailFilters } from "./unified_query.ts";

test("buildEmailFilters with no params returns 1=1", () => {
  const f = buildEmailFilters({});
  assert.equal(f.where, "1=1");
  assert.deepEqual(f.params, []);
});

test("buildEmailFilters combines source/unread/q", () => {
  const f = buildEmailFilters({ source: "imap_qq", unread: "1", q: "验证码" });
  assert.equal(f.where, "1=1 AND source = ? AND is_read = 0 AND (subject LIKE ? ESCAPE '\\' OR from_addr LIKE ? ESCAPE '\\' OR text_body LIKE ? ESCAPE '\\' OR alias_addr LIKE ? ESCAPE '\\' OR delivered_to LIKE ? ESCAPE '\\')");
  assert.deepEqual(f.params, ["imap_qq", "%验证码%", "%验证码%", "%验证码%", "%验证码%", "%验证码%"]);
});

test("buildEmailFilters supports starred filter", () => {
  const f1 = buildEmailFilters({ starred: "1" });
  assert.equal(f1.where, "1=1 AND is_starred = 1");
  const f2 = buildEmailFilters({ starred: "0" });
  assert.equal(f2.where, "1=1 AND (is_starred IS NULL OR is_starred = 0)");
});

test("has_attachments filter includes legacy metadata only when the flag is null", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE emails (id TEXT PRIMARY KEY, has_attachments INTEGER, attachments_json TEXT)");
  const insert = db.prepare("INSERT INTO emails VALUES (?, ?, ?)");
  insert.run("flagged", 1, "[]");
  insert.run("legacy-with-attachments", null, '[{"id":"att-1"}]');
  insert.run("legacy-empty", null, "[]");
  insert.run("legacy-malformed", null, "not-json");
  insert.run("legacy-object", null, '{"id":"att-1"}');
  insert.run("explicit-empty", 0, '[{"id":"att-1"}]');

  const hasAttachments = buildEmailFilters({ has_attachments: "1" });
  const withAttachments = db.prepare(
    `SELECT id FROM emails WHERE ${hasAttachments.where} ORDER BY id`,
  ).all(...hasAttachments.params);
  assert.deepEqual(withAttachments.map(row => row.id), ["flagged", "legacy-with-attachments"]);

  const noAttachments = buildEmailFilters({ has_attachments: "0" });
  const withoutAttachments = db.prepare(
    `SELECT id FROM emails WHERE ${noAttachments.where} ORDER BY id`,
  ).all(...noAttachments.params);
  assert.deepEqual(withoutAttachments.map(row => row.id), [
    "explicit-empty", "legacy-empty", "legacy-malformed", "legacy-object",
  ]);
  db.close();
});

test("buildEmailFilters account_id + date range", () => {
  const f = buildEmailFilters({ account_id: "a@qq.com", since: "100", until: "200" });
  assert.equal(f.where, "1=1 AND account_id = ? AND received_at >= ? AND received_at <= ?");
  assert.deepEqual(f.params, ["a@qq.com", 100, 200]);
});

test("buildEmailFilters comma-separated source becomes IN clause (M4 multi-whitelist)", () => {
  const f = buildEmailFilters({ source: "imap_qq,imap_163" });
  assert.equal(f.where, "1=1 AND source IN (?,?)");
  assert.deepEqual(f.params, ["imap_qq", "imap_163"]);
});

test("to_addr filter matches mailbox, alias and recipient list case-insensitively", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE emails (
    id TEXT, to_addr TEXT, alias_addr TEXT, recipient_addrs_json TEXT)`);
  const insert = db.prepare("INSERT INTO emails VALUES (?,?,?,?)");
  insert.run("mailbox", "owner@example.com", null, '["owner@example.com"]');
  insert.run("alias", "owner@example.com", "mangguoqwq@gmail.com", '["owner@example.com","mangguoqwq@gmail.com"]');
  insert.run("mixed-case", "owner@example.com", "Other@Example.com", '["Other@Example.com"]');
  insert.run("substring", "owner@example.com", null, '["notmangguoqwq@gmail.com"]');
  insert.run("malformed", "owner@example.com", null, "not-json");

  const ids = (filter) => db.prepare(`SELECT id FROM emails WHERE ${filter.where} ORDER BY id`)
    .all(...filter.params).map(row => row.id);

    // Alias address finds the row even though to_addr is the account address.
  assert.deepEqual(ids(buildEmailFilters({ to_addr: "mangguoqwq@gmail.com" })), ["alias"]);
  // Case-insensitive on all three layers.
  assert.deepEqual(ids(buildEmailFilters({ to_addr: "MANGGUOQWQ@GMAIL.COM" })), ["alias"]);
  assert.deepEqual(ids(buildEmailFilters({ to_addr: "other@example.com" })), ["mixed-case"]);
  // The legacy account-address filter keeps matching (and includes alias rows).
  assert.deepEqual(ids(buildEmailFilters({ to_addr: "owner@example.com" })), ["alias", "mailbox", "malformed", "mixed-case", "substring"]);
  // Exact address, not substring: notmangguoqwq... must not match mangguoqwq...
  assert.deepEqual(ids(buildEmailFilters({ to_addr: "not@example.com" })), []);
  // Malformed recipient JSON degrades instead of breaking the query.
  assert.deepEqual(ids(buildEmailFilters({ to_addr: "mangguoqwq@gmail.com,notmangguoqwq@gmail.com" })), ["alias", "substring"]);
  db.close();
});

test("buildEmailFilters domain filter pins cf_routing and suffix-matches to_addr", () => {
  const f = buildEmailFilters({ domain: "Mangoqwq.com" });
  assert.equal(f.where, "1=1 AND source = 'cf_routing' AND to_addr COLLATE NOCASE LIKE ?");
  assert.deepEqual(f.params, ["%@mangoqwq.com"]);
});

test("buildEmailFilters domain filter combines with other clauses", () => {
  const f = buildEmailFilters({ domain: "mangoqwq.com", unread: "1" });
  assert.equal(f.where, "1=1 AND source = 'cf_routing' AND to_addr COLLATE NOCASE LIKE ? AND is_read = 0");
  assert.deepEqual(f.params, ["%@mangoqwq.com"]);
});

test("buildEmailFilters rejects LIKE wildcard injection in domain", () => {
  for (const bad of ["%.com", "mango_qwq.com", "mangoqwqcom", "a;b.com", "'"]) {
    const f = buildEmailFilters({ domain: bad });
    assert.equal(f.where, "1=0", `domain ${bad} must fail closed`);
    assert.deepEqual(f.params, []);
  }
});

test("buildEmailFilters domain must contain a dot", () => {
  const f = buildEmailFilters({ domain: "localhost" });
  assert.equal(f.where, "1=0");
});

// 安全红线：别名绝不扩大授权。A 用户拿 B 的别名过滤，必须拿不到 B 的邮件。
test("alias to_addr filter never crosses the tenant boundary", async () => {
  const { resolveScopedEmailFilter } = await import("./auth_scope.ts");
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE emails (
      id TEXT PRIMARY KEY, account_id TEXT, source TEXT, to_addr TEXT,
      alias_addr TEXT, recipient_addrs_json TEXT
    );
    CREATE TABLE user_mail_accounts (id TEXT PRIMARY KEY, user_id INTEGER);
    CREATE TABLE users_address (user_id INTEGER, address_id TEXT);
    CREATE TABLE address (id TEXT PRIMARY KEY, name TEXT, source_meta TEXT);
  `);
  db.prepare("INSERT INTO user_mail_accounts VALUES (?, ?)").run("acc-a", 1);
  db.prepare("INSERT INTO user_mail_accounts VALUES (?, ?)").run("acc-b", 2);
  const insertEmail = db.prepare("INSERT INTO emails VALUES (?,?,?,?,?,?)");
  insertEmail.run("a-mail", "acc-a", "imap", "a-owner@example.com", "a-alias@example.com", '["a-owner@example.com"]');
  insertEmail.run("b-mail", "acc-b", "imap", "b-owner@example.com", "secret-alias@example.com", '["b-owner@example.com","secret-alias@example.com"]');

  const userCtx = (userId) => {
    const store = new Map([
      ["unifiedUserAuth", { userPayload: { user_id: userId }, isAdmin: false, userRole: "user" }],
    ]);
    return { env: { DB: db }, get: (key) => store.get(key) };
  };
  const query = async (ctx, q) => {
    const { where, params } = await resolveScopedEmailFilter(ctx, q);
    return db.prepare(`SELECT id FROM emails WHERE ${where} ORDER BY id`)
      .all(...params).map((row) => row.id);
  };

  // B 的别名命中的是 B 的邮件：B 自己能查到。
  assert.deepEqual(await query(userCtx(2), { to_addr: "secret-alias@example.com" }), ["b-mail"]);
  // A 用 B 的别名过滤：即使 alias_addr 精确命中，租户边界也把它挡掉。
  assert.deepEqual(await query(userCtx(1), { to_addr: "secret-alias@example.com" }), []);
  // 大小写不敏感同样不会越权。
  assert.deepEqual(await query(userCtx(1), { to_addr: "Secret-Alias@Example.COM" }), []);
  // 旧语义不变：A 用自己账号地址过滤照常命中自己的邮件。
  assert.deepEqual(await query(userCtx(1), { to_addr: "a-owner@example.com" }), ["a-mail"]);
  assert.deepEqual(await query(userCtx(2), { to_addr: "a-owner@example.com" }), []);
  db.close();
});
