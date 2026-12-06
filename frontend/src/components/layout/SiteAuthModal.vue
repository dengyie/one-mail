<script setup>
import { ref, onMounted } from 'vue'
import { useHead } from '@unhead/vue'
import { useMessage, useNotification } from 'naive-ui'
import { useScopedI18n } from '@/i18n/app'
import { useGlobalState } from '../../store'
import { api } from '../../api'
import { hashPassword } from '../../utils'
import Turnstile from '../Turnstile.vue'

const message = useMessage()
const notification = useNotification()
const { auth, loading, openSettings, showAuth, userSettings } = useGlobalState()
const { t } = useScopedI18n('views.Header')

const cfToken = ref('')
const turnstileRef = ref(null)

useHead({
  title: () => openSettings.value.title || t('title'),
  meta: [
    { name: 'description', content: openSettings.value.description || t('title') },
  ],
})

const authFunc = async () => {
  try {
    await api.fetch('/open_api/site_login', {
      method: 'POST',
      body: JSON.stringify({
        password: await hashPassword(auth.value),
        cf_token: cfToken.value,
      }),
    })
    location.reload()
  } catch (error) {
    message.error(error.message || 'error')
    turnstileRef.value?.refresh?.()
  }
}

onMounted(async () => {
  try {
    if (!openSettings.value.fetched) await api.getOpenSettings(message, notification)
    if (!userSettings.value.user_id) await api.getUserSettings(message)
  } catch (error) {
    console.error(error)
  }
})
</script>

<template>
  <n-modal
    v-model:show="showAuth"
    :closable="false"
    :closeOnEsc="false"
    :maskClosable="false"
    preset="dialog"
    :title="t('accessHeader')"
  >
    <p>{{ t('accessTip') }}</p>
    <n-input v-model:value="auth" type="password" show-password-on="click" @keyup.enter="authFunc" />
    <Turnstile ref="turnstileRef" v-if="openSettings.enableGlobalTurnstileCheck" v-model:value="cfToken" />
    <template #action>
      <n-button :loading="loading" @click="authFunc" type="primary">
        {{ t('ok') }}
      </n-button>
    </template>
  </n-modal>
</template>
