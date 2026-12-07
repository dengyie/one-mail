import { h } from 'vue';
import { useGlobalState } from '../store';
import { sanitizeHtml } from '../utils/sanitize-html';

const {
    jwt, settings, openSettings,
    userOpenSettings, userSettings, announcement,
    showAuth, userJwt,
} = useGlobalState();

export const createSettingsApi = (apiRef) => {
    const getOpenSettings = async (message, notification) => {
        try {
            const res = await apiRef.fetch('/open_api/settings');
            const domains = Array.isArray(res['domains']) ? res['domains'] : [];
            const domainLabels = res['domainLabels'] || [];
            if (domains.length < 1) {
                message?.error?.('No domains found, please check your worker settings');
            }
            Object.assign(openSettings.value, {
                ...res,
                title: res['title'] || '',
                prefix: res['prefix'] || '',
                minAddressLen: res['minAddressLen'] || 1,
                maxAddressLen: res['maxAddressLen'] || 30,
                needAuth: res['needAuth'] || false,
                defaultDomains: res['defaultDomains'] || [],
                randomSubdomainDomains: res['randomSubdomainDomains'] || [],
                domains: domains.map((domain, index) => ({
                    label: domainLabels.length > index ? domainLabels[index] : domain,
                    value: domain,
                })),
                adminContact: res['adminContact'] || '',
                enableUserCreateEmail: res['enableUserCreateEmail'] || false,
                disableAnonymousUserCreateEmail: res['disableAnonymousUserCreateEmail'] || false,
                disableCustomAddressName: res['disableCustomAddressName'] || false,
                enableUserDeleteEmail: res['enableUserDeleteEmail'] || false,
                enableAutoReply: res['enableAutoReply'] || false,
                enableIndexAbout: res['enableIndexAbout'] || false,
                copyright: res['copyright'] || openSettings.value.copyright,
                cfTurnstileSiteKey: res['cfTurnstileSiteKey'] || '',
                enableWebhook: res['enableWebhook'] || false,
                isS3Enabled: res['isS3Enabled'] || false,
                showGithubForUser: res['showGithubForUser'] ?? openSettings.value.showGithubForUser,
                enableAddressPassword: res['enableAddressPassword'] || false,
                enableAgentEmailInfo: res['enableAgentEmailInfo'] || false,
                smtpImapProxyConfig: res['smtpImapProxyConfig'] || openSettings.value.smtpImapProxyConfig,
                statusUrl: res['statusUrl'] || '',
                enableGlobalTurnstileCheck: res['enableGlobalTurnstileCheck'] || false,
            });
            if (openSettings.value.needAuth) {
                showAuth.value = true;
            }
            if (openSettings.value.announcement
                && !openSettings.value.fetched
                && (openSettings.value.announcement != announcement.value
                    || openSettings.value.alwaysShowAnnouncement)
            ) {
                announcement.value = openSettings.value.announcement;
                notification?.info?.({
                    content: () => h('div', {
                        innerHTML: sanitizeHtml(announcement.value),
                    }),
                });
            }
        } catch (error) {
            message?.error?.(error.message || 'error');
        } finally {
            openSettings.value.fetched = true;
        }
    };

    const autoSelectFirstBoundAddress = async () => {
        try {
            if (!userJwt.value) return;
            const res = await apiRef.fetch('/user_api/bind_address?limit=1');
            if (res && res.results && res.results.length > 0) {
                const firstAddr = res.results[0];
                const tokenRes = await apiRef.fetch(`/user_api/bind_address_jwt/${firstAddr.id}`);
                if (tokenRes && tokenRes.jwt) {
                    jwt.value = tokenRes.jwt;
                    const sRes = await apiRef.fetch('/api/settings');
                    settings.value = {
                        address: sRes['address'],
                        auto_reply: sRes['auto_reply'],
                        send_balance: sRes['send_balance'],
                    };
                }
            }
        } catch (e) {
            console.warn('Auto select bound address error:', e);
        }
    };

    const getSettings = async () => {
        try {
            if (typeof jwt.value !== 'string' || jwt.value.trim() === '' || jwt.value === 'undefined') {
                if (userJwt.value) {
                    await autoSelectFirstBoundAddress();
                }
                if (typeof jwt.value !== 'string' || jwt.value.trim() === '' || jwt.value === 'undefined') {
                    return '';
                }
            }
            const res = await apiRef.fetch('/api/settings');
            settings.value = {
                address: res['address'],
                auto_reply: res['auto_reply'],
                send_balance: res['send_balance'],
            };
        } catch (error) {
            // Only clear address JWT when the server explicitly rejects it (401/403).
            if (error?.status === 401 || error?.status === 403) {
                console.warn('Address JWT invalid or expired, resetting address state:', error);
                jwt.value = '';
                settings.value = {
                    address: '',
                    auto_reply: false,
                    send_balance: 0,
                    fetched: true,
                };
                if (userJwt.value) {
                    await autoSelectFirstBoundAddress();
                }
            } else {
                console.warn('Temporary error fetching address settings:', error);
            }
        } finally {
            settings.value.fetched = true;
        }
    };

    const getUserOpenSettings = async (message) => {
        try {
            const res = await apiRef.fetch('/user_api/open_settings');
            Object.assign(userOpenSettings.value, res);
        } catch (error) {
            message?.error?.(error.message || 'fetch settings failed');
        } finally {
            userOpenSettings.value.fetched = true;
        }
    };

    const getUserSettings = async (message) => {
        try {
            if (!userJwt.value) return;
            const res = await apiRef.fetch('/user_api/settings');
            Object.assign(userSettings.value, res);
            if (userSettings.value.new_user_token) {
                try {
                    await apiRef.fetch('/user_api/settings', {
                        userJwt: userSettings.value.new_user_token,
                    });
                    userJwt.value = userSettings.value.new_user_token;
                    console.log('User JWT updated successfully');
                } catch (error) {
                    console.error('Failed to update user JWT', error);
                }
            }
        } catch (error) {
            message?.error?.(error.message || 'error');
        } finally {
            userSettings.value.fetched = true;
        }
    };

    const bindUserAddress = async () => {
        if (!userJwt.value) return;
        await apiRef.fetch('/user_api/bind_address', { method: 'POST' });
    };

    const userChangePassword = async ({ oldPassword, newPassword }) => {
        return apiRef.fetch('/user_api/change_password', {
            method: 'POST',
            body: JSON.stringify({
                old_password: oldPassword,
                new_password: newPassword,
            }),
        });
    };

    return {
        getOpenSettings,
        getSettings,
        getUserOpenSettings,
        getUserSettings,
        bindUserAddress,
        userChangePassword,
    };
};
