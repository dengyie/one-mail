<script setup>
import { useMessage } from 'naive-ui'
import { ref, onMounted } from 'vue';
import { useScopedI18n } from '@/i18n/app'
import { User, UserCheck, MailBulk, Database } from '@vicons/fa'
import { SendOutlined } from '@vicons/material'
import UsageMeter from '@/components/ui/UsageMeter.vue'

import { api } from '../../api'

const D1_STORAGE_LIMIT_BYTES = 500 * 1024 * 1024
const bytesToMb = (bytes) => Math.round((bytes / (1024 * 1024)) * 10) / 10
const hasDbSize = (quota) =>
    typeof quota?.db_size_bytes === 'number'
    && Number.isFinite(quota.db_size_bytes)
    && quota.db_size_bytes >= 0

const message = useMessage()

const { t } = useScopedI18n('views.admin.Statistics')

const statistics = ref({
    addressCount: 0,
    userCount: 0,
    mailCount: 0,
    activeAddressCount7days: 0,
    activeAddressCount30days: 0,
    sendMailCount: 0,
    d1Quotas: [],
})

// The backend returns d1Quotas (primary first) and keeps the single-object
// d1Quota for older responses, so the view iterates the list and falls back to
// the object. An empty array is truthy, so test length explicitly. The legacy
// object predates the reachable/account_ids fields, so default them here rather
// than rendering a reachable primary database as unreachable.
const quotaCards = (d1Quotas, d1Quota) => {
    if (Array.isArray(d1Quotas) && d1Quotas.length) return d1Quotas
    if (!d1Quota) return []
    return [{
        reachable: true,
        unavailable_reason: null,
        database_name: d1Quota?.shard_id ?? 'primary',
        account_ids: [],
        accounts_known: false,
        accounting_issues: [],
        ...d1Quota,
    }]
}

const fetchStatistics = async () => {
    try {
        const {
            userCount, mailCount, sendMailCount,
            addressCount, activeAddressCount7days,
            activeAddressCount30days, d1Quota, d1Quotas,
        } = await api.fetch(`/admin/statistics`);
        statistics.value.mailCount = mailCount || 0;
        statistics.value.sendMailCount = sendMailCount || 0;
        statistics.value.userCount = userCount || 0;
        statistics.value.addressCount = addressCount || 0;
        statistics.value.activeAddressCount7days = activeAddressCount7days || 0;
        statistics.value.activeAddressCount30days = activeAddressCount30days || 0;
        statistics.value.d1Quotas = quotaCards(d1Quotas, d1Quota);
    } catch (error) {
        message.error(error.message || "error");
        try {
            const { d1Quota, d1Quotas } = await api.fetch('/admin/d1_quota');
            statistics.value.d1Quotas = quotaCards(d1Quotas, d1Quota);
        } catch (quotaError) {
            message.error(quotaError.message || "error");
        }
    }
}

onMounted(async () => {
    await fetchStatistics()
})
</script>

