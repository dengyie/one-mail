<script setup>
import { computed } from 'vue'
import { useScopedI18n } from '@/i18n/app'
import { useGlobalState } from '../store'
import { utcToLocalDate } from '../utils'
import { sanitizeHtml } from '../utils/sanitize-html'

const props = defineProps({
  curMail: { type: Object, required: true },
  sourceLabel: { type: Function, required: true },
  channelLabel: { type: Function, required: true },
  shouldHideOtp: { type: Boolean, default: false },
  enableUserDeleteEmail: { type: Boolean, default: false },
})

const showCode = defineModel('showCode', { type: Boolean, default: false })
const emit = defineEmits(['deleteMail', 'revealOtp'])

const { useUTCDate } = useGlobalState()
const { t } = useScopedI18n('components.SendBox')
const historyT = useScopedI18n('components.SendHistory').t
const safeContent = computed(() => sanitizeHtml(props.curMail?.content || ''))
</script>

<template>
  <n-card :bordered="false" embedded style="overflow: auto;">
    <n-space>
      <n-tag type="info">ID: {{ curMail.id }}</n-tag>
      <n-tag type="info">{{ utcToLocalDate(curMail.created_at, useUTCDate) }}</n-tag>
      <n-tag type="info">FROM: {{ curMail.address }}</n-tag>
      <n-tag type="info">TO: {{ curMail.to_mail }}</n-tag>
      <n-tag :type="sourceLabel(curMail).type">{{ sourceLabel(curMail).text }}</n-tag>
      <n-tag v-if="channelLabel(curMail)" :type="channelLabel(curMail).type">{{ channelLabel(curMail).text }}</n-tag>
      <n-tag v-if="curMail.provider_message_id" type="default">{{ historyT('providerId') }}: {{ curMail.provider_message_id }}</n-tag>
      <n-button size="small" tertiary type="info" @click="showCode = !showCode">{{ t('showCode') }}</n-button>
      <n-popconfirm v-if="enableUserDeleteEmail" @positive-click="emit('deleteMail')">
        <template #trigger><n-button tertiary type="error" size="small">{{ t('delete') }}</n-button></template>
        {{ t('deleteMailTip') }}
      </n-popconfirm>
    </n-space>
    <div v-if="shouldHideOtp" class="mt-3 space-y-2">
      <n-alert type="warning" :bordered="false">{{ historyT('otpCollapsed') }}</n-alert>
      <n-button size="small" tertiary @click="emit('revealOtp')">{{ historyT('revealOtp') }}</n-button>
    </div>
    <pre v-else-if="showCode" style="margin-top: 10px;">{{ curMail.raw }}</pre>
    <pre v-else-if="!curMail.is_html" style="margin-top: 10px;">{{ curMail.content }}</pre>
    <div v-else v-html="safeContent" style="margin-top: 10px;"></div>
  </n-card>
</template>

<style scoped>
pre {
  white-space: pre-wrap;
  word-wrap: break-word;
}
</style>
