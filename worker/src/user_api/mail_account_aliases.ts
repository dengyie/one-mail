import { Context } from "hono";

import i18n from "../i18n";

/**
 * Validate a user-supplied alias list. Aliases are display/filter metadata only:
 * they never grant ownership of the address, so this only bounds the shape.
 */
export const normalizeRequestedAliases = (value: unknown): { ok: boolean; aliases: string[] } => {
    if (value == null) return { ok: true, aliases: [] };
    if (!Array.isArray(value) || value.length > 50) return { ok: false, aliases: [] };
    const aliases: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        if (typeof item !== "string") return { ok: false, aliases: [] };
        const addr = item.trim().toLowerCase();
        if (!addr || addr.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(addr)) {
            return { ok: false, aliases: [] };
        }
        if (seen.has(addr)) continue;
        seen.add(addr);
        aliases.push(addr);
    }
    return { ok: true, aliases };
};

/**
 * Update the configured alias list for one owned account. This is display /
 * filter metadata: the aliases are surfaced by /api/unified/meta but never
 * extend the caller's row scope (account ownership stays the boundary).
 */
export const setAliases = async (c: Context<HonoCustomType>) => {
    const msgs = i18n.getMessagesbyContext(c);
    const { user_id } = c.get("userPayload");
    const { id } = c.req.param();
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const parsed = normalizeRequestedAliases(body.aliases);
    if (!parsed.ok) return c.text(msgs.InvalidInputMsg, 400);
    const row = await c.env.DB.prepare(
        `SELECT id FROM user_mail_accounts WHERE id = ? AND user_id = ?`
    ).bind(id, user_id).first<{ id: string }>();
    if (!row) return c.text(msgs.AddressNotFoundMsg, 404);
    const aliasesJson = parsed.aliases.length ? JSON.stringify(parsed.aliases) : null;
    await c.env.DB.prepare(
        `UPDATE user_mail_accounts SET aliases_json = ? WHERE id = ? AND user_id = ?`
    ).bind(aliasesJson, id, user_id).run();
    return c.json({ success: true, aliases: parsed.aliases });
};
