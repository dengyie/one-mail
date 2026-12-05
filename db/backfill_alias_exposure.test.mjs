import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// CI runs on Ubuntu where `python3` is a real binary; a developer shell may only
// expose a wrapper that Windows spawn cannot execute, so allow an override.
const PYTHON = process.env.PYTHON || "python3";
const SCRIPT = fileURLToPath(new URL("./backfill_alias_exposure.py", import.meta.url));

function startServer(handler) {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      const result = handler({ method: req.method, url: req.url, body, headers: req.headers });
      res.writeHead(result.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(result.json ?? {}));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function runScript(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(PYTHON, [SCRIPT, ...args], {
      env: { ...process.env, ONE_MAIL_ADMIN_PW: "test-password", ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function quotaJson(writePct = 5, readPct = 5) {
  return {
    d1Quotas: [
      { shard_id: "primary", utc_date: "2026-12-07", rows_read_pct: readPct, rows_written_pct: writePct },
      { shard_id: "shard1", utc_date: "2026-12-07", rows_read_pct: 0, rows_written_pct: 0 },
    ],
  };
}

function batch(rows, hasMore, done, nextCursor = rows ? String(rows) : null) {
  return {
    processed: rows,
    updated: rows,
    alias_hits: rows,
    next_cursor: nextCursor,
    has_more: hasMore,
    done,
    shards: {},
    degraded: [],
  };
}

test("walks every page, advancing the local cursor and finishing", async () => {
  const pageSizes = { "": 2, "2": 2, "4": 1 };
  const calls = [];
  const { server, baseUrl } = await startServer(({ method, url, body }) => {
    calls.push({ method, url, body });
    if (url === "/admin/d1_quota") return { json: quotaJson() };
    const size = pageSizes[body.cursor];
    assert.notEqual(size, undefined, `unexpected cursor ${body.cursor}`);
    const hasMore = body.cursor !== "4";
    const next = body.cursor === "" ? "2" : body.cursor === "2" ? "4" : "5";
    return { json: batch(size, hasMore, !hasMore, next) };
  });
  const dir = mkdtempSync(join(tmpdir(), "alias-backfill-"));
  const statePath = join(dir, "state.json");
  try {
    const result = await runScript(
      ["--base-url", baseUrl, "--state", statePath, "--page", "2", "--max-rows", "100", "--sleep", "0"],
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /"status": "done"/);
    const posts = calls.filter((call) => call.method === "POST");
    assert.equal(posts.length, 3);
    assert.deepEqual(posts.map((call) => call.body.cursor), ["", "2", "4"]);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state.done, true);
    assert.equal(state.processed_total, 5);
    assert.equal(state.updated_total, 5);
    assert.equal(state.local_cursor, "5");
  } finally {
    server.close();
  }
});

test("refuses to write when the primary database is over the write ceiling", async () => {
  const calls = [];
  const { server, baseUrl } = await startServer(({ method, url, body }) => {
    calls.push({ method, url, body });
    return { json: quotaJson(90, 10) };
  });
  const dir = mkdtempSync(join(tmpdir(), "alias-backfill-"));
  try {
    const result = await runScript(
      ["--base-url", baseUrl, "--state", join(dir, "state.json"), "--max-rows", "100"],
    );
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stdout, /"status": "quota_blocked"/);
    assert.equal(calls.filter((call) => call.method === "POST").length, 0);
  } finally {
    server.close();
  }
});

test("retries a degraded shard once with the same cursor and then succeeds", async () => {
  let attempts = 0;
  const posts = [];
  const { server, baseUrl } = await startServer(({ method, url, body }) => {
    if (url === "/admin/d1_quota") return { json: quotaJson() };
    posts.push(body);
    attempts += 1;
    if (attempts === 1) {
      return {
        json: {
          processed: 2,
          updated: 2,
          alias_hits: 1,
          next_cursor: "2",
          has_more: true,
          done: false,
          shards: {},
          degraded: ["shard1"],
        },
      };
    }
    return { json: { ...batch(1, false, true), next_cursor: "3" } };
  });
  const dir = mkdtempSync(join(tmpdir(), "alias-backfill-"));
  const statePath = join(dir, "state.json");
  try {
    const result = await runScript(
      ["--base-url", baseUrl, "--state", statePath, "--max-rows", "100", "--sleep", "0"],
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[0], posts[1], "retry must replay the same cursor payload");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state.done, true);
    assert.equal(state.processed_total, 3);
  } finally {
    server.close();
  }
});

test("resumes from a saved cursor and shard map", async () => {
  let seen = null;
  const { server, baseUrl } = await startServer(({ method, url, body }) => {
    if (url === "/admin/d1_quota") return { json: quotaJson() };
    seen = body;
    return { json: { ...batch(1, false, true), next_cursor: "9" } };
  });
  const dir = mkdtempSync(join(tmpdir(), "alias-backfill-"));
  const statePath = join(dir, "state.json");
  writeFileSync(
    statePath,
    JSON.stringify({
      local_cursor: "8",
      shards: { shard1: "7" },
      processed_total: 40,
      updated_total: 40,
      alias_hits_total: 12,
      done: false,
    }),
  );
  try {
    const result = await runScript(
      ["--base-url", baseUrl, "--state", statePath, "--max-rows", "100", "--sleep", "0"],
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(seen.cursor, "8");
    assert.deepEqual(seen.shards, { shard1: "7" });
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state.processed_total, 41);
    assert.equal(state.done, true);
  } finally {
    server.close();
  }
});

test("stops at the row cap and keeps the cursor for the next run", async () => {
  const { server, baseUrl } = await startServer(({ method, url, body }) => {
    if (url === "/admin/d1_quota") return { json: quotaJson() };
    const size = 2;
    return { json: batch(size, true, false) };
  });
  const dir = mkdtempSync(join(tmpdir(), "alias-backfill-"));
  const statePath = join(dir, "state.json");
  try {
    const result = await runScript(
      ["--base-url", baseUrl, "--state", statePath, "--page", "2", "--max-rows", "4", "--sleep", "0"],
    );
    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stdout, /"status": "capped"/);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state.done, false);
    assert.equal(state.processed_total, 4);
  } finally {
    server.close();
  }
});
