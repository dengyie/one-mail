<script setup>
import AddressCredentialModal from '../../components/AddressCredentialModal.vue'
import { useScopedI18n } from '@/i18n/app'

defineProps({
  loading: { type: Boolean, default: false },
  curEmailAddress: { type: String, default: '' },
  curEmailCredential: { type: String, default: '' },
  multiActionTitle: { type: String, default: '' },
  multiActionProgress: { type: Object, default: () => ({ percentage: 0, tip: '0/0' }) },
})

const showCredential = defineModel('showCredential', { type: Boolean, default: false })
const showDeleteAccount = defineModel('showDeleteAccount', { type: Boolean, default: false })
const showClearInbox = defineModel('showClearInbox', { type: Boolean, default: false })
const showClearSentItems = defineModel('showClearSentItems', { type: Boolean, default: false })
const showResetPassword = defineModel('showResetPassword', { type: Boolean, default: false })
const newPassword = defineModel('newPassword', { type: String, default: '' })
const showMultiActionModal = defineModel('showMultiActionModal', { type: Boolean, default: false })

const emit = defineEmits(['deleteEmail', 'clearInbox', 'clearSentItems', 'resetPassword'])
const { t } = useScopedI18n('views.admin.Account')
</script>

<template>
  <AddressCredentialModal v-model:show="showCredential" :address="curEmailAddress" :jwt="curEmailCredential" />

  <n-modal v-model:show="showDeleteAccount" preset="dialog" :title="t('deleteAccount')">
    <p>{{ t('deleteTip') }}</p>
    <template #action>
      <n-button :loading="loading" @click="emit('deleteEmail')" size="small" tertiary type="error">{{ t('deleteAccount') }}</n-button>
    </template>
  </n-modal>

  <n-modal v-model:show="showClearInbox" preset="dialog" :title="t('clearInbox')">
    <p>{{ t('clearInboxTip') }}</p>
    <template #action>
      <n-button :loading="loading" @click="emit('clearInbox')" size="small" tertiary type="error">{{ t('clearInbox') }}</n-button>
    </template>
  </n-modal>

  <n-modal v-model:show="showClearSentItems" preset="dialog" :title="t('clearSentItems')">
    <p>{{ t('clearSentItemsTip') }}</p>
    <template #action>
      <n-button :loading="loading" @click="emit('clearSentItems')" size="small" tertiary type="error">{{ t('clearSentItems') }}</n-button>
    </template>
  </n-modal>

  <n-modal v-model:show="showResetPassword" preset="dialog" :title="t('resetPassword')">
    <n-form-item :label="t('newPassword')">
      <n-input v-model:value="newPassword" type="password" placeholder="" show-password-on="click" @keyup.enter="emit('resetPassword')" />
    </n-form-item>
    <template #action>
      <n-button :loading="loading" @click="emit('resetPassword')" size="small" tertiary type="info">{{ t('resetPassword') }}</n-button>
    </template>
  </n-modal>

  <n-modal v-model:show="showMultiActionModal" preset="dialog" :title="multiActionTitle" negative-text="OK">
    <n-space justify="center">
      <n-progress type="circle" status="info" :percentage="multiActionProgress.percentage">
        <span style="text-align: center">{{ multiActionProgress.tip }}</span>
      </n-progress>
    </n-space>
  </n-modal>
</template>
