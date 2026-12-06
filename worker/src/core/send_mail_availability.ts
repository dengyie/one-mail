import { Context } from 'hono';
import type { WorkerMailerOptions } from 'worker-mailer';
import { getDomains, getStringArray, normalizeDomains, trimLower } from '../utils';
import { getDomainResendToken, resolveSendMailChannel } from './send_mail_channel';
import {
    SmtpConfigError,
    getSmtpConfigForDomain,
    parseSmtpConfigMap,
    validateSmtpOptions,
} from './smtp_config';

export const isSendMailEnabled = (
    c: Context<HonoCustomType>,
    mailDomain: string,
): boolean => {
    const domainResendToken = getDomainResendToken(c.env, mailDomain);
    if (domainResendToken) {
        return true;
    }
    let smtpConfig: WorkerMailerOptions | null = null;
    try {
        smtpConfig = getSmtpConfigForDomain(
            parseSmtpConfigMap(c.env.SMTP_CONFIG),
            mailDomain,
        ) as WorkerMailerOptions | null;
    } catch (error) {
        if (!(error instanceof SmtpConfigError)) {
            throw error;
        }
        console.error(`SMTP_CONFIG rejected for ${mailDomain}`, error);
        return false;
    }
    if (smtpConfig != null) {
        try {
            validateSmtpOptions(mailDomain, smtpConfig);
            return true;
        } catch (error) {
            if (!(error instanceof SmtpConfigError)) {
                throw error;
            }
            console.error(`SMTP_CONFIG rejected for ${mailDomain}`, error);
            return false;
        }
    }
    const channel = resolveSendMailChannel<WorkerMailerOptions>({
        domainResendToken: null,
        globalResendToken: c.env.RESEND_TOKEN,
        smtpConfig: null,
        sendMailBindingEnabled: isSendMailBindingEnabled(c, mailDomain),
    });
    return channel.kind !== 'none';
};

export const isSendMailBindingEnabled = (
    c: Context<HonoCustomType>,
    mailDomain: string,
): boolean => {
    if (!c.env.SEND_MAIL) {
        return false;
    }
    const sendMailDomains = normalizeDomains(getStringArray(c.env.SEND_MAIL_DOMAINS));
    if (sendMailDomains.length === 0) {
        return true;
    }
    return sendMailDomains.includes(trimLower(mailDomain));
};

export const isAnySendMailEnabled = (c: Context<HonoCustomType>): boolean => {
    const domains = getDomains(c);
    return domains.some(domain => isSendMailEnabled(c, domain));
};
