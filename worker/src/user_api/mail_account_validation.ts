export const ALLOWED_SOURCES = new Set([
    "imap_gmail", "imap_outlook", "imap_qq", "imap_163", "imap_custom", "graph_outlook",
    "agently",
]);
export const ALLOWED_PROTOCOLS = new Set(["auto", "imap", "pop3"]);
export const OAUTH_PROVIDERS = new Set(["gmail", "outlook", "msa", "hotmail", "outlook_personal", "graph", "agently"]);

export function parseOptionalBoolean(value: unknown, fallback: boolean): boolean | undefined;
export function parseOptionalBoolean(value: unknown, fallback: boolean | null): boolean | null | undefined;
export function parseOptionalBoolean(value: unknown, fallback: boolean | null): boolean | null | undefined {
    if (value == null || value === "") return fallback;
    if (typeof value !== "boolean") return undefined;
    return value;
}

export const parseOptionalPort = (value: unknown): number | null | undefined => {
    if (value == null || value === "") return null;
    const port = typeof value === "number" ? value : Number(value);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
};

/**
 * Validate the POP3 transport tuple without silently weakening its meaning.
 */
export const validatePop3Settings = (ssl: boolean | null, useStls: boolean, fallbackSsl = true): boolean =>
    !((ssl ?? fallbackSsl) && useStls);

export const boundedError = (error: unknown, prefix: string): string => {
    const detail = error instanceof Error ? error.message : String(error);
    return `${prefix}: ${detail}`.slice(0, 200);
};
