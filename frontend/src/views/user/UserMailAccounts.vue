<script setup>
import MailIcon from '../../components/ui/MailIcon.vue'
import { ref, computed, reactive, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useScopedI18n } from '@/i18n/app'
import { useMessage } from 'naive-ui'
import { useGlobalState } from '../../store'
import { api } from '../../api'
import { getRouterPathWithLang } from '../../utils'
import { getProviderContextHint } from './onboarding_hints.js'
import { AGENTLY_INTRO_FALLBACK, AGENTLY_MAIL_HOST, buildAgentlyOauth, isAgentlyProvider, parseAgentlyRefreshToken } from './agently_provider.js'
import MailAccountsOverview from './MailAccountsOverview.vue'
import { createMailAccountColumns } from './mail_account_columns.js'
import { getMailAccountSyncStatus } from './mail_account_status.js'
import { runMailAccountActionOnce } from './mail_account_actions.js'

const { userJwt, userSettings, adminAuth } = useGlobalState()
const router = useRouter()
const message = useMessage()
const { t } = useScopedI18n('views.user.UserMailAccounts')
const { t: ph } = useScopedI18n('providerHints')
const { t: w } = useScopedI18n('workspace')
const { locale } = useI18n({ useScope: 'global' })

const isAdmin = computed(() => Boolean(userSettings.value?.is_admin || adminAuth.value))
const isAnonymous = computed(() => !userJwt.value)
const goToLogin = () => router.push(getRouterPathWithLang('/user', locale.value))

const list = ref([])
const loading = ref(false)
const showModal = ref(false)
const submitting = ref(false)
const connectMode = ref('smart')
const loadError = ref('')
const showErrorDetails = ref(false)
const errorAccount = ref(null)
const pendingAccountActions = reactive(new Set())
const isAccountActionPending = (accountId) => pendingAccountActions.has(accountId)
const syncStatusLabel = (row) => {
    const status = getMailAccountSyncStatus(row)
    if (status === 'offline') return t('disabled')
    if (status === 'error') return t('lastError')
    if (status === 'connecting') return t('never')
    return t('enabled')
}
const openErrorDetails = (row) => {
    errorAccount.value = row
    showErrorDetails.value = true
}

const sourceOptions = computed(() => ([
    { label: t('gmail'), value: 'gmail', source: 'imap_gmail', host: 'imap.gmail.com', port: 993, pop3Host: 'pop.gmail.com', pop3Port: 995, protocol: 'imap' },
    { label: t('outlook'), value: 'outlook', source: 'imap_outlook', host: 'outlook.office365.com', port: 993, pop3Host: '', pop3Port: 995, protocol: 'imap' },
    { label: t('qq'), value: 'qq', source: 'imap_qq', host: 'imap.qq.com', port: 993, pop3Host: 'pop.qq.com', pop3Port: 995, protocol: 'imap' },
    { label: t('163'), value: '163', source: 'imap_163', host: 'imap.163.com', port: 993, pop3Host: 'pop.163.com', pop3Port: 995, protocol: 'auto' },
    { label: t('netease126'), value: '126', source: 'imap_custom', host: 'imap.126.com', port: 993, pop3Host: 'pop.126.com', pop3Port: 995, protocol: 'auto' },
    { label: 'iCloud Mail', value: 'icloud', source: 'imap_custom', host: 'imap.mail.me.com', port: 993, pop3Host: '', pop3Port: 995, protocol: 'imap' },
    { label: 'Yahoo Mail', value: 'yahoo', source: 'imap_custom', host: 'imap.mail.yahoo.com', port: 993, pop3Host: 'pop.mail.yahoo.com', pop3Port: 995, protocol: 'imap' },
    { label: t('custom'), value: 'custom', source: 'imap_custom', host: '', port: 993, pop3Host: '', pop3Port: 995, protocol: 'imap' },
    { label: t('agentMail') || 'Agent 邮箱 (agent.qq.com)', value: 'agent', source: 'agently', host: AGENTLY_MAIL_HOST, port: 443, pop3Host: '', pop3Port: 995, protocol: 'imap' },
]))
const protocolOptions = computed(() => ([
    { label: t('auto') || '自动', value: 'auto' },
    { label: t('imap') || 'IMAP', value: 'imap' },
    { label: t('pop3') || 'POP3', value: 'pop3' },
]))
const proxyPolicyOptions = computed(() => [
    { label: t('proxySmart'), value: 'auto' },
    { label: t('proxyAlways'), value: 'always' },
    { label: t('proxyNever'), value: 'never' },
])

