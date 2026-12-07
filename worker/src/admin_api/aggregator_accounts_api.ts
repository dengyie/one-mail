import { Context } from "hono";
import i18n from "../i18n";
import { decryptCredCtx as decryptCred, encryptCredCtx as encryptCred } from "../user_api/cred_crypto";
import { mergeRotatedRefreshToken } from "../unified/mail_account_actions";
import { safeFolders, withSpamFolders } from "../user_api/mail_folders";
import type { MailAccountRow } from "../user_api/mail_account_view";
import { boundedError } from "../user_api/mail_account_validation";

const EXPORT_ERROR_DEBOUNCE_MS = 15 * 60 * 1000;

async function recordExportError(
    c: Context<HonoCustomType>,
    accountId: string,
    message: string,
): Promise<void> {
    const now = Date.now();
    try {
        await c.env.DB.prepare(
            `UPDATE user_mail_accounts
                SET last_error = ?, last_sync_at = ?
              WHERE id = ?
                AND (last_error IS NOT ? OR last_sync_at IS NULL OR last_sync_at < ?)`,
        ).bind(message, now, accountId, message, now - EXPORT_ERROR_DEBOUNCE_MS).run();
    } catch (recordError) {
        console.error(`failed to record export error for account ${accountId}`, recordError);
    }
}

export const exportForAggregator = async (c: Context<HonoCustomType>) => {
    const { results } = await c.env.DB.prepare(
        `SELECT id, user_id, source, host, port, username, cred_enc, protocol,
                folders_json, oauth_enc, use_ssl, pop3_host, pop3_port, pop3_ssl,
                pop3_use_stls, can_send, smtp_host, smtp_port, smtp_ssl, proxy_policy
         FROM user_mail_accounts WHERE enabled = 1`,
    ).all<MailAccountRow>();
    const blockedIds = new Set<string>();
    try {
        const { results: lifecycleRows } = await c.env.DB.prepare(
            `SELECT account_id FROM mail_account_lifecycle WHERE state IN ('deleting', 'purged')`,
        ).all<{ account_id: string }>();
        for (const r of lifecycleRows || []) {
            if (r.account_id) blockedIds.add(r.account_id);
        }
    } catch {
        // Legacy DB without mail_account_lifecycle table yet.
    }
    const spamByAccount = new Map<string, string[]>();
    try {
        const { results: spamRows } = await c.env.DB.prepare(
            `SELECT mail_account_id, canonical_name FROM mail_account_folders
              WHERE folder_type = 'spam' AND canonical_name IS NOT NULL`,
        ).all<{ mail_account_id: string; canonical_name: string }>();
        for (const row of spamRows || []) {
            const list = spamByAccount.get(row.mail_account_id) ?? [];
            list.push(row.canonical_name);
            spamByAccount.set(row.mail_account_id, list);
        }
    } catch (e) {
        console.error("load spam folders for aggregator export failed", e);
    }
    const out = [];
    for (const r of results || []) {
        if (blockedIds.has(r.id)) continue;
        let password: string;
        let oauth: string | null = null;
        try {
            password = await decryptCred(c, r.cred_enc);
        } catch (e) {
            const message = boundedError(e, "cred decrypt failed");
            console.error(`decrypt cred failed for account ${r.id}`, e);
            await recordExportError(c, r.id, message);
            continue;
        }
        if (r.oauth_enc) {
            try {
                oauth = await decryptCred(c, r.oauth_enc);
            } catch (e) {
                const message = boundedError(e, "oauth decrypt failed");
                console.error(`decrypt oauth failed for account ${r.id}`, e);
                await recordExportError(c, r.id, message);
                continue;
            }
        }
        try {
            out.push({
                id: r.id,
                source: r.source,
                host: r.host,
                port: r.port,
                username: r.username,
                password,
                protocol: r.protocol,
                folders: withSpamFolders(safeFolders(r.folders_json), spamByAccount.get(r.id) ?? []),
                use_ssl: r.use_ssl == null ? true : r.use_ssl === 1,
                pop3_host: r.pop3_host || null,
                pop3_port: r.pop3_port ?? null,
                pop3_ssl: r.pop3_ssl == null ? null : r.pop3_ssl === 1,
                pop3_use_stls: r.pop3_use_stls == null ? false : r.pop3_use_stls === 1,
                smtp_host: r.smtp_host || null,
                smtp_port: r.smtp_port ?? null,
                smtp_ssl: r.smtp_ssl == null ? null : r.smtp_ssl === 1,
                proxy_policy: r.proxy_policy || "auto",
                can_send: r.can_send === 1,
                oauth: oauth == null ? null : JSON.parse(oauth),
            });
        } catch (e) {
            const message = boundedError(e, "oauth parse failed");
            console.error(`parse oauth failed for account ${r.id}`, e);
            await recordExportError(c, r.id, message);
        }
    }
    c.header("Cache-Control", "no-store");
    return c.json({ accounts: out });
};

