import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_OUTBOUND_ATTACHMENT_BYTES,
  newOutboundAttachmentKey,
} from "./outbound_attachments.ts";
import {
  appForDelete,
  appForUpload,
  insertAttachment,
  key,
  MiB,
  sqliteDb,
  storageEnv,
  stubStorage,
  uploadDb,
  userId,
} from "./outbound_attachments_test_helpers.mjs";

test("upload stores the object and returns no storage key", async () => {
  const db = uploadDb();
  const events = [];
  const restore = stubStorage(events);
  try {
    const response = await appForUpload().request("/api/outbound_attachments", {
      method: "POST",
      headers: { "content-length": "2", "x-one-mail-name": "x.txt", "x-one-mail-mime-type": "text/plain" },
      body: "ok",
    }, { ...storageEnv, DB: db });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.name, "x.txt");
    assert.equal(body.size, 2);
    assert.equal(body.mime_type, "text/plain");
    assert.match(body.id, /^[0-9a-f-]{36}$/);
    assert.equal("storage_key" in body, false);

    const put = events.find((event) => event.method === "PUT");
    assert.ok(put);
    const objectId = put.url.split("/").pop();
    assert.match(objectId, /^[A-Za-z0-9_-]{43}$/);
    const gcIndex = db.calls.findIndex((call) => /INSERT INTO attachment_gc/.test(call.sql));
    const rowIndex = db.calls.findIndex((call) => /INSERT INTO outbound_attachments/.test(call.sql));
    assert.ok(gcIndex >= 0 && rowIndex > gcIndex);
    const row = db.calls[rowIndex];
    assert.match(row.sql, /WHERE \(SELECT COUNT\(\*\) FROM outbound_attachments/);
    assert.equal(row.params[1], userId);
    assert.equal(row.params[2], `unified/${objectId}`);
  } finally {
    restore();
  }
});

test("upload decodes a percent-encoded filename and tolerates a bad escape", async () => {
  const events = [];
  const restore = stubStorage(events);
  try {
    const encoded = await appForUpload().request("/api/outbound_attachments", {
      method: "POST",
      headers: { "content-length": "2", "x-one-mail-name": encodeURIComponent("报告 2026.pdf"), "x-one-mail-mime-type": "application/pdf" },
      body: "ok",
    }, { ...storageEnv, DB: uploadDb() });
    assert.equal(encoded.status, 200);
    assert.equal((await encoded.json()).name, "报告 2026.pdf");

    const malformed = await appForUpload().request("/api/outbound_attachments", {
      method: "POST",
      headers: { "content-length": "2", "x-one-mail-name": "100%.pdf", "x-one-mail-mime-type": "application/pdf" },
      body: "ok",
    }, { ...storageEnv, DB: uploadDb() });
    assert.equal(malformed.status, 200);
    assert.equal((await malformed.json()).name, "100%.pdf");
  } finally {
    restore();
  }
});