const smartForm = ref({ email: '', cred: '', label: '', proxy_policy: 'auto' })
const providerHint = computed(() => getProviderContextHint(smartForm.value.email))
const form = ref(emptyForm())

function emptyForm() {
    return {
        provider: 'gmail', label: '', source: 'imap_gmail', protocol: 'imap',
        host: 'imap.gmail.com', port: 993, use_ssl: true,
        pop3_host: 'pop.gmail.com', pop3_port: 995, pop3_ssl: true, pop3_use_stls: false,
        smtp_host: '', smtp_port: null, smtp_ssl: true, proxy_policy: 'auto',
        username: '', cred: '', oauth_json: '', folders: ''
    }
}

const showImap = computed(() => true)
const showPop3 = computed(() => form.value.protocol !== 'imap')
const isOutlook = computed(() => form.value.provider === 'outlook')
const isAgently = computed(() => isAgentlyProvider(form.value.provider))

const validPort = (value) => Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 65535
const OUTLOOK_OAUTH_PROVIDERS = new Set(['msa', 'hotmail', 'outlook_personal', 'outlook'])
const OAUTH_CRED_PLACEHOLDER = '__oauth_managed__'

const parseOutlookOauth = (raw) => {
    const text = String(raw || '').trim()
    if (!text) return null
    let value
    try { value = JSON.parse(text) } catch { return null }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const provider = String(value.provider || '').trim().toLowerCase()
    const clientId = String(value.client_id || '').trim()
    const refreshToken = String(value.refresh_token || '').trim()
    if (!OUTLOOK_OAUTH_PROVIDERS.has(provider) || !clientId || !refreshToken) return null
    if (provider === 'outlook' && !String(value.client_secret || '').trim()) return null
    return { text: JSON.stringify({ ...value, provider }), provider }
}

const onSourceChange = (v) => {
    const opt = sourceOptions.value.find(o => o.value === v)
    if (!opt) return
    form.value.source = opt.source
    form.value.host = opt.host
    form.value.port = opt.port
    form.value.pop3_host = opt.pop3Host
    form.value.pop3_port = opt.pop3Port
    form.value.protocol = opt.protocol
    form.value.use_ssl = true
    form.value.pop3_ssl = true
    form.value.pop3_use_stls = false
    form.value.oauth_json = ''
    if (v === 'outlook') form.value.cred = ''
}

const onProtocolChange = (v) => {
    if (v === 'pop3' && !form.value.pop3_host) { form.value.pop3_host = ''; form.value.pop3_port = 995 }
}
const onPop3SslChange = (checked) => { form.value.pop3_ssl = checked; if (checked) form.value.pop3_use_stls = false }
const onPop3StlsChange = (checked) => { form.value.pop3_use_stls = checked; if (checked) form.value.pop3_ssl = false }

const setConnectMode = (mode) => {
    connectMode.value = mode
    if (mode === 'manual' && smartForm.value.email) {
        if (!form.value.username) form.value.username = smartForm.value.email
        if (!form.value.cred) form.value.cred = smartForm.value.cred
        if (!form.value.label && smartForm.value.label) form.value.label = smartForm.value.label
        if (smartForm.value.proxy_policy) form.value.proxy_policy = smartForm.value.proxy_policy
    }
}
const switchToOutlookOauth = () => {
    setConnectMode('manual')
    form.value.provider = 'outlook'
    onSourceChange('outlook')
    if (smartForm.value.email) form.value.username = smartForm.value.email
}
const switchToAgentOauth = () => {
    setConnectMode('manual')
    form.value.provider = 'agent'
    onSourceChange('agent')
    if (smartForm.value.email) form.value.username = smartForm.value.email
}

const fetchData = async () => {
    loading.value = true
    loadError.value = ''
    try {
        const res = await api.userMailAccounts.list()
        list.value = res.results
    } catch (e) {
        loadError.value = e.message || String(e)
        message.error(loadError.value)
    }
    finally { loading.value = false }
}

