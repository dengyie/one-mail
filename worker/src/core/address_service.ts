import { Context } from 'hono';
import i18n from '../i18n';
import { CONSTANTS } from '../constants';
import { getBooleanValue, getDomains, getIntValue, trimLower } from '../utils';
import { signAddressJwt } from './auth';
import { generateRandomPassword, hashPasswordForStorage } from './password.ts';
import { getAllowDomains } from './user_roles';
import {
    allowRandomSubdomainForDomain,
    checkNameBlockList,
    checkNameRegex,
    findMatchedAllowedDomain,
    generateRandomSubdomain,
    getAddressCreationSubdomainMatchStatus,
    getNameRegex,
} from './address_naming';

const ADMIN_NAME_CHARS_RE = /^[a-z0-9._-]+$/;
const ADMIN_NAME_INVALID_DOTS_RE = /^\.|\.$|\.\./;
const MAX_RANDOM_SUBDOMAIN_ATTEMPTS = 5;

export function updateAddressUpdatedAt(
    c: Context<HonoCustomType>,
    address: string | undefined | null,
): void {
    if (!address) return;
    c.executionCtx.waitUntil((async () => {
        try {
            await c.env.DB.prepare(
                `UPDATE address SET updated_at = datetime('now')`
                + ` WHERE name = ?`
                + ` AND (updated_at IS NULL OR updated_at < datetime('now', '-1 day'))`,
            ).bind(address).run();
        } catch (e) {
            const errorName = e instanceof Error ? e.name : 'UnknownError';
            console.warn('[updateAddressUpdatedAt] failed:', errorName);
        }
    })());
}

export function updateUserAddressesUpdatedAt(
    c: Context<HonoCustomType>,
    userId: number | string | undefined | null,
): void {
    if (!userId) return;
    c.executionCtx.waitUntil((async () => {
        try {
            await c.env.DB.prepare(
                `UPDATE address SET updated_at = datetime('now')`
                + ` WHERE id IN (SELECT address_id FROM users_address WHERE user_id = ?)`
                + ` AND (updated_at IS NULL OR updated_at < datetime('now', '-1 day'))`,
            ).bind(userId).run();
        } catch (e) {
            const errorName = e instanceof Error ? e.name : 'UnknownError';
            console.warn('[updateUserAddressesUpdatedAt] failed:', errorName);
        }
    })());
}

const generatePasswordForAddress = async (
    c: Context<HonoCustomType>,
    address: string,
): Promise<string | null> => {
    if (!getBooleanValue(c.env.ENABLE_ADDRESS_PASSWORD)) {
        return null;
    }
    const plainPassword = generateRandomPassword();
    const hashedPassword = await hashPasswordForStorage(plainPassword);
    const { success } = await c.env.DB.prepare(
        `UPDATE address SET password = ?, updated_at = datetime('now') WHERE name = ?`,
    ).bind(hashedPassword, address).run();

    if (!success) {
        console.warn('Failed to set generated password for address:', address);
        return null;
    }
    return plainPassword;
};

const insertAddressRecord = async (
    c: Context<HonoCustomType>,
    address: string,
    sourceMeta: string | undefined | null,
    msgs: ReturnType<typeof i18n.getMessagesbyContext>,
): Promise<void> => {
    try {
        const result = await c.env.DB.prepare(
            `INSERT INTO address(name, source_meta) VALUES(?, ?)`,
        ).bind(address, sourceMeta).run();
        if (!result.success) {
            throw new Error(msgs.FailedCreateAddressMsg);
        }
    } catch (e) {
        const message = (e as Error).message;
        if (message && message.includes('source_meta')) {
            const result = await c.env.DB.prepare(
                `INSERT INTO address(name) VALUES(?)`,
            ).bind(address).run();
            if (!result.success) {
                throw new Error(msgs.FailedCreateAddressMsg);
            }
            return;
        }
        throw e;
    }
};

export const newAddress = async (
    c: Context<HonoCustomType>,
    {
        name,
        domain,
        enablePrefix,
        enableRandomSubdomain = false,
        checkLengthByConfig = true,
        addressPrefix = null,
        checkAllowDomains = true,
        enableCheckNameRegex = true,
        preserveName = false,
        sourceMeta = null,
    }: {
        name: string;
        domain: string | undefined | null;
        enablePrefix: boolean;
        enableRandomSubdomain?: boolean;
        checkLengthByConfig?: boolean;
        addressPrefix?: string | undefined | null;
        checkAllowDomains?: boolean;
        enableCheckNameRegex?: boolean;
        preserveName?: boolean;
        sourceMeta?: string | undefined | null;
    },
): Promise<{ address: string; jwt: string; password?: string | null; address_id: number }> => {
    const msgs = i18n.getMessagesbyContext(c);
    if (preserveName) {
        if (typeof name !== 'string'
            || !ADMIN_NAME_CHARS_RE.test(name)
            || ADMIN_NAME_INVALID_DOTS_RE.test(name)) {
            throw new Error(msgs.AdminNameNotAllowedMsg);
        }
    } else {
        name = name.trim().replace(getNameRegex(c), '');
    }
    if (enableCheckNameRegex) {
        await checkNameBlockList(c, name);
        checkNameRegex(c, name);
    }
    const minAddressLength = Math.max(
        checkLengthByConfig ? getIntValue(c.env.MIN_ADDRESS_LEN, 1) : 1,
        1,
    );
    const maxAddressLength = Math.max(
        checkLengthByConfig ? getIntValue(c.env.MAX_ADDRESS_LEN, 30) : 30,
        1,
    );
    if (name.length < minAddressLength) {
        throw new Error(`${msgs.NameTooShortMsg} (min ${minAddressLength})`);
    }
    if (name.length > maxAddressLength) {
        throw new Error(`${msgs.NameTooLongMsg} (max ${maxAddressLength})`);
    }
    if (typeof addressPrefix === 'string') {
        name = trimLower(addressPrefix) + name;
    } else if (enablePrefix) {
        name = trimLower(c.env.PREFIX) + name;
    }
    const allowDomains = checkAllowDomains ? await getAllowDomains(c) : getDomains(c);
    if (!domain && allowDomains.length > 0) {
        const createAddressDefaultDomainFirst = getBooleanValue(c.env.CREATE_ADDRESS_DEFAULT_DOMAIN_FIRST);
        domain = createAddressDefaultDomainFirst
            ? trimLower(allowDomains[0])
            : trimLower(allowDomains[Math.floor(Math.random() * allowDomains.length)]);
    } else if (typeof domain === 'string') {
        domain = trimLower(domain);
    }
    const { effectiveEnabled: enableSubdomainMatch } = await getAddressCreationSubdomainMatchStatus(c);
    const matchedAllowDomain = domain
        ? findMatchedAllowedDomain(domain, allowDomains, enableSubdomainMatch)
        : null;
    if (!domain || !matchedAllowDomain) {
        throw new Error(msgs.InvalidDomainMsg);
    }
    if (enableRandomSubdomain && !allowRandomSubdomainForDomain(c, domain)) {
        throw new Error(msgs.RandomSubdomainNotAllowedMsg);
    }

    const maxAttempts = enableRandomSubdomain ? MAX_RANDOM_SUBDOMAIN_ATTEMPTS : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const addressDomain = enableRandomSubdomain
            ? `${generateRandomSubdomain(c)}.${domain}`
            : domain;
        const address = `${name}@${addressDomain}`;

        try {
            await insertAddressRecord(c, address, sourceMeta, msgs);
            await updateAddressUpdatedAt(c, address);

            const address_id = await c.env.DB.prepare(
                `SELECT id FROM address where name = ?`,
            ).bind(address).first<number>('id');

            if (!address_id) {
                throw new Error(msgs.FailedCreateAddressMsg);
            }

            const generatedPassword = await generatePasswordForAddress(c, address);
            const jwt = await signAddressJwt(c, { address, address_id });
            return {
                jwt,
                address,
                password: generatedPassword,
                address_id,
            };
        } catch (e) {
            const message = (e as Error).message;
            if (message && message.includes('UNIQUE')) {
                if (enableRandomSubdomain && attempt < maxAttempts - 1) {
                    continue;
                }
                throw new Error(msgs.AddressAlreadyExistsMsg);
            }
            throw new Error(msgs.FailedCreateAddressMsg);
        }
    }

    throw new Error(msgs.FailedCreateAddressMsg);
};
