import { Context } from "hono";
import { CONSTANTS } from "../constants";
import { WebhookSettings } from "../models";
import type { RawMailRow } from "../models";
import { commonParseMail, sendWebhook, isValidWebhookHeaders, isValidWebhookMethod, isValidWebhookBody } from "../common";
import { resolveRawEmail } from "../gzip";
import { isSafeWebhookUrl } from "../unified/webhook_url";

async function getWebhookSettings(c: Context<HonoCustomType>): Promise<Response> {
    const settings = await c.env.KV.get<WebhookSettings>(
        CONSTANTS.WEBHOOK_KV_ADMIN_MAIL_SETTINGS_KEY, "json"
    ) || new WebhookSettings();
    return c.json(settings);
}

async function saveWebhookSettings(c: Context<HonoCustomType>): Promise<Response> {
    const settings = await c.req.json<WebhookSettings>();
    // I7d：URL 保存时即校验 SSRF（拒私有/回环/元数据地址，坏 URL 不落库）
    if (!isSafeWebhookUrl(settings.url)) {
        return c.text("unsafe webhook url", 400);
    }
    if (!isValidWebhookMethod(settings.method)) {
        return c.text("invalid webhook method", 400);
    }
    if (!isValidWebhookBody(settings.body)) {
        return c.text("invalid webhook body", 400);
    }
    if (!isValidWebhookHeaders(settings.headers)) {
        return c.text("invalid webhook headers (must be a JSON object)", 400);
    }
    await c.env.KV.put(
        CONSTANTS.WEBHOOK_KV_ADMIN_MAIL_SETTINGS_KEY,
        JSON.stringify(settings));
    return c.json({ success: true })
}

async function testWebhookSettings(c: Context<HonoCustomType>): Promise<Response> {
    const settings = await c.req.json<WebhookSettings>();
    // random raw email
    const mailRow = await c.env.DB.prepare(
        `SELECT * FROM raw_mails ORDER BY RANDOM() LIMIT 1`
    ).first<RawMailRow>();
    const mailId = mailRow?.id;
    const raw = mailRow ? await resolveRawEmail(mailRow) : "";
    const parsedEmailContext: ParsedEmailContext = { rawEmail: raw };
    const parsedEmail = await commonParseMail(parsedEmailContext);
    let res: { success: boolean, message?: string };
    try {
        res = await sendWebhook(settings, {
            id: mailId || "0",
            url: c.env.FRONTEND_URL ? `${c.env.FRONTEND_URL}?mail_id=${mailId}` : "",
            from: parsedEmail?.sender || "test@test.com",
            to: "admin@test.com",
            subject: parsedEmail?.subject || "test subject",
            raw: raw || "test raw email",
            parsedText: parsedEmail?.text || "test parsed text",
            parsedHtml: parsedEmail?.html || "test parsed html",
            aiExtract: null,
            aiExtractType: "",
            aiExtractResult: "",
            aiExtractResultText: ""
        });
    } catch (error) {
        // A delivery failure (e.g. network error) is a bad setting, not a server fault.
        return c.text((error as Error)?.message || "send webhook error", 400);
    }
    if (!res.success) {
        return c.text(res.message || "send webhook error", 400);
    }
    return c.json({ success: true });
}

export default {
    getWebhookSettings,
    saveWebhookSettings,
    testWebhookSettings,
}
