import assert from "node:assert/strict";
import test from "node:test";

import { checkRowAccess, resolveScopedEmailFilter } from "./auth_scope.ts";

const userAuth = (userId, isAdmin = false) => ({
  userPayload: { user_id: userId, user_email: `u${userId}@example.test`, exp: 9999999999, iat: 1 },
  isAdmin,
  userRole: isAdmin ? "admin" : "user",
});

const makeContext = ({ auth, apiKey, addressAuth, accountOwners = {}, nativeAddressOwners = {} } = {}) => ({
  get(key) {
    if (key === "unifiedUserAuth") return auth;
    if (key === "apiKey") return apiKey;
    if (key === "addressAuth") return addressAuth;
    return undefined;
  },
  env: {
    DB: {
      prepare(sql) {
        let binds = [];
        return {
          bind(...args) {
            binds = args;
            return this;
          },
          async first(column) {
            assert.match(sql, /user_mail_accounts/);
            const [accountId, accountUserId, source, addressUserId, toAddr] = binds;
            const ownsAccount = accountOwners[accountId] === accountUserId;
            const ownsNativeAddress = source === "cf_routing"
              && (nativeAddressOwners[toAddr] ?? []).includes(addressUserId);
            const allowed = ownsAccount || ownsNativeAddress ? 1 : 0;
            return column ? allowed : { allowed };
          },
        };
      },
    },
  },
});

