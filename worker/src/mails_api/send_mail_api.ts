import { Context, Hono } from 'hono';
import { getBooleanValue, getDomains } from '../utils';
import { verifyActiveAddressJwt } from '../core/auth';
import i18n from '../i18n';
import { resolveSendMailSource } from '../core/sendbox_source';
import { requestSendMailAccess } from './send_balance';
import {
    SendMailDeliveryUnknownError,
    SendMailIdempotencyConflictError,
} from './send_mail_limit_utils';
import {
    deleteOutboundAttachment,
    uploadOutboundAttachment,
} from '../unified/outbound_attachments.ts';
import {
    sendMailByBinding,
    sendMailToVerifyAddress,
} from '../core/send_transports';
import {
    getSendbox,
    querySendboxList,
    saveSendbox,
    saveSendboxIfMissing,
} from '../core/sendbox_store';
import {
    resolveGmailReplyAccount,
    resolveGmailReplyTarget,
    type GmailReplyTarget,
} from '../core/gmail_reply_resolver';
import {
    enqueueExternalSend,
    type EnqueueExternalSendOptions,
} from '../core/external_send_service';
import { sendMail } from '../core/domain_send_service';

export {
    enqueueExternalSend,
    getSendbox,
    querySendboxList,
    resolveGmailReplyTarget,
    saveSendbox,
    saveSendboxIfMissing,
    sendMail,
    sendMailByBinding,
    sendMailToVerifyAddress,
};
export type { EnqueueExternalSendOptions, GmailReplyTarget };

export const api = new Hono<HonoCustomType>();

api.post('/api/request_send_mail_access', async (c) => {
    const msgs = i18n.getMessagesbyContext(c);
    const { address } = c.get('jwtPayload');
    if (!address) {
        return c.text(msgs.AddressNotFoundMsg, 400);
    }
    const result = await requestSendMailAccess(c, address);
    if (result.status === 'ok') {
        return c.json({ status: 'ok' });
    }
    if (result.status === 'already_requested') {
        return c.text(msgs.AlreadyRequestedMsg, 400);
    }
    return c.text(msgs.OperationFailedMsg, 500);
});

const userOwnsAddress = async (
    c: Context<HonoCustomType>,
    userId: number | string,
    addressId: number | string | undefined,
): Promise<boolean> => {
    if (addressId === undefined || addressId === null || addressId === '') return false;
    const row = await c.env.DB.prepare(
        `SELECT 1 AS ok FROM users_address WHERE user_id = ? AND address_id = ?`,
    ).bind(userId, addressId).first<{ ok: number }>();
    return row?.ok === 1;
};

api.post('/api/send_mail', async (c) => {
    const { address, address_id } = c.get('jwtPayload');
    const reqJson = await c.req.json();
    const replyToEmailId = typeof reqJson?.reply_to_email_id === 'string'
        ? reqJson.reply_to_email_id.trim()
        : '';
    if (replyToEmailId) {
        const userPayload = c.get('userPayload');
        const userId = userPayload?.user_id;
        if (userId !== undefined && userId !== null && await userOwnsAddress(c, userId, address_id)) {
            const gmail = await resolveGmailReplyAccount(c, replyToEmailId, userId);
            if (gmail) {
                const references = Array.isArray(reqJson.references)
                    ? reqJson.references.filter((value: unknown): value is string => typeof value === 'string')
                    : [];
                const idempotencyKey = c.req.raw.headers.get('x-idempotency-key') ?? undefined;
                try {
                    return await enqueueExternalSend(c, userId, {
                        account_id: gmail.id,
                        from_addr: gmail.username,
                        from_name: typeof reqJson.from_name === 'string' ? reqJson.from_name : '',
                        to_mail: reqJson.to_mail,
                        to_name: typeof reqJson.to_name === 'string' ? reqJson.to_name : '',
                        subject: reqJson.subject,
                        content: reqJson.content,
                        is_html: reqJson.is_html === true,
                        reply_to_email_id: replyToEmailId,
                        ...(gmail.messageId ? { in_reply_to: gmail.messageId } : {}),
                        ...(references.length > 0 ? { references } : {}),
                        ...(gmail.threadId ? { provider_thread_id: gmail.threadId } : {}),
                    }, idempotencyKey ? { idempotencyKey } : undefined);
                } catch (e) {
                    const error = e as Error;
                    if (error instanceof SendMailIdempotencyConflictError) {
                        return c.text(error.message, 409);
                    }
                    throw error;
                }
            }
        }
    }
    try {
        await sendMail(c, address, reqJson, {
            addressId: address_id,
            idempotencyKey: c.req.raw.headers.get('x-idempotency-key') ?? undefined,
            source: resolveSendMailSource({
                path: '/api/send_mail',
                header: c.req.raw.headers.get('x-one-mail-client'),
            }),
        });
    } catch (e) {
        console.error('Failed to send mail', e);
        const error = e as Error & { status?: number };
        const status = error instanceof SendMailDeliveryUnknownError ? 503 : error instanceof SendMailIdempotencyConflictError ? 409 : 400;
        return c.text(`Failed to send mail ${error.message}`, status as 400 | 409 | 503);
    }
    return c.json({ status: 'ok' });
});

