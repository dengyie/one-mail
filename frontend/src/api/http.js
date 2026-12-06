import axios from 'axios';
import router from '../router';
import { useGlobalState } from '../store';
import { getRouterPathWithLang } from '../utils';

const API_BASE = import.meta.env.VITE_API_BASE || '';

const state = useGlobalState();
const { loading, adminAuth, userJwt, unifiedApiKey } = state;

let activeLoadingCount = 0;
let localeGetter = null;
let loginRedirectHandler = null;

export const registerLocaleGetter = (fn) => {
    localeGetter = typeof fn === 'function' ? fn : null;
};

export const registerLoginRedirect = (fn) => {
    loginRedirectHandler = typeof fn === 'function' ? fn : null;
};

export const getCurrentLocale = () => {
    if (localeGetter) {
        try {
            const loc = localeGetter();
            if (loc) return loc;
        } catch {
            // Fall through to store/default when getter is unavailable in isolated tests.
        }
    }
    return state.preferredLocale?.value || 'zh';
};

export const beginLoading = () => {
    activeLoadingCount += 1;
    loading.value = true;
};

export const endLoading = () => {
    activeLoadingCount = Math.max(0, activeLoadingCount - 1);
    if (activeLoadingCount === 0) {
        loading.value = false;
    }
};

export const instance = axios.create({
    baseURL: API_BASE,
    timeout: 30000,
    // Keep provider-uncertain 503 responses in the normal response path so
    // callers can preserve and retry the same idempotency key.
    validateStatus: (status) => status >= 200 && status < 600,
});

export const redirectToLogin = () => {
    const locale = getCurrentLocale();
    const target = getRouterPathWithLang('/user', locale);
    const signedOut = () => !userJwt.value && !adminAuth.value && !unifiedApiKey.value;
    if (loginRedirectHandler) {
        if (!signedOut()) return;
        Promise.resolve(loginRedirectHandler(target)).catch(() => {
            if (signedOut() && typeof window !== 'undefined') window.location.href = target;
        });
        return;
    }
    if (signedOut()) {
        Promise.resolve(router.push(target)).catch(() => {
            if (signedOut() && typeof window !== 'undefined') window.location.href = target;
        });
    }
};

const isHtmlPayload = (data) => (
    typeof data === 'string' && /^\s*<(?:!doctype|html)\b/i.test(data)
);

export const createApiClient = (headerInjector, hooks = {}) => {
    /** @param {import('@one-mail/shared').ApiPath} path */
    const request = async (path, options = {}) => {
        const trackLoading = Boolean(hooks.trackLoading) && !options.silent;
        if (trackLoading) beginLoading();
        hooks.onRequest && hooks.onRequest(options);
        try {
            const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
            const headers = {
                ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
                ...(headerInjector() || {}),
                ...(options.headers || {}),
            };
            const response = await instance.request(path, {
                method: options.method || 'GET',
                data: options.body || null,
                headers,
                signal: options.signal,
                timeout: options.timeout,
                responseType: options.responseType,
            });
            if (response.status === 401 && hooks.onUnauthorized) {
                hooks.onUnauthorized(response);
            }
            if (response.status >= 300) {
                const detail = isHtmlPayload(response.data)
                    ? `Unexpected HTML error response (HTTP ${response.status})`
                    : response.data && typeof response.data === 'object'
                        ? response.data.error || response.data.message || JSON.stringify(response.data)
                        : response.data;
                const error = new Error(`Code ${response.status}: ${detail || 'error'}`);
                error.status = response.status;
                error.code = response.data && typeof response.data === 'object' ? response.data.code : undefined;
                error.retryable = response.status === 503;
                throw error;
            }
            if (options.responseType !== 'blob' && isHtmlPayload(response.data)) {
                const error = new Error(`Unexpected HTML response from API (${response.status})`);
                error.status = response.status;
                throw error;
            }
            return response.data;
        } finally {
            hooks.onDone && hooks.onDone(options);
            if (trackLoading) endLoading();
        }
    };
    return {
        get: (p, o) => request(p, { ...o, method: 'GET' }),
        post: (p, o) => request(p, { ...o, method: 'POST' }),
        put: (p, o) => request(p, { ...o, method: 'PUT' }),
        delete: (p, o) => request(p, { ...o, method: 'DELETE' }),
        request,
    };
};
