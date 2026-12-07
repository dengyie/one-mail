/**
 * Transparent gzip+base64 codec for `emails.html_body`.
 *
 * Large HTML newsletters account for >80 MB in D1. Storing payloads >= 1024 chars
 * as `"gz1:<base64>"` cuts HTML storage by ~65-80% while remaining plain TEXT in
 * SQLite and preserving full backward compatibility with uncompressed legacy rows.
 */
import { compressText, decompressBlob } from "../gzip.ts";

export const HTML_GZ_PREFIX = "gz1:";
export const MIN_HTML_COMPRESS_CHARS = 1024;
const BASE64_CHUNK_BYTES = 8192;

export function encodeBytesToBase64(bytes: Uint8Array): string {
    if (bytes.length === 0) return "";
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += BASE64_CHUNK_BYTES) {
        const chunk = bytes.subarray(i, i + BASE64_CHUNK_BYTES);
        parts.push(String.fromCharCode(...chunk));
    }
    return btoa(parts.join(""));
}

export function decodeBase64ToBuffer(b64: string): ArrayBuffer {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
    }
    return bytes.buffer;
}

export async function compressHtmlBody(html: string | null | undefined): Promise<string | null> {
    if (html === null || html === undefined) return null;
    if (typeof html !== "string" || !html) return html ? String(html) : "";
    if (html.startsWith(HTML_GZ_PREFIX) || html.length < MIN_HTML_COMPRESS_CHARS) return html;
    try {
        const compressed = await compressText(html);
        const encoded = HTML_GZ_PREFIX + encodeBytesToBase64(new Uint8Array(compressed));
        return encoded.length < html.length ? encoded : html;
    } catch (error) {
        console.error("compressHtmlBody failed, keeping plaintext", error);
        return html;
    }
}

export async function decompressHtmlBody(stored: string | null | undefined): Promise<string> {
    if (stored === null || stored === undefined) return "";
    if (typeof stored !== "string") return "";
    if (!stored.startsWith(HTML_GZ_PREFIX)) return stored;
    try {
        return await decompressBlob(decodeBase64ToBuffer(stored.slice(HTML_GZ_PREFIX.length)));
    } catch (error) {
        console.error("decompressHtmlBody failed for gz1 payload", error);
        return "";
    }
}

export async function hydrateEmailRowHtml<T extends Record<string, unknown>>(row: T): Promise<T> {
    if (typeof row.html_body !== "string" || !row.html_body.startsWith(HTML_GZ_PREFIX)) {
        return row;
    }
    return {
        ...row,
        html_body: await decompressHtmlBody(row.html_body),
    };
}
