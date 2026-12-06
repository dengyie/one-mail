<script setup>
import MailIcon from '../ui/MailIcon.vue'
import { useScopedI18n } from '../../i18n/app'

defineProps({
  codesDomainOptions: { type: Array, default: () => [] },
  freshOptions: { type: Array, default: () => [] },
  codesLoading: { type: Boolean, default: false },
  codesDegraded: { type: Array, default: () => [] },
  codesError: { type: String, default: '' },
  codes: { type: Array, default: () => [] },
  copiedIndex: { type: Number, default: -1 },
  fmtTime: { type: Function, required: true },
})

const codesDomain = defineModel('codesDomain', { type: String, default: '' })
const codesAddr = defineModel('codesAddr', { type: String, default: '' })
const codesFresh = defineModel('codesFresh', { type: Number, default: 10 })

const emit = defineEmits(['loadCodes', 'filterByAddr', 'copyCode'])

const { t } = useScopedI18n('unified')
const { t: w } = useScopedI18n('workspace')
</script>

<template>
  <div class="inbox-tab-content space-y-4">
    <div class="flex flex-wrap items-end gap-3 bg-zinc-50/60 dark:bg-zinc-900/40 p-4 rounded-2xl border border-zinc-200/60 dark:border-zinc-800/60">
      <div class="flex flex-col gap-1">
        <span class="text-xs text-zinc-500">{{ t('codes.sourceLabel') }}</span>
        <n-select v-model:value="codesDomain" size="small" :options="codesDomainOptions" style="width: 180px" />
      </div>
      <div class="flex flex-col gap-1">
        <span class="text-xs text-zinc-500">{{ t('codes.addrLabel') }}</span>
        <n-input v-model:value="codesAddr" size="small" :placeholder="t('codes.addrPlaceholder')" clearable style="width: min(260px, 100%)" @keyup.enter="emit('loadCodes')" @clear="emit('loadCodes')" />
      </div>
      <div class="flex flex-col gap-1">
        <span class="text-xs text-zinc-500">{{ w('timeRange') }}</span>
        <n-select v-model:value="codesFresh" size="small" :options="freshOptions" style="width: 120px" />
      </div>
      <n-button type="primary" size="small" ghost :loading="codesLoading" @click="emit('loadCodes')">
        {{ t('codes.refresh') }}
      </n-button>
    </div>

    <n-alert v-if="codesDegraded.length" type="warning">{{ t('list.incompleteResults') }} ({{ codesDegraded.join(', ') }})</n-alert>
    <div v-if="codesError && !codes.length" class="text-sm text-rose-500 py-12 text-center">{{ codesError }}</div>
    <n-empty v-else-if="!codesLoading && !codes.length" :description="t('codes.empty')" class="py-16" />
    <div v-else class="grid grid-cols-1 md:grid-cols-2 gap-3.5">
      <div
        v-for="(c, i) in codes"
        :key="i"
        class="group relative rounded-2xl border border-zinc-200/80 dark:border-zinc-800/80 bg-white/90 dark:bg-zinc-900/70 backdrop-blur-xl p-4 sm:p-5 flex items-start justify-between gap-4 shadow-xs hover:shadow-md hover:border-emerald-500/40 transition-all duration-200"
      >
        <div class="min-w-0 space-y-1.5 flex-1">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="inline-block w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
            <div class="font-mono text-2xl font-extrabold text-emerald-600 dark:text-emerald-400 tracking-wider break-all select-all">{{ c.code }}</div>
            <n-tag v-if="c.source === 'cf_routing'" size="tiny" type="info" :bordered="false" class="font-sans">{{ t('codes.domainBadge') }}</n-tag>
          </div>
          <div class="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">{{ c.subject || t('list.noSubject') }}</div>
          <div class="text-xs text-zinc-500 dark:text-zinc-400 truncate flex items-center gap-1.5">
            <span v-if="c.to_addr" class="cursor-pointer hover:underline hover:text-emerald-600 dark:hover:text-emerald-400" :title="t('codes.filterByThisAddr')" @click="emit('filterByAddr', c.to_addr)">
              {{ c.from_addr }} → {{ c.to_addr }}
            </span>
            <span v-else>{{ c.from_addr }}</span>
            <span>·</span>
            <span class="font-mono">{{ fmtTime(c.received_at) }}</span>
          </div>
        </div>
        <button
          type="button"
          @click="emit('copyCode', i, c.code)"
          class="px-3.5 py-2 rounded-xl text-xs font-semibold border transition-all duration-150 cursor-pointer shrink-0 shadow-2xs flex items-center gap-1.5 active:scale-95"
          :class="copiedIndex === i
            ? 'bg-emerald-500 text-white border-emerald-600 shadow-emerald-500/30'
            : 'bg-zinc-50 dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 hover:text-emerald-600 dark:hover:text-emerald-400 hover:border-emerald-500/30'"
        >
          <MailIcon :name="copiedIndex === i ? 'check' : 'copy'" :size="15" />
          <span>{{ copiedIndex === i ? t('codes.copied') : t('codes.copy') }}</span>
        </button>
      </div>
    </div>
  </div>
</template>
