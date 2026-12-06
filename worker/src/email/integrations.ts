import { Context } from 'hono';
import { CONSTANTS } from '../constants';
import { AdminWebhookSettings, WebhookSettings, type ExtractResult } from '../models';
import { normalizeRawMailAddress } from '../unified/addr_case.ts';
import { getAnotherWorkerList, getBooleanValue } from '../utils';
import { sendWebhook } from '../webhook/sender';
import { commonParseMail } from '../core/mail_parser';

export async function triggerWebhook(
    c: Context<HonoCustomType>,
    address: string,
    parsedEmailContext: ParsedEmailContext,
    message_id: string | null,
    aiExtract?: ExtractResult | null,
): Promise<void> {
    if (!c.env.KV || !getBooleanValue(c.env.ENABLE_WEBHOOK)) {
        return;
    }
    const webhookList: WebhookSettings[] = [];

    const adminMailWebhookSettings = await c.env.KV.get<WebhookSettings>(
        CONSTANTS.WEBHOOK_KV_ADMIN_MAIL_SETTINGS_KEY,
        'json',
    );
    if (adminMailWebhookSettings?.enabled) {
        webhookList.push(adminMailWebhookSettings);
    }

    const adminSettings = await c.env.KV.get<AdminWebhookSettings>(
        CONSTANTS.WEBHOOK_KV_SETTINGS_KEY,
        'json',
    );
    if (!adminSettings?.enableAllowList || adminSettings?.allowList.includes(address)) {
        const settings = await c.env.KV.get<WebhookSettings>(
            `${CONSTANTS.WEBHOOK_KV_USER_SETTINGS_KEY}:${address}`,
            'json',
        );
        if (settings?.enabled) {
            webhookList.push(settings);
        }
    }

    if (webhookList.length === 0) {
        return;
    }
    const mailId = await c.env.DB.prepare(
        `SELECT id FROM raw_mails where address = ? and message_id = ?`,
    ).bind(normalizeRawMailAddress(address), message_id).first<string>("id");

    const parsedEmail = await commonParseMail(parsedEmailContext);
    const usableAiExtract = aiExtract?.type !== 'none' && aiExtract?.result ? aiExtract : null;
    const webhookMail = {
        id: mailId || '',
        url: c.env.FRONTEND_URL ? `${c.env.FRONTEND_URL}?mail_id=${mailId}` : '',
        from: parsedEmail?.sender || '',
        to: address,
        subject: parsedEmail?.subject || '',
        raw: parsedEmailContext.rawEmail || '',
        parsedText: parsedEmail?.text || '',
        parsedHtml: parsedEmail?.html || '',
        aiExtract: usableAiExtract,
        aiExtractType: usableAiExtract?.type || '',
        aiExtractResult: usableAiExtract?.result || '',
        aiExtractResultText: usableAiExtract?.result_text || '',
    };
    for (const settings of webhookList) {
        try {
            const res = await sendWebhook(settings, webhookMail);
            if (!res.success) {
                console.error(res.message);
            }
        } catch (error) {
            console.error('webhook delivery failed', error);
        }
    }
}

export async function triggerAnotherWorker(
    c: Context<HonoCustomType>,
    rpcEmailMessage: RPCEmailMessage,
    parsedText: string | undefined | null,
): Promise<void> {
    if (!parsedText) {
        return;
    }

    const anotherWorkerList: AnotherWorker[] = getAnotherWorkerList(c);
    if (!getBooleanValue(c.env.ENABLE_ANOTHER_WORKER) || anotherWorkerList.length === 0) {
        return;
    }

    const parsedTextLowercase: string = parsedText.toLowerCase();
    for (const worker of anotherWorkerList) {
        const keywords = worker?.keywords ?? [];
        const bindingName = worker?.binding ?? '';
        const methodName = worker.method ?? 'rpcEmail';

        const serviceBinding = (c.env as any)[bindingName] ?? {};
        const method = serviceBinding[methodName];

        if (!method || typeof method !== 'function') {
            console.log(`method = ${methodName} not found or not function`);
            continue;
        }

        if (!keywords.some(keyword => keyword && parsedTextLowercase.includes(keyword.toLowerCase()))) {
            console.log(`worker.binding = ${bindingName} not match keywords (body_len=${parsedText.length})`);
            continue;
        }
        try {
            const bodyObj = { ...rpcEmailMessage } as any;
            if (bodyObj.headers && typeof bodyObj.headers.forEach === 'function') {
                const headerObj: any = {};
                bodyObj.headers.forEach((value: string, key: string) => {
                    headerObj[key] = value;
                });
                bodyObj.headers = headerObj;
            }
            const requestBody = JSON.stringify(bodyObj);
            console.log(`exec worker, binding = ${bindingName}, bytes = ${requestBody.length}`);
            await method(requestBody);
        } catch (e1) {
            console.error(`execute method = ${methodName} error`, e1);
        }
    }
}
