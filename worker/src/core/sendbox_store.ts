import { Context } from 'hono';
import { GeoData } from '../models';
import { handleListQuery } from '../common';
import {
    buildSendboxListFilter,
    buildSendboxRaw,
    decorateSendboxRow,
    persistChannelFromDispatch,
    type SendMailSource,
} from './sendbox_source';

export const saveSendbox = async (
    c: Context<HonoCustomType>,
    address: string,
    reqJson: Record<string, unknown>,
    extra: {
        source: SendMailSource;
        channel?: ReturnType<typeof persistChannelFromDispatch>['channel'];
        channel_source?: 'domain' | 'global';
        provider_message_id?: string | null;
        reservation_id?: string | number | null;
        status?: string;
    },
): Promise<void> => {
    try {
        const reqIp = c.req.raw.headers.get('cf-connecting-ip');
        const geoData = new GeoData(reqIp, c.req.raw.cf as any);
        const body = buildSendboxRaw({
            reqJson,
            geoData,
            source: extra.source,
            channel: extra.channel,
            channel_source: extra.channel_source,
            provider_message_id: extra.provider_message_id,
            reservation_id: extra.reservation_id,
            status: extra.status || 'sent',
        });
        const raw = JSON.stringify(body);
        try {
            const { success } = await c.env.DB.prepare(
                `INSERT INTO sendbox (address, raw, source, channel, provider_message_id) VALUES (?, ?, ?, ?, ?)`,
            ).bind(
                address,
                raw,
                extra.source,
                extra.channel ?? null,
                extra.provider_message_id ?? null,
            ).run();
            if (!success) {
                console.warn(`Failed to save to sendbox for ${address}`);
            }
        } catch (e) {
            console.warn(`Failed to save to sendbox for ${address}`, e);
            const message = e instanceof Error ? e.message : String(e);
            if (!/no such column|has no column named/i.test(message)) {
                return;
            }
            const { success } = await c.env.DB.prepare(
                `INSERT INTO sendbox (address, raw) VALUES (?, ?)`,
            ).bind(address, raw).run();
            if (!success) {
                console.warn(`Failed to save fallback sendbox for ${address}`);
            }
        }
    } catch (e) {
        console.warn(`Failed to save to sendbox for ${address}`, e);
    }
};

export const saveSendboxIfMissing = async (
    c: Context<HonoCustomType>,
    address: string,
    reqJson: Record<string, unknown>,
    extra: Parameters<typeof saveSendbox>[3],
): Promise<void> => {
    const reservationId = extra.reservation_id;
    if (reservationId !== undefined && reservationId !== null && reservationId !== '') {
        try {
            const existing = await c.env.DB.prepare(
                `SELECT id FROM sendbox WHERE address = ? AND json_extract(raw, '$.reservation_id') = ? LIMIT 1`,
            ).bind(address, String(reservationId)).first();
            if (existing) {
                return;
            }
        } catch (e) {
            console.warn(`Failed to look up sendbox on sent replay for ${address}`, e);
        }
    }
    await saveSendbox(c, address, reqJson, extra);
};

export const querySendboxList = async (
    c: Context<HonoCustomType>,
    input: {
        address?: string | null;
        source?: string | null;
        channel?: string | null;
        q?: string | null;
        from?: string | null;
        to?: string | null;
        limit: string | undefined;
        offset: string | undefined;
        withCount?: boolean;
    },
): Promise<Response> => {
    const filter = buildSendboxListFilter({
        address: input.address,
        source: input.source,
        channel: input.channel,
        q: input.q,
        from: input.from,
        to: input.to,
    });
    if (filter.empty) {
        return c.json({ results: [], count: input.withCount === false ? null : 0 });
    }
    const response = await handleListQuery(
        c,
        `SELECT * FROM sendbox WHERE ${filter.where} `,
        `SELECT count(*) as count FROM sendbox WHERE ${filter.where} `,
        filter.params as string[],
        input.limit,
        input.offset,
        undefined,
        [],
        { skipCount: input.withCount === false },
    );
    if (response.status !== 200) {
        return response;
    }
    const payload = await response.json() as { results?: Record<string, unknown>[]; count?: number | null };
    return c.json({
        results: (payload.results || []).map((row) => decorateSendboxRow(row)),
        count: payload.count === undefined ? 0 : payload.count,
    });
};

export const getSendbox = async (
    c: Context<HonoCustomType>,
    address: string,
    limit: string,
    offset: string,
): Promise<Response> => {
    if (!address) {
        return c.json({ error: 'No address' }, 400);
    }
    const { source, q, from, to, channel, with_count } = c.req.query();
    return querySendboxList(c, {
        address,
        source,
        channel,
        q,
        from,
        to,
        limit,
        offset,
        withCount: with_count !== "0",
    });
};
