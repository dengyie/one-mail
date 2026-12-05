import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

const migration = readFileSync(
  new URL("2026-12-05-email-alias-exposure.sql", import.meta.url),
  "utf8",
);
const ALIAS_INDEX = "idx_emails_alias_addr_nocase";
// CI runs on Ubuntu where `python3` is a real binary. A developer shell may only
// expose `python` (e.g. a Git Bash wrapper that Windows spawn cannot execute),
// so allow an explicit override without changing the CI default.
const PYTHON = process.env.PYTHON || "python3";

function runPython(source, input) {
  return spawnSync(PYTHON, ["-c", `import json, sys\nimport render_email_alias_exposure_migration as m\n${source}`], {
    cwd: new URL(".", import.meta.url),
    input: input === null ? undefined : JSON.stringify(input),
    encoding: "utf8",
  });
}

function render(sql, emails, accounts) {
  const result = runPython(
    'p=json.load(sys.stdin)\nprint(m.render_migration(p["sql"], set(p["emails"]), set(p["accounts"])), end="")',
    { sql, emails, accounts },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function hasIndex(db, name) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(name));
}

test("fresh install renders nothing: no emails table means no index", () => {
  // Both tables missing: fresh initialization creates the current schema later.
  assert.equal(render(migration, [], []), "");
});

test("emails missing but account table present adds only aliases_json, never the index", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE user_mail_accounts (id TEXT PRIMARY KEY)");
  db.exec("INSERT INTO user_mail_accounts VALUES ('account')");

  const sql = render(migration, columns(db, "emails"), columns(db, "user_mail_accounts"));
  assert.match(sql, /ALTER TABLE user_mail_accounts ADD COLUMN aliases_json TEXT;/);
  assert.doesNotMatch(sql, new RegExp(ALIAS_INDEX));
  db.exec(sql);

  assert.ok(columns(db, "user_mail_accounts").includes("aliases_json"));
  assert.equal(columns(db, "user_mail_accounts").filter((name) => name === "aliases_json").length, 1);
});

test("partial migration repairs missing columns, preserves data and replays idempotently", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  // A half-migrated production shape: only the first column landed.
  db.exec("CREATE TABLE emails (id TEXT PRIMARY KEY, to_addr TEXT, received_at INTEGER, recipient_addrs_json TEXT)");
  db.exec("CREATE TABLE user_mail_accounts (id TEXT PRIMARY KEY, cred_enc TEXT)");
  db.exec(`INSERT INTO emails VALUES ('mail', 'user@example.test', 10, '["alias@example.test"]')`);
  db.exec("INSERT INTO user_mail_accounts VALUES ('account', 'encrypted')");

  const sql = render(migration, columns(db, "emails"), columns(db, "user_mail_accounts"));
  assert.doesNotMatch(sql, /ADD COLUMN recipient_addrs_json/);
  assert.match(sql, /ALTER TABLE emails ADD COLUMN delivered_to TEXT;/);
  assert.match(sql, /ALTER TABLE emails ADD COLUMN alias_addr TEXT;/);
  assert.match(sql, /ADD COLUMN aliases_json TEXT;/);
  db.exec(sql);

  assert.deepEqual({ ...db.prepare("SELECT * FROM emails").get() }, {
    id: "mail", to_addr: "user@example.test", received_at: 10,
    recipient_addrs_json: '["alias@example.test"]', delivered_to: null, alias_addr: null,
  });
  assert.equal(db.prepare("SELECT cred_enc FROM user_mail_accounts").get().cred_enc, "encrypted");
  assert.ok(hasIndex(db, ALIAS_INDEX));

  // Replay: the rendered script is emitted again (only the idempotent index and
  // no ALTERs), executing it twice must not fail or rewrite any row.
  const replay = render(migration, columns(db, "emails"), columns(db, "user_mail_accounts"));
  assert.doesNotMatch(replay, /ADD COLUMN/);
  const before = JSON.stringify(db.prepare("SELECT * FROM emails").all());
  db.exec(replay);
  db.exec(replay);
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM emails").all()), before);
});

test("fully migrated emails without the index still recreates it on replay", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE emails (
    id TEXT PRIMARY KEY, to_addr TEXT, received_at INTEGER,
    recipient_addrs_json TEXT, delivered_to TEXT, alias_addr TEXT)`);
  db.exec("CREATE TABLE user_mail_accounts (id TEXT PRIMARY KEY, aliases_json TEXT)");
  db.exec("INSERT INTO emails VALUES ('mail', 'user@example.test', 1, NULL, 'alias@example.test', 'alias@example.test')");
  assert.equal(hasIndex(db, ALIAS_INDEX), false);

  const sql = render(migration, columns(db, "emails"), columns(db, "user_mail_accounts"));
  assert.doesNotMatch(sql, /ADD COLUMN/);
  db.exec(sql);
  db.exec(sql);
  assert.ok(hasIndex(db, ALIAS_INDEX));
  assert.equal(db.prepare("SELECT alias_addr FROM emails").get().alias_addr, "alias@example.test");
});

test("malformed migrations and failed schema queries fail closed", () => {
  const noEmails = runPython('m.render_migration("CREATE INDEX x ON emails(y);", {"id"}, {"id"})', null);
  assert.notEqual(noEmails.status, 0);
  assert.match(noEmails.stderr, /no emails ADD COLUMN/);

  const noAccounts = runPython('m.render_migration("ALTER TABLE emails ADD COLUMN x TEXT;", {"id"}, {"id"})', null);
  assert.notEqual(noAccounts.status, 0);
  assert.match(noAccounts.stderr, /no user_mail_accounts ADD COLUMN/);

  const failed = runPython('m.parse_remote_columns([{"success": False, "results": []}])', null);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /reported failure/);
});
