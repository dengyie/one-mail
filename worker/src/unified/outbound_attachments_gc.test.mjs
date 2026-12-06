import assert from "node:assert/strict";
import test from "node:test";

import {
  cleanupJobAttachments,
  cleanupOrphanOutboundAttachments,
  enqueueJobWithAttachments,
  resolveOutboundAttachments,
} from "./outbound_attachments.ts";
import {
  insertAttachment,
  key,
  MiB,
  sqliteDb,
  storageEnv,
  stubStorage,
  userId,
} from "./outbound_attachments_test_helpers.mjs";

const jobInsert = (id = "job-1") => ({
  id,
  accountId: "acc-1",
  fromAddr: "me@qq.com",
  toMail: "someone@example.com",
  subject: "Hello",
  bodyText: "Hi",
  bodyHtml: null,
  payloadJson: JSON.stringify({ subject: "Hello" }),
  requestHash: "hash-1",
  provider: "imap_qq",
  now: Date.now(),
});

const attachmentRef = (id) => ({ id, name: "file.txt", mime_type: "text/plain", size: 10, storage_key: key(id) });

test("resolve scopes the lookup to the requesting user", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1") });
  const result = await resolveOutboundAttachments(db, userId, [{ id: "att-1" }]);
  assert.equal(result.ok, true);
  assert.equal(result.attachments[0].storage_key, key("1"));
});

test("resolve rejects another user's attachment even when the row exists", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1"), user_id: userId });
  const result = await resolveOutboundAttachments(db, userId + 1, [{ id: "att-1" }]);
  assert.equal(result.ok, false);
  assert.match(result.reason, /not found or already queued/);
});

test("resolve rejects an already-bound or consumed attachment", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "bound", storage_key: key("b"), job_id: "job-1" });
  insertAttachment(sqlite, { id: "used", storage_key: key("c"), consumed_at: 1 });
  assert.equal((await resolveOutboundAttachments(db, userId, [{ id: "bound" }])).ok, false);
  assert.equal((await resolveOutboundAttachments(db, userId, [{ id: "used" }])).ok, false);
});

test("resolve enforces the 15 MiB combined ceiling", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1"), size: 8 * MiB });
  insertAttachment(sqlite, { id: "att-2", storage_key: key("2"), size: 8 * MiB });
  const result = await resolveOutboundAttachments(db, userId, [{ id: "att-1" }, { id: "att-2" }]);
  assert.equal(result.ok, false);
  assert.match(result.reason, /15 MiB/);
});

test("enqueue inserts the job and binds every attachment in one batch", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1") });
  insertAttachment(sqlite, { id: "att-2", storage_key: key("2") });
  const outcome = await enqueueJobWithAttachments(db, userId, jobInsert(), [attachmentRef("att-1"), attachmentRef("att-2")]);
  assert.deepEqual(outcome, { status: "inserted" });
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_mail_jobs").get().n, 1);
  assert.equal(sqlite.prepare("SELECT job_id FROM outbound_attachments WHERE id = 'att-1'").get().job_id, "job-1");
  assert.equal(sqlite.prepare("SELECT job_id FROM outbound_attachments WHERE id = 'att-2'").get().job_id, "job-1");
});

test("enqueue writes nothing when a referenced attachment is no longer claimable", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1"), job_id: "job-other" });
  insertAttachment(sqlite, { id: "att-2", storage_key: key("2") });
  const outcome = await enqueueJobWithAttachments(db, userId, jobInsert(), [attachmentRef("att-1"), attachmentRef("att-2")]);
  assert.equal(outcome.status, "not_claimable");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_mail_jobs").get().n, 0);
  assert.equal(sqlite.prepare("SELECT job_id FROM outbound_attachments WHERE id = 'att-2'").get().job_id, null);
});

test("enqueue never binds another user's attachment", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1"), user_id: userId + 1 });
  const outcome = await enqueueJobWithAttachments(db, userId, jobInsert(), [attachmentRef("att-1")]);
  assert.equal(outcome.status, "not_claimable");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_mail_jobs").get().n, 0);
});

