import assert from "node:assert/strict";
import test from "node:test";

import {
    HTML_GZ_PREFIX,
    compressHtmlBody,
    decompressHtmlBody,
    hydrateEmailRowHtml,
} from "./html_body_codec.ts";

test("compressHtmlBody leaves null, empty, short, and already-compressed values unchanged", async () => {
    assert.equal(await compressHtmlBody(null), null);
    assert.equal(await compressHtmlBody(undefined), null);
    assert.equal(await compressHtmlBody(""), "");
    const shortHtml = "<p>hello world</p>";
    assert.equal(await compressHtmlBody(shortHtml), shortHtml);
    const already = `${HTML_GZ_PREFIX}H4sIAAAAAAAAAwMAAAAAAAAAAAA=`;
    assert.equal(await compressHtmlBody(already), already);
});

test("compressHtmlBody + decompressHtmlBody round-trips large repetitive HTML and shrinks size", async () => {
    const bigHtml = "<html><body>" + "<div class=\"newsletter-card\">Welcome to daily digest #42.</div>".repeat(120) + "</body></html>";
    const stored = await compressHtmlBody(bigHtml);
    assert.ok(stored && stored.startsWith(HTML_GZ_PREFIX));
    assert.ok(stored.length < bigHtml.length * 0.35, `expected heavy compression, got ${stored.length} vs ${bigHtml.length}`);
    assert.equal(await decompressHtmlBody(stored), bigHtml);
    const hydrated = await hydrateEmailRowHtml({ id: "m1", html_body: stored, subject: "hi" });
    assert.equal(hydrated.html_body, bigHtml);
    assert.equal(hydrated.subject, "hi");
});

test("compressHtmlBody handles large multi-chunk HTML (>64KB) without stack overflow", async () => {
    const huge = `<div>${"<a>alpha beta gamma delta epsilon zeta eta theta</a>".repeat(2500)}</div>`;
    assert.ok(huge.length > 100_000);
    const stored = await compressHtmlBody(huge);
    assert.ok(stored && stored.startsWith(HTML_GZ_PREFIX));
    assert.equal(await decompressHtmlBody(stored), huge);
});

test("compressHtmlBody falls back to original when compressed base64 is not smaller", async () => {
    // High-entropy random-looking ASCII >1024 chars does not compress below base64 overhead.
    let raw = "<pre>";
    for (let i = 0; i < 1100; i++) {
        raw += String.fromCharCode(65 + ((i * 37 + 13) % 58));
    }
    raw += "</pre>";
    // Pseudorandom 32-bit LCG guarantees high entropy.
    let state = 123456789;
    let entropy = "";
    for (let i = 0; i < 1200; i++) {
        state = (1664525 * state + 1013904223) >>> 0;
        entropy += String.fromCharCode(33 + (state % 90));
    }
    const result = await compressHtmlBody(entropy);
    assert.equal(result, entropy);
});

test("decompressHtmlBody handles plain HTML and corrupt gz1 payloads gracefully", async () => {
    assert.equal(await decompressHtmlBody(null), "");
    assert.equal(await decompressHtmlBody("<p>plain</p>"), "<p>plain</p>");
    assert.equal(await decompressHtmlBody(`${HTML_GZ_PREFIX}not-valid-base64!!!`), "");
    assert.equal((await hydrateEmailRowHtml({ id: "m2", html_body: "<p>plain</p>" })).html_body, "<p>plain</p>");
});
