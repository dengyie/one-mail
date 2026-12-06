<script setup>
import '@wangeditor/editor/dist/css/style.css'
import { Editor, Toolbar } from '@wangeditor/editor-for-vue'
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { useMessage } from 'naive-ui'
import { useScopedI18n } from '@/i18n/app'
import { sanitizeHtml } from '../../utils/sanitize-html'

const content = defineModel('content', { type: String, default: '' })
const contentType = defineModel('contentType', { type: String, default: 'text' })

const message = useMessage()
const { t } = useScopedI18n('views.index.SendMail')
const isPreview = ref(false)
const editorRef = shallowRef()

defineExpose({
  resetPreview: () => { isPreview.value = false },
})

const safePreviewContent = computed(() => sanitizeHtml(content.value || ''))
const contentTypes = computed(() => [
  { label: t('text'), value: 'text' },
  { label: t('html'), value: 'html' },
  { label: t('rich text'), value: 'rich' },
])

const toolbarConfig = { excludeKeys: ['uploadVideo'] }
const editorConfig = {
  MENU_CONF: {
    uploadImage: {
      async customUpload() {
        message.error(t('tooLarge'))
      },
      maxFileSize: 1 * 1024 * 1024,
      base64LimitSize: 1 * 1024 * 1024,
    },
  },
}

const handleCreated = (editor) => {
  editorRef.value = editor
}

onBeforeUnmount(() => {
  const editor = editorRef.value
  if (editor) editor.destroy()
})
</script>

<template>
  <n-form-item :label="t('options')" label-placement="top">
    <div class="flex items-center gap-3 flex-wrap">
      <n-radio-group v-model:value="contentType">
        <n-radio-button v-for="option in contentTypes" :key="option.value" :value="option.value" :label="option.label" />
      </n-radio-group>
      <n-button v-if="contentType != 'text'" @click="isPreview = !isPreview" class="rounded-xl">
        {{ isPreview ? t('edit') : t('preview') }}
      </n-button>
    </div>
  </n-form-item>
  <n-form-item :label="t('content')" label-placement="top">
    <n-card :bordered="false" embedded v-if="isPreview" class="rounded-2xl w-full">
      <div v-html="safePreviewContent" />
    </n-card>
    <div v-else-if="contentType == 'rich'" class="w-full border border-slate-200 dark:border-slate-700 rounded-2xl overflow-hidden">
      <Toolbar style="border-bottom: 1px solid #e2e8f0" :defaultConfig="toolbarConfig" :editor="editorRef" mode="default" />
      <Editor style="height: 400px; overflow-y: hidden;" v-model="content" :defaultConfig="editorConfig" mode="default" @onCreated="handleCreated" />
    </div>
    <n-input v-else type="textarea" v-model:value="content" :autosize="{ minRows: 6 }" placeholder="输入邮件正文内容..." class="rounded-2xl" />
  </n-form-item>
</template>