test("enqueue rolls the whole batch back on a unique-index conflict", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1") });
  sqlite.prepare(
    `INSERT INTO outbound_mail_jobs (id, account_id, from_addr, to_addr, subject, payload_json, request_hash,
      provider, status, created_at, updated_at)
     VALUES ('winner', 'acc-1', 'a@b.c', 'd@e.f', 'Hello', '{}', 'hash-1', 'imap_qq', 'pending', 1, 1)`,
  ).run();
  const outcome = await enqueueJobWithAttachments(db, userId, jobInsert(), [attachmentRef("att-1")]);
  assert.equal(outcome.status, "conflict");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_mail_jobs").get().n, 1);
  assert.equal(sqlite.prepare("SELECT job_id FROM outbound_attachments WHERE id = 'att-1'").get().job_id, null);
});

test("terminal cleanup registers GC, consumes the row, deletes the object, then both rows", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1"), job_id: "job-1" });
  const events = [];
  const restore = stubStorage(events);
  try {
    await cleanupJobAttachments({ ...storageEnv, DB: db }, "job-1");
  } finally {
    restore();
  }
  assert.ok(events.some((event) => event.method === "DELETE"));
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_attachments").get().n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM attachment_gc").get().n, 0);
});

test("terminal cleanup keeps the GC row when the object cannot be deleted", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1"), job_id: "job-1" });
  const events = [];
  const restore = stubStorage(events, { failDeletes: true });
  try {
    await cleanupJobAttachments({ ...storageEnv, DB: db }, "job-1");
  } finally {
    restore();
  }
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_attachments WHERE consumed_at IS NOT NULL").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM attachment_gc").get().n, 1);
});

test("delete cannot race an enqueue into binding a removed object", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1") });
  sqlite.prepare("UPDATE outbound_attachments SET consumed_at = ? WHERE id = 'att-1'").run(Date.now());
  const outcome = await enqueueJobWithAttachments(db, userId, jobInsert(), [attachmentRef("att-1")]);
  assert.equal(outcome.status, "not_claimable");
  assert.equal(sqlite.prepare("SELECT job_id FROM outbound_attachments WHERE id = 'att-1'").get().job_id, null);
});

test("orphan sweep reclaims a row bound to a job id that never existed", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  const created = Date.now() - 49 * 60 * 60 * 1000;
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1"), created_at: created, job_id: "missing-job" });
  const events = [];
  const restore = stubStorage(events);
  try {
    const result = await cleanupOrphanOutboundAttachments({ ...storageEnv, DB: db });
    assert.equal(result.deleted, 1);
  } finally {
    restore();
  }
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_attachments").get().n, 0);
});

test("orphan sweep never touches a row bound to a live job", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  const created = Date.now() - 49 * 60 * 60 * 1000;
  sqlite.prepare(
    `INSERT INTO outbound_mail_jobs (id, account_id, from_addr, to_addr, subject, payload_json, request_hash,
      provider, status, created_at, updated_at)
     VALUES ('job-live', 'acc-1', 'a@b.c', 'd@e.f', 'Hello', '{}', 'h', 'imap_qq', 'pending', 1, 1)`,
  ).run();
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1"), created_at: created, job_id: "job-live" });
  const events = [];
  const restore = stubStorage(events);
  try {
    const result = await cleanupOrphanOutboundAttachments({ ...storageEnv, DB: db });
    assert.equal(result.deleted, 0);
  } finally {
    restore();
  }
  assert.equal(events.some((event) => event.method === "DELETE"), false);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_attachments").get().n, 1);
});

test("orphan sweep reclaims a consumed row left by an interrupted cleanup", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  const created = Date.now() - 3 * 60 * 60 * 1000;
  insertAttachment(sqlite, {
    id: "att-1", storage_key: key("1"), created_at: created,
    job_id: "job-1", consumed_at: Date.now() - 2 * 60 * 60 * 1000,
  });
  const events = [];
  const restore = stubStorage(events);
  try {
    const result = await cleanupOrphanOutboundAttachments({ ...storageEnv, DB: db });
    assert.equal(result.deleted, 1);
  } finally {
    restore();
  }
  assert.ok(events.some((event) => event.method === "DELETE"));
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_attachments").get().n, 0);
});
