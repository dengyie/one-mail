<script setup>
import MailIcon from '../../components/ui/MailIcon.vue'
import FileDropzone from '../../components/attachment/FileDropzone.vue'
import { useMessage } from 'naive-ui'
import { useScopedI18n } from '@/i18n/app'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import AdminContact from '../common/AdminContact.vue'
import SendMailBodyEditor from './SendMailBodyEditor.vue'
import { getRouterPathWithLang } from '../../utils'
import { useGlobalState } from '../../store'
import { api } from '../../api'
import { sanitizeHtml } from '../../utils/sanitize-html'
import { useMailComposer } from '../../composables/useMailComposer'
import {
    attachmentErrorMessage,
    buildOutboundPayload,
    isAbortError,
    markAttachmentsStale,
} from './send-mail-attachments'

const message = useMessage()
const router = useRouter()
const emit = defineEmits(['sent', 'send-unknown', 'send-error'])
const bodyEditorRef = ref(null)
const sending = ref(false)
const initializing = ref(true)

const {
    currentIdempotencyKey: currentSendMailIdempotencyKey,
    resetIdempotencyKey: resetSendMailIdempotencyKey,
    hasSendMailContent,
    extractThreadingFields,
} = useMailComposer('user')

const { settings, sendMailModel, userSettings, userJwt, adminAuth } = useGlobalState()
const isAdmin = computed(() => Boolean(userSettings.value?.is_admin || adminAuth.value))
const externalAccounts = ref([])
const selectedIdentity = ref('default')

const ATTACHMENT_MAX_COUNT = 10
const ATTACHMENT_MAX_FILE_BYTES = 10 * 1024 * 1024
const ATTACHMENT_MAX_TOTAL_BYTES = 15 * 1024 * 1024
const ATTACHMENT_UNSUPPORTED_SOURCES = new Set(['graph_outlook', 'agently'])
const attachments = ref([])

const selectedExternalAccount = computed(() =>
    externalAccounts.value.find((account) => account.id === selectedIdentity.value) || null
)

const replyExternalAccount = computed(() => {
    const replyAccountId = typeof sendMailModel.value.replyAccountId === 'string'
        ? sendMailModel.value.replyAccountId.trim()
        : ''
    return replyAccountId
        ? externalAccounts.value.find((account) => account.id === replyAccountId) || null
        : null
})

const effectiveExternalAccount = computed(() =>
    replyExternalAccount.value || selectedExternalAccount.value
)

const hasSendPermission = computed(() => isAdmin.value || Boolean(effectiveExternalAccount.value) || (settings.value.send_balance && settings.value.send_balance > 0))
const { t, locale } = useScopedI18n('views.index.SendMail')

watch(() => replyExternalAccount.value?.id, (id) => {
    if (id) selectedIdentity.value = id
}, { immediate: true })

const attachmentUnsupported = computed(() => {
    const account = effectiveExternalAccount.value
    return account ? ATTACHMENT_UNSUPPORTED_SOURCES.has(String(account.source || '').trim().toLowerCase()) : false
})

const showAttachmentSection = computed(() => Boolean(effectiveExternalAccount.value))
const uploadControllers = new Map()

const deleteUploadedAttachment = (serverId, notify = false) => {
    if (!serverId) return
    void api.deleteOutboundAttachment(serverId).catch(() => {
        if (notify) message.warning(t('attachmentDeleteFailed'))
    })
}

const abortUpload = (clientId) => {
    const controller = uploadControllers.get(clientId)
    if (controller) {
        controller.abort()
        uploadControllers.delete(clientId)
    }
}

const discardAttachments = ({ notify = false } = {}) => {
    for (const item of attachments.value) {
        if (item.status === 'uploading') abortUpload(item.id)
        else deleteUploadedAttachment(item.serverId, notify)
    }
    attachments.value = []
}

watch(() => effectiveExternalAccount.value?.id, () => discardAttachments())

const uploadedAttachments = computed(() =>
    attachments.value.filter((item) => item.status === 'uploaded' && item.serverId)
)
const uploadingAttachments = computed(() =>
    attachments.value.filter((item) => item.status === 'uploading')
)
const failedAttachments = computed(() =>
    attachments.value.filter((item) => item.status === 'error')
)
const attachmentTotalBytes = computed(() =>
    attachments.value
        .filter((item) => item.status === 'uploaded' || item.status === 'uploading')
        .reduce((sum, item) => sum + (Number(item.size) || 0), 0)
)

