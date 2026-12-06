import { Context } from 'hono';
import { GMAIL_THREAD_RE, type GmailReplyOriginal } from './outbound_mail';
import { singleHeaderValue } from './send_guard';

export type GmailReplyTarget =
    | {
        ok: true;
        id: string;
        userId: number;
        username: string;
        threadId?: string;
        messageId?: string;
    }
    | { ok: false; reason: 'not_found' | 'not_gmail' | 'not_sendable' };

export const loadOriginalMail = async (
    c: Context<HonoCustomType>,
    emailId: string | undefined,
    userId?: number | string,
): Promise<GmailReplyOriginal | null> => {
    if (!emailId) return null;
    let map = null;
    let excludeSql: ((map: import('../unified/shard_map.ts').ShardMap) => { sql: string; params: string[] }) | null = null;
    if (c.env?.KV) {
        try {
            const { loadShardMap, hasRemoteShards, excludeRemoteSql } = await import('../unified/federation_scope.ts');
            const loaded = await loadShardMap(c.env);
            if (hasRemoteShards(loaded)) {
                map = loaded;
                excludeSql = excludeRemoteSql;
            }
        } catch { /* fall through to primary lookup */ }
    }
    const exclude = map && excludeSql ? excludeSql(map) : null;
    const local = exclude
        ? await c.env.DB.prepare(
            `SELECT account_id, source, provider_thread_id, message_id_header
               FROM emails WHERE id = ? AND ${exclude.sql}`,
        ).bind(emailId, ...exclude.params).first<GmailReplyOriginal>()
        : await c.env.DB.prepare(
            `SELECT account_id, source, provider_thread_id, message_id_header
               FROM emails WHERE id = ?`,
        ).bind(emailId).first<GmailReplyOriginal>();
    if (local) return local;
    if (!map) return null;
    try {
        const { fanOutGet } = await import('../unified/federation.ts');
        const scoped = userId !== undefined && userId !== null && userId !== '';
        const authValue = scoped
            ? { userPayload: { user_id: Number(userId) }, isAdmin: false, userRole: null }
            : { userPayload: null, isAdmin: true, userRole: c.env.ADMIN_USER_ROLE || 'admin' };
        const shardContext = new Proxy(c, {
            get(target, prop) {
                if (prop === 'get') {
                    return (key: string) => (key === 'unifiedUserAuth' ? authValue : target.get(key as never));
                }
                const val = Reflect.get(target, prop);
                return typeof val === 'function' ? val.bind(target) : val;
            },
        });
        const res = await fanOutGet(shardContext, map, `/shard/emails/${encodeURIComponent(emailId)}`);
        if (!res.ok) return null;
        return await res.json<GmailReplyOriginal>();
    } catch {
        return null;
    }
};

export const resolveGmailReplyTarget = async (
    c: Context<HonoCustomType>,
    replyToEmailId: string | undefined,
    userId?: number | string,
): Promise<GmailReplyTarget> => {
    const original = await loadOriginalMail(c, replyToEmailId, userId);
    if (!original?.account_id) return { ok: false, reason: 'not_found' };
    if (original.source !== 'imap_gmail') return { ok: false, reason: 'not_gmail' };
    const scoped = userId !== undefined && userId !== null && userId !== '';
    const account = await (scoped
        ? c.env.DB.prepare(
            `SELECT id, user_id, username FROM user_mail_accounts
              WHERE id = ? AND user_id = ? AND source = 'imap_gmail'
                AND enabled = 1 AND can_send = 1`,
        ).bind(original.account_id, userId)
        : c.env.DB.prepare(
            `SELECT id, user_id, username FROM user_mail_accounts
              WHERE id = ? AND source = 'imap_gmail'
                AND enabled = 1 AND can_send = 1`,
        ).bind(original.account_id)
    ).first<{ id: string; user_id: number; username: string }>();
    if (!account?.username) return { ok: false, reason: 'not_sendable' };
    const storedThread = original.provider_thread_id?.trim().toLowerCase() ?? '';
    const threadId = GMAIL_THREAD_RE.test(storedThread) ? storedThread : undefined;
    const messageId = singleHeaderValue(original.message_id_header);
    return {
        ok: true,
        id: account.id,
        userId: account.user_id,
        username: account.username,
        threadId,
        messageId,
    };
};

export const resolveGmailReplyAccount = async (
    c: Context<HonoCustomType>,
    replyToEmailId: string | undefined,
    userId: number | string | undefined,
): Promise<{ id: string; username: string; threadId?: string; messageId?: string } | null> => {
    if (!replyToEmailId || userId === undefined || userId === null || userId === '') return null;
    const target = await resolveGmailReplyTarget(c, replyToEmailId, userId);
    if (!target.ok) return null;
    return {
        id: target.id,
        username: target.username,
        threadId: target.threadId,
        messageId: target.messageId,
    };
};