test("upload rejects an over-long encoded filename instead of storing it", async () => {
  let fetchCalled = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalled = true; return new Response(null, { status: 204 }); };
  try {
    const response = await appForUpload().request("/api/outbound_attachments", {
      method: "POST",
      headers: { "content-length": "2", "x-one-mail-name": "a".repeat(1025) },
      body: "ok",
    }, { ...storageEnv, DB: uploadDb() });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /filename too long/);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("upload rejects a file over 10 MiB before storage access", async () => {
  let fetchCalled = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalled = true; return new Response(null, { status: 204 }); };
  try {
    const response = await appForUpload().request("/api/outbound_attachments", {
      method: "POST",
      headers: { "content-length": String(MAX_OUTBOUND_ATTACHMENT_BYTES + 1) },
      body: "x",
    }, { ...storageEnv, DB: uploadDb() });
    assert.equal(response.status, 413);
    const body = await response.json();
    assert.equal(body.code, "attachment_too_large");
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("upload fails closed when attachment storage is not configured", async () => {
  const response = await appForUpload().request("/api/outbound_attachments", {
    method: "POST",
    headers: { "content-length": "2" },
    body: "ok",
  }, { DB: uploadDb() });
  assert.equal(response.status, 503);
});

test("upload returns 503 with retry-after when the GC row cannot be claimed", async () => {
  let fetchCalled = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalled = true; return new Response(null, { status: 204 }); };
  try {
    const response = await appForUpload().request("/api/outbound_attachments", {
      method: "POST",
      headers: { "content-length": "2" },
      body: "ok",
    }, { ...storageEnv, DB: uploadDb({ gcChanges: 0 }) });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "10");
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("upload enforces the 20-file pending quota as 429", async () => {
  const response = await appForUpload().request("/api/outbound_attachments", {
    method: "POST",
    headers: { "content-length": "2" },
    body: "ok",
  }, { ...storageEnv, DB: uploadDb({ pending: { count: 20, total: 0 } }) });
  assert.equal(response.status, 429);
  assert.equal((await response.json()).code, "pending_quota_exceeded");
});

test("upload enforces the 60 MiB pending-byte quota as 429", async () => {
  const response = await appForUpload().request("/api/outbound_attachments", {
    method: "POST",
    headers: { "content-length": "2" },
    body: "ok",
  }, { ...storageEnv, DB: uploadDb({ pending: { count: 0, total: 60 * MiB - 1 } }) });
  assert.equal(response.status, 429);
  assert.equal((await response.json()).code, "pending_quota_exceeded");
});

test("upload deletes the object when the pending quota is lost to a concurrent upload", async () => {
  const events = [];
  const restore = stubStorage(events);
  try {
    const response = await appForUpload().request("/api/outbound_attachments", {
      method: "POST",
      headers: { "content-length": "2" },
      body: "ok",
    }, { ...storageEnv, DB: uploadDb({ insertChanges: 0 }) });
    assert.equal(response.status, 429);
    assert.deepEqual((await response.json()).code, "pending_quota_exceeded");
    assert.ok(events.some((event) => event.method === "PUT"));
    assert.ok(events.some((event) => event.method === "DELETE"));
  } finally {
    restore();
  }
});

test("upload deletes the object when the D1 row cannot be written", async () => {
  const events = [];
  const restore = stubStorage(events);
  try {
    const response = await appForUpload().request("/api/outbound_attachments", {
      method: "POST",
      headers: { "content-length": "2" },
      body: "ok",
    }, { ...storageEnv, DB: uploadDb({ insertFails: true }) });
    assert.equal(response.status, 503);
    assert.ok(events.some((event) => event.method === "PUT"));
    assert.ok(events.some((event) => event.method === "DELETE"));
  } finally {
    restore();
  }
});

test("generated keys are opaque, unique, and match the storage key contract", () => {
  const first = newOutboundAttachmentKey();
  const second = newOutboundAttachmentKey();
  assert.notEqual(first, second);
  assert.match(first, /^unified\/[A-Za-z0-9_-]{43}$/);
});

test("delete removes the owner's unbound draft and its object", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1") });
  const events = [];
  const restore = stubStorage(events);
  try {
    const response = await appForDelete().request("/api/outbound_attachments/att-1", { method: "DELETE" }, { ...storageEnv, DB: db });
    assert.equal(response.status, 204);
  } finally {
    restore();
  }
  assert.ok(events.some((event) => event.method === "DELETE"));
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_attachments").get().n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM attachment_gc").get().n, 0);
});

test("delete of another user's draft is a 204 no-op", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1"), user_id: userId });
  const events = [];
  const restore = stubStorage(events);
  try {
    const response = await appForDelete(userId + 1).request("/api/outbound_attachments/att-1", { method: "DELETE" }, { ...storageEnv, DB: db });
    assert.equal(response.status, 204);
  } finally {
    restore();
  }
  assert.equal(events.some((event) => event.method === "DELETE"), false);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_attachments").get().n, 1);
});

test("delete of an already-bound draft is a 204 no-op and keeps the object", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1"), job_id: "job-1" });
  const events = [];
  const restore = stubStorage(events);
  try {
    const response = await appForDelete().request("/api/outbound_attachments/att-1", { method: "DELETE" }, { ...storageEnv, DB: db });
    assert.equal(response.status, 204);
  } finally {
    restore();
  }
  assert.equal(events.some((event) => event.method === "DELETE"), false);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_attachments").get().n, 1);
});

test("delete returns 503 and keeps the row and GC fallback when the object cannot be removed", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1") });
  const events = [];
  const restore = stubStorage(events, { failDeletes: true });
  try {
    const response = await appForDelete().request("/api/outbound_attachments/att-1", { method: "DELETE" }, { ...storageEnv, DB: db });
    assert.equal(response.status, 503);
  } finally {
    restore();
  }
  const row = sqlite.prepare("SELECT job_id, consumed_at FROM outbound_attachments WHERE id = 'att-1'").get();
  assert.equal(row.job_id, null);
  assert.ok(row.consumed_at !== null);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM attachment_gc").get().n, 1);
});

test("delete treats a 404 from storage as already deleted and retires both rows", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1") });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 404 });
  try {
    const response = await appForDelete().request("/api/outbound_attachments/att-1", { method: "DELETE" }, { ...storageEnv, DB: db });
    assert.equal(response.status, 204);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_attachments").get().n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM attachment_gc").get().n, 0);
});

test("delete returns 503 without touching storage when the row cannot be read", async (t) => {
  const { db } = sqliteDb(t);
  db.prepare = () => { throw new Error("D1 read unavailable"); };
  const events = [];
  const restore = stubStorage(events);
  try {
    const response = await appForDelete().request("/api/outbound_attachments/att-1", { method: "DELETE" }, { ...storageEnv, DB: db });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "30");
  } finally {
    restore();
  }
  assert.equal(events.length, 0);
});

test("delete keeps the GC row when the final row cleanup fails", async (t) => {
  const { sqlite, db } = sqliteDb(t);
  insertAttachment(sqlite, { id: "att-1", storage_key: key("1") });
  const events = [];
  const restore = stubStorage(events);
  const realBatch = db.batch;
  db.batch = async () => { throw new Error("D1 batch failed"); };
  try {
    const response = await appForDelete().request("/api/outbound_attachments/att-1", { method: "DELETE" }, { ...storageEnv, DB: db });
    assert.equal(response.status, 503);
  } finally {
    db.batch = realBatch;
    restore();
  }
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM attachment_gc").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_attachments").get().n, 1);
});