<template>
    <div class="space-y-6">
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div class="p-5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 flex items-center gap-4">
                <div class="w-12 h-12 rounded-2xl bg-blue-500/10 text-blue-500 flex items-center justify-center text-xl font-bold">
                    <n-icon :component="User" />
                </div>
                <div>
                    <p class="text-xs font-semibold text-slate-500 dark:text-slate-400">{{ t('addressCount') }}</p>
                    <p class="text-2xl font-extrabold text-slate-900 dark:text-white mt-0.5 font-mono">{{ statistics.addressCount }}</p>
                </div>
            </div>

            <div class="p-5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 flex items-center gap-4">
                <div class="w-12 h-12 rounded-2xl bg-indigo-500/10 text-indigo-500 flex items-center justify-center text-xl font-bold">
                    <n-icon :component="UserCheck" />
                </div>
                <div>
                    <p class="text-xs font-semibold text-slate-500 dark:text-slate-400">{{ t('activeAddressCount7days') }}</p>
                    <p class="text-2xl font-extrabold text-slate-900 dark:text-white mt-0.5 font-mono">{{ statistics.activeAddressCount7days }}</p>
                </div>
            </div>

            <div class="p-5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 flex items-center gap-4">
                <div class="w-12 h-12 rounded-2xl bg-purple-500/10 text-purple-500 flex items-center justify-center text-xl font-bold">
                    <n-icon :component="UserCheck" />
                </div>
                <div>
                    <p class="text-xs font-semibold text-slate-500 dark:text-slate-400">{{ t('activeAddressCount30days') }}</p>
                    <p class="text-2xl font-extrabold text-slate-900 dark:text-white mt-0.5 font-mono">{{ statistics.activeAddressCount30days }}</p>
                </div>
            </div>

            <div class="p-5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 flex items-center gap-4">
                <div class="w-12 h-12 rounded-2xl bg-emerald-500/10 text-emerald-500 flex items-center justify-center text-xl font-bold">
                    <n-icon :component="User" />
                </div>
                <div>
                    <p class="text-xs font-semibold text-slate-500 dark:text-slate-400">{{ t('userCount') }}</p>
                    <p class="text-2xl font-extrabold text-slate-900 dark:text-white mt-0.5 font-mono">{{ statistics.userCount }}</p>
                </div>
            </div>

            <div class="p-5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 flex items-center gap-4">
                <div class="w-12 h-12 rounded-2xl bg-cyan-500/10 text-cyan-500 flex items-center justify-center text-xl font-bold">
                    <n-icon :component="MailBulk" />
                </div>
                <div>
                    <p class="text-xs font-semibold text-slate-500 dark:text-slate-400">{{ t('mailCount') }}</p>
                    <p class="text-2xl font-extrabold text-slate-900 dark:text-white mt-0.5 font-mono">{{ statistics.mailCount }}</p>
                </div>
            </div>

            <div class="p-5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 flex items-center gap-4">
                <div class="w-12 h-12 rounded-2xl bg-amber-500/10 text-amber-500 flex items-center justify-center text-xl font-bold">
                    <n-icon :component="SendOutlined" />
                </div>
                <div>
                    <p class="text-xs font-semibold text-slate-500 dark:text-slate-400">{{ t('sendMailCount') }}</p>
                    <p class="text-2xl font-extrabold text-slate-900 dark:text-white mt-0.5 font-mono">{{ statistics.sendMailCount }}</p>
                </div>
            </div>

            <div
                v-for="quota in statistics.d1Quotas"
                :key="quota.shard_id"
                class="p-5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 flex items-center gap-4"
                :class="statistics.d1Quotas.length === 1 ? 'sm:col-span-3' : ''"
            >
                <div class="w-12 h-12 rounded-2xl bg-rose-500/10 text-rose-500 flex items-center justify-center text-xl font-bold">
                    <n-icon :component="Database" />
                </div>
                <div class="min-w-0 flex-1">
                    <p class="text-sm font-bold text-slate-900 dark:text-white font-mono truncate">
                        {{ quota.database_name }}
                    </p>
                    <p class="text-xs font-semibold text-slate-500 dark:text-slate-400 mt-0.5">
                        {{ t('d1QuotaToday') }}
                        <span v-if="!quota.reachable" class="text-rose-500 font-bold">
                            · {{ t('d1QuotaUnreachable') }}<template v-if="quota.unavailable_reason"> ({{ quota.unavailable_reason }})</template>
                        </span>
                    </p>
                    <p class="text-2xl font-extrabold text-slate-900 dark:text-white mt-0.5 font-mono">
                        <template v-if="quota.reachable">{{ quota.rows_read_pct }}% / {{ quota.rows_written_pct }}%</template>
                        <template v-else>— / —</template>
                    </p>
                    <p v-if="quota.reachable" class="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono truncate">
                        {{ t('d1QuotaDetail', {
                            read: quota.rows_read,
                            readLimit: quota.rows_read_limit,
                            written: quota.rows_written,
                            writtenLimit: quota.rows_written_limit,
                            db: quota.database_name,
                            date: quota.utc_date,
                        }) }}
                    </p>
                    <UsageMeter
                        v-if="quota.reachable && hasDbSize(quota)"
                        compact
                        class="mt-2"
                        :label="t('d1StorageLabel')"
                        :used="bytesToMb(quota.db_size_bytes)"
                        :limit="bytesToMb(quota.db_size_limit || D1_STORAGE_LIMIT_BYTES)"
                        unit="MB"
                        :warning-at="0.7"
                        :danger-at="0.85"
                        :percent-override="quota.db_size_pct"
                    />
                    <p v-else-if="quota.reachable" class="text-xs text-slate-400 dark:text-slate-500 mt-1 font-mono truncate">
                        {{ t('d1StorageUnknown') }}
                    </p>
                    <p v-if="quota.accounts_known" class="text-xs text-slate-500 dark:text-slate-400 mt-0.5 font-mono truncate">
                        {{ t('d1QuotaAccounts', { count: quota.account_ids.length, accounts: quota.account_ids.join(', ') || '-' }) }}
                    </p>
                    <p v-else class="text-xs text-slate-500 dark:text-slate-400 mt-0.5 font-mono truncate">
                        {{ t('d1QuotaAccountsPrimary') }}
                    </p>
                    <p v-if="quota.reachable && quota.accounting_issues?.length" class="text-xs text-amber-600 dark:text-amber-400 mt-0.5 font-mono truncate">
                        {{ t('d1QuotaIssues', { issues: quota.accounting_issues.join(', ') }) }}
                    </p>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
.n-card {
    margin-bottom: 20px;
}
</style>