export const reportStatus = async (c: Context<HonoCustomType>) => {
    const { id } = c.req.param();
    const body = await c.req.json().catch(() => ({})) as { error?: string };
    const error = body.error ? String(body.error).slice(0, 200) : null;
    const { meta } = await c.env.DB.prepare(
        `UPDATE user_mail_accounts SET last_sync_at = ?, last_error = ? WHERE id = ?`,
    ).bind(Date.now(), error, id).run();
    const changes = (meta as { changes?: number })?.changes ?? 0;
    if (changes === 0) return c.json({ error: "not found" }, 404);
    return c.json({ success: true });
};

export const reportRefreshToken = async (c: Context<HonoCustomType>) => {
    const { id } = c.req.param();
    const msgs = i18n.getMessagesbyContext(c);
    const body = await c.req.json().catch(() => ({})) as {
        refresh_token?: string;
        expected_prev_rt?: string;
        client_id?: unknown;
    };
    const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
    const expectedPrevRt = typeof body.expected_prev_rt === "string" ? body.expected_prev_rt.trim() : "";
    let clientId = "";
    if (body.client_id !== undefined && body.client_id !== null && body.client_id !== "") {
        if (typeof body.client_id !== "string") {
            return c.text(msgs.InvalidInputMsg, 400);
        }
        clientId = body.client_id.trim();
        if (!clientId || clientId.length > 256 || /[\r\n\0]/.test(clientId)) {
            return c.text(msgs.InvalidInputMsg, 400);
        }
    }
    if (!refreshToken || refreshToken.length > 4096) {
        return c.text(msgs.InvalidInputMsg, 400);
    }
    const row = await c.env.DB.prepare(
        `SELECT oauth_enc FROM user_mail_accounts WHERE id = ?`,
    ).bind(id).first<{ oauth_enc: string | null }>();
    if (!row) return c.json({ error: "not found" }, 404);
    let oauthJson: string;
    try {
        const decrypted = row.oauth_enc ? await decryptCred(c, row.oauth_enc) : null;
        if (expectedPrevRt && decrypted) {
            try {
                const currentObj = JSON.parse(decrypted) as { refresh_token?: unknown };
                const currentRt = typeof currentObj?.refresh_token === "string" ? currentObj.refresh_token.trim() : "";
                if (currentRt && currentRt !== expectedPrevRt && currentRt !== refreshToken) {
                    return c.json({ error: "refresh_token already updated (CAS mismatch)" }, 409);
                }
            } catch {
                // Fall through to mergeRotatedRefreshToken validation.
            }
        }
        const merged = mergeRotatedRefreshToken(decrypted, refreshToken, clientId || undefined);
        if (!merged.ok) {
            console.error(`refresh_token write-back rejected for ${id}: ${merged.reason}`);
            return c.text(msgs.InvalidInputMsg, 400);
        }
        oauthJson = merged.oauthJson;
    } catch (e) {
        console.error(`decrypt oauth failed for refresh_token write-back ${id}`, e);
        return c.text(msgs.InvalidInputMsg, 500);
    }
    const oauthEnc = await encryptCred(c, oauthJson);
    const { meta } = await c.env.DB.prepare(
        `UPDATE user_mail_accounts SET oauth_enc = ?, last_error = NULL WHERE id = ? AND oauth_enc IS ?`,
    ).bind(oauthEnc, id, row.oauth_enc).run();
    const changes = (meta as { changes?: number })?.changes ?? 0;
    if (changes === 0) {
        const stillExists = await c.env.DB.prepare(
            `SELECT 1 AS ok FROM user_mail_accounts WHERE id = ?`,
        ).bind(id).first<{ ok: number }>();
        if (!stillExists) return c.json({ error: "not found" }, 404);
        return c.json({ error: "concurrent refresh_token update" }, 409);
    }
    return c.json({ success: true });
};

export const setCanSend = async (c: Context<HonoCustomType>) => {
    const { id } = c.req.param();
    const body = await c.req.json().catch(() => ({})) as { can_send?: unknown };
    const canSend = body.can_send === true;
    const { meta } = await c.env.DB.prepare(
        `UPDATE user_mail_accounts SET can_send = ? WHERE id = ?`,
    ).bind(canSend ? 1 : 0, id).run();
    const changes = (meta as { changes?: number })?.changes ?? 0;
    if (changes === 0) return c.json({ error: "not found" }, 404);
    return c.json({ success: true, can_send: canSend });
};
