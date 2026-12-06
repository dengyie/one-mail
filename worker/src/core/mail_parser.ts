export const commonParseMail = async (parsedEmailContext: ParsedEmailContext): Promise<{
    sender: string;
    subject: string;
    text: string;
    html: string;
    headers?: Record<string, string>[];
    attachments?: ParsedEmailAttachment[];
} | undefined> => {
    if (!parsedEmailContext || !parsedEmailContext.rawEmail) {
        return undefined;
    }
    if (parsedEmailContext.parsedEmail) {
        return parsedEmailContext.parsedEmail;
    }
    const raw_mail = parsedEmailContext.rawEmail;
    try {
        const { default: PostalMime } = await import('postal-mime');
        const parsedEmail = await PostalMime.parse(raw_mail);
        parsedEmailContext.parsedEmail = {
            sender: parsedEmail.from ? `${parsedEmail.from.name} <${parsedEmail.from.address}>` : '',
            subject: parsedEmail.subject || '',
            text: parsedEmail.text || '',
            html: parsedEmail.html || '',
            headers: parsedEmail.headers || [],
            attachments: (parsedEmail.attachments || []).map(att => ({
                filename: att.filename || 'attachment',
                mimeType: att.mimeType || 'application/octet-stream',
                content: typeof att.content === 'string'
                    ? new TextEncoder().encode(att.content)
                    : new Uint8Array(att.content),
                disposition: att.disposition || 'attachment',
            })),
        };
        return parsedEmailContext.parsedEmail;
    } catch (e) {
        console.error('Failed use PostalMime to parse email', e);
    }
    return undefined;
};
