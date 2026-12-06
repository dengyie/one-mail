import { safeBearerHeader } from '../utils/headers';
import { createUnifiedMutationApi } from '../utils/unified-provider-mutations';
import { getUnifiedAuth, unifiedAuthDownload, unifiedAuthFetch } from './clients';
import { createApiClient } from './http';

export const buildUnifiedQuery = (params = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === '') continue;
        if (Array.isArray(v)) {
            if (v.length) qs.set(k, v.join(','));
        } else {
            qs.set(k, String(v));
        }
    }
    return qs.toString();
};

export const createUnifiedApi = () => ({
    /** @param {import('./contracts').UnifiedListQuery} params @param {import('./contracts').RequestOptions} options @returns {Promise<import('./contracts').UnifiedListResponse>} */
    listEmails: async (params = {}, options = {}) => {
        const s = buildUnifiedQuery(params);
        return unifiedAuthFetch(`/api/unified/emails${s ? `?${s}` : ''}`, options);
    },
    /** @param {string} id @param {import('./contracts').RequestOptions} options @returns {Promise<import('./contracts').UnifiedEmailDetail>} */
    getEmail: (id, options = {}) => unifiedAuthFetch(`/api/unified/emails/${encodeURIComponent(id)}`, options),
    downloadAttachment: (emailId, attachmentId, options = {}) => unifiedAuthDownload(
        `/api/unified/emails/${encodeURIComponent(emailId)}/attachments/${encodeURIComponent(attachmentId)}`,
        options,
    ),
    count: async (params = {}, options = {}) => {
        const s = buildUnifiedQuery(params);
        return unifiedAuthFetch(`/api/unified/count${s ? `?${s}` : ''}`, options);
    },
    stats: async (params = {}, options = {}) => {
        const s = buildUnifiedQuery(params);
        return unifiedAuthFetch(`/api/unified/stats${s ? `?${s}` : ''}`, options);
    },
    meta: (options = {}) => unifiedAuthFetch('/api/unified/meta', options),
    verifcodes: (addr, freshMs, domain, options = {}) => {
        const s = new URLSearchParams();
        if (addr) s.set('addr', addr);
        if (domain) {
            if (domain === 'cf_routing' || domain === '__all_domains__') {
                s.set('source', 'cf_routing');
            } else {
                s.set('domain', domain);
            }
        }
        if (options.source) s.set('source', options.source);
        if (freshMs) s.set('fresh', String(freshMs));
        return unifiedAuthFetch(`/api/unified/verifcodes${s.toString() ? `?${s.toString()}` : ''}`, options);
    },
    listFolders: (params = {}, options = {}) => {
        const query = buildUnifiedQuery(params);
        return unifiedAuthFetch(`/api/unified/folders${query ? `?${query}` : ''}`, options);
    },
    testApiKey: async (key, options = {}) => {
        const authz = safeBearerHeader(key);
        if (!authz) throw new Error('API key is required');
        const probeClient = createApiClient(() => ({ Authorization: authz }));
        return probeClient.get('/api/unified/meta', { ...options, silent: true });
    },
    ...createUnifiedMutationApi({ request: unifiedAuthFetch, getAuth: getUnifiedAuth }),
});
