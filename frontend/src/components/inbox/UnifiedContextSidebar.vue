<script setup>
import MailIcon from '../ui/MailIcon.vue'
import { useScopedI18n } from '../../i18n/app'

defineProps({
  hasAccess: { type: Boolean, default: false },
  isLoggedIn: { type: Boolean, default: false },
  contextAccounts: { type: Array, default: () => [] },
})

const emit = defineEmits(['goAccounts', 'goStarred'])
const { t: w } = useScopedI18n('workspace')
</script>

<template>
  <aside class="inbox-context">
    <section v-if="hasAccess" class="inbox-context-card">
      <h3><MailIcon name="layers" :size="16" />{{ w('connectedAccounts') }}</h3>
      <div class="inbox-account-list">
        <div v-for="account in contextAccounts" :key="account.value" class="inbox-account">
          <span class="inbox-account__icon"><MailIcon name="mail" :size="15" /></span>
          <span class="inbox-account__label" :title="account.label">{{ account.label }}</span>
        </div>
      </div>
      <p v-if="!contextAccounts.length">{{ w('noAccounts') }}</p>
      <button v-if="isLoggedIn" type="button" class="workspace-link mt-4" @click="emit('goAccounts')">
        {{ w('manageAccounts') }}<MailIcon name="arrow-right" :size="13" />
      </button>
    </section>
    <section class="inbox-context-card inbox-context-note">
      <h3><MailIcon name="star" :size="18" />{{ w('calmTitle') }}</h3>
      <p>{{ w('calmDescription') }}</p>
      <button type="button" class="workspace-link" @click="emit('goStarred')">
        {{ w('viewStarred') }}<MailIcon name="arrow-right" :size="13" />
      </button>
    </section>
    <section class="inbox-context-card">
      <h3>{{ w('keyboardShortcuts') }}</h3>
      <div class="inbox-shortcut"><span>{{ w('shortcutSearch') }}</span><kbd>/</kbd></div>
      <div class="inbox-shortcut"><span>{{ w('shortcutOpen') }}</span><kbd>Enter</kbd></div>
    </section>
  </aside>
</template>
