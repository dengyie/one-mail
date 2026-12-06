<script setup>
import MailIcon from '../ui/MailIcon.vue'
import WorkspaceEmpty from '../ui/WorkspaceEmpty.vue'
import InboxMessageRow from './InboxMessageRow.vue'
import { extractSubjectCode as extractCardCode } from '../../utils/subject-code'
import { useScopedI18n } from '../../i18n/app'

defineProps({
  hasAccess: { type: Boolean, default: false },
  isLoggedIn: { type: Boolean, default: false },
  loading: { type: Boolean, default: false },
  emails: { type: Array, default: () => [] },
  count: { type: Number, default: null },
  page: { type: Number, default: 1 },
  hasMore: { type: Boolean, default: false },
  nextCursor: { type: String, default: null },
  degradedShards: { type: Array, default: () => [] },
  optionsError: { type: String, default: '' },
  listError: { type: String, default: '' },
  filterActive: { type: Boolean, default: false },
  sourceOptions: { type: Array, default: () => [] },
  accountOptions: { type: Array, default: () => [] },
  pendingRows: { type: Object, required: true },
  viewQuery: { type: String, default: '' },
  lastLoaded: { type: Object, default: null },
  fmtRowTime: { type: Function, required: true },
  fmtTime: { type: Function, required: true },
})

const q = defineModel('q', { type: String, default: '' })
const showFilters = defineModel('showFilters', { type: Boolean, default: false })
const sourceFilter = defineModel('sourceFilter', { type: String, default: null })
const accountFilter = defineModel('accountFilter', { type: String, default: null })
const unreadOnly = defineModel('unreadOnly', { type: Boolean, default: false })
const starOnly = defineModel('starOnly', { type: Boolean, default: false })

const emit = defineEmits([
  'applySearch',
  'clearSearch',
  'applyFilter',
  'clearFilters',
  'refreshList',
  'retryOptions',
  'loadList',
  'openDetail',
  'toggleStar',
  'toggleRead',
  'copyCode',
  'setPage',
  'goLogin',
  'goAccounts',
])

const { t } = useScopedI18n('unified')
const { t: w } = useScopedI18n('workspace')
</script>

<template>
  <form class="inbox-toolbar" @submit.prevent="emit('applySearch')">
    <n-input v-model:value="q" class="inbox-search" :placeholder="w('searchHint')" :input-props="{ 'aria-label': w('searchHint') }" clearable @clear="emit('clearSearch')">
      <template #prefix><MailIcon name="search" :size="16" /></template>
    </n-input>
    <n-button attr-type="submit" :disabled="!hasAccess">{{ t('list.search') }}</n-button>
    <n-button :secondary="showFilters" :type="showFilters ? 'primary' : 'default'" :aria-expanded="showFilters" @click="showFilters = !showFilters">
      <template #icon><MailIcon name="sliders" :size="16" /></template>{{ w('filters') }}
    </n-button>
  </form>
  <div v-if="showFilters" class="inbox-filters">
    <n-select v-model:value="sourceFilter" :options="sourceOptions" clearable size="small" :placeholder="t('list.allSources')" :aria-label="t('list.allSources')" style="width: 155px" @update:value="emit('applyFilter')" />
    <n-select v-model:value="accountFilter" :options="accountOptions" clearable size="small" :placeholder="t('list.allAccounts')" :aria-label="t('list.allAccounts')" style="width: 210px" @update:value="emit('applyFilter')" />
    <n-checkbox v-model:checked="unreadOnly" @update:checked="emit('applyFilter')">{{ w('unread') }}</n-checkbox>
    <n-checkbox v-model:checked="starOnly" @update:checked="emit('applyFilter')">{{ w('starred') }}</n-checkbox>
    <button v-if="filterActive" type="button" class="workspace-link" @click="emit('clearFilters')">{{ w('clearFilters') }}</button>
  </div>
  <div class="inbox-column-labels">
    <span>{{ w(viewQuery === 'starred' ? 'starred' : viewQuery === 'unread' ? 'unread' : 'messages') }}<span v-if="hasAccess && count !== null"> · {{ count }}</span></span>
    <span>{{ w('received') }}</span>
  </div>
  <n-alert v-if="degradedShards.length" type="warning" class="inbox-alert">
    <span>{{ t('list.incompleteResults') }} ({{ degradedShards.join(', ') }})</span>
    <n-button text size="tiny" :loading="loading" @click="emit('refreshList')">{{ t('list.retryDegraded') }}</n-button>
  </n-alert>
  <div v-if="optionsError" class="inbox-alert workspace-caption">
    {{ optionsError }} <n-button text size="tiny" @click="emit('retryOptions')">{{ w('retry') }}</n-button>
  </div>
  <div v-if="loading && !emails.length" class="p-5 space-y-6" :aria-label="t('list.loading')" aria-busy="true">
    <div v-for="i in 5" :key="i" class="flex gap-4">
      <n-skeleton circle size="medium" />
      <div class="flex-1 space-y-3"><n-skeleton text :width="'35%'" /><n-skeleton text :width="'75%'" /><n-skeleton text :width="'50%'" /></div>
    </div>
  </div>
  <WorkspaceEmpty v-else-if="listError && !emails.length" icon="circle-x" :title="w('retry')" :description="listError">
    <n-button @click="emit('loadList')">{{ w('retry') }}</n-button>
  </WorkspaceEmpty>
  <WorkspaceEmpty v-else-if="!hasAccess" icon="lock" :title="w('privateSpace')" :description="w('guestHint')">
    <n-button type="primary" @click="emit('goLogin')">{{ w('login') }}</n-button>
  </WorkspaceEmpty>
  <WorkspaceEmpty v-else-if="!emails.length" :icon="filterActive ? 'search' : 'inbox'" :title="w(filterActive ? 'noResults' : 'noMail')" :description="w(filterActive ? 'noResultsDescription' : 'noMailDescription')">
    <n-button v-if="filterActive" @click="emit('clearFilters')">{{ w('clearFilters') }}</n-button>
    <n-button v-else-if="isLoggedIn" @click="emit('goAccounts')">{{ w('manageAccounts') }}</n-button>
  </WorkspaceEmpty>
  <div v-else class="inbox-rows" :aria-busy="loading">
    <InboxMessageRow v-for="row in emails" :key="row.id" :email="row" :code="extractCardCode(row.subject)" :time-label="fmtRowTime(row.received_at)" :full-time="fmtTime(row.received_at)" :busy="pendingRows.has(row.id)" @open="emit('openDetail', $event)" @star="emit('toggleStar', $event)" @read="emit('toggleRead', $event)" @copy-code="emit('copyCode', $event)" />
  </div>
  <div class="inbox-pagination">
    <span class="workspace-caption">{{ count === null ? t('list.countUnknown') : t('list.total', { count }) }}</span>
    <div v-if="page > 1 || hasMore" class="flex items-center gap-2">
      <n-button size="small" :aria-label="w('previousPage')" :disabled="loading || page === 1" @click="emit('setPage', page - 1)"><MailIcon name="arrow-left" :size="15" /></n-button>
      <span class="workspace-caption" aria-live="polite">{{ w('pageNumber', { page }) }}</span>
      <n-button size="small" :aria-label="w('nextPage')" :disabled="loading || degradedShards.length > 0 || !hasMore || !nextCursor" @click="emit('setPage', page + 1)"><MailIcon name="arrow-right" :size="15" /></n-button>
    </div>
    <span v-else class="workspace-caption">{{ lastLoaded ? t('status.lastLoaded', { time: fmtRowTime(lastLoaded.getTime()) }) : '' }}</span>
  </div>
</template>
