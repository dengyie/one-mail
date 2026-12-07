import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";

// send_mail_api value-imports the mail runtimes; their import-time Cloudflare
// bindings (cloudflare:sockets) do not exist under node. Only enqueueExternalSend
// is under test, so the runtimes are replaced with inert stubs.
const stubs = {
  "worker-mailer": "export class WorkerMailer{}",
  "resend": "export class Resend{}",
  "mimetext": "export const createMimeMessage=()=>({});",
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (stubs[specifier]) {
      return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
    }
    try { return next(specifier, context); }
    catch (cause) {
      if (!specifier.startsWith(".")) throw cause;
      for (const suffix of [".ts", "/index.ts"]) {
        const target = new URL(specifier + suffix, context.parentURL);
        if (existsSync(target)) return next(target.href);
      }
      throw cause;
    }
  },
});
const { enqueueExternalSend } = await import(new URL("./send_mail_api.ts", import.meta.url).href);
hooks.deregister();

const key = "unified/" + "k".repeat(43);
const userId = 7;
const attachmentId = "00000000-0000-4000-8000-000000000001";

const body = (attachments) => ({
  account_id: "acc-1",
  from_addr: "me@qq.com",
  to_mail: "someone@example.com",
  subject: "Hello",
  content: "Hi there",
  is_html: false,
  ...(attachments ? { attachments } : {}),
});

const account = (source = "imap_qq") => ({
  id: "acc-1",
  source,
  username: "me@qq.com",
  enabled: 1,
  can_send: 1,
});

const resolvedRow = () => ({
  id: attachmentId,
  storage_key: key,
  name: "report.txt",
  mime_type: "text/plain",
  size: 10,
  job_id: null,
  consumed_at: null,
});

/**
 * Fake D1 that models the atomic enqueue batch: `batch` receives the prepared
 * statements (exposed via `.sql`/`.params`) and returns per-statement results,
 * while `.first()` switches to `winner` after the batch has run, mirroring the
 * "lose the race, re-read the winner" flow in enqueueExternalSend.
 */
function fakeDb({
  source = "imap_qq",
  existing = null,
  winner = null,
  attachmentRows = [],
  batchResults = null,
  batchThrows = null,
} = {}) {
  const calls = [];
  let batchAttempted = false;
  const db = {
    calls,
    prepare(sql) {
      const stmt = {
        sql,
        params: [],
        bind(...params) {
          stmt.params = params;
          calls.push({ sql, params, kind: "bind" });
          return stmt;
        },
        first: async () => {
          calls.push({ sql, params: stmt.params, kind: "first" });
          if (/FROM settings/.test(sql)) return null;
          if (/FROM user_mail_accounts/.test(sql)) return account(source);
          if (/FROM outbound_mail_jobs/.test(sql) && /request_hash = \?/.test(sql)) {
            return batchAttempted ? winner : existing;
          }
          return null;
        },
        all: async () => {
          calls.push({ sql, params: stmt.params, kind: "all" });
          return { results: attachmentRows };
        },
        run: async () => {
          calls.push({ sql, params: stmt.params, kind: "run" });
          if (/DELETE FROM gmail_reroute_idempotency/.test(sql)) return { meta: { changes: 1 } };
          return { meta: { changes: 1 }, success: true };
        },
      };
      return stmt;
    },
    async batch(statements) {
      batchAttempted = true;
      for (const statement of statements) {
        calls.push({ sql: statement.sql, params: statement.params, kind: "batch" });
      }
      if (batchThrows) throw batchThrows;
      if (batchResults) return batchResults;
      return statements.map(() => ({ meta: { changes: 1 } }));
    },
  };
  return db;
}

function contextFor(db) {
  return {
    env: { DB: db, DEFAULT_LANG: "en" },
    req: {
      json: async () => null,
      raw: { headers: new Headers(), cf: undefined, signal: new AbortController().signal },
    },
    get: () => undefined,
    json: (value, status = 200) => new Response(JSON.stringify(value), {
      status, headers: { "content-type": "application/json" },
    }),
    text: (value, status = 200) => new Response(value, { status }),
  };
}

const enqueueWith = (db, payload, options) => enqueueExternalSend(contextFor(db), userId, payload, options);

