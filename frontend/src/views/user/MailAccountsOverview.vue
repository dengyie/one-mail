<script setup>
import { computed } from 'vue'
import StatusIndicator from '../../components/ai/StatusIndicator.vue'
import EmptyState from '../../components/ui/EmptyState.vue'
import { useScopedI18n } from '@/i18n/app'
import { getMailAccountSyncStatus } from './mail_account_status.js'

const { t } = useScopedI18n('views.user.UserMailAccounts')

const props = defineProps({
    accounts: { type: Array, default: () => [] },
    loading: { type: Boolean, default: false },
    loadError: { type: String, default: '' },
    statusLabel: { type: Function, required: true },
    isActionPending: { type: Function, required: true },
    isAdmin: { type: Boolean, default: false },
})

const emit = defineEmits(['connect', 'retry', 'toggle', 'toggle-can-send', 'remove', 'error-details'])

const summary = computed(() => ({
    active: props.accounts.filter(row => row.enabled).length,
    needsAttention: props.accounts.filter(row => row.enabled && row.last_error).length,
    paused: props.accounts.filter(row => !row.enabled).length,
}))
</script>

<template>
    <div class="space-y-4">
        <div v-if="accounts.length" class="grid grid-cols-3 gap-2 sm:gap-3" aria-label="邮箱同步概况">
            <div class="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-slate-900/70 px-3 py-2.5">
                <div class="text-[11px] text-slate-500 dark:text-slate-400">{{ t('enabled') || '启用' }}</div>
                <div class="mt-1 text-lg font-semibold text-slate-900 dark:text-slate-100">{{ summary.active }}</div>
            </div>
            <div class="rounded-xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/20 px-3 py-2.5">
                <div class="text-[11px] text-rose-700 dark:text-rose-300">{{ t('lastError') || '需要关注' }}</div>
                <div class="mt-1 text-lg font-semibold text-rose-800 dark:text-rose-200">{{ summary.needsAttention }}</div>
            </div>
            <div class="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-slate-900/70 px-3 py-2.5">
                <div class="text-[11px] text-slate-500 dark:text-slate-400">{{ t('disabled') || '已暂停' }}</div>
                <div class="mt-1 text-lg font-semibold text-slate-900 dark:text-slate-100">{{ summary.paused }}</div>
            </div>
        </div>

        <div v-if="loading || accounts.length" class="hidden md:block">
            <slot name="table" />
        </div>

        <div v-if="!loading && accounts.length" class="space-y-3 md:hidden">
            <article v-for="row in accounts" :key="row.id" class="rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-900/80 p-4 shadow-xs">
                <div class="flex items-start justify-between gap-3">
                    <div class="min-w-0">
                        <h3 class="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">{{ row.label || row.username }}</h3>
                        <p class="mt-1 break-all text-xs text-slate-500 dark:text-slate-400">{{ row.username }}</p>
                    </div>
                    <StatusIndicator :status="getMailAccountSyncStatus(row)" :label="statusLabel(row)" />
                </div>
                <div class="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                    <n-tag size="small" round :bordered="false">{{ row.source }}</n-tag>
                    <n-tag size="small" round :bordered="false">{{ row.protocol === 'auto' ? (t('auto') || '自动') : row.protocol.toUpperCase() }}</n-tag>
                    <span>{{ t('lastSync') || '最近同步' }}: {{ row.last_sync_at ? new Date(row.last_sync_at).toLocaleString() : (t('never') || '从未') }}</span>
                </div>
                <div v-if="row.last_error" class="mt-3 rounded-xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/20 px-3 py-2.5">
                    <div class="line-clamp-2 break-words text-xs text-rose-800 dark:text-rose-200">{{ row.last_error }}</div>
                    <n-button size="tiny" type="error" text class="mt-1" @click="emit('error-details', row)">{{ t('lastError') || '查看错误详情' }}</n-button>
                </div>
                <slot
                    name="account-actions"
                    :account="row"
                    :pending="isActionPending(row.id)"
                    :toggle="() => emit('toggle', row)"
                    :toggle-can-send="() => emit('toggle-can-send', row)"
                    :remove="() => emit('remove', row)"
                >
                    <div class="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 dark:border-slate-800 pt-3">
                        <n-button size="small" :type="row.enabled ? 'success' : 'default'" quaternary :loading="isActionPending(row.id)" :disabled="isActionPending(row.id)" @click="emit('toggle', row)">
                            {{ row.enabled ? (t('enabled') || '暂停同步') : (t('disabled') || '恢复同步') }}
                        </n-button>
                        <n-button v-if="isAdmin" size="small" :type="row.can_send ? 'warning' : 'default'" quaternary :loading="isActionPending(row.id)" :disabled="isActionPending(row.id)" @click="emit('toggle-can-send', row)">
                            {{ row.can_send ? (t('canSendOn') || '已开通') : (t('canSendOff') || '允许发送') }}
                        </n-button>
                        <n-popconfirm :disabled="isActionPending(row.id)" @positive-click="emit('remove', row)">
                            <template #trigger>
                                <n-button size="small" type="error" tertiary :disabled="isActionPending(row.id)" :loading="isActionPending(row.id)">{{ t('delete') || '删除' }}</n-button>
                            </template>
                            {{ t('deleteConfirm') || '确认移除该外部邮箱？' }}
                        </n-popconfirm>
                    </div>
                </slot>
            </article>
        </div>

        <div v-if="!loading && loadError" class="rounded-2xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/20 p-4">
            <n-alert type="error" :show-icon="false" class="rounded-xl">
                <div class="font-medium">{{ t('loadFailed') || 'Could not load mailbox accounts.' }}</div>
                <div class="mt-1 break-words text-xs opacity-80">{{ loadError }}</div>
            </n-alert>
            <div class="mt-3 flex justify-end">
                <n-button size="small" type="primary" @click="emit('retry')">{{ t('retryLoad') || 'Retry' }}</n-button>
            </div>
        </div>

        <div v-if="!loading && !accounts.length && !loadError" class="rounded-2xl border border-dashed border-slate-200 dark:border-slate-800 bg-white/50 dark:bg-slate-900/40">
            <EmptyState
                icon="layers"
                :title="t('empty') || '还没有接入外部邮箱'"
                :description="t('connect') || '连接 Gmail、QQ、Agent Mail 或其他支持的邮箱，集中管理收件同步。'"
                :action-label="t('connect') || '接入邮箱'"
                @action="emit('connect')"
            />
        </div>
    </div>
</template>
