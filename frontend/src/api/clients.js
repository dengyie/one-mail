import { useGlobalState } from '../store';
import { getFingerprint } from '../utils/fingerprint';
import { safeBearerHeader, safeHeaderValue } from '../utils/headers';
import { resolveStaleChannel } from './session_channel';
import { createApiClient, getCurrentLocale, instance, redirectToLogin } from './http';

const {
    auth, jwt, openSettings, userSettings,
    showAuth, adminAuth, userJwt, unifiedApiKey,
} = useGlobalState();

export const siteClient = createApiClient(() => {
    const h = { 'x-lang': getCurrentLocale() };
    const put = (k, v) => { const s = safeHeaderValue(v); if (s) h[k] = s; };
    put('x-user-token', userJwt.value);
    put('x-user-access-token', userSettings.value.access_token);
    put('x-custom-auth', auth.value);
    put('x-admin-auth', adminAuth.value);
    const authz = safeBearerHeader(jwt.value);
    if (authz) h['Authorization'] = authz;
    return h;
}, {
    trackLoading: true,
    onUnauthorized: (r) => {
        const url = (r && r.config && r.config.url) || '';
        const sentHeaders = (r && r.config && r.config.headers) || {};
        const stale = resolveStaleChannel({
            url,
            sentUser: safeHeaderValue(sentHeaders['x-user-token']),
            currentUser: safeHeaderValue(userJwt.value),
            sentAdmin: safeHeaderValue(sentHeaders['x-admin-auth']),
            currentAdmin: safeHeaderValue(adminAuth.value),
        });
        if (stale === 'admin') {
            adminAuth.value = '';
            return;
        }
        if (stale === 'user') {
            userJwt.value = '';
            redirectToLogin();
            return;
        }
        if (openSettings.value.needAuth) showAuth.value = true;
    },
});

export const handleUnifiedUnauthorized = (r) => {
    const sentHeaders = r?.config?.headers || {};
    const sentUser = safeHeaderValue(sentHeaders['x-user-token']);
    const sentAdmin = safeHeaderValue(sentHeaders['x-admin-auth']);
    const sentBearer = safeHeaderValue(sentHeaders.Authorization || sentHeaders.authorization);
    const usedUserChannel = Boolean(sentUser);
    const usedAdminChannel = Boolean(sentAdmin);
    if (sentUser !== safeHeaderValue(userJwt.value) && usedUserChannel) return;
    if (sentAdmin !== safeHeaderValue(adminAuth.value) && usedAdminChannel) return;
    if (!usedUserChannel && !usedAdminChannel && sentBearer !== safeBearerHeader(unifiedApiKey.value)) return;
    if (!usedUserChannel && userJwt.value) return;
    if (!usedAdminChannel && adminAuth.value) return;
    if (usedUserChannel && usedAdminChannel) {
        adminAuth.value = '';
        return;
    }
    if (usedUserChannel) {
        userJwt.value = '';
    } else if (usedAdminChannel) {
        adminAuth.value = '';
        return;
    } else {
        unifiedApiKey.value = '';
    }
    redirectToLogin();
};

/** @returns {import('./contracts').UnifiedAuthSnapshot} */
export const getUnifiedAuth = () => {
    const user = safeHeaderValue(userJwt.value);
    const admin = safeHeaderValue(adminAuth.value);
    const bearer = safeBearerHeader(unifiedApiKey.value);
    if (user) {
        return {
            key: JSON.stringify(['user', user, admin || '']),
            headers: { 'x-user-token': user, ...(admin ? { 'x-admin-auth': admin } : {}) },
        };
    }
    if (admin) return { key: JSON.stringify(['admin', admin]), headers: { 'x-admin-auth': admin } };
    if (bearer) return { key: JSON.stringify(['key', bearer]), headers: { Authorization: bearer } };
    return { key: '', headers: {} };
};

export const unifiedClient = createApiClient(() => {
    const a = getUnifiedAuth();
    if (!a.key) throw new Error('unified api key not set');
    return a.headers;
}, { onUnauthorized: handleUnifiedUnauthorized });

export const apiFetch = async (path, options = {}) => {
    const fingerprint = await getFingerprint();
    const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
    const headers = {
        'x-lang': getCurrentLocale(),
        'x-fingerprint': fingerprint,
        ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    };
    const put = (k, v) => { const s = safeHeaderValue(v); if (s) headers[k] = s; };
    put('x-user-token', options.userJwt || userJwt.value);
    put('x-user-access-token', userSettings.value.access_token);
    put('x-custom-auth', auth.value);
    put('x-admin-auth', adminAuth.value);
    const authz = safeBearerHeader(jwt.value);
    if (authz) headers['Authorization'] = authz;
    Object.assign(headers, options.headers || {});
    return siteClient.request(path, { ...options, headers });
};

export const unifiedAuthFetch = (path, options = {}) => unifiedClient.request(path, options);

export const unifiedAuthDownload = async (path, options = {}) => {
    const snapshot = getUnifiedAuth();
    if (!snapshot.key) throw new Error('unified api key not set');
    const response = await instance.request(path, {
        method: 'GET',
        data: null,
        headers: snapshot.headers,
        signal: options.signal,
        timeout: 60_000,
        responseType: 'blob',
    });
    if (response.status === 401) handleUnifiedUnauthorized(response);
    if (response.status >= 300) {
        let detail = `Code ${response.status}: error`;
        try {
            const text = await response.data?.text?.();
            const parsed = text ? JSON.parse(text) : null;
            detail = `Code ${response.status}: ${parsed?.error || parsed?.message || detail}`;
        } catch { /* preserve generic status when the body is not JSON */ }
        const error = new Error(detail);
        error.status = response.status;
        error.retryable = response.status === 503;
        throw error;
    }
    return { blob: response.data, headers: response.headers };
};
