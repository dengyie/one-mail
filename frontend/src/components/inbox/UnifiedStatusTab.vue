<script setup>
import { RefreshRound } from '@vicons/material'
import MailIcon from '../ui/MailIcon.vue'
import { useScopedI18n } from '../../i18n/app'

defineProps({
  status: { type: Object, required: true },
  statusLoading: { type: Boolean, default: false },
  statusError: { type: String, default: '' },
  lastRefresh: { type: Object, default: null },
  fmtTime: { type: Function, required: true },
})

const emit = defineEmits(['refresh'])
const { t } = useScopedI18n('unified')
</script>

<template>
  <div class="inbox-tab-content space-y-4">
    <div class="flex items-center justify-between flex-wrap gap-2">
      <p class="text-xs text-zinc-500 dark:text-zinc-400 max-w-2xl">{{ t('status.mode') }}</p>
      <n-button size="small" :loading="statusLoading" @click="emit('refresh')">
        <template #icon><n-icon><RefreshRound /></n-icon></template>
        {{ t('codes.refresh') }}
      </n-button>
    </div>

    <div class="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
      <div class="rounded-2xl border border-zinc-200/80 dark:border-zinc-800/80 bg-white/90 dark:bg-zinc-900/70 backdrop-blur-xl p-4 sm:p-5 shadow-xs hover:border-blue-500/30 transition-all">
        <div class="text-xs font-medium text-zinc-500 dark:text-zinc-400 flex items-center gap-2">
          <span class="p-1 rounded-lg bg-blue-500/10 text-blue-600 dark:text-blue-400"><MailIcon name="mail" :size="16" /></span>
          <span>{{ t('status.emails') }}</span>
        </div>
        <div class="text-2xl sm:text-3xl font-bold text-zinc-900 dark:text-zinc-100 mt-2 font-mono tracking-tight">{{ status.emails }}</div>
      </div>
      <div class="rounded-2xl border border-zinc-200/80 dark:border-zinc-800/80 bg-white/90 dark:bg-zinc-900/70 backdrop-blur-xl p-4 sm:p-5 shadow-xs hover:border-emerald-500/30 transition-all">
        <div class="text-xs font-medium text-zinc-500 dark:text-zinc-400 flex items-center gap-2">
          <span class="p-1 rounded-lg bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"><MailIcon name="inbox" :size="16" /></span>
          <span>{{ t('status.unread') }}</span>
        </div>
        <div class="text-2xl sm:text-3xl font-bold text-emerald-600 dark:text-emerald-400 mt-2 font-mono tracking-tight">{{ status.unread }}</div>
      </div>
      <div class="rounded-2xl border border-zinc-200/80 dark:border-zinc-800/80 bg-white/90 dark:bg-zinc-900/70 backdrop-blur-xl p-4 sm:p-5 shadow-xs hover:border-purple-500/30 transition-all">
        <div class="text-xs font-medium text-zinc-500 dark:text-zinc-400 flex items-center gap-2">
          <span class="p-1 rounded-lg bg-purple-500/10 text-purple-600 dark:text-purple-400"><MailIcon name="globe" :size="16" /></span>
          <span>{{ t('status.sources') }}</span>
        </div>
        <div class="text-2xl sm:text-3xl font-bold text-zinc-900 dark:text-zinc-100 mt-2 font-mono tracking-tight">{{ status.sources.length }}</div>
      </div>
      <div class="rounded-2xl border border-zinc-200/80 dark:border-zinc-800/80 bg-white/90 dark:bg-zinc-900/70 backdrop-blur-xl p-4 sm:p-5 shadow-xs hover:border-amber-500/30 transition-all">
        <div class="text-xs font-medium text-zinc-500 dark:text-zinc-400 flex items-center gap-2">
          <span class="p-1 rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-400"><MailIcon name="users" :size="16" /></span>
          <span>{{ t('status.accounts') }}</span>
        </div>
        <div class="text-2xl sm:text-3xl font-bold text-zinc-900 dark:text-zinc-100 mt-2 font-mono tracking-tight">{{ status.accounts.length }}</div>
      </div>
    </div>

    <div v-if="status.sources.length" class="rounded-2xl border border-zinc-200/80 dark:border-zinc-800/80 bg-white dark:bg-zinc-900/60 p-4 shadow-xs space-y-2">
      <div class="text-xs font-semibold text-zinc-600 dark:text-zinc-300">{{ t('status.sources') }}</div>
      <div class="flex flex-wrap gap-2">
        <n-tag v-for="s in status.sources" :key="s" size="small" :bordered="false">{{ s }}</n-tag>
      </div>
    </div>

    <div v-if="statusError" class="text-sm text-rose-500 py-4">{{ statusError }}</div>
    <div v-if="lastRefresh" class="text-xs text-zinc-400 font-mono">{{ t('status.lastRefresh', { time: fmtTime(lastRefresh.getTime()) }) }}</div>
  </div>
</template>
