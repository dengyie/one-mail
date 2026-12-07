/**
 * Webhook delivery primitives, extracted out of the (frozen-oversized) common.ts.
 *
 * Delivery is best-effort and runs inside waitUntil(): a webhook that never
 * responds would otherwise hold the background task open, so every outbound
 * call is bounded by WEBHOOK_TIMEOUT_MS.
 */

import { isSafeWebhookUrl } from '../unified/webhook_url';
import { WebhookSettings } from '../models';
import type { WebhookMail } from '../models';

export const WEBHOOK_TIMEOUT_MS = 10_000;
export const ALLOWED_WEBHOOK_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export const isValidWebhookMethod = (raw: unknown): boolean =>
    raw === undefined || raw === null
    || (typeof raw === "string" && ALLOWED_WEBHOOK_METHODS.has(raw.trim().toUpperCase()));

export const isValidWebhookBody = (raw: unknown): boolean =>
    raw === undefined || raw === null || typeof raw === "string";

/**
 * Webhook `headers` is persisted as a free-form string from the settings UI.
 * Reject anything that is not a JSON object (or empty, meaning "no custom
 * headers") at save time, so a broken value cannot be stored and then throw on
 * every delivery. `sendWebhook` re-checks defensively for values already stored.
 */
export const isValidWebhookHeaders = (raw: unknown): boolean => {
    if (typeof raw !== "string") return false;
    if (raw.trim() === "") return true;
    try {
        const parsed = JSON.parse(raw);
        return !!parsed && typeof parsed === "object" && !Array.isArray(parsed);
    } catch {
        return false;
    }
};

export async function sendWebhook(
    settings: WebhookSettings, formatMap: WebhookMail
): Promise<{ success: boolean, message?: string }> {
    const rawBody = typeof settings.body === "string" ? settings.body : "";
    const method = (typeof settings.method === "string" ? settings.method.trim().toUpperCase() : "POST") || "POST";
    if (!ALLOWED_WEBHOOK_METHODS.has(method)) {
        return { success: false, message: `unsupported webhook method: ${method}` };
    }
    // Single-pass template replacement prevents earlier fields (e.g. subject)
    // containing `${raw}` or `$&` from triggering second-order expansion.
    const body = rawBody.replace(/\$\{([A-Za-z0-9_]+)\}/g, (match, key) => {
        if (!Object.hasOwn(formatMap, key)) return match;
        return JSON.stringify(formatMap[key as keyof WebhookMail]).replace(/^"(.*)"$/, "$1");
    });
    // I7d webhook SSRF 防护：URL 由 admin 或 allow-list 内用户可配，若指向
    // 169.254.169.254/内网等地址即可做 SSRF。Workers 无 dns/net 模块，fetch 时
    // 的 DNS-rebinding 无法全拦——这里做静态 best-effort 校验（拒私有/回环/元数据），
    // 运行时 rebinding 仍为残留风险（见 changelog）。
    if (!isSafeWebhookUrl(settings.url)) {
        console.warn("send webhook blocked unsafe url", settings.url);
        return { success: false, message: "unsafe webhook url (private/internal IP or invalid)" };
    }
    // settings.headers is a free-form string persisted from the settings UI. A
    // non-JSON value must fail this one delivery, not throw: triggerWebhook
    // awaits this in a loop, so a throw would silently skip every later webhook.
    let headers: Record<string, string> = {};
    if (typeof settings.headers === "string" && settings.headers.trim() !== "") {
        try {
            const parsed = JSON.parse(settings.headers);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new TypeError("webhook headers must be a JSON object");
            }
            headers = parsed as Record<string, string>;
        } catch {
            console.warn("send webhook blocked invalid headers json", settings.url);
            return { success: false, message: "invalid webhook headers (must be a JSON object)" };
        }
    }
    let response: Response;
    try {
        response = await fetch(settings.url, {
            method,
            headers,
            ...(method === "GET" || method === "HEAD" ? {} : { body }),
            redirect: "manual",
            // AbortSignal.timeout exists in workerd and Node 18+; guard so an older
            // runtime degrades to the previous unbounded behaviour instead of throwing.
            ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
                ? { signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) }
                : {}),
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn("send webhook fetch failed", { url: settings.url, method, error: message });
        return { success: false, message: `send webhook error: ${message}` };
    }
    if (!response.ok) {
        console.warn("send webhook error", { url: settings.url, method: settings.method, status: response.status });
        return { success: false, message: `send webhook error: ${response.status} ${response.statusText}` };
    }
    return { success: true }
}