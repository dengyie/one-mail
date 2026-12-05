import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { UNIFIED_EMAIL_SELECT, withUnifiedAliasFields } from "./unified_sql.ts";

test("unified list marks only structurally valid private attachment keys downloadable", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE emails (id TEXT, source TEXT, account_id TEXT, from_addr TEXT, to_addr TEXT, subject TEXT, internal_date INTEGER, received_at INTEGER, is_read INTEGER, is_starred INTEGER, attachments_json TEXT, recipient_addrs_json TEXT, delivered_to TEXT, alias_addr TEXT)");
  const valid = `unified/${"a".repeat(43)}`;
  db.prepare("INSERT INTO emails VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "mail-1", "imap_custom", "account-1", "from", "to", "subject", 1, 1, 0, 0,
    JSON.stringify([
      { id: "ok", size: 2, storage_key: valid },
      { id: "bad-key", size: 2, storage_key: "unified/not-a-key" },
      { id: "bad-size", size: 40 * 1024 * 1024, storage_key: valid },
      { id: "bad/id", size: 2, storage_key: valid },
    ]),
    '["recipient@example.com"]', "delivered@example.com", "alias@example.com",
  );
  const row = db.prepare(`${UNIFIED_EMAIL_SELECT} WHERE id = ?`).get("mail-1");
  const attachments = JSON.parse(row.attachments_json);
  assert.deepEqual(attachments.map(item => item.downloadable), [true, false, false, false]);
  assert.ok(attachments.every(item => !Object.hasOwn(item, "storage_key")));
  db.close();
});

test("withUnifiedAliasFields exposes a recipients array and nullable alias fields", () => {
  const shaped = withUnifiedAliasFields({
    id: "inherited",
    recipient_addrs_json: '["owner@example.com","alias@example.com"]',
    delivered_to: "alias@example.com",
    alias_addr: "alias@example.com",
  });
  assert.deepEqual(shaped.recipients, ["owner@example.com", "alias@example.com"]);
  assert.equal(shaped.delivered_to, "alias@example.com");
  assert.equal(shaped.alias, "alias@example.com");
  assert.ok(!Object.hasOwn(shaped, "recipient_addrs_json"));
  assert.ok(!Object.hasOwn(shaped, "alias_addr"));

  // Legacy rows without the alias layer stay valid: recipients=[] and nulls.
  const legacy = withUnifiedAliasFields({ id: "legacy" });
  assert.deepEqual(legacy.recipients, []);
  assert.equal(legacy.delivered_to, null);
  assert.equal(legacy.alias, null);

  // A shard already shaped the row: the mapping is idempotent.
  const twice = withUnifiedAliasFields(shaped);
  assert.deepEqual(twice.recipients, ["owner@example.com", "alias@example.com"]);
  assert.equal(twice.alias, "alias@example.com");
});