const attachmentBlockReason = computed(() => {
    if (!effectiveExternalAccount.value) return ''
    if (uploadingAttachments.value.length) return t('attachmentWaitUploading')
    if (failedAttachments.value.length) return t('attachmentFixFailed')
    if (uploadedAttachments.value.length > ATTACHMENT_MAX_COUNT) return t('attachmentCountExceeded')
    if (attachmentTotalBytes.value > ATTACHMENT_MAX_TOTAL_BYTES) return t('attachmentTotalExceeded')
    return ''
})

const newAttachmentId = () => (
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `local-${Date.now()}-${Math.random().toString(16).slice(2)}`
)

const uploadAttachment = async (file, clientId, signal) => {
    try {
        const uploaded = await api.uploadOutboundAttachment(file, { signal })
        if (!uploaded?.id) throw new Error('attachment upload returned no id')
        const target = attachments.value.find((item) => item.id === clientId)
        if (!target) {
            deleteUploadedAttachment(uploaded.id)
            return
        }
        target.serverId = uploaded.id
        target.name = uploaded.name || target.name
        target.size = Number(uploaded.size) || target.size
        target.type = uploaded.mime_type || target.type
        target.status = 'uploaded'
        target.error = ''
    } catch (error) {
        if (isAbortError(error)) return
        const target = attachments.value.find((item) => item.id === clientId)
        const reason = attachmentErrorMessage(error, t)
        if (target) {
            target.status = 'error'
            target.error = reason
        }
        message.error(reason)
    } finally {
        uploadControllers.delete(clientId)
    }
}

const handleAttachmentFiles = (files) => {
    if (sending.value || !effectiveExternalAccount.value) return
    if (attachmentUnsupported.value) {
        message.error(t('attachmentUnsupported'))
        return
    }
    for (const file of files || []) {
        if (file.size > ATTACHMENT_MAX_FILE_BYTES) {
            message.error(t('attachmentSingleExceeded'))
            continue
        }
        const activeCount = attachments.value.filter((item) => item.status !== 'error').length
        if (activeCount >= ATTACHMENT_MAX_COUNT) {
            message.error(t('attachmentCountExceeded'))
            break
        }
        if (attachmentTotalBytes.value + file.size > ATTACHMENT_MAX_TOTAL_BYTES) {
            message.error(t('attachmentTotalExceeded'))
            break
        }
        const id = newAttachmentId()
        attachments.value.push({ id, name: file.name, size: file.size, type: file.type, status: 'uploading', error: '' })
        const controller = new AbortController()
        uploadControllers.set(id, controller)
        void uploadAttachment(file, id, controller.signal)
    }
}

const removeAttachment = (file) => {
    if (sending.value) return
    const index = attachments.value.findIndex((item) => item.id === file?.id)
    if (index < 0) return
    const target = attachments.value[index]
    if (target.status === 'uploading') abortUpload(target.id)
    else deleteUploadedAttachment(target.serverId, true)
    attachments.value.splice(index, 1)
}

const identityOptions = computed(() => [
    ...(settings.value.address ? [{ label: settings.value.address, value: 'default' }] : []),
    ...externalAccounts.value.map((account) => ({
        label: account.username,
        value: account.id,
    })),
])

const syncDefaultIdentity = () => {
    if (!settings.value.address && externalAccounts.value.length > 0 && selectedIdentity.value === 'default') {
        selectedIdentity.value = externalAccounts.value[0].id
    }
}

watch([() => settings.value.address, externalAccounts], syncDefaultIdentity)

const resetComposeState = () => {
    sendMailModel.value = {
        fromName: '', toName: '', toMail: '', subject: '',
        contentType: 'text', content: '',
        inReplyTo: '', references: [], replyToEmailId: '', providerThreadId: '', replyAccountId: '',
    }
    bodyEditorRef.value?.resetPreview?.()
    attachments.value = []
    uploadControllers.clear()
    resetSendMailIdempotencyKey()
}

