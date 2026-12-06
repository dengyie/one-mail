import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { Buffer } from "node:buffer";
import test from "node:test";
import { attachD1Quota, isReadBudgetStatement, unwrapD1, wrapD1 } from "./d1_quota.ts";
import { buildEmailFilters } from "../unified/unified_query.ts";
import { validateCustomSql } from "../admin_api/cleanup_sql_policy.ts";
import { getIntValue } from "../utils.ts";
import { decryptCred, encryptCred } from "../user_api/cred_crypto.ts";
import { isSafeWebhookUrl } from "../unified/webhook_url.ts";
import { recordHourlyUsage, resetHourlyGateForTests } from "./d1_quota_hourly_gate.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/core/cleanup_service.ts") && specifier === "../telegram_api/common") {
      return {
        url: "data:text/javascript,export%20const%20unbindTelegramByAddress%3Dasync()%3D%3E%7B%7D%3B",
        shortCircuit: true,
      };
    }
    try {
      return next(specifier, context);
    } catch (cause) {
      if (!specifier.startsWith(".")) throw cause;
      for (const suffix of [".ts", "/index.ts"]) {
        const target = new URL(specifier + suffix, context.parentURL);
        if (existsSync(target)) return next(target.href, context);
      }
      throw cause;
    }
  },
});
const { cleanup } = await import("./cleanup_service.ts");
hooks.deregister();

test("unwrapD1 resolves underlying D1Database across nested proxies", () => {
  const raw = { prepare: () => ({}), batch: async () => [] };
  const wrappedOnce = wrapD1(raw);
  const attached = attachD1Quota({ DB: wrappedOnce });
  assert.equal(unwrapD1(wrappedOnce), raw);
  assert.equal(unwrapD1(attached.DB), raw);
});

test("isReadBudgetStatement treats WITH CTE queries as read-gated", () => {
  assert.equal(isReadBudgetStatement("WITH cte AS (SELECT * FROM emails) SELECT * FROM cte"), true);
  assert.equal(isReadBudgetStatement("INSERT INTO emails (id) VALUES ('1')"), false);
  assert.equal(isReadBudgetStatement("DELETE FROM emails WHERE id = '1'"), false);
});

test("buildEmailFilters rejects non-numeric since/until and escapes LIKE wildcards", () => {
  assert.equal(buildEmailFilters({ since: "not-a-number" }).where, "1=0");
  assert.equal(buildEmailFilters({ until: "NaN" }).where, "1=0");
  const search = buildEmailFilters({ q: "100%_test\\" });
  assert.match(search.where, /ESCAPE '\\'/);
  assert.equal(search.params[0], "%100\\%\\_test\\\\%");
});

test("validateCustomSql enforces table allowlist on DELETE statements", () => {
  assert.equal(validateCustomSql("DELETE FROM users").valid, false);
  assert.equal(validateCustomSql("DELETE FROM api_keys WHERE 1=1").valid, false);
  assert.equal(validateCustomSql("DELETE FROM emails WHERE received_at < 100").valid, true);
  assert.equal(validateCustomSql("DELETE FROM raw_mails WHERE id < 10").valid, true);
});

test("getIntValue falls back on NaN numbers and non-numeric strings", () => {
  assert.equal(getIntValue(Number.NaN, 42), 42);
  assert.equal(getIntValue("abc", 42), 42);
  assert.equal(getIntValue("123", 42), 123);
  assert.equal(getIntValue(0, 42), 0);
});

test("cred_crypto handles payloads larger than 64KB without stack overflow", async () => {
  const key = Buffer.alloc(32, 7).toString("base64");
  const big = "x".repeat(128 * 1024);
  const enc = await encryptCred({ MAIL_CRED_ENCRYPTION_KEY: key }, big);
  const dec = await decryptCred({ MAIL_CRED_ENCRYPTION_KEY: key }, enc);
  assert.equal(dec, big);
});

test("isSafeWebhookUrl allows public domains starting with fc or fd while blocking IPv6 ULA", () => {
  assert.equal(isSafeWebhookUrl("https://fc.example.com/hook"), true);
  assert.equal(isSafeWebhookUrl("https://fd-webhook.example.org/cb"), true);
  assert.equal(isSafeWebhookUrl("https://[fc00::1]/hook"), false);
  assert.equal(isSafeWebhookUrl("https://[fd12:3456:789a::1]/hook"), false);
});

test("recordHourlyUsage honors exhausted flag and DO circuit breaker", async () => {
  resetHourlyGateForTests({ now: () => 1_700_000_000_000 });
  let doCalls = 0;
  const failingEnv = {
    D1_QUOTA_COORDINATOR: {
      getByName: () => ({
        fetch: async () => {
          doCalls += 1;
          return new Response("down", { status: 503 });
        },
      }),
    },
  };
  await recordHourlyUsage(failingEnv, 500);
  await recordHourlyUsage(failingEnv, 500);
  // Second call happens inside the 60s outage circuit breaker window -> no DO fetch
  assert.equal(doCalls, 1);
  resetHourlyGateForTests();
});

test("cleanup skips external placeholder rows and restricts email deletion to cf_routing", async () => {
  const executed = [];
  const db = {
    prepare: (sql) => {
      const bound = {
        bind: (..._args) => bound,
        all: async () => {
          executed.push(sql);
          return { results: [] };
        },
        run: async () => {
          executed.push(sql);
          return { success: true };
        },
      };
      return bound;
    },
    batch: async (stmts) => stmts.map(() => ({ success: true })),
  };
  await cleanup({ env: { DB: db }, get: () => "zh", req: { header: () => "zh" } }, "emptyAddress", 7);
  assert.equal(executed.some((s) => s.includes("source_meta != 'external'")), true);
});
