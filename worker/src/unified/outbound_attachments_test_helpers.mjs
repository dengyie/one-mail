import { Hono } from "hono";
import { DatabaseSync } from "node:sqlite";

import { deleteOutboundAttachment, uploadOutboundAttachment } from "./outbound_attachments.ts";

export const storageEnv = {
  ATTACHMENT_STORAGE_URL: "https://storage.example/_one_mail_attachment_storage",
  ATTACHMENT_STORAGE_TOKEN: "t".repeat(32),
};
export const userId = 7;
export const key = (suffix) => `unified/${String(suffix).padEnd(43, "a").slice(0, 43)}`;
export const MiB = 1024 * 1024;

export function appForUpload() {
  const app = new Hono();
  app.use("/*", async (c, next) => {
    c.set("userPayload", { user_id: userId });
    await next();
  });
  app.post("/api/outbound_attachments", uploadOutboundAttachment);
  return app;
}

export function appForDelete(user = userId) {
  const app = new Hono();
  app.use("/*", async (c, next) => {
    c.set("userPayload", { user_id: user });
    await next();
  });
  app.delete("/api/outbound_attachments/:id", deleteOutboundAttachment);
  return app;
}

export function uploadDb({ pending = { count: 0, total: 0 }, gcChanges = 1, insertChanges = 1, insertFails = false } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            first: async () => pending,
            run: async () => {
              if (/INSERT INTO attachment_gc/.test(sql)) return { meta: { changes: gcChanges } };
              if (insertFails) throw new Error("D1 insert failed");
              if (/INSERT INTO outbound_attachments/.test(sql)) return { meta: { changes: insertChanges } };
              return { meta: { changes: 1 }, success: true };
            },
          };
        },
      };
    },
  };
}

export function stubStorage(events, { failDeletes = false } = {}) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    events.push({ method: init.method, url: String(url) });
    if (init.method === "DELETE" && failDeletes) throw new Error("storage unavailable");
    return new Response(null, { status: 204 });
  };
  return () => { globalThis.fetch = originalFetch; };
}

const ATTACHMENT_TABLE = `CREATE TABLE outbound_attachments (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, storage_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL,
  created_at INTEGER NOT NULL, job_id TEXT, consumed_at INTEGER
);`;

const GSD = `CREATE TABLE attachment_gc (
  storage_key TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);`;

const JOB_TABLE = `CREATE TABLE outbound_mail_jobs (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL,
  subject TEXT NOT NULL, body_text TEXT, body_html TEXT, payload_json TEXT NOT NULL,
  request_hash TEXT NOT NULL, provider TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT, lease_until INTEGER, provider_message_id TEXT, last_error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER
);
CREATE UNIQUE INDEX idx_outbound_request_hash ON outbound_mail_jobs(account_id, request_hash);`;

export function sqliteDb(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(`${JOB_TABLE}\n${ATTACHMENT_TABLE}\n${GSD}`);
  const db = {
    prepare(sql) {
      const stmt = {
        sql,
        params: [],
        bind(...values) { stmt.params = values; return stmt; },
        async first(column) {
          const row = sqlite.prepare(sql).get(...stmt.params);
          return (column ? row?.[column] : row) ?? null;
        },
        async all() { return { success: true, results: sqlite.prepare(sql).all(...stmt.params) }; },
        async run() { return { success: true, meta: sqlite.prepare(sql).run(...stmt.params) }; },
        runInBatch() { return { success: true, meta: sqlite.prepare(sql).run(...stmt.params) }; },
      };
      return stmt;
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.runInBatch());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { sqlite, db };
}

export const insertAttachment = (sqlite, row) => sqlite.prepare(
  `INSERT INTO outbound_attachments (id, user_id, storage_key, name, mime_type, size, created_at, job_id, consumed_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
).run(
  row.id, row.user_id ?? userId, row.storage_key, row.name ?? "file.txt", row.mime_type ?? "text/plain",
  row.size ?? 10, row.created_at ?? Date.now(), row.job_id ?? null, row.consumed_at ?? null,
);