const send = async () => {
    if (sending.value) return
    const subject = `${sendMailModel.value.subject ?? ''}`.trim()
    const toMail = String(sendMailModel.value.toMail ?? '').trim()
    const isHtml = sendMailModel.value.contentType != 'text'
    const content = isHtml
        ? sanitizeHtml(String(sendMailModel.value.content ?? ''))
        : String(sendMailModel.value.content ?? '')

    if (!subject) { message.error(t('subjectEmpty')); return }
    if (!toMail) { message.error(t('toMailEmpty')); return }
    if (!hasSendMailContent(content, sendMailModel.value.contentType)) {
        message.error(t('contentEmpty'))
        return
    }

    const externalAccount = effectiveExternalAccount.value
    let attachmentRefs = []
    if (externalAccount) {
        if (attachmentUnsupported.value && uploadedAttachments.value.length > 0) {
            message.error(t('attachmentUnsupported'))
            return
        }
        if (uploadingAttachments.value.length) {
            message.error(t('attachmentWaitUploading'))
            return
        }
        if (failedAttachments.value.length) {
            message.error(t('attachmentFixFailed'))
            return
        }
        if (uploadedAttachments.value.length > ATTACHMENT_MAX_COUNT) {
            message.error(t('attachmentCountExceeded'))
            return
        }
        const totalBytes = uploadedAttachments.value.reduce((sum, item) => sum + (Number(item.size) || 0), 0)
        if (totalBytes > ATTACHMENT_MAX_TOTAL_BYTES) {
            message.error(t('attachmentTotalExceeded'))
            return
        }
        attachmentRefs = uploadedAttachments.value.map((item) => ({ id: item.serverId }))
    }

    const payload = buildOutboundPayload({
        externalAccount,
        fields: { from_name: sendMailModel.value.fromName, to_name: sendMailModel.value.toName, to_mail: toMail, subject, is_html: isHtml, content },
        threading: extractThreadingFields(sendMailModel.value),
        attachmentRefs,
    })

    sending.value = true
    try {
        if (externalAccount) {
            const result = await api.fetch(`/api/send_mail/external`, {
                method: 'POST',
                body: JSON.stringify(payload),
                headers: { 'x-idempotency-key': currentSendMailIdempotencyKey() },
            })
            if (result?.status !== 'queued' && result?.status !== 'already_sent') {
                markAttachmentsStale(attachments.value, t('attachmentRetryRequired'))
                throw new Error(t('externalSendFailed'))
            }
        } else {
            await api.fetch(`/api/send_mail`, {
                method: 'POST',
                body: JSON.stringify(payload),
                headers: {
                    'x-idempotency-key': currentSendMailIdempotencyKey(),
                    'x-one-mail-client': 'web',
                },
            })
        }
        resetComposeState()
        message.success(t('successSend'))
        emit('sent')
    } catch (error) {
        if (error?.status !== 503) resetSendMailIdempotencyKey()
        if (error?.status === 503) {
            emit('send-unknown')
            message.error(t('deliveryUnknown'))
        } else {
            emit('send-error', error)
            message.error(error.message || 'error')
        }
    } finally {
        sending.value = false
    }
}

const requestAccess = async () => {
    try {
        await api.fetch(`/api/request_send_mail_access`, { method: 'POST', body: JSON.stringify({}) })
        message.success(t('success'))
        await api.getSettings()
    } catch (error) {
        message.error(error.message || 'error')
    }
}

onBeforeUnmount(() => discardAttachments())

onMounted(async () => {
    try {
        if (!userSettings.value.user_id) await api.getUserSettings(message)
        await api.getSettings()
        if (userJwt.value) {
            try {
                const res = await api.userMailAccounts.list()
                externalAccounts.value = (res?.results || []).filter((account) => account.enabled && account.can_send)
                syncDefaultIdentity()
            } catch { /* external accounts load failure does not block default identity */ }
        }
    } finally {
        initializing.value = false
    }
})
</script>

