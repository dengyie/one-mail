import assert from "node:assert/strict";
import test from "node:test";

import {
  OUTBOUND_PROVIDERS,
  OUTBOUND_STATUSES,
  computeOutboundRequestHash,
  isOutboundProvider,
  isOutboundStatus,
  forceGmailReplyRoute,
  outboundProviderSupportsAttachments,
  outboundReplay,
  providerForAccountSource,
  replayStatus,
  validateAttachmentRefs,
  validateOutboundPayload,
} from "./outbound_mail.ts";

const validPayload = {
  from_addr: "me@qq.com",
  from_name: "Me",
  to_mail: "someone@example.com",
  to_name: "Someone",
  subject: "Hello",
  content: "Hi there",
  is_html: false,
};

test("provider and status constants are exhaustive", () => {
  assert.deepEqual(OUTBOUND_PROVIDERS, [
    "imap_qq",
    "imap_163",
    "imap_gmail",
    "imap_outlook",
    "graph_outlook",
    "imap_custom",
    "agently",
  ]);
  // "superseded" belongs to mail_mutation_jobs, not to the outbound queue, so it
  // is deliberately absent here: an outbound job never leaves a superseded row.
  assert.deepEqual(OUTBOUND_STATUSES, [
    "pending",
    "processing",
    "succeeded",
    "failed",
    "unsupported",
  ]);
});

test("guards accept known values and reject unknown ones", () => {
  assert.ok(isOutboundProvider("imap_qq"));
  assert.ok(isOutboundProvider("graph_outlook"));
  assert.equal(isOutboundProvider("smtp"), false);
  assert.equal(isOutboundProvider(42), false);

  assert.ok(isOutboundStatus("succeeded"));
  assert.equal(isOutboundStatus("queued"), false);
  assert.equal(isOutboundStatus(null), false);
});

test("replayStatus passes terminal outcomes through and treats in-flight work as queued", () => {
  assert.equal(replayStatus("succeeded"), "already_sent");
  assert.equal(replayStatus("failed"), "failed");
  assert.equal(replayStatus("unsupported"), "unsupported");
  assert.equal(replayStatus("pending"), "queued");
  assert.equal(replayStatus("processing"), "queued");
});

test("outboundReplay reports a pruned job as gone instead of a status", () => {
  assert.deepEqual(outboundReplay("succeeded"), { gone: false, status: "already_sent" });
  assert.deepEqual(outboundReplay("failed"), { gone: false, status: "failed" });
  assert.deepEqual(outboundReplay("pending"), { gone: false, status: "queued" });
  // A missing row, an empty status and null/undefined all mean the same thing:
  // the key can no longer be honoured because retention deleted the job.
  assert.deepEqual(outboundReplay(undefined), { gone: true });
  assert.deepEqual(outboundReplay(null), { gone: true });
  assert.deepEqual(outboundReplay(""), { gone: true });
});

test("validateOutboundPayload accepts a well-formed request", () => {
  const result = validateOutboundPayload(validPayload);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.from_addr, "me@qq.com");
    assert.equal(result.value.to_mail, "someone@example.com");
    assert.equal(result.value.is_html, false);
  }
});

test("validateOutboundPayload rejects non-object input", () => {
  const result = validateOutboundPayload(null);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.reason, /JSON object/);
  }
  assert.equal(validateOutboundPayload([]).ok, false);
  assert.equal(validateOutboundPayload("text").ok, false);
});

test("validateOutboundPayload requires valid from and to addresses", () => {
  assert.equal(
    validateOutboundPayload({ ...validPayload, from_addr: "" }).ok,
    false,
  );
  assert.equal(
    validateOutboundPayload({ ...validPayload, from_addr: "not-an-email" }).ok,
    false,
  );
  assert.equal(
    validateOutboundPayload({ ...validPayload, to_mail: "nope" }).ok,
    false,
  );
});

test("validateOutboundPayload requires subject and content", () => {
  assert.equal(
    validateOutboundPayload({ ...validPayload, subject: "   " }).ok,
    false,
  );
  assert.equal(
    validateOutboundPayload({ ...validPayload, content: "" }).ok,
    false,
  );
});

test("validateOutboundPayload requires boolean is_html", () => {
  assert.equal(
    validateOutboundPayload({ ...validPayload, is_html: "yes" }).ok,
    false,
  );
});

test("validateOutboundPayload keeps optional threading headers", () => {
  const result = validateOutboundPayload({
    ...validPayload,
    in_reply_to: "<parent@example.com>",
    references: ["<root@example.com>", "<parent@example.com>", "  ", 12],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.in_reply_to, "<parent@example.com>");
    assert.deepEqual(result.value.references, [
      "<root@example.com>",
      "<parent@example.com>",
    ]);
  }
});