api.post('/external/api/send_mail', async (c) => {
    const msgs = i18n.getMessagesbyContext(c);
    try {
        const body = await c.req.json();
        const { token, ...reqJson } = body;
        const payload = await verifyActiveAddressJwt(c, token);
        if (!payload) {
            throw new Error(msgs.AddressNotFoundMsg);
        }
        const { address } = payload;
        await sendMail(c, address, reqJson, {
            addressId: payload.address_id,
            idempotencyKey: c.req.raw.headers.get('x-idempotency-key') ?? undefined,
            source: resolveSendMailSource({
                path: '/external/api/send_mail',
                header: c.req.raw.headers.get('x-one-mail-client'),
            }),
        });
        return c.json({ status: 'ok' });
    } catch (e) {
        console.error('Failed to send mail', e);
        const error = e as Error & { status?: number };
        const status = error instanceof SendMailDeliveryUnknownError ? 503 : error instanceof SendMailIdempotencyConflictError ? 409 : 400;
        return c.text(`Failed to send mail ${error.message}`, status as 400 | 409 | 503);
    }
});

api.get('/api/sendbox', async (c) => {
    const { address } = c.get('jwtPayload');
    const { limit, offset } = c.req.query();
    return getSendbox(c, address, limit, offset);
});

api.delete('/api/sendbox/:id', async (c) => {
    const msgs = i18n.getMessagesbyContext(c);
    if (!getBooleanValue(c.env.ENABLE_USER_DELETE_EMAIL)) {
        return c.text(msgs.UserDeleteEmailDisabledMsg, 403);
    }
    const { address } = c.get('jwtPayload');
    const { id } = c.req.param();
    const { success } = await c.env.DB.prepare(
        `DELETE FROM sendbox WHERE address = ? and id = ? `,
    ).bind(address, id).run();
    return c.json({ success });
});

api.post('/api/send_mail/external', async (c) => {
    const msgs = i18n.getMessagesbyContext(c);
    if (c.get('userTokenDbError')) {
        return c.text('database temporarily unavailable', 503);
    }
    const userPayload = c.get('userPayload');
    if (!userPayload?.user_id) {
        return c.text(msgs.UserTokenExpiredMsg, 401);
    }
    const body = await c.req.json().catch(() => null);
    const idempotencyKey = c.req.raw.headers.get('x-idempotency-key')?.trim() || '';
    try {
        return await enqueueExternalSend(c, userPayload.user_id, body, idempotencyKey ? { idempotencyKey } : undefined);
    } catch (e) {
        const error = e as Error;
        if (error instanceof SendMailIdempotencyConflictError) {
            return c.text(error.message, 409);
        }
        throw error;
    }
});

api.post('/api/outbound_attachments', uploadOutboundAttachment);
api.delete('/api/outbound_attachments/:id', deleteOutboundAttachment);
