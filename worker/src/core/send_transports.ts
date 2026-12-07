import { Context } from 'hono';
import { createMimeMessage } from 'mimetext';
import { Resend } from 'resend';
import { WorkerMailer } from 'worker-mailer';
import type { WorkerMailerOptions } from 'worker-mailer';
import { threadingHeaders, singleHeaderValue } from './send_guard';

const sanitizeDisplayName = (raw: unknown): string => {
    const clean = singleHeaderValue(raw);
    if (!clean) return '';
    return clean.replace(/["<>\\,\r\n\0]/g, ' ').replace(/\s+/g, ' ').trim();
};

const formatDisplayAddress = (name: unknown, email: string): string => {
    const cleanName = sanitizeDisplayName(name);
    return cleanName ? `${cleanName} <${email}>` : email;
};

export type SendMailBody = {
    from_name: string;
    to_mail: string;
    to_name: string;
    subject: string;
    content: string;
    is_html: boolean;
    in_reply_to?: string;
    references?: string[];
    reply_to_email_id?: string;
};

export const sendMailToVerifyAddress = async (
    c: Context<HonoCustomType>,
    address: string,
    reqJson: SendMailBody,
): Promise<void> => {
    const {
        from_name,
        to_mail,
        to_name,
        subject,
        content,
        is_html,
    } = reqJson;
    const cleanFrom = sanitizeDisplayName(from_name);
    const cleanTo = sanitizeDisplayName(to_name);
    const msg = createMimeMessage();
    msg.setSender(cleanFrom ? { name: cleanFrom, addr: address } : address);
    msg.setRecipient(cleanTo ? { name: cleanTo, addr: to_mail } : to_mail);
    msg.setSubject(subject);
    for (const [name, value] of Object.entries(threadingHeaders(reqJson))) {
        msg.setHeader(name, value);
    }
    msg.addMessage({
        contentType: is_html ? 'text/html' : 'text/plain',
        data: content,
    });
    const { EmailMessage } = await import('cloudflare:email');
    const message = new EmailMessage(address, to_mail, msg.asRaw());
    await c.env.SEND_MAIL.send(message);
};

export const sendMailByBinding = async (
    c: Context<HonoCustomType>,
    address: string,
    reqJson: SendMailBody,
): Promise<void> => {
    const {
        from_name,
        to_mail,
        to_name,
        subject,
        content,
        is_html,
    } = reqJson;
    const cleanFrom = sanitizeDisplayName(from_name);
    const headers = threadingHeaders(reqJson);
    await c.env.SEND_MAIL.send({
        from: cleanFrom ? { email: address, name: cleanFrom } : address,
        to: [formatDisplayAddress(to_name, to_mail)],
        subject,
        ...(is_html ? { html: content } : { text: content }),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
};

export const sendMailByResend = async (
    address: string,
    reqJson: SendMailBody,
    token: string,
): Promise<string | undefined> => {
    const resend = new Resend(token);
    const headers = threadingHeaders(reqJson);
    const { data, error } = await resend.emails.send({
        from: formatDisplayAddress(reqJson.from_name, address),
        to: formatDisplayAddress(reqJson.to_name, reqJson.to_mail),
        subject: reqJson.subject,
        ...(reqJson.is_html ? { html: reqJson.content } : { text: reqJson.content }),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
    if (error) {
        throw new Error(`Resend error: ${error.name} ${error.message}`);
    }
    console.log(`Resend success: ${JSON.stringify(data)}`);
    return data?.id;
};

export const sendMailBySmtp = async (
    _c: Context<HonoCustomType>,
    address: string,
    reqJson: SendMailBody,
    smtpOptions: WorkerMailerOptions,
): Promise<void> => {
    const headers = threadingHeaders(reqJson);
    await WorkerMailer.send(smtpOptions, {
        from: {
            name: sanitizeDisplayName(reqJson.from_name),
            email: address,
        },
        to: {
            name: sanitizeDisplayName(reqJson.to_name),
            email: reqJson.to_mail,
        },
        subject: reqJson.subject,
        text: reqJson.is_html ? undefined : reqJson.content,
        html: reqJson.is_html ? reqJson.content : undefined,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
};
