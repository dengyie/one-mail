import { siteClient } from './clients';

// Mail account callers historically passed a pre-serialized JSON string. Keep
// accepting that shape while ensuring axios receives an object for JSON APIs.
export const normalizeMailAccountBody = (body) => {
    if (typeof body !== 'string') return body;
    let parsed;
    try {
        parsed = JSON.parse(body);
    } catch (cause) {
        throw new Error('mail account body must be valid JSON', { cause });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('mail account body must be a JSON object');
    }
    return parsed;
};

export const userMailAccounts = {
    list: async (options = {}) => {
        const res = await siteClient.get('/user_api/mail_accounts', options);
        return {
            ...res,
            results: (res?.results || []).map((row) => ({
                ...row,
                protocol: row.protocol || 'imap',
                use_ssl: row.use_ssl ?? true,
                pop3_ssl: row.pop3_ssl ?? true,
                pop3_use_stls: row.pop3_use_stls ?? false,
            })),
        };
    },
    create: (body) => siteClient.post('/user_api/mail_accounts', { body: normalizeMailAccountBody(body) }),
    discover: (email) => siteClient.post('/user_api/mail_accounts/discover', { body: { email } }),
    smartConnect: (body) => siteClient.post('/user_api/mail_accounts/smart-connect', { body }),
    remove: (id) => siteClient.delete(`/user_api/mail_accounts/${encodeURIComponent(id)}`),
    toggle: (id) => siteClient.post(`/user_api/mail_accounts/${encodeURIComponent(id)}/toggle`),
    // Explicit 501 until Worker/aggregator dispatch is implemented; no UI action yet.
    testConnection: (id, options = {}) => siteClient.post(`/user_api/mail_accounts/${encodeURIComponent(id)}/test-connection`, options),
    syncNow: (id, options = {}) => siteClient.post(`/user_api/mail_accounts/${encodeURIComponent(id)}/sync`, options),
    setCanSend: (id, canSend) => siteClient.post(
        `/admin/unified/mail_accounts/${encodeURIComponent(id)}/can_send`,
        { body: { can_send: canSend } },
    ),
};
