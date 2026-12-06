<script setup>
import { CloudDownloadRound } from '@vicons/material'
import { useScopedI18n } from '@/i18n/app'

defineProps({
  downloadZip: { type: Object, default: () => ({}) },
  deleteProgress: { type: Object, default: () => ({ percentage: 0, tip: '0/0' }) },
})

const showDownload = defineModel('showDownload', { type: Boolean, default: false })
const showDelete = defineModel('showDelete', { type: Boolean, default: false })
const { t } = useScopedI18n('components.MailBox')
</script>

<template>
  <n-modal v-model:show="showDownload" preset="dialog" :title="t('downloadMail')">
    <n-tag type="info">{{ downloadZip.filename }}</n-tag>
    <n-button
      tag="a"
      target="_blank"
      tertiary
      type="info"
      size="small"
      :download="downloadZip.filename"
      :href="downloadZip.url"
    >
      <n-icon :component="CloudDownloadRound" />
      {{ t('downloadMail') + ' zip' }}
    </n-button>
  </n-modal>
  <n-modal v-model:show="showDelete" preset="dialog" :title="t('delete') + t('success')" negative-text="OK">
    <n-space justify="center">
      <n-progress type="circle" status="error" :percentage="deleteProgress.percentage">
        <span style="text-align: center">{{ deleteProgress.tip }}</span>
      </n-progress>
    </n-space>
  </n-modal>
</template>