test("validateOutboundPayload omits blank threading headers", () => {
  const result = validateOutboundPayload({
    ...validPayload,
    in_reply_to: "   ",
    references: [],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.in_reply_to, undefined);
    assert.equal(result.value.references, undefined);
  }
});

test("computeOutboundRequestHash is deterministic and account-scoped", async () => {
  const first = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: validPayload,
  });
  const second = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: validPayload,
  });
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{64}$/);

  const otherAccount = await computeOutboundRequestHash({
    account_id: "acct-2",
    payload: validPayload,
  });
  assert.notEqual(first, otherAccount);

  const otherContent = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: { ...validPayload, content: "Different body" },
  });
  assert.notEqual(first, otherContent);
});

test("validateOutboundPayload keeps a hex Gmail thread id and drops a decimal X-GM-THRID", () => {
  const kept = validateOutboundPayload({
    ...validPayload,
    reply_to_email_id: "mail-1",
    provider_thread_id: "18BB368A913AD11A",
  });
  assert.equal(kept.ok, true);
  if (kept.ok) {
    assert.equal(kept.value.reply_to_email_id, "mail-1");
    assert.equal(kept.value.provider_thread_id, "18bb368a913ad11a");
  }
  const decimal = validateOutboundPayload({
    ...validPayload,
    provider_thread_id: "1781312345678901234",
  });
  assert.equal(decimal.ok, true);
  if (decimal.ok) {
    assert.equal(decimal.value.provider_thread_id, undefined);
  }
  const dropped = validateOutboundPayload({
    ...validPayload,
    provider_thread_id: "<parent@gmail.com>",
  });
  assert.equal(dropped.ok, true);
  if (dropped.ok) {
    assert.equal(dropped.value.provider_thread_id, undefined);
  }
});

test("validateOutboundPayload drops a threading header that contains a line break", () => {
  const broken = validateOutboundPayload({
    ...validPayload,
    in_reply_to: "<parent@example.com>\r\nBcc: victim@example.com",
    references: ["<root@example.com>", "<mid@example.com>\nBcc: victim@example.com"],
  });
  assert.equal(broken.ok, true);
  if (broken.ok) {
    assert.equal(broken.value.in_reply_to, undefined);
    assert.deepEqual(broken.value.references, ["<root@example.com>"]);
    assert.equal(JSON.stringify(broken.value).includes("victim@example.com"), false);
  }
});

test("validateOutboundPayload rejects a subject that contains a line break", () => {
  // The senders build the Subject header with libraries that raise on CR/LF
  // (Python's EmailMessage does), so accepting it here would only turn a bad
  // request into a job that fails after the aggregator picks it up.
  for (const subject of ["Hi\r\nBcc: victim@example.com", "Hi\nBcc: victim@example.com"]) {
    const result = validateOutboundPayload({ ...validPayload, subject });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.reason, /single line/);
    }
  }
});

test("validateOutboundPayload drops display names that carry a line break but keeps the address", () => {
  const result = validateOutboundPayload({
    ...validPayload,
    from_name: "Me\r\nBcc: victim@example.com",
    to_name: "Someone\nX-Evil: yes",
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.from_name, undefined);
    assert.equal(result.value.to_name, undefined);
    assert.equal(result.value.from_addr, "me@qq.com");
    assert.equal(result.value.to_mail, "someone@example.com");
    assert.equal(JSON.stringify(result.value).includes("victim@example.com"), false);
  }
  // A name that is merely long is still allowed up to the ceiling and then dropped.
  const kept = validateOutboundPayload({ ...validPayload, from_name: "  Me  " });
  assert.equal(kept.ok, true);
  if (kept.ok) assert.equal(kept.value.from_name, "Me");
});

test("a Gmail original is routed as its owning account even when another account was requested", () => {
  const routed = forceGmailReplyRoute(
    {
      account_id: "acct-a",
      source: "imap_gmail",
      provider_thread_id: "18BB368A913AD11A",
      message_id_header: "<parent@gmail.com>",
    },
    { id: "acct-a", username: "a@gmail.com" },
    { ...validPayload, from_addr: "b@163.com", reply_to_email_id: "mail-gmail" },
  );
  assert.equal(routed.accountId, "acct-a");
  assert.equal(routed.payload.from_addr, "a@gmail.com");
  assert.equal(routed.payload.provider_thread_id, "18bb368a913ad11a");
  assert.equal(routed.payload.in_reply_to, "<parent@gmail.com>");
  const injected = forceGmailReplyRoute(
    {
      account_id: "acct-a",
      source: "imap_gmail",
      provider_thread_id: "63",
      message_id_header: "<parent@gmail.com>\r\nBcc: victim@example.com",
    },
    { id: "acct-a", username: "a@gmail.com" },
    validPayload,
  );
  assert.equal(injected.payload.in_reply_to, undefined);
  assert.equal(JSON.stringify(injected.payload).includes("victim@example.com"), false);
  assert.equal(forceGmailReplyRoute(
    { account_id: "local", source: "cf_routing", provider_thread_id: null, message_id_header: null },
    { id: "acct-b", username: "b@163.com" },
    validPayload,
  ), null);
  assert.equal(forceGmailReplyRoute(
    { account_id: "acct-a", source: "imap_gmail", provider_thread_id: "63", message_id_header: null },
    null,
    validPayload,
  ), null);
});