test("enqueue resolves attachments server-side and never returns storage keys", async () => {
  const db = fakeDb({ attachmentRows: [resolvedRow()] });
  const response = await enqueueWith(db, body([{ id: attachmentId }]));
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.equal(json.status, "queued");
  assert.equal(JSON.stringify(json).includes("storage_key"), false);
  assert.equal(JSON.stringify(json).includes(key), false);

  const resolve = db.calls.find((call) => call.kind === "all");
  assert.match(resolve.sql, /user_id = \?/);
  assert.equal(resolve.params[0], userId);

  // Job insert and binding are one atomic batch, insert statement first.
  const batchCalls = db.calls.filter((call) => call.kind === "batch");
  assert.ok(batchCalls.length >= 2, "expected the enqueue batch to carry the insert and the bind");
  const insert = batchCalls[0];
  const bind = batchCalls[1];
  assert.match(insert.sql, /INSERT INTO outbound_mail_jobs/);
  assert.match(insert.sql, /WHERE \(SELECT COUNT\(\*\) FROM outbound_attachments/);
  assert.match(bind.sql, /UPDATE outbound_attachments SET job_id = \?/);
  assert.match(bind.sql, /EXISTS \(SELECT 1 FROM outbound_mail_jobs WHERE id = \?\)/);
  assert.equal(bind.params[0], insert.params[0]);

  const payload = JSON.parse(insert.params[7]);
  assert.deepEqual(payload.attachments, [{
    id: attachmentId,
    name: "report.txt",
    mime_type: "text/plain",
    size: 10,
    storage_key: key,
  }]);
});

test("a replay of an already-queued request with attachments is not re-resolved", async () => {
  const db = fakeDb({ existing: { id: "job-old", status: "succeeded" } });
  const response = await enqueueWith(db, body([{ id: attachmentId }]));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "already_sent", job_id: "job-old" });
  // The bound attachment rows would fail a `job_id IS NULL` check; the replay
  // must short-circuit before that lookup.
  assert.equal(db.calls.some((call) => call.kind === "all"), false);
  assert.equal(db.calls.some((call) => /INSERT INTO outbound_mail_jobs/.test(call.sql)), false);
});

test("an attachment owned by another user is rejected", async () => {
  const db = fakeDb({ attachmentRows: [] });
  const response = await enqueueWith(db, body([{ id: attachmentId }]));
  assert.equal(response.status, 400);
  assert.equal(db.calls.some((call) => call.kind === "batch"), false);
});

test("an attachment already bound to a job is rejected", async () => {
  const db = fakeDb({
    attachmentRows: [{ ...resolvedRow(), job_id: "job-old" }],
  });
  const response = await enqueueWith(db, body([{ id: attachmentId }]));
  assert.equal(response.status, 400);
  assert.equal(db.calls.some((call) => call.kind === "batch"), false);
});

test("graph_outlook and agently reject attachments with a clear message", async () => {
  for (const source of ["graph_outlook", "agently"]) {
    const db = fakeDb({ source });
    const response = await enqueueWith(db, body([{ id: attachmentId }]));
    assert.equal(response.status, 400);
    assert.match(await response.text(), /attachments are not supported for this account provider yet/);
    assert.equal(db.calls.some((call) => call.kind === "all"), false);
  }
});

test("a lost binding race is reported as a replay when the winner already queued the job", async () => {
  const db = fakeDb({
    winner: { id: "job-winner", status: "pending" },
    attachmentRows: [resolvedRow()],
    batchResults: [{ meta: { changes: 0 } }, { meta: { changes: 0 } }, { meta: { changes: 0 } }],
  });
  const response = await enqueueWith(db, body([{ id: attachmentId }]));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "queued", job_id: "job-winner" });
  // Nothing was inserted: the batch must not have created a job row separately.
  assert.equal(db.calls.filter((call) => call.kind === "run" && /INSERT INTO outbound_mail_jobs/.test(call.sql)).length, 0);
});

test("a unique-index conflict on the job insert rolls back and replays the winner", async () => {
  const db = fakeDb({
    winner: { id: "job-winner", status: "processing" },
    attachmentRows: [resolvedRow()],
    batchThrows: new Error("UNIQUE constraint failed: outbound_mail_jobs.account_id, outbound_mail_jobs.request_hash"),
  });
  const response = await enqueueWith(db, body([{ id: attachmentId }]));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "queued", job_id: "job-winner" });
});

test("a failed attachment resolution hands the idempotency key back", async () => {
  const db = fakeDb({ attachmentRows: [] });
  const response = await enqueueWith(db, body([{ id: attachmentId }]), { idempotencyKey: "key-1" });
  assert.equal(response.status, 400);
  const release = db.calls.find((call) => /DELETE FROM gmail_reroute_idempotency/.test(call.sql));
  assert.ok(release, "the unfulfilled reservation must be released, not left to 409 later retries");
  assert.equal(release.params[0], `user:${userId}:key-1`);
});

test("a lost binding race with no winner releases the key and rejects with 400", async () => {
  const db = fakeDb({
    attachmentRows: [resolvedRow()],
    batchResults: [{ meta: { changes: 0 } }, { meta: { changes: 0 } }, { meta: { changes: 0 } }],
  });
  const response = await enqueueWith(db, body([{ id: attachmentId }]), { idempotencyKey: "key-2" });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /attachment is no longer available/);
  assert.ok(db.calls.some((call) => /DELETE FROM gmail_reroute_idempotency/.test(call.sql)));
});