const handleSmartConnect = async () => {
    const email = smartForm.value.email.trim().toLowerCase()
    const cred = smartForm.value.cred
    if (!email || !cred) { message.error(t('pleaseInputAddressAndCred')); return }
    submitting.value = true
    try {
        await api.userMailAccounts.smartConnect({ email, cred, label: smartForm.value.label.trim() || undefined, proxy_policy: smartForm.value.proxy_policy || 'auto' })
        message.success(t('addSuccessTip') || '一键智能接入成功')
        showModal.value = false
        smartForm.value = { email: '', cred: '', label: '', proxy_policy: 'auto' }
        await fetchData()
    } catch (e) {
        const errMsg = e.message || String(e)
        if (errMsg.includes('AUTH_LINUX_DO_IP_TRAP') || (email.endsWith('@linux.do') && errMsg.includes('AUTHENTICATIONFAILED'))) message.error(t('linuxDoTokenIpHint'))
        else if (errMsg.includes('AUTHENTICATIONFAILED')) message.error(t('authFailedHint'))
        else message.error(errMsg || '智能接入失败')
    } finally { submitting.value = false }
}

const submit = async () => {
    const f = form.value
    const effectiveHost = f.protocol === 'pop3' ? (f.host || f.pop3_host) : f.host
    const effectivePort = f.protocol === 'pop3' ? (f.port || f.pop3_port) : f.port
    const effectivePop3Host = f.protocol === 'pop3' ? (f.pop3_host || f.host) : f.pop3_host
    const effectivePop3Port = f.protocol === 'pop3' ? (f.pop3_port || f.port) : f.pop3_port

    const outlookOauth = isOutlook.value ? parseOutlookOauth(f.oauth_json) : null
    if (isOutlook.value && !outlookOauth) { message.error(t('oauthJsonRequired')); return }

    const agentlyRt = isAgently.value ? parseAgentlyRefreshToken(f.oauth_json) : null
    if (isAgently.value && !/@agent\.qq\.com$/i.test(f.username.trim())) {
        message.error(t('agentMailUsernameHint') || 'Agent 邮箱地址须为 xxx@agent.qq.com'); return
    }
    if (isAgently.value && !agentlyRt) {
        message.error(t('agentMailRtRequired') || '请粘贴 agently-cli auth login 获得的 refresh_token'); return
    }

    const imapValid = effectiveHost && validPort(effectivePort)
    const pop3Valid = f.protocol !== 'pop3' || (effectivePop3Host && validPort(effectivePop3Port))
    const oauthPayload = outlookOauth?.text || (agentlyRt ? buildAgentlyOauth(agentlyRt) : null)
    const effectiveCred = oauthPayload ? OAUTH_CRED_PLACEHOLDER : f.cred
    if (!f.username || !effectiveCred || !imapValid || !pop3Valid) { message.error(t('invalidServerConfig')); return }
    if (![f.use_ssl, f.pop3_ssl, f.pop3_use_stls].every(v => typeof v === 'boolean')) { message.error(t('sslConfigInvalid')); return }
    if (f.pop3_ssl && f.pop3_use_stls) { message.error(t('pop3SslStlsExclusive')); return }
    submitting.value = true
    try {
        const folders = f.folders ? f.folders.split(',').map(s => s.trim()).filter(Boolean) : []
        await api.userMailAccounts.create({
            label: f.label, source: f.source, host: effectiveHost, port: Number(effectivePort), use_ssl: f.use_ssl,
            pop3_host: effectivePop3Host || null, pop3_port: effectivePop3Port ? Number(effectivePop3Port) : null,
            pop3_ssl: f.pop3_ssl, pop3_use_stls: f.pop3_use_stls, username: f.username, cred: effectiveCred,
            protocol: f.protocol, folders, oauth: oauthPayload,
            smtp_host: f.smtp_host ? f.smtp_host.trim() : null,
            smtp_port: f.smtp_port ? Number(f.smtp_port) : null,
            smtp_ssl: f.smtp_ssl ?? true,
            proxy_policy: f.proxy_policy || 'auto',
        })
        message.success(t('addSuccessTip') || '添加外部邮箱成功')
        showModal.value = false
        form.value = emptyForm()
        await fetchData()
    } catch (e) { message.error(e.message || 'error') }
    finally { submitting.value = false }
}

