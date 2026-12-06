import { Context } from 'hono';
import { createMimeMessage } from 'mimetext';
import { Resend } from 'resend';
import { WorkerMailer } from 'worker-mailer';
import type { WorkerMailerOptions } from 'worker-mailer';
import { threadingHeaders } from './send_guard';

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
    const msg = createMimeMessage();
    msg.setSender(from_name ? { name: from_name, addr: address } : address);
    msg.setRecipient(to_name ? { name: to_name, addr: to_mail } : to_mail);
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
    const headers = threadingHeaders(reqJson);
    await c.env.SEND_MAIL.send({
        from: from_name ? { email: address, name: from_name } : address,
        to: to_name ? [`${to_name} <${to_mail}>`] : [to_mail],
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
        from: reqJson.from_name ? `${reqJson.from_name} <${address}>` : address,
        to: reqJson.to_name ? `${reqJson.to_name} <${reqJson.to_mail}>` : reqJson.to_mail,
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
            name: reqJson.from_name,
            email: address,
        },
        to: {
            name: reqJson.to_name,
            email: reqJson.to_mail,
        },
        subject: reqJson.subject,
        text: reqJson.is_html ? undefined : reqJson.content,
        html: reqJson.is_html ? reqJson.content : undefined,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
};