test("non-admin query uses indexed account/address UNION ownership sets", async () => {
  const c = makeContext({ auth: userAuth(42) });
  const filter = await resolveScopedEmailFilter(c, { source: "imap_gmail", unread: "1" });

  assert.match(filter.where, /source = \?/);
  assert.match(filter.where, /emails\.id IN \(/);
  assert.match(filter.where, /WHERE e_ext\.account_id IN/);
  assert.match(filter.where, /SELECT uma\.id FROM user_mail_accounts uma/);
  assert.match(filter.where, /uma\.user_id = \?/);
  assert.match(filter.where, /WHERE e_nat\.source = 'cf_routing'/);
  assert.match(filter.where, /AND e_nat\.to_addr COLLATE NOCASE IN/);
  assert.match(filter.where, /SELECT a\.name FROM users_address ua/);
  assert.match(filter.where, /source_meta != 'external'/);
  assert.doesNotMatch(filter.where, /enabled\s*=\s*1/);
  // Regression: the list scope must not become correlated against each email row,
  // otherwise D1/SQLite falls back to scanning emails instead of using account/to_addr indexes.
  assert.doesNotMatch(filter.where, /uma\.id\s*=\s*e_ext\.account_id/);
  assert.doesNotMatch(filter.where, /a\.name\s*=\s*e_nat\.to_addr/);
  assert.deepEqual(filter.params, ["imap_gmail", 42, 42]);

  // Verify with real SQLite EXPLAIN QUERY PLAN that no full SCAN TABLE emails occurs.
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../../../db/schema.sql", import.meta.url), "utf8"));
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT count(*) FROM emails WHERE ${filter.where}`).all(...filter.params);
  const details = plan.map((r) => r.detail);
  assert.equal(details.some((d) => /\bSCAN emails\b/.test(d)), false, `unexpected full table scan: ${details.join(" | ")}`);
  db.close();
});

test("admin user keeps business filters without tenant ownership predicate", async () => {
  const c = makeContext({ auth: userAuth(1, true) });
  const filter = await resolveScopedEmailFilter(c, { account_id: "acct-1" });

  assert.equal(filter.where, "1=1 AND account_id = ?");
  assert.deepEqual(filter.params, ["acct-1"]);
  assert.doesNotMatch(filter.where, /user_mail_accounts/);
});

test("non-admin user querying domain catch-all fails closed", async () => {
  const c = makeContext({ auth: userAuth(42, false) });
  const filter = await resolveScopedEmailFilter(c, { domain: "mangoqwq.com" });
  assert.deepEqual(filter, { where: "0=1", params: [] });
});

test("admin user querying domain catch-all succeeds", async () => {
  const c = makeContext({ auth: userAuth(1, true) });
  const filter = await resolveScopedEmailFilter(c, { domain: "mangoqwq.com" });
  assert.match(filter.where, /source = 'cf_routing'/);
  assert.match(filter.where, /to_addr COLLATE NOCASE LIKE \?/);
  assert.deepEqual(filter.params, ["%@mangoqwq.com"]);
  assert.doesNotMatch(filter.where, /user_mail_accounts/);
});

test("admin context without userPayload (x-admin-auth) querying domain catch-all succeeds", async () => {
  const c = makeContext({ auth: { userPayload: null, isAdmin: true, userRole: "admin" } });
  const filter = await resolveScopedEmailFilter(c, { domain: "mangoqwq.com" });
  assert.match(filter.where, /source = 'cf_routing'/);
  assert.match(filter.where, /to_addr COLLATE NOCASE LIKE \?/);
  assert.deepEqual(filter.params, ["%@mangoqwq.com"]);
});

test("readonly API key querying domain fails closed", async () => {
  const c = makeContext({
    apiKey: {
      role: "readonly",
      allowed_sources: null,
      allowed_accounts: null,
    },
  });
  const filter = await resolveScopedEmailFilter(c, { domain: "mangoqwq.com" });
  assert.deepEqual(filter, { where: "0=1", params: [] });
});

test("admin API key querying domain succeeds", async () => {
  const c = makeContext({
    apiKey: {
      role: "admin",
      allowed_sources: null,
      allowed_accounts: null,
    },
  });
  const filter = await resolveScopedEmailFilter(c, { domain: "mangoqwq.com" });
  assert.match(filter.where, /source = 'cf_routing'/);
  assert.match(filter.where, /to_addr COLLATE NOCASE LIKE \?/);
  assert.deepEqual(filter.params, ["%@mangoqwq.com"]);
});

test("readonly API key keeps source/account whitelist scoping", async () => {
  const c = makeContext({
    apiKey: {
      role: "readonly",
      allowed_sources: '["imap_qq"]',
      allowed_accounts: '["acct-a"]',
    },
  });
  const filter = await resolveScopedEmailFilter(c, {});

  assert.match(filter.where, /source = \?/);
  assert.match(filter.where, /account_id = \?/);
  assert.deepEqual(filter.params, ["imap_qq", "acct-a"]);
});

test("missing verified auth context fails closed", async () => {
  const filter = await resolveScopedEmailFilter(makeContext(), {});
  assert.deepEqual(filter, { where: "0=1", params: [] });
});

test("external row access follows account_id owner, not to_addr", async () => {
  const c = makeContext({
    auth: userAuth(10),
    accountOwners: { "acct-owned": 10, "acct-other": 20 },
    nativeAddressOwners: { "shared@example.test": [10] },
  });

  assert.equal(await checkRowAccess(c, {
    source: "imap_gmail",
    account_id: "acct-owned",
    to_addr: "alias-that-does-not-match@gmail.test",
  }), true);

  // Same to_addr is a native address owned by user 10, but the external account belongs
  // to user 20. to_addr must not be able to grant external-mail access.
  assert.equal(await checkRowAccess(c, {
    source: "imap_gmail",
    account_id: "acct-other",
    to_addr: "shared@example.test",
  }), false);
});

test("native cf_routing row access follows bound site address", async () => {
  const c = makeContext({
    auth: userAuth(10),
    nativeAddressOwners: {
      "owned@mango.test": [10],
      "other@mango.test": [20],
    },
  });

  assert.equal(await checkRowAccess(c, {
    source: "cf_routing",
    account_id: "owned@mango.test",
    to_addr: "owned@mango.test",
  }), true);
  assert.equal(await checkRowAccess(c, {
    source: "cf_routing",
    account_id: "other@mango.test",
    to_addr: "other@mango.test",
  }), false);
});

test("admin row access bypasses business ownership but anonymous context never does", async () => {
  assert.equal(await checkRowAccess(makeContext({ auth: userAuth(1, true) }), {
    source: "imap_gmail",
    account_id: "any",
    to_addr: "any@example.test",
  }), true);

  assert.equal(await checkRowAccess(makeContext(), {
    source: "imap_gmail",
    account_id: "any",
    to_addr: "any@example.test",
  }), false);
});

test("addressAuth scopes email query strictly to its own to_addr", async () => {
  const c = makeContext({
    addressAuth: { address: "bot@dengyie.tech", address_id: 123 },
  });
  const filter = await resolveScopedEmailFilter(c, {});
  assert.equal(filter.where, "(1=1) AND emails.source = 'cf_routing' AND emails.to_addr COLLATE NOCASE = ?");
  assert.deepEqual(filter.params, ["bot@dengyie.tech"]);

  // Passing domain under addressAuth must fail closed
  const domainFilter = await resolveScopedEmailFilter(c, { domain: "dengyie.tech" });
  assert.deepEqual(domainFilter, { where: "0=1", params: [] });

  // Passing a mismatched addr must fail closed
  const mismatchFilter = await resolveScopedEmailFilter(c, { addr: "other@dengyie.tech" });
  assert.deepEqual(mismatchFilter, { where: "0=1", params: [] });

  // checkRowAccess with addressAuth requires cf_routing
  assert.equal(await checkRowAccess(c, { source: "cf_routing", to_addr: "bot@dengyie.tech" }), true);
  assert.equal(await checkRowAccess(c, { source: "imap_gmail", to_addr: "bot@dengyie.tech" }), false);
  assert.equal(await checkRowAccess(c, { to_addr: "bot@dengyie.tech" }), false);
  assert.equal(await checkRowAccess(c, { source: "cf_routing", to_addr: "other@dengyie.tech" }), false);
});

