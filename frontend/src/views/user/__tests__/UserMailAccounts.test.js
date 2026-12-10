/**
 * Contract-level regression checks for the external mailbox form.
 * The view owns these presets, so keep the checks close to the view rather
 * than duplicating provider data in a second production module.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { getMessageSource } from '../../../i18n/message-registry'

const view = readFileSync(fileURLToPath(new URL('../UserMailAccounts.vue', import.meta.url)), 'utf8')
const columns = readFileSync(fileURLToPath(new URL('../mail_account_columns.js', import.meta.url)), 'utf8')
const overview = readFileSync(fileURLToPath(new URL('../MailAccountsOverview.vue', import.meta.url)), 'utf8')

describe('external mailbox provider form contract', () => {
    it('defines IMAP and POP3 defaults for providers that support both', () => {
        for (const [imapHost, pop3Host] of [
            ['imap.gmail.com', 'pop.gmail.com'],
            ['imap.qq.com', 'pop.qq.com'],
            ['imap.163.com', 'pop.163.com'],
            ['imap.126.com', 'pop.126.com'],
            ['imap.mail.yahoo.com', 'pop.mail.yahoo.com'],
        ]) {
            expect(view).toContain(`host: '${imapHost}'`)
            expect(view).toContain(`pop3Host: '${pop3Host}', pop3Port: 995`)
        }
    })

    it('makes Outlook an IMAP-only OAuth preset', () => {
        expect(view).toContain("value: 'outlook', source: 'imap_outlook'")
        expect(view).toContain("host: 'outlook.office365.com'")
        expect(view).toContain("pop3Host: '', pop3Port: 995, protocol: 'imap'")
        expect(view).toContain("const isOutlook = computed(() => form.value.provider === 'outlook')")
        expect(view).toContain(':disabled="isOutlook || isAgently"')
        expect(view).toContain('v-model:value="form.oauth_json"')
        expect(view).toContain("t('outlookOauthIntro')")
    })

    it('adds Agent Mail (agent.qq.com) as a REST OAuth preset with pasted refresh_token', () => {
        const provider = readFileSync(fileURLToPath(new URL('../agently_provider.js', import.meta.url)), 'utf8')
        expect(view).toContain("value: 'agent', source: 'agently'")
        // host / client_id / RT 校验都在 provider 模块（视图行数预算冻结 583）
        expect(provider).toContain("export const AGENTLY_MAIL_HOST = 'api.agent.qq.com'")
        expect(provider).toContain("export const AGENTLY_CLIENT_ID = 'cli_002e8cd1a3bd2eb8'")
        // RT 与签发客户端绑定：前端必须固定注入 CLI 同款 client_id，不能让用户自填
        expect(provider).toContain("{ provider: 'agently', client_id: AGENTLY_CLIENT_ID, refresh_token: refreshToken }")
        expect(view).toContain('buildAgentlyOauth(agentlyRt)')
        expect(view).toContain('/@agent\\.qq\\.com$/i.test(f.username.trim())')
        expect(view).toContain("t('agentMailIntro') || AGENTLY_INTRO_FALLBACK")
        // smart 模式识别 @agent.qq.com 后给出手动接入引导按钮
        expect(view).toContain("providerHint.providerKey === 'agent'")
        expect(view).toContain('const switchToAgentOauth = () => {')
    })

    it('keeps the Outlook OAuth guidance in the source-locale copy', () => {
        const intro = getMessageSource('views.user.UserMailAccounts', 'outlookOauthIntro', 'zh')
        expect(intro).toContain('OAuth2')
        expect(intro).toContain('msa_authorize.py')
    })

    it('validates and canonicalizes the Outlook OAuth shapes already supported by the aggregator', () => {
        expect(view).toContain("new Set(['msa', 'hotmail', 'outlook_personal', 'outlook'])")
        expect(view).toContain("String(value.provider || '').trim().toLowerCase()")
        expect(view).toContain("String(value.client_id || '').trim()")
        expect(view).toContain("String(value.refresh_token || '').trim()")
        expect(view).toContain("provider === 'outlook'")
        expect(view).toContain("String(value.client_secret || '').trim()")
        expect(view).toContain('JSON.stringify({ ...value, provider })')
    })

    it('submits OAuth through the existing mail-account API without using Basic Auth', () => {
        expect(view).toContain("const OAUTH_CRED_PLACEHOLDER = '__oauth_managed__'")
        expect(view).toContain('const oauthPayload = outlookOauth?.text')
        expect(view).toContain('const effectiveCred = oauthPayload ? OAUTH_CRED_PLACEHOLDER : f.cred')
        expect(view).toContain('cred: effectiveCred')
        expect(view).toContain('oauth: oauthPayload')
    })

    it('adds iCloud as an IMAP-only standard provider preset', () => {
        expect(view).toContain("label: 'iCloud Mail'")
        expect(view).toContain("host: 'imap.mail.me.com'")
        expect(view).toContain("protocol: 'imap'")
    })

    it('sets Gmail, QQ, and Yahoo preset protocol defaults to imap', () => {
        expect(view).toContain("source: 'imap_gmail', host: 'imap.gmail.com', port: 993, pop3Host: 'pop.gmail.com', pop3Port: 995, protocol: 'imap'")
        expect(view).toContain("source: 'imap_qq', host: 'imap.qq.com', port: 993, pop3Host: 'pop.qq.com', pop3Port: 995, protocol: 'imap'")
        expect(view).toContain("source: 'imap_custom', host: 'imap.mail.yahoo.com', port: 993, pop3Host: 'pop.mail.yahoo.com', pop3Port: 995, protocol: 'imap'")
        expect(view).toContain("provider: 'gmail', label: '', source: 'imap_gmail', protocol: 'imap'")
    })

    it('reuses imap_custom for new standard providers instead of backend branches', () => {
        for (const value of ['126', 'icloud', 'yahoo']) {
            expect(view).toContain(`value: '${value}', source: 'imap_custom'`)
        }
        expect(view).toContain('v-model:value="form.provider"')
        expect(view).toContain('form.value.source = opt.source')
    })

    it('keeps the explicit auto fallback and POP3-only semantics visible', () => {
        expect(view).toContain("t('autoDescription')")
        expect(view).toContain("t('pop3OnlyDescription')")
        expect(view).toContain("v-if=\"form.protocol !== 'pop3'\"")
    })

    it('renders both sync timestamp and the latest error field', () => {
        expect(columns).toContain("key: 'last_sync_at'")
        expect(columns).toContain("key: 'last_error'")
        expect(view).toContain('showErrorDetails')
        expect(view).toContain('errorAccount.last_error')
    })

    it('keeps desktop table actions while exposing sync status and errors in a mobile card view', () => {
        expect(view).toContain(':scroll-x="900"')
        expect(view).toContain('@toggle="toggle"')
        expect(view).toContain('@toggle-can-send="toggleCanSend"')
        expect(view).toContain('@remove="remove"')
        expect(overview).toContain('md:hidden')
        expect(overview).toContain("emit('error-details', row)")
        expect(overview).toContain("emit('toggle', row)")
        expect(overview).toContain("emit('toggle-can-send', row)")
        expect(overview).toContain("emit('remove', row)")
        expect(overview).toContain("emit('connect')")
    })

    it('does not present a failed account-list request as a genuinely empty mailbox list', () => {
        expect(view).toContain('loadError.value = e.message || String(e)')
        expect(view).toContain(':load-error="loadError"')
        expect(view).toContain('@retry="fetchData"')
        expect(overview).toContain('!loading && loadError')
        expect(overview).toContain('!accounts.length && !loadError')
    })

    it('implements zero-config smart onboarding mode with contextual hints and outbound proxy policy', () => {
        expect(view).toContain("connectMode = ref('smart')")
        expect(view).toContain("api.userMailAccounts.smartConnect")
        expect(view).toContain("getProviderContextHint")
        expect(view).toContain("onPop3SslChange")
        expect(view).toContain("onPop3StlsChange")
        expect(view).toContain("proxy_policy: 'auto'")
    })
})

describe('external mailbox signed-out state', () => {
    // 回归：匿名访客曾看到一张永远空白的表，并据此误判"邮箱丢了"。
    it('renders an explicit sign-in prompt instead of an empty table', () => {
        expect(view).toContain('const isAnonymous = computed(() => !userJwt.value)')
        expect(view).toContain("v-if=\"isAnonymous\"")
        expect(view).toContain("v-else class=\"space-y-4\"")
        expect(view).toContain("t('sessionRequired')")
        expect(view).toContain("t('sessionRequiredAction')")
        expect(view).toContain('goToLogin')
    })

    it('hides the connect action while signed out, since it would only 401', () => {
        expect(view).toContain('v-if="!isAnonymous" @click="showModal = true"')
    })

    it('still lets the fetch guard stand rather than deciding from the view', () => {
        expect(view).toContain('if (userJwt.value) await fetchData()')
    })
})