test("computeOutboundRequestHash changes when the Gmail thread id changes", async () => {
  const first = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: { ...validPayload, provider_thread_id: "ab" },
  });
  const second = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: { ...validPayload, provider_thread_id: "cd" },
  });
  assert.notEqual(first, second);
});

test("computeOutboundRequestHash changes when threading headers change", async () => {
  const plain = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: validPayload,
  });
  const reply = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: { ...validPayload, in_reply_to: "<parent@example.com>" },
  });
  assert.notEqual(plain, reply);
});

test("computeOutboundRequestHash ignores from_name/to_name ordering noise", async () => {
  const withName = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: { ...validPayload, from_name: "Me" },
  });
  const withoutName = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: { ...validPayload, from_name: undefined },
  });
  assert.notEqual(withName, withoutName);
});

test("providerForAccountSource maps known sources and rejects unknown", () => {
  assert.equal(providerForAccountSource("imap_qq"), "imap_qq");
  assert.equal(providerForAccountSource("IMAP_163"), "imap_163");
  assert.equal(providerForAccountSource("graph_outlook"), "graph_outlook");
  assert.equal(providerForAccountSource("smtp"), null);
  assert.equal(providerForAccountSource(undefined), null);
  assert.equal(providerForAccountSource(7), null);
});

const attachmentUuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("validateOutboundPayload accepts up to ten attachment references", () => {
  const attachments = Array.from({ length: 10 }, (_, i) => ({ id: attachmentUuid(i) }));
  const result = validateOutboundPayload({ ...validPayload, attachments });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.value.attachments, attachments);
  }
});

test("validateOutboundPayload rejects more than ten attachment references", () => {
  const attachments = Array.from({ length: 11 }, (_, i) => ({ id: attachmentUuid(i) }));
  const result = validateOutboundPayload({ ...validPayload, attachments });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.reason, /at most 10/);
  }
});

test("validateOutboundPayload rejects malformed attachment shapes", () => {
  assert.equal(validateOutboundPayload({ ...validPayload, attachments: "nope" }).ok, false);
  assert.equal(validateOutboundPayload({ ...validPayload, attachments: [null] }).ok, false);
  assert.equal(validateOutboundPayload({ ...validPayload, attachments: [{ id: "not-a-uuid" }] }).ok, false);
  // Client-supplied metadata/key fields are ignored; the id is the contract.
  assert.equal(validateOutboundPayload({
    ...validPayload,
    attachments: [{ id: attachmentUuid(1), storage_key: "unified/attacker" }],
  }).ok, true);
  assert.equal(validateAttachmentRefs(undefined).ok, true);
  assert.equal(validateAttachmentRefs([{ id: attachmentUuid(1) }, { id: attachmentUuid(1) }]).ok, false);
});

test("computeOutboundRequestHash includes attachment ids and is order-independent", async () => {
  const a = attachmentUuid(1);
  const b = attachmentUuid(2);
  const plain = await computeOutboundRequestHash({ account_id: "acct-1", payload: validPayload });
  const one = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: { ...validPayload, attachments: [{ id: a }] },
  });
  const forward = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: { ...validPayload, attachments: [{ id: a }, { id: b }] },
  });
  const reversed = await computeOutboundRequestHash({
    account_id: "acct-1",
    payload: { ...validPayload, attachments: [{ id: b }, { id: a }] },
  });
  assert.notEqual(one, plain);
  assert.equal(forward, reversed);
});

test("graph_outlook and agently cannot send attachments yet", () => {
  assert.equal(outboundProviderSupportsAttachments("graph_outlook"), false);
  assert.equal(outboundProviderSupportsAttachments("agently"), false);
  for (const provider of ["imap_qq", "imap_163", "imap_gmail", "imap_outlook", "imap_custom", null]) {
    assert.equal(outboundProviderSupportsAttachments(provider), true, String(provider));
  }
});
