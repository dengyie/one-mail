import { Context } from 'hono';
import i18n from '../i18n';
import { CONSTANTS } from '../constants';
import { getJsonSetting } from '../utils';
import {
    computeOutboundRequestHash,
    forceGmailReplyRoute,
    outboundProviderSupportsAttachments,
    outboundReplay,
    providerForAccountSource,
    validateOutboundPayload,
    type OutboundPayload,
    type ResolvedOutboundAttachment,
} from './outbound_mail';
import { recipientIsBlocked } from './send_guard';
import { lifecycleState } from '../unified/account_lifecycle_schema.ts';
import { loadOriginalMail } from './gmail_reply_resolver';
import { saveSendbox } from './sendbox_store';
import {
    SendMailIdempotencyConflictError,
    completeSendMailIdempotency,
    releaseSendMailIdempotency,
    reserveSendMailIdempotency,
    scopeSendMailIdempotencyKey,
} from '../mails_api/send_mail_limit_utils';
import {
    enqueueJobWithAttachments,
    resolveOutboundAttachments,
} from '../unified/outbound_attachments.ts';

export type EnqueueExternalSendOptions = { idempotencyKey?: string };

const existingJobResponse = (
    c: Context<HonoCustomType>,
    jobId: string,
    status: string | null | undefined,
): Response => {
    const replay = outboundReplay(status);
    if (replay.gone) {
        return c.text('outbound job no longer exists', 410);
    }
    return c.json({ status: replay.status, job_id: jobId });
};

