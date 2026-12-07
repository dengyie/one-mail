import { computed, ref } from "vue";
import {
    createGlobalState, useStorage, useDark, useToggle,
    useLocalStorage, useSessionStorage
} from '@vueuse/core'

// 所有视图自动刷新的频率上限（最小间隔秒数）。D1 免费额度按 rows_read 计费，
// 轮询间隔过短会让每次列表 + COUNT(*) 的读取随邮箱规模线性烧掉配额。
// 统一收件箱的自动刷新已改为「单行探测」：无 COUNT(*)、走 order cursor 索引只读
// 约 2 行，且标签页隐藏时直接短路。2026-10-18 实测 30s→10s 只增加约 0.7% 日额度，
// 故下限下调到 10s，让新邮件更接近实时到达界面。
export const MIN_AUTO_REFRESH_INTERVAL = 10;

export const useGlobalState = createGlobalState(
    () => {
        // class 策略：<html class="dark"> 才走 dark 主题。这样 Tailwind 的 dark: 变体
        // 与 Naive UI 的 darkTheme 一起切换（awesome-ui 组件依赖 dark: 工具类）。
        const isDark = useDark({
            selector: 'html',
            attribute: 'class',
            valueDark: 'dark',
            valueLight: '',
            storageKey: 'color-scheme',
        })
        const toggleDark = useToggle(isDark)
        const loading = ref(false);
        const announcement = useLocalStorage('announcement', '');
        const useSimpleIndex = useLocalStorage('useSimpleIndex', false);
        const openSettings = ref({
            fetched: false,
            title: '',
            announcement: '',
            alwaysShowAnnouncement: false,
            prefix: '',
            addressRegex: '',
            needAuth: false,
            adminContact: '',
            enableUserCreateEmail: false,
            disableAnonymousUserCreateEmail: false,
            disableCustomAddressName: false,
            enableUserDeleteEmail: false,
            enableAutoReply: false,
            enableIndexAbout: false,
            /** @type {string[]} */
            defaultDomains: [],
            /** @type {string[]} */
            randomSubdomainDomains: [],
            /** @type {Array<{label: string, value: string}>} */
            domains: [],
            copyright: 'Dream Hunter',
            cfTurnstileSiteKey: '',
            enableWebhook: false,
            isS3Enabled: false,
            enableSendMail: false,
            showGithub: true,
            showGithubForUser: true,
            disableAdminPasswordCheck: false,
            enableAddressPassword: false,
            enableAgentEmailInfo: false,
            smtpImapProxyConfig: {
                smtp: {
                    host: '',
                    port: 8025,
                    starttls: false,
                },
                imap: {
                    host: '',
                    port: 11143,
                    starttls: false,
                },
            },
            statusUrl: '',
            enableGlobalTurnstileCheck: false,
        })
        const settings = ref({
            fetched: false,
            send_balance: 0,
            address: '',
            auto_reply: {
                subject: '',
                message: '',
                enabled: false,
                source_prefix: '',
                name: '',
            }
        });
        const sendMailModel = useSessionStorage('sendMailModel', {
            fromName: "",
            toName: "",
            toMail: "",
            subject: "",
            contentType: 'text',
            content: "",
        });
        const showAuth = ref(false);
        const showAddressCredential = ref(false);
        // 统一收件箱（/api/unified/*）的 Bearer API-key，localStorage 持久化
        const unifiedApiKey = useLocalStorage('unifiedApiKey', '');
        const auth = useStorage('auth', '');
        const adminAuth = useStorage('adminAuth', '');
        const jwt = useStorage('jwt', '');
        const addressPassword = useSessionStorage('addressPassword', '');
        const adminTab = useSessionStorage('adminTab', "account");
        const adminMailTabAddress = ref("");
        const adminSendBoxTabAddress = ref("");
        const mailboxSplitSize = useStorage('mailboxSplitSize', 0.25);
        const mailListView = useStorage('mailListView', false);
        const mailListPreviewLineClamp = useStorage('mailListPreviewLineClamp', 2);
        const useIframeShowMail = useStorage('useIframeShowMail', false);
        const preferShowTextMail = useStorage('preferShowTextMail', false);
        const userJwt = useStorage('userJwt', '');
        const preferredLocale = useStorage('preferredLocale', '');
        const userTab = useSessionStorage('userTab', 'address_management');
        const globalTabplacement = useStorage('globalTabplacement', 'top');
        const useSideMargin = useStorage('useSideMargin', true);
        const useUTCDate = useStorage('useUTCDate', false);
        const autoLoadRemoteImages = useStorage('autoLoadRemoteImages', false);
        const autoRefresh = useStorage('autoRefresh', false);
        const configAutoRefreshInterval = useStorage("configAutoRefreshInterval", MIN_AUTO_REFRESH_INTERVAL);
        // 历史默认值（60s→10s 快速轮询、外观设置允许 5s）都会打爆 D1 rows_read 免费额度，
        // 统一抬升到下限；已存储的更大值保持不变。
        // 2026-10-18 下限从 30s 下调到 10s：旧的 30 只是当时的强制下限/滑块最低值，
        // 用户无法选择更快，因此不视作用户有意设置，一次性对齐到新下限；版本标记保证
        // 只迁移一次，之后用户手动改回 30 不会被反复改写。
        const autoRefreshFloorV2 = useLocalStorage('configAutoRefreshInterval_floorV2', false);
        if (!autoRefreshFloorV2.value) {
            if (Number(configAutoRefreshInterval.value) === 30) {
                configAutoRefreshInterval.value = MIN_AUTO_REFRESH_INTERVAL;
            }
            autoRefreshFloorV2.value = true;
        }
        if (configAutoRefreshInterval.value < MIN_AUTO_REFRESH_INTERVAL) {
            configAutoRefreshInterval.value = MIN_AUTO_REFRESH_INTERVAL;
        }
        const userOpenSettings = ref({
            fetched: false,
            enable: false,
            enableMailVerify: false,
            /** @type {{ clientID: string, name: string, icon?: string }[]} */
            oauth2ClientIDs: [],
        });
        const userSettings = ref({
            /** @type {boolean} */
            fetched: false,
            /** @type {string} */
            user_email: '',
            /** @type {number} */
            user_id: 0,
            /** @type {boolean} */
            is_admin: false,
            /** @type {string | null} */
            access_token: null,
            /** @type {string | null} */
            new_user_token: null,
            /** @type {null | {domains: string[] | undefined | null, role: string, prefix: string | undefined | null}} */
            user_role: null,
        });
        const hasAdminCredential = computed(() =>
            Boolean(adminAuth.value) || openSettings.value.disableAdminPasswordCheck === true
        );
        // 管理面板可见性：后端告知的策略信号（adminAuth=已输管理密码；is_admin=角色；disableAdminPasswordCheck=后端开关）。
        // 表达式集中于一处，避免多处重演（架构重构 P8）；`=== true` 为显式比较，语义与原 truthy 判断等价。
        const showAdminPage = computed(() =>
            !!adminAuth.value
            || userSettings.value.is_admin === true
            || openSettings.value.disableAdminPasswordCheck === true
        );
        // 当前管理登录方式（单源判定，供组件消费）：与 showAdminPage 同一策略三源、同一严格比较语义。
        // adminAuth（已输管理密码）→ 'admin'；is_admin === true → 'user_admin'；disableAdminPasswordCheck === true → 'disabled_check'；否则 ''。
        const adminLoginMode = computed(() =>
            adminAuth.value
            ? 'admin'
            : userSettings.value.is_admin === true
                ? 'user_admin'
                : openSettings.value.disableAdminPasswordCheck === true
                    ? 'disabled_check'
                    : ''
        );
        // 用户会话是否成立（单源判定，供路由守卫与导航消费）。
        // 只认用户 JWT：地址会话(jwt)/管理密码(adminAuth)/API-Key 都不能访问
        // /user_api/*，把它们算进来会让守卫放行后立刻 401。
        const hasUserSession = computed(() => Boolean(userJwt.value));
        const telegramApp = ref(window.Telegram?.WebApp || {});
        const isTelegram = ref(!!window.Telegram?.WebApp?.initData);
        const _oauth2StateSession = useSessionStorage('userOauth2SessionState', '');
        const _oauth2StateFallback = useStorage('userOauth2SessionState_fb', '');
        const userOauth2SessionState = computed({
            get: () => _oauth2StateSession.value || _oauth2StateFallback.value,
            set: (v) => { _oauth2StateSession.value = v; _oauth2StateFallback.value = v; }
        });
        const _oauth2ClientIDSession = useSessionStorage('userOauth2SessionClientID', '');
        const _oauth2ClientIDFallback = useStorage('userOauth2SessionClientID_fb', '');
        const userOauth2SessionClientID = computed({
            get: () => _oauth2ClientIDSession.value || _oauth2ClientIDFallback.value,
            set: (v) => { _oauth2ClientIDSession.value = v; _oauth2ClientIDFallback.value = v; }
        });
        const browserFingerprint = ref('');
        return {
            isDark,
            toggleDark,
            loading,
            settings,
            sendMailModel,
            announcement,
            openSettings,
            showAuth,
            showAddressCredential,
            auth,
            jwt,
            adminAuth,
unifiedApiKey,
adminTab,
            adminMailTabAddress,
            adminSendBoxTabAddress,
            mailboxSplitSize,
            mailListView,
            mailListPreviewLineClamp,
            useIframeShowMail,
            preferShowTextMail,
            userJwt,
            preferredLocale,
            userTab,
            userOpenSettings,
            userSettings,
            globalTabplacement,
            useSideMargin,
            useUTCDate,
            autoLoadRemoteImages,
            autoRefresh,
            configAutoRefreshInterval,
            telegramApp,
            isTelegram,
            showAdminPage,
            hasAdminCredential,
            adminLoginMode,
            hasUserSession,
            userOauth2SessionState,
            userOauth2SessionClientID,
            useSimpleIndex,
            addressPassword,
            browserFingerprint,
        }
    },
)
