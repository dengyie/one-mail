import { safeFolders } from "./mail_folders";
import { parseConfiguredAliases } from "../unified/extra_endpoints.ts";

/**
 * Stored `user_mail_accounts` row and its credential-free public projection.
 * Kept apart from mail_accounts.ts so that module stays inside its line budget.
 */
export interface MailAccountRow {
    id: string;
    user_id: number;
    label: string | null;
    source: string;
    host: string;
    port: number;
    username: string;
    cred_enc: string;
    protocol: string;
    folders_json: string | null;
    oauth_enc: string | null;
    // POP3 settings are nullable for compatibility with rows created before
    // the POP3 configuration migration. Null pop3_ssl means inherit use_ssl.
    use_ssl: number | null;
    pop3_host: string | null;
    pop3_port: number | null;
    pop3_ssl: number | null;
    pop3_use_stls: number | null;
    enabled: number;
    can_send: number;
    smtp_host?: string | null;
    smtp_port?: number | null;
    smtp_ssl?: number | null;
    proxy_policy?: string | null;
    aliases_json?: string | null;
    last_sync_at: number | null;
    last_error: string | null;
    created_at: number;
}

/** 对外返回时剔除一切凭据字段（cred_enc / oauth_enc / 解密值）。 */
export const safeRow = (r: MailAccountRow) => ({
    id: r.id,
    label: r.label,
    source: r.source,
    host: r.host,
    port: r.port,
    username: r.username,
    protocol: r.protocol,
    folders: safeFolders(r.folders_json),
    use_ssl: r.use_ssl == null ? true : r.use_ssl === 1,
    pop3_host: r.pop3_host || null,
    pop3_port: r.pop3_port ?? null,
    pop3_ssl: r.pop3_ssl == null ? null : r.pop3_ssl === 1,
    pop3_use_stls: r.pop3_use_stls == null ? false : r.pop3_use_stls === 1,
    smtp_host: r.smtp_host || null,
    smtp_port: r.smtp_port ?? null,
    smtp_ssl: r.smtp_ssl == null ? true : r.smtp_ssl === 1,
    proxy_policy: r.proxy_policy || "auto",
    // Configured aliases (may be absent before the aliases_json migration).
    aliases: parseConfiguredAliases(r.aliases_json),
    enabled: r.enabled === 1,
    can_send: r.can_send === 1,
    last_sync_at: r.last_sync_at,
    last_error: r.last_error,
    created_at: r.created_at,
});