<template>
    <div class="mail-composer space-y-4">
        <div v-if="initializing" class="p-8 bg-white/90 dark:bg-slate-900/90 rounded-3xl border border-slate-200/80 dark:border-slate-800/80">
            <n-skeleton height="300px" class="rounded-2xl" />
        </div>

        <div v-else-if="settings.address || externalAccounts.length > 0" class="space-y-4">
            <div class="composer-heading flex items-center justify-between gap-4 flex-wrap">
                <div>
                    <h2 class="text-xl font-bold text-slate-900 dark:text-white tracking-tight">编写并发送邮件</h2>
                    <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">使用当前临时地址或专属绑定发件渠道外发邮件</p>
                </div>
                <div class="flex items-center gap-2">
                    <span class="text-xs font-medium text-slate-600 dark:text-slate-400">发件身份</span>
                    <n-select v-model:value="selectedIdentity" :options="identityOptions" :disabled="Boolean(replyExternalAccount)" size="small" class="w-56" placeholder="选择发件身份" />
                </div>
            </div>

            <div class="settings-section">
                <div v-if="!hasSendPermission">
                    <n-alert type="warning" :show-icon="false" :bordered="false" class="rounded-2xl mb-3">
                        {{ t('requestAccessTip') }}
                        <n-button type="primary" tertiary @click="requestAccess" size="small" class="ml-2">{{ t('requestAccess') }}</n-button>
                    </n-alert>
                    <AdminContact />
                </div>
                <div v-else class="space-y-4">
                    <div class="composer-actions">
                        <span v-if="isAdmin">{{ t('send_balance') }}: 管理员无限额度</span>
                        <span v-else>{{ t('send_balance') }}: {{ settings.send_balance }} 封可用额度</span>
                        <n-button type="primary" :loading="sending" :disabled="sending || Boolean(attachmentBlockReason)" @click="send" class="rounded-xl px-5">
                            <template #icon><MailIcon name="send" :size="16" /></template>{{ t('send') }}
                        </n-button>
                    </div>
                    <p v-if="attachmentBlockReason" class="text-xs text-red-500 dark:text-red-400">{{ attachmentBlockReason }}</p>

                    <n-form :model="sendMailModel">
                        <n-form-item :label="t('fromName')" label-placement="top">
                            <n-input-group>
                                <n-input v-model:value="sendMailModel.fromName" placeholder="发件人昵称" class="rounded-l-xl" />
                                <n-input :value="effectiveExternalAccount?.username || selectedExternalAccount?.username || settings.address" disabled class="rounded-r-xl bg-slate-100 dark:bg-slate-800" />
                            </n-input-group>
                        </n-form-item>
                        <n-form-item :label="t('toName')" label-placement="top">
                            <n-input-group>
                                <n-input v-model:value="sendMailModel.toName" placeholder="收件人称呼" class="rounded-l-xl w-1/3" />
                                <n-input v-model:value="sendMailModel.toMail" placeholder="收件人电子邮箱 (name@example.com)" class="rounded-r-xl w-2/3" />
                            </n-input-group>
                        </n-form-item>
                        <n-form-item :label="t('subject')" label-placement="top">
                            <n-input v-model:value="sendMailModel.subject" placeholder="邮件主题..." class="rounded-xl" />
                        </n-form-item>

                        <SendMailBodyEditor ref="bodyEditorRef" v-model:content="sendMailModel.content" v-model:content-type="sendMailModel.contentType" />

                        <n-form-item v-if="showAttachmentSection" :label="t('attachments')" label-placement="top">
                            <div class="w-full space-y-2">
                                <n-alert v-if="attachmentUnsupported" type="info" :show-icon="false" :bordered="false" class="rounded-xl">
                                    {{ t('attachmentUnsupported') }}
                                </n-alert>
                                <FileDropzone
                                    v-else
                                    :files="attachments"
                                    :multiple="true"
                                    :max-size-mb="10"
                                    :hint="t('attachmentHint')"
                                    :disabled="sending"
                                    @files="handleAttachmentFiles"
                                    @remove="removeAttachment"
                                />
                            </div>
                        </n-form-item>
                    </n-form>
                </div>
            </div>
        </div>

        <div v-else class="bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl rounded-3xl border border-slate-200/80 dark:border-slate-800/80 p-8 sm:p-12 text-center space-y-4 shadow-sm">
            <div class="w-16 h-16 mx-auto rounded-3xl bg-blue-500/10 dark:bg-blue-500/20 border border-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center text-2xl font-bold">✉️</div>
            <h3 class="text-lg font-bold text-slate-900 dark:text-white">暂未激活发信邮箱身份</h3>
            <p class="text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                {{ userJwt ? '发送邮件需使用具体邮箱身份。请在「专属地址列表」中选择或创建一个邮箱。' : '请先在即时收件箱生成临时邮箱或登录账号，以获取发件权限。' }}
            </p>
            <div class="pt-3 flex justify-center gap-3">
                <n-button v-if="userJwt" @click="router.push(getRouterPathWithLang('/user/addresses', locale))" type="primary" class="rounded-xl font-medium px-5">前往专属地址列表</n-button>
                <n-button v-else @click="router.push(getRouterPathWithLang('/temp-mail', locale))" type="primary" class="rounded-xl font-medium px-5">前往即时收件箱生成邮箱</n-button>
            </div>
        </div>
    </div>
</template>
