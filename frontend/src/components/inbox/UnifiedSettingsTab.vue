<script setup>
import { computed, ref } from 'vue'
import { useMessage } from 'naive-ui'
import MailIcon from '../ui/MailIcon.vue'
import { useScopedI18n } from '../../i18n/app'
import { api } from '../../api'
import { useGlobalState } from '../../store'

const props = defineProps({
  beginRequest: { type: Function, required: true },
  currentRequest: { type: Function, required: true },
  clearRequest: { type: Function, required: true },
})

const emit = defineEmits(['connectionChange'])
const { unifiedApiKey } = useGlobalState() || {}
const message = useMessage()
const { t } = useScopedI18n('unified')

const keyInput = ref(unifiedApiKey.value || '')
const testing = ref(false)
const newKeyName = ref('')
const newKeyRole = ref('readonly')
const newKeyAdminPassword = ref('')
const creating = ref(false)
const newKeyPlain = ref('')

const roleOptions = computed(() => [
  { label: t('settings.readonly'), value: 'readonly' },
  { label: t('settings.adminRole'), value: 'admin' },
])

defineExpose({
  resetBusy: () => {
    testing.value = false
    creating.value = false
  },
})

const saveKey = () => {
  const v = keyInput.value.trim()
  if (!v) { message.error(t('settings.required')); return }
  unifiedApiKey.value = v
  message.success(t('settings.saved'))
}

const testKey = async () => {
  if (testing.value) return
  const candidate = keyInput.value.trim()
  if (!candidate) {
    message.error(t('settings.required'))
    return
  }
  const controller = props.beginRequest('test')
  testing.value = true
  try {
    await api.unified.testApiKey(candidate, { signal: controller.signal })
    if (!props.currentRequest('test', controller)) return
    emit('connectionChange', true)
    message.success(t('settings.testOk'))
  } catch (e) {
    if (!props.currentRequest('test', controller)) return
    emit('connectionChange', false)
    message.error(`${t('settings.testFail')}: ${e.message}`)
  } finally {
    if (props.clearRequest('test', controller)) testing.value = false
  }
}

const createKey = async () => {
  if (creating.value || !newKeyName.value.trim() || !newKeyAdminPassword.value) return
  const controller = props.beginRequest('key')
  creating.value = true
  try {
    const res = await api.admin.createUnifiedKey({
      name: newKeyName.value.trim(),
      role: newKeyRole.value,
    }, newKeyAdminPassword.value, { signal: controller.signal })
    if (!props.currentRequest('key', controller)) return
    newKeyPlain.value = res.key
    unifiedApiKey.value = res.key
    keyInput.value = res.key
    emit('connectionChange', true)
    message.success(t('settings.created'))
  } catch (e) {
    if (!props.currentRequest('key', controller)) return
    message.error(e.message || 'error')
  } finally {
    if (props.clearRequest('key', controller)) creating.value = false
  }
}
</script>

<template>
  <div class="inbox-tab-content grid grid-cols-1 lg:grid-cols-2 gap-5">
    <div class="rounded-2xl border border-zinc-200/80 dark:border-zinc-800/80 bg-white dark:bg-zinc-900/60 p-5 space-y-3 shadow-xs">
      <h3 class="text-sm font-semibold text-zinc-800 dark:text-zinc-200 flex items-center gap-2">
        <span><MailIcon name="key" :size="16" /></span>
        <span>{{ t('settings.title') }}</span>
      </h3>
      <p class="text-xs text-zinc-500">{{ t('settings.keyTip') }}</p>
      <n-input v-model:value="keyInput" type="password" show-password-on="click" :placeholder="t('settings.keyPlaceholder')" />
      <div class="flex gap-2 pt-1">
        <n-button type="primary" size="small" @click="saveKey">{{ t('settings.save') }}</n-button>
        <n-button size="small" :loading="testing" @click="testKey">{{ t('settings.test') }}</n-button>
      </div>
    </div>

    <div class="rounded-2xl border border-zinc-200/80 dark:border-zinc-800/80 bg-white dark:bg-zinc-900/60 p-5 space-y-3 shadow-xs">
      <h3 class="text-sm font-semibold text-zinc-800 dark:text-zinc-200 flex items-center gap-2">
        <MailIcon name="key" :size="16" />
        <span>{{ t('settings.createKey') }}</span>
      </h3>
      <p class="text-xs text-zinc-500">{{ t('settings.createKeyTip') }}</p>
      <n-input v-model:value="newKeyName" size="small" :placeholder="t('settings.keyNamePlaceholder')" />
      <n-select v-model:value="newKeyRole" size="small" :options="roleOptions" />
      <n-input v-model:value="newKeyAdminPassword" size="small" type="password" show-password-on="click" :placeholder="t('settings.adminPasswordPlaceholder')" />
      <n-button type="primary" size="small" :loading="creating" :disabled="!newKeyName.trim() || !newKeyAdminPassword" @click="createKey">
        {{ t('settings.create') }}
      </n-button>
      <div v-if="newKeyPlain" class="rounded-xl bg-zinc-900 dark:bg-zinc-800 text-emerald-400 font-mono text-xs p-3 break-all select-all shadow-inner">
        {{ newKeyPlain }}
      </div>
    </div>
  </div>
</template>
