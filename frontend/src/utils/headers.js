// Control characters (0x00-0x1F, plus DEL 0x7F) are forbidden in HTTP header
// values per RFC 7230. Sending them through axios / fetch raises
// "Invalid character in header content".
const hasControlChar = (str) => {
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code < 32 || code === 127) return true;
    }
    return false;
};

/**
 * Returns a header value that is safe to attach to an outgoing request, or
 * `undefined` to mean "skip this header".
 *
 * Common reasons callers receive an unsafe value:
 *   - stale localStorage credentials carry a stray newline,
 *   - a missing token has been coerced to the literal string "undefined",
 *   - an empty placeholder ("") leaves us building "Bearer " with a trailing space.
 *
 * Returning `undefined` lets axios omit the header entirely, which yields a
 * clean 401 from the worker instead of a request-level crash on the client.
 */
export const safeHeaderValue = (value) => {
    if (value === null || value === undefined) return undefined;
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (trimmed === '' || trimmed === 'undefined' || trimmed === 'null') {
        return undefined;
    }
    if (hasControlChar(trimmed)) return undefined;
    return trimmed;
};

/**
 * Build an Authorization: Bearer ... header from a raw JWT, or `undefined` if
 * the JWT is missing or unsafe.
 */
export const safeBearerHeader = (jwt) => {
    const safe = safeHeaderValue(jwt);
    return safe ? `Bearer ${safe}` : undefined;
};

/**
 * Build a byte-safe value for a custom header that carries a filename
 * (e.g. `x-one-mail-name`). Browsers coerce header values to ByteString:
 * raw characters above U+00FF make `setRequestHeader` throw before the request
 * is sent. Always percent-encode (RFC 3986) so the receiver can
 * `decodeURIComponent` unconditionally; encoding only non-ASCII would make a
 * literal `%20` in an ASCII name ambiguous with an encoded space.
 */
const MAX_HEADER_FILENAME_BYTES = 1024;

export const encodeHeaderFilename = (value) => {
    const cleaned = String(value ?? '')
        .replace(/[\r\n]/g, ' ')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim() || 'attachment';
    const full = encodeURIComponent(cleaned);
    if (full.length <= MAX_HEADER_FILENAME_BYTES) return full;

    // Preserve extension when trimming long filenames to fit the byte budget.
    const dot = cleaned.lastIndexOf('.');
    const hasExt = dot > 0 && dot < cleaned.length - 1;
    const ext = hasExt ? encodeURIComponent(cleaned.slice(dot)) : '';
    const stem = hasExt ? cleaned.slice(0, dot) : cleaned;
    const budget = ext.length < MAX_HEADER_FILENAME_BYTES - 16
        ? MAX_HEADER_FILENAME_BYTES - ext.length
        : MAX_HEADER_FILENAME_BYTES;
    let out = '';
    for (const ch of stem) {
        const next = encodeURIComponent(ch);
        if (out.length + next.length > budget) break;
        out += next;
    }
    const result = (out || 'attachment') + (ext.length < MAX_HEADER_FILENAME_BYTES - 16 ? ext : '');
    return result.slice(0, MAX_HEADER_FILENAME_BYTES);
};
