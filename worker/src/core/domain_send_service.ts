import { Context } from 'hono';
import type { WorkerMailerOptions } from 'worker-mailer';
import i18n from '../i18n';
import { CONSTANTS } from '../constants';
import { getJsonSetting, getDomains, getMailDomain, includesDomain } from '../utils';
import { isSendMailBindingEnabled, updateAddressUpdatedAt } from '../common';
import { getDomainResendToken, resolveSendMailChannel } from './send_mail_channel';
import {
    SmtpConfigError,
    getSmtpConfigForDomain,
    parseSmtpConfigMap,
    validateSmtpOptions,
} from './smtp_config';
import {
    persistChannelFromDispatch,
    resolveSendMailSource,
    type SendMailSource,
} from './sendbox_source';
import { recipientIsBlocked } from './send_guard';
import {
    type SendMailBody,
    sendMailByBinding,
    sendMailByResend,
    sendMailBySmtp,
    sendMailToVerifyAddress,
} from './send_transports';
import { singleHeaderValue } from './send_guard';
import { saveSendbox, saveSendboxIfMissing } from './sendbox_store';
import { getSendBalanceState, reserveSendBalance, refundSendBalance } from '../mails_api/send_balance';
import {
    reserveSendMailLimit,
    type SendMailLimitReservation,
    hashSendMailRequest,
    scopeSendMailIdempotencyKey,
    SendMailDeliveryUnknownError,
} from '../mails_api/send_mail_limit_utils';