const runAccountAction = (row, fn, successMsg = '') => runMailAccountActionOnce(pendingAccountActions, row.id, async () => {
    try { await fn(); if (successMsg) message.success(successMsg); await fetchData() }
    catch (e) { message.error(e.message || 'error') }
})
const toggle = (row) => runAccountAction(row, () => api.userMailAccounts.toggle(row.id))
const toggleCanSend = (row) => runAccountAction(row, () => api.userMailAccounts.setCanSend(row.id, !row.can_send))
const remove = (row) => runAccountAction(row, () => api.userMailAccounts.remove(row.id), t('delete') + ' ' + t('success'))

const columns = computed(() => createMailAccountColumns({
    t, isAdmin: isAdmin.value, statusLabel: syncStatusLabel,
    toggle, toggleCanSend, openErrorDetails, remove, isActionPending: isAccountActionPending,
}))

onMounted(async () => {
    if (userJwt.value) await fetchData()
})
</script>

<template>
    <div class="workspace-page settings-page">
        <div class="workspace-page-header"><div><div class="workspace-eyebrow">{{ w('account') }}</div><h1>{{ w('accounts') }}</h1><p>{{ w('allAccountsDescription') }}</p></div></div>
        <n-modal v-model:show="showModal" preset="card" :title="t('modalTitle') || '添加外部邮箱归集 (IMAP/POP3)'" class="rounded-3xl max-w-lg">
            <div class="flex p-1 bg-slate-100 dark:bg-slate-800 rounded-xl mb-4">
                <button type="button" class="flex-1 py-1.5 text-xs font-medium rounded-lg transition-all" :class="connectMode === 'smart' ? 'bg-white dark:bg-slate-700 text-primary shadow-xs' : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'" @click="setConnectMode('smart')">⚡ {{ t('smartConnectMode') }}</button>
                <button type="button" class="flex-1 py-1.5 text-xs font-medium rounded-lg transition-all" :class="connectMode === 'manual' ? 'bg-white dark:bg-slate-700 text-primary shadow-xs' : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'" @click="setConnectMode('manual')">⚙️ {{ t('manualMode') }}</button>
            </div>

            <div v-if="connectMode === 'smart'" class="space-y-3">
                <n-form :model="smartForm" label-placement="top" class="space-y-3">
                    <n-form-item :label="t('emailUsername') || '邮箱地址'">
                        <n-input v-model:value="smartForm.email" :placeholder="t('emailPlaceholder')" class="rounded-xl" />
                    </n-form-item>
                    <div v-if="providerHint" class="rounded-2xl p-3 bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-800/50 flex items-start gap-2.5">
                        <div class="text-amber-500 font-bold text-base leading-none mt-0.5">💡</div>
                        <div class="flex-1 text-xs">
                            <div class="font-semibold text-amber-900 dark:text-amber-200">{{ ph(providerHint.badgeKey) }}</div>
                            <div class="text-amber-700 dark:text-amber-300/90 mt-0.5">{{ ph(providerHint.warningKey) }}</div>
                            <div v-if="providerHint.providerKey === 'outlook'" class="pt-2">
                                <n-button size="small" type="warning" dashed @click="switchToOutlookOauth" class="rounded-lg text-xs">{{ t('switchToOauth') }}</n-button>
                            </div>
                            <div v-else-if="providerHint.providerKey === 'agent'" class="pt-2">
                                <n-button size="small" type="warning" dashed @click="switchToAgentOauth" class="rounded-lg text-xs">{{ t('switchToAgent') || '切换至 Agent 邮箱接入' }}</n-button>
                            </div>
                        </div>
                    </div>
                    <n-form-item :label="t('credential') || '密码 / 专用授权码 / 认证令牌'">
                        <n-input v-model:value="smartForm.cred" type="password" show-password-on="click" :placeholder="t('credentialPlaceholder')" class="rounded-xl" />
                    </n-form-item>
                    <div class="grid grid-cols-2 gap-3">
                        <n-form-item :label="t('customLabel') || '自定义名称（选填）'"><n-input v-model:value="smartForm.label" :placeholder="t('labelPlaceholderSmart')" class="rounded-xl" /></n-form-item>
                        <n-form-item :label="t('proxyPolicyLabel')"><n-select v-model:value="smartForm.proxy_policy" :options="proxyPolicyOptions" class="rounded-xl" /></n-form-item>
                    </div>
                    <div class="flex items-center justify-between pt-3">
                        <button type="button" class="text-xs text-slate-500 hover:text-primary transition-colors underline underline-offset-2" @click="setConnectMode('manual')">{{ t('switchToManual') }}</button>
                        <div class="flex gap-2">
                            <n-button @click="showModal = false" class="rounded-xl">{{ t('cancelAction') || '取消' }}</n-button>
                            <n-button type="primary" :loading="submitting" @click="handleSmartConnect" class="rounded-xl px-5 font-medium">⚡ {{ t('confirm') || '确认接入' }}</n-button>
                        </div>
                    </div>
                </n-form>
            </div>

            <div v-else>
                <n-form :model="form" label-placement="top" class="space-y-3">
                    <n-form-item :label="t('emailType') || '邮箱服务商'"><n-select v-model:value="form.provider" :options="sourceOptions" @update:value="onSourceChange" class="rounded-xl" /></n-form-item>
                    <n-form-item :label="t('protocol') || '协议'"><n-select v-model:value="form.protocol" :options="protocolOptions" :disabled="isOutlook || isAgently" @update:value="onProtocolChange" class="rounded-xl" /></n-form-item>
                    <n-form-item :label="t('customLabel') || '自定义标签（选填）'"><n-input v-model:value="form.label" :placeholder="t('labelPlaceholderManual')" class="rounded-xl" /></n-form-item>
                    <n-form-item :label="t('emailUsername') || '邮箱地址 / 用户名'"><n-input v-model:value="form.username" placeholder="user@example.com" class="rounded-xl" /></n-form-item>
                    <template v-if="isOutlook">
                        <n-alert type="info" :show-icon="false" class="rounded-xl">{{ t('outlookOauthIntro') }}</n-alert>
                        <n-form-item :label="t('oauthJsonLabel')"><n-input v-model:value="form.oauth_json" type="password" show-password-on="click" placeholder='{"provider":"msa","client_id":"...","refresh_token":"..."}' class="rounded-xl" /></n-form-item>
                    </template>
                    <template v-else-if="isAgently">
                        <n-alert type="info" :show-icon="false" class="rounded-xl">{{ t('agentMailIntro') || AGENTLY_INTRO_FALLBACK }}</n-alert>
                        <n-form-item :label="t('agentMailRtLabel') || 'OAuth refresh_token'"><n-input v-model:value="form.oauth_json" type="password" show-password-on="click" placeholder="粘贴 agently-cli 授权获得的 refresh_token" class="rounded-xl" /></n-form-item>
                    </template>
                    <n-form-item v-else :label="t('credential') || '授权码 / 应用专用密码'"><n-input v-model:value="form.cred" type="password" show-password-on="click" :placeholder="t('credPlaceholderManual')" class="rounded-xl" /></n-form-item>
                    <p v-if="form.protocol === 'auto'" class="text-xs text-slate-500 dark:text-slate-400">{{ t('autoDescription') || '自动：优先使用 IMAP；IMAP 失败时仅对 INBOX 使用 POP3 fallback。' }}</p>
                    <p v-else-if="form.protocol === 'pop3'" class="text-xs text-slate-500 dark:text-slate-400">{{ t('pop3OnlyDescription') || 'POP3-only：仅同步 INBOX；IMAP 主机与端口仍需按接口要求填写。' }}</p>
                    <template v-if="showPop3">
                        <div class="grid grid-cols-2 gap-3">
                            <n-form-item :label="t('pop3Host') || 'POP3 主机'"><n-input v-model:value="form.pop3_host" placeholder="pop.example.com" class="rounded-xl" /></n-form-item>
                            <n-form-item :label="t('pop3Port') || 'POP3 端口'"><n-input-number v-model:value="form.pop3_port" :min="1" :max="65535" class="rounded-xl w-full" /></n-form-item>
                        </div>
                        <div class="flex gap-6">
                            <n-checkbox :checked="form.pop3_ssl" @update:checked="onPop3SslChange">{{ t('pop3Ssl') || 'POP3 SSL' }}</n-checkbox>
                            <n-checkbox :checked="form.pop3_use_stls" @update:checked="onPop3StlsChange">{{ t('pop3Stls') || 'POP3 STLS' }}</n-checkbox>
                        </div>
                    </template>
                    <template v-if="showImap">
                        <div class="grid grid-cols-2 gap-3">
                            <n-form-item :label="t('imapHost') || 'IMAP 主机'"><n-input v-model:value="form.host" placeholder="imap.example.com" class="rounded-xl" /></n-form-item>
                            <n-form-item :label="t('port') || 'IMAP 端口'"><n-input-number v-model:value="form.port" :min="1" :max="65535" class="rounded-xl w-full" /></n-form-item>
                        </div>
                        <n-checkbox v-model:checked="form.use_ssl">{{ t('imapSsl') || 'IMAP SSL' }}</n-checkbox>
                    </template>
                    <div class="grid grid-cols-2 gap-3">
                        <n-form-item :label="t('outboundProxyLabel')"><n-select v-model:value="form.proxy_policy" :options="proxyPolicyOptions" class="rounded-xl" /></n-form-item>
                        <n-form-item :label="t('smtpHostLabel')"><n-input v-model:value="form.smtp_host" :placeholder="t('smtpHostPlaceholder')" class="rounded-xl" /></n-form-item>
                    </div>
                    <n-form-item v-if="form.protocol !== 'pop3'" :label="t('folders') || '文件夹（逗号分隔，默认 INBOX）'"><n-input v-model:value="form.folders" placeholder="INBOX, Archive" class="rounded-xl" /></n-form-item>
                    <div class="flex justify-end gap-3 pt-4">
                        <n-button @click="showModal = false" class="rounded-xl">{{ t('cancelAction') || '取消' }}</n-button>
                        <n-button type="primary" :loading="submitting" @click="submit" class="rounded-xl px-5 font-medium">{{ t('confirm') || '确认接入' }}</n-button>
                    </div>
                </n-form>
            </div>
        </n-modal>

        <div class="settings-section space-y-6">
            <div class="flex items-center justify-between flex-wrap gap-4 pb-4 border-b border-slate-100 dark:border-slate-800/80">
                <div>
                    <h2 class="text-sm font-semibold">{{ t('title') || '外部邮箱归集与同步 (IMAP/POP3)' }}</h2>
                    <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{{ t('description') || '由后台聚合器自动拉取邮件并归集到统一收件箱。' }}</p>
                </div>
                <n-button v-if="!isAnonymous" @click="showModal = true" type="primary" class="rounded-xl font-medium shadow-xs">
                    <template #icon><MailIcon name="plus" :size="16" /></template>{{ t('connect') }}
                </n-button>
            </div>

            <div v-if="isAnonymous" class="rounded-2xl border border-slate-200/80 dark:border-slate-800/80 bg-white/90 dark:bg-slate-900/90 p-10 flex flex-col items-center text-center">
                <div class="w-14 h-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-4 text-xl font-bold">@</div>
                <p class="text-sm text-slate-600 dark:text-slate-300">{{ t('sessionRequired') || '登录后才能查看与接入外部邮箱。' }}</p>
                <n-button type="primary" secondary class="mt-5 rounded-xl px-5" @click="goToLogin">{{ t('sessionRequiredAction') || '去登录' }}</n-button>
            </div>
            <div v-else class="space-y-4">
                <MailAccountsOverview
                    :accounts="list"
                    :loading="loading"
                    :load-error="loadError"
                    :status-label="syncStatusLabel"
                    :is-action-pending="isAccountActionPending"
                    :is-admin="isAdmin"
                    @connect="showModal = true"
                    @retry="fetchData"
                    @toggle="toggle"
                    @toggle-can-send="toggleCanSend"
                    @remove="remove"
                    @error-details="openErrorDetails"
                >
                    <template #table>
                        <n-data-table :scroll-x="900" :columns="columns" :data="list" :loading="loading" :bordered="false" class="external-accounts-table rounded-2xl overflow-hidden" />
                    </template>
                </MailAccountsOverview>
            </div>
        </div>
        <n-modal v-model:show="showErrorDetails" preset="card" :title="t('lastError') || '同步错误详情'" class="max-w-xl rounded-2xl">
            <div v-if="errorAccount" class="space-y-3">
                <div class="text-sm font-medium text-slate-700 dark:text-slate-200">{{ errorAccount.label || errorAccount.username }}</div>
                <pre class="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/20 p-4 text-xs leading-5 text-rose-900 dark:text-rose-200">{{ errorAccount.last_error }}</pre>
            </div>
        </n-modal>
    </div>
</template>

<style scoped>
.external-accounts-table :deep(th),
.external-accounts-table :deep(td) { white-space: nowrap; }
</style>