export const enqueueExternalSend = async (
    c: Context<HonoCustomType>,
    userId: number | string,
    body: unknown,
    options?: EnqueueExternalSendOptions,
): Promise<Response> => {
    const msgs = i18n.getMessagesbyContext(c);
    const record = body !== null && typeof body === 'object' ? body as Record<string, unknown> : null;
    let accountId = typeof record?.account_id === 'string' ? record.account_id.trim() : '';
    if (!accountId) {
        return c.text('account_id is required', 400);
    }
    const idempotencyKey = options?.idempotencyKey?.trim() || '';

    const validation = validateOutboundPayload(body);
    if (!validation.ok) {
        return c.text(validation.reason, 400);
    }
    const payload: OutboundPayload = validation.value;
    const sendBlockList = await getJsonSetting(c, CONSTANTS.SEND_BLOCK_LIST_KEY) as string[];
    if (recipientIsBlocked(payload.to_mail, sendBlockList)) {
        return c.text(msgs.AddressBlockedMsg, 400);
    }

    const account = await c.env.DB.prepare(
        `SELECT id, source, username, enabled, can_send
           FROM user_mail_accounts
          WHERE id = ? AND user_id = ?`,
    ).bind(accountId, userId).first<{
        id: string; source: string; username: string; enabled: number; can_send: number;
    }>();
    if (!account) {
        return c.text(msgs.ExternalAccountNotFoundMsg, 404);
    }
    const lcState = await lifecycleState(c.env.DB, account.id);
    if (lcState === 'deleting' || lcState === 'purged') {
        return c.text(msgs.ExternalAccountNotFoundMsg, 404);
    }
    if (account.enabled !== 1 || account.can_send !== 1) {
        return c.text(msgs.ExternalAccountCannotSendMsg, 403);
    }

    const fromMatchesAccount = payload.from_addr.toLowerCase() === account.username.toLowerCase();

    let routedPayload = payload;
    if (payload.reply_to_email_id) {
        const original = await loadOriginalMail(c, payload.reply_to_email_id, userId);
        if (original?.source === 'imap_gmail' && original.account_id) {
            const owner = await c.env.DB.prepare(
                `SELECT id, username FROM user_mail_accounts
                  WHERE id = ? AND user_id = ? AND source = 'imap_gmail'
                    AND enabled = 1 AND can_send = 1`,
            ).bind(original.account_id, userId).first<{ id: string; username: string }>();
            const forced = forceGmailReplyRoute(original, owner, payload);
            if (!forced) {
                return c.text(msgs.ExternalAccountCannotSendMsg, 403);
            }
            accountId = forced.accountId;
            routedPayload = forced.payload;
        } else if (payload.provider_thread_id) {
            routedPayload = { ...payload, provider_thread_id: undefined };
            delete routedPayload.provider_thread_id;
        }
    } else if (payload.provider_thread_id) {
        routedPayload = { ...payload, provider_thread_id: undefined };
        delete routedPayload.provider_thread_id;
    }

    if (accountId === account.id && !fromMatchesAccount) {
        return c.text('from_addr must match the account address', 400);
    }

    const ownerAccount = accountId === account.id
        ? account
        : await c.env.DB.prepare(
            `SELECT id, source, username, enabled, can_send
               FROM user_mail_accounts
              WHERE id = ? AND user_id = ?`,
        ).bind(accountId, userId).first<{
            id: string; source: string; username: string; enabled: number; can_send: number;
        }>();
    if (!ownerAccount) {
        return c.text(msgs.ExternalAccountNotFoundMsg, 404);
    }
    const provider = providerForAccountSource(ownerAccount.source);
    if (!provider) {
        return c.text(`unsupported account source: ${ownerAccount.source}`, 400);
    }
    if ((routedPayload.attachments?.length ?? 0) > 0 && !outboundProviderSupportsAttachments(provider)) {
        return c.text('attachments are not supported for this account provider yet', 400);
    }

    const requestHash = await computeOutboundRequestHash({ account_id: accountId, payload: routedPayload });
    const scopedIdempotencyKey = idempotencyKey
        ? scopeSendMailIdempotencyKey('user', userId, idempotencyKey)
        : '';

    let keyOwned = false;
    if (scopedIdempotencyKey) {
        const reservation = await reserveSendMailIdempotency(c.env.DB, scopedIdempotencyKey, requestHash);
        if (reservation.status === 'conflict') {
            throw new SendMailIdempotencyConflictError();
        }
        if (reservation.status === 'replay') {
            const row = await c.env.DB.prepare(
                `SELECT status FROM outbound_mail_jobs WHERE id = ?`,
            ).bind(reservation.jobId).first<{ status: string }>();
            return existingJobResponse(c, reservation.jobId, row?.status);
        }
        keyOwned = reservation.owned;
    }

    let resolvedAttachments: ResolvedOutboundAttachment[] = [];
    try {
        const existing = await c.env.DB.prepare(
            `SELECT id, status FROM outbound_mail_jobs
              WHERE account_id = ? AND request_hash = ?
              ORDER BY rowid DESC LIMIT 1`,
        ).bind(accountId, requestHash).first<{ id: string; status: string }>();
        if (existing) {
            keyOwned = false;
            if (scopedIdempotencyKey) {
                await completeSendMailIdempotency(c.env.DB, scopedIdempotencyKey, existing.id);
            }
            return existingJobResponse(c, existing.id, existing.status);
        }

        const now = Date.now();
        const id = crypto.randomUUID();

        if (routedPayload.attachments?.length) {
            const resolution = await resolveOutboundAttachments(c.env.DB, userId, routedPayload.attachments);
            if (!resolution.ok) {
                if (scopedIdempotencyKey && keyOwned) {
                    await releaseSendMailIdempotency(c.env.DB, scopedIdempotencyKey).catch(() => undefined);
                }
                return c.text(resolution.reason, 400);
            }
            resolvedAttachments = resolution.attachments;
        }
        const { content: _omitContent, ...metaPayload } = routedPayload;
        const payloadJson = JSON.stringify(resolvedAttachments.length
            ? { ...metaPayload, attachments: resolvedAttachments }
            : metaPayload);

        const outcome = await enqueueJobWithAttachments(c.env.DB, userId, {
            id,
            accountId,
            fromAddr: routedPayload.from_addr,
            toMail: routedPayload.to_mail,
            subject: routedPayload.subject,
            bodyText: routedPayload.is_html ? null : routedPayload.content,
            bodyHtml: routedPayload.is_html ? routedPayload.content : null,
            payloadJson,
            requestHash,
            provider,
            now,
        }, resolvedAttachments);
        if (outcome.status !== 'inserted') {
            const winner = await c.env.DB.prepare(
                `SELECT id, status FROM outbound_mail_jobs
                  WHERE account_id = ? AND request_hash = ? LIMIT 1`,
            ).bind(accountId, requestHash).first<{ id: string; status: string }>();
            if (winner) {
                keyOwned = false;
                if (scopedIdempotencyKey) {
                    await completeSendMailIdempotency(c.env.DB, scopedIdempotencyKey, winner.id);
                }
                return existingJobResponse(c, winner.id, winner.status);
            }
            if (scopedIdempotencyKey && keyOwned) {
                await releaseSendMailIdempotency(c.env.DB, scopedIdempotencyKey).catch(() => undefined);
            }
            if (outcome.status === 'conflict') throw outcome.error;
            return c.text('attachment is no longer available', 400);
        }

        // The outbound job row is already committed in D1; keep the idempotency
        // reservation even if completion/sendbox persistence throws below.
        keyOwned = false;
        if (scopedIdempotencyKey) {
            await completeSendMailIdempotency(c.env.DB, scopedIdempotencyKey, id);
        }

        await saveSendbox(c, routedPayload.from_addr, {
            from_name: routedPayload.from_name ?? '',
            to_mail: routedPayload.to_mail,
            to_name: routedPayload.to_name ?? '',
            subject: routedPayload.subject,
            content: routedPayload.content,
            is_html: routedPayload.is_html,
        }, {
            source: 'external_account',
            channel: null,
            reservation_id: null,
            status: 'queued',
        });

        return c.json({ status: 'queued', job_id: id });
    } catch (error) {
        if (scopedIdempotencyKey && keyOwned) {
            await releaseSendMailIdempotency(c.env.DB, scopedIdempotencyKey).catch(() => undefined);
        }
        throw error;
    }
};