export const sendMail = async (
    c: Context<HonoCustomType>,
    address: string,
    reqJson: SendMailBody,
    options?: {
        isAdmin?: boolean;
        addressId?: number | string;
        idempotencyKey?: string;
        source?: SendMailSource;
    },
): Promise<void> => {
    const msgs = i18n.getMessagesbyContext(c);
    if (!address) {
        throw new Error(msgs.AddressNotFoundMsg);
    }
    if (options?.addressId !== undefined && options?.addressId !== null) {
        const activeAddress = await c.env.DB.prepare(
            `SELECT id FROM address WHERE id = ? AND name = ?`,
        ).bind(options.addressId, address).first();
        if (!activeAddress) {
            throw new Error(msgs.AddressNotFoundMsg);
        }
    }
    const mailDomain = getMailDomain(address);
    const domains = getDomains(c);
    if (!includesDomain(domains, mailDomain)) {
        throw new Error(msgs.InvalidDomainMsg);
    }
    const sendBalanceState = await getSendBalanceState(c, address, {
        isAdmin: options?.isAdmin,
    });
    let balanceReserved = false;
    const rawToMail = typeof reqJson.to_mail === 'string' ? reqJson.to_mail.trim() : '';
    const SAFE_SINGLE_EMAIL_RE = /^[^\s@<>,"'\\;:\r\n\0]+@[^\s@<>,"'\\;:\r\n\0]+\.[^\s@<>,"'\\;:\r\n\0]+$/;
    if (!rawToMail || rawToMail.length > 254 || !SAFE_SINGLE_EMAIL_RE.test(rawToMail)) {
        throw new Error(msgs.InvalidToMailMsg);
    }
    const to_mail = rawToMail;
    const sendBlockList = await getJsonSetting(c, CONSTANTS.SEND_BLOCK_LIST_KEY) as string[];
    if (recipientIsBlocked(to_mail, sendBlockList)) {
        throw new Error(msgs.AddressBlockedMsg);
    }
    const subject = typeof reqJson.subject === 'string' ? reqJson.subject : '';
    if (!subject) {
        throw new Error(msgs.SubjectEmptyMsg);
    }
    if (/[\r\n\0]/.test(subject) || subject.length > 998) {
        throw new Error(msgs.InvalidInputMsg);
    }
    if ((reqJson.from_name && singleHeaderValue(reqJson.from_name) === null)
        || (reqJson.to_name && singleHeaderValue(reqJson.to_name) === null)) {
        throw new Error(msgs.InvalidInputMsg);
    }
    const { content } = reqJson;
    if (!content) {
        throw new Error(msgs.ContentEmptyMsg);
    }
    const sanitizedReq: SendMailBody = { ...reqJson, to_mail };
    const domainResendToken = getDomainResendToken(c.env, mailDomain);
    let smtpParseError: SmtpConfigError | null = null;
    let smtpConfig: WorkerMailerOptions | null = null;
    if (!domainResendToken) {
        try {
            const smtpConfigMap = parseSmtpConfigMap(c.env.SMTP_CONFIG);
            smtpConfig = getSmtpConfigForDomain(smtpConfigMap, mailDomain) as WorkerMailerOptions | null;
        } catch (error) {
            if (error instanceof SmtpConfigError) {
                smtpParseError = error;
            } else {
                throw error;
            }
        }
    }
    const channel = resolveSendMailChannel<WorkerMailerOptions>({
        domainResendToken,
        globalResendToken: c.env.RESEND_TOKEN,
        smtpConfig,
        sendMailBindingEnabled: isSendMailBindingEnabled(c, mailDomain),
    });
    const verifiedAddressList = c.env.SEND_MAIL
        ? await getJsonSetting(c, CONSTANTS.VERIFIED_ADDRESS_LIST_KEY) || []
        : [];
    const sendByVerifiedAddressList = verifiedAddressList.includes(to_mail);
    let sendMailLimitReservation: SendMailLimitReservation | null = null;
    let providerDispatchStarted = false;
    let providerMessageId: string | undefined;

    if (!sendByVerifiedAddressList) {
        if (smtpParseError) {
            throw new Error(
                `${msgs.InvalidSmtpConfigMsg}: ${smtpParseError.message}`,
                { cause: smtpParseError },
            );
        }
        if (channel.kind === 'smtp') {
            try {
                validateSmtpOptions(mailDomain, channel.options);
            } catch (error) {
                if (error instanceof SmtpConfigError) {
                    throw new Error(
                        `${msgs.InvalidSmtpConfigMsg}: ${error.message}`,
                        { cause: error },
                    );
                }
                throw error;
            }
        }
    }

    try {
        const rawIdempotencyKey = options?.idempotencyKey;
        const idempotencyKey = rawIdempotencyKey
            ? scopeSendMailIdempotencyKey('addr', address, rawIdempotencyKey)
            : undefined;
        const requestHash = idempotencyKey ? await hashSendMailRequest({ address, reqJson }) : undefined;
        sendMailLimitReservation = await reserveSendMailLimit(c, { idempotencyKey, requestHash });
        if (sendMailLimitReservation?.replay === "sent") {
            await saveSendboxIfMissing(c, address, reqJson as unknown as Record<string, unknown>, {
                source: resolveSendMailSource({
                    explicit: options?.source,
                    path: c.req.path,
                    header: c.req.raw.headers.get('x-one-mail-client'),
                }),
                ...persistChannelFromDispatch({ sendByVerifiedAddressList, channel }),
                reservation_id: sendMailLimitReservation.id ?? null,
            });
            return;
        }
        if (sendMailLimitReservation?.replay === 'unknown') throw new SendMailDeliveryUnknownError();
        if (!sendByVerifiedAddressList && sendBalanceState.needCheckBalance) {
            balanceReserved = await reserveSendBalance(c, address);
            if (!balanceReserved) {
                throw new Error(msgs.NoBalanceMsg);
            }
            if (sendMailLimitReservation) {
                await sendMailLimitReservation.markBalanceReserved(address, options?.addressId ?? '');
            }
        }

        if (!sendByVerifiedAddressList && channel.kind === 'none') {
            throw new Error(msgs.EnableResendOrSmtpOrSendMailMsg + ' (' + mailDomain + ')');
        }
        if (sendMailLimitReservation) {
            await sendMailLimitReservation.markDispatchStarted();
            providerDispatchStarted = true;
        }
        if (sendByVerifiedAddressList) {
            await sendMailToVerifyAddress(c, address, sanitizedReq);
        } else if (channel.kind === 'resend') {
            providerMessageId = await sendMailByResend(address, sanitizedReq, channel.token);
        } else if (channel.kind === 'smtp') {
            await sendMailBySmtp(c, address, sanitizedReq, channel.options);
        } else if (channel.kind === 'binding') {
            await sendMailByBinding(c, address, sanitizedReq);
        } else {
            throw new Error(msgs.EnableResendOrSmtpOrSendMailMsg + ' (' + mailDomain + ')');
        }
        if (sendMailLimitReservation) await sendMailLimitReservation.markDispatchSucceeded();
    } catch (error) {
        if (providerDispatchStarted) {
            console.error('Provider dispatch outcome is unknown', error);
            throw new SendMailDeliveryUnknownError();
        }
        if (sendMailLimitReservation) {
            try { await sendMailLimitReservation.release(); }
            catch (releaseError) { console.error('Failed to release send mail limit reservation', releaseError); }
        }
        if (balanceReserved) {
            try { await refundSendBalance(c, address); }
            catch (refundError) { console.error('Failed to refund send balance', refundError); }
        }
        throw error;
    }

    if (sendMailLimitReservation) {
        try {
            await sendMailLimitReservation.commit();
        } catch (commitError) {
            console.error(
                'Failed to commit send mail limit reservation; reconciliation will promote sent state',
                commitError,
            );
        }
    }
    updateAddressUpdatedAt(c, address);
    const persist = persistChannelFromDispatch({
        sendByVerifiedAddressList,
        channel,
    });
    const source = resolveSendMailSource({
        explicit: options?.source,
        path: c.req.path,
        header: c.req.raw.headers.get('x-one-mail-client'),
    });
    await saveSendbox(c, address, reqJson as unknown as Record<string, unknown>, {
        source,
        channel: persist.channel,
        channel_source: persist.channel_source,
        provider_message_id: providerMessageId,
        reservation_id: sendMailLimitReservation?.id ?? null,
    });
};
