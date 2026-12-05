import { normalizeToAddr } from "./addr_case.ts";

/**
 * Helpers that turn an aggregator/native row into the `emails` INSERT parameter
 * list. Split out of ingest.ts to keep that entry module inside its line
 * budget; ingest.ts re-exports the public names for existing callers.
 */

export const jsonText = (value: unknown, fallback: unknown): string =>
    typeof value === "string" ? value : JSON.stringify(value ?? fallback);

export const nullableText = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;

export const nullableInteger = (value: unknown): number | null =>
    typeof value === "number" && Number.isInteger(value) ? value : null;

/** Address semantics: lowercase, trim, and require a usable address shape. */
export const nullableAddr = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const text = value.trim().toLowerCase();
    return text && text.includes("@") && !/\s/.test(text) ? text : null;
};

/**
 * Normalize the recipient list to a JSON array of lowercase, deduped addresses.
 *
 * Missing/garbage input becomes `[]` (old aggregator during a rolling deploy),
 * never an error: alias exposure must not fail a batch that the previous
 * aggregator version could ingest.
 */
export const recipientJson = (value: unknown): string => {
    let items: unknown[] = [];
    if (Array.isArray(value)) items = value;
    else if (typeof value === "string" && value) {
        try {
            const parsed = JSON.parse(value);
            items = Array.isArray(parsed) ? parsed : [value];
        } catch {
            items = value.split(",");
        }
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of items) {
        const addr = nullableAddr(item);
        if (!addr || seen.has(addr)) continue;
        seen.add(addr);
        out.push(addr);
    }
    return JSON.stringify(out);
};

// 未来时间戳容忍窗口：发送方钟表略快是常态，但「伪造 Date 头」会把邮件永久钉在
// 收件箱顶部（列表按 COALESCE(internal_date, received_at) DESC 排序，未来时间戳
// 在到期前永远排第一）。超过一天的未来时间一律视为不可信。
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * 从 Received 头里取接收服务器的真实时间。
 *
 * Date 头由发件人控制，可能被伪造成未来；Received 头是本侧/上游收信服务器在
 * 投递时追加的，末尾那段 RFC 2822 时间才是可信的收信时刻。
 */
const receivedHeaderTime = (headersJson: unknown): number | null => {
    if (headersJson == null) return null;
    let headers: unknown = headersJson;
    if (typeof headersJson === "string") {
        if (!headersJson) return null;
        try {
            headers = JSON.parse(headersJson);
        } catch {
            return null;
        }
    }
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) return null;
    const received = (headers as Record<string, unknown>).Received;
    if (typeof received !== "string") return null;
    const separator = received.lastIndexOf(";");
    if (separator < 0) return null;
    const time = Date.parse(received.slice(separator + 1).trim());
    return Number.isSafeInteger(time) && time > 0 ? time : null;
};

/**
 * 把不可信的未来时间戳收敛到可排序的真实时刻。
 *
 * 优先级：Received 头时间 → 入库时间(now)。`internal_date` 与 `received_at` 同步
 * 处理，否则 COALESCE 仍会取到那个未来值继续置顶。nowMs <= 0 表示只是写入前
 * 的参数校验（没有真实时钟），必须保持原样，不能把正常数据改成 1970。
 */
export const sanitizeFutureTimestamps = (
    receivedAt: number | null,
    internalDate: number | null,
    headersJson: unknown,
    nowMs: number,
): { receivedAt: number | null; internalDate: number | null } => {
    if (nowMs <= 0) return { receivedAt, internalDate };
    const limit = nowMs + MAX_FUTURE_SKEW_MS;
    const future = (value: number | null) => value != null && value > limit;
    if (!future(receivedAt) && !future(internalDate)) return { receivedAt, internalDate };
    const fallback = receivedHeaderTime(headersJson) ?? nowMs;
    // Received 头本身也可能来自一台钟快的主机；同样只接受不超窗的值。
    const settled = fallback > limit ? nowMs : fallback;
    return {
        receivedAt: future(receivedAt) ? settled : receivedAt,
        internalDate: future(internalDate) ? null : internalDate,
    };
};

export const hasAttachments = (e: Record<string, unknown>): number | null => {
    if (e.has_attachments === 0 || e.has_attachments === 1) return e.has_attachments;
    const value = e.attachments_json;
    if (Array.isArray(value)) return value.length > 0 ? 1 : 0;
    if (typeof value === "string") {
        try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? (parsed.length > 0 ? 1 : 0) : null;
        } catch {
            return null;
        }
    }
    return null;
};

export function toEmailInsertParams(e: Record<string, unknown>, id: string, nowMs: number): unknown[] {
    // from_addr/to_addr/account_id 必须非空：account_id 是外部邮件稳定租户身份；
    // CF native 双写路径 account_id=toAddress 恒非空。
    const toAddr = e.to_addr;
    if (![e.from_addr, toAddr, e.account_id].every(value => typeof value === "string" && value.length > 0)) {
        throw new Error("from_addr/to_addr/account_id required");
    }
    if (e.id != null && (typeof e.id !== "string" || !e.id.length || e.id.length > 200)) throw new Error("invalid email id");
    for (const name of ["received_at", "internal_date", "updated_at"]) {
        const value = e[name];
        if (value != null && (typeof value !== "number" || !Number.isSafeInteger(value))) throw new Error(`invalid ${name}`);
    }
    for (const name of ["is_read", "is_starred"]) {
        if (e[name] != null && e[name] !== 0 && e[name] !== 1) throw new Error(`invalid ${name}`);
    }
    const legacyImapUid = nullableText(e.imap_uid);
    // 兼容滚动部署：旧 aggregator 尚未发送 source_key 时，现有 imap_uid 本身已经
    // 是 account/folder/UIDVALIDITY/UID（或 POP3/Graph legacy key）的稳定去重键。
    const sourceKey = nullableText(e.source_key) ?? legacyImapUid;
    const provider = nullableText(e.provider);
    const providerMessageId = nullableText(e.provider_message_id);
    if (providerMessageId && !provider) {
        throw new Error("provider required when provider_message_id is set");
    }
    // 排序字段先过一遍未来时间戳收敛：伪造的 Date 头不能让邮件长期占住列表首行。
    const timestamps = sanitizeFutureTimestamps(
        nullableInteger(e.received_at),
        nullableInteger(e.internal_date),
        e.headers_json,
        nowMs,
    );
    return [
        id,
        e.source ?? "imap_unknown",
        e.account_id,
        e.from_addr, normalizeToAddr(toAddr as string),
        e.subject ?? "",
        e.text_body ?? "",
        e.html_body ?? "",
        timestamps.receivedAt ?? nowMs,
        timestamps.internalDate,
        jsonText(e.headers_json, {}),
        e.is_read ?? 0,
        jsonText(e.flags_json, []),
        jsonText(e.attachments_json, []),
        e.raw_ref ?? null,
        legacyImapUid,
        e.updated_at ?? nowMs,
        provider,
        nullableText(e.source_folder),
        nullableText(e.source_folder_id),
        providerMessageId,
        nullableText(e.provider_thread_id),
        nullableText(e.message_id_header),
        nullableText(e.in_reply_to),
        e.references_json == null ? null : jsonText(e.references_json, []),
        hasAttachments(e),
        sourceKey,
        nullableInteger(e.sync_version),
        e.is_starred ?? 0,
        // Recipient/alias exposure. Missing fields from an older aggregator
        // are stored as [] / NULL instead of failing the insert.
        recipientJson(e.recipient_addrs_json),
        nullableAddr(e.delivered_to),
        nullableAddr(e.alias_addr),
    ];
}
