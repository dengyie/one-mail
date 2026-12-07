<script setup>
import { ref, onMounted, watch, computed } from 'vue';
import { useMessage } from 'naive-ui'
import { useRouter } from 'vue-router'
import { useScopedI18n } from '@/i18n/app'
import { useGlobalState } from '../../store'
import { api } from '../../api'
import { getRouterPathWithLang } from '../../utils'
import { createAccountColumns } from './account-columns'
import AccountModals from './AccountModals.vue'

const {
    loading, adminTab, openSettings,
    adminMailTabAddress, adminSendBoxTabAddress
} = useGlobalState()
const message = useMessage()
const router = useRouter()
const { t, locale } = useScopedI18n('views.admin.Account')

const showEmailCredential = ref(false)
const curEmailCredential = ref("")
const curEmailAddress = ref("")
const curDeleteAddressId = ref(0);
const curClearInboxAddressId = ref(0);
const curClearSentItemsAddressId = ref(0);
const showResetPassword = ref(false);
const curResetPasswordAddressId = ref(0);
const newPassword = ref('');

const checkedRowKeys = ref([]);
const showMultiActionModal = ref(false);
const multiActionProgress = ref({ percentage: 0, tip: '0/0' });
const multiActionTitle = ref('');
const selectedCount = computed(() => checkedRowKeys.value.length);
const showMultiActionBar = computed(() => checkedRowKeys.value.length > 0);

const addressQuery = ref("")
const sortBy = ref("")
const sortOrder = ref("")
const data = ref([])
const count = ref(0)
const page = ref(1)
const pageSize = ref(20)
const showDeleteAccount = ref(false)
const showClearInbox = ref(false)
const showClearSentItems = ref(false)

const showCredential = async (row) => {
    try {
        curEmailAddress.value = row.name
        curEmailCredential.value = await api.adminShowAddressCredential(row.id)
        showEmailCredential.value = true
    } catch (error) {
        message.error(error.message || "error");
        showEmailCredential.value = false
        curEmailCredential.value = ""
        curEmailAddress.value = ""
    }
}

const deleteEmail = async () => {
    try {
        await api.adminDeleteAddress(curDeleteAddressId.value)
        message.success(t("success"));
        await fetchData()
    } catch (error) {
        message.error(error.message || "error");
    } finally {
        showDeleteAccount.value = false
    }
}

const clearInbox = async () => {
    try {
        await api.fetch(`/admin/clear_inbox/${curClearInboxAddressId.value}`, { method: 'DELETE' });
        message.success(t("success"));
        await fetchData()
    } catch (error) {
        message.error(error.message || "error");
    } finally {
        showClearInbox.value = false
    }
}

const clearSentItems = async () => {
    try {
        await api.fetch(`/admin/clear_sent_items/${curClearSentItemsAddressId.value}`, { method: 'DELETE' });
        message.success(t("success"));
        await fetchData()
    } catch (error) {
        message.error(error.message || "error");
    } finally {
        showClearSentItems.value = false
    }
}

const resetPassword = async () => {
    const normalizedPassword = newPassword.value.trim()
    if (!normalizedPassword) { message.error(t("newPassword")); return; }
    try {
        await api.fetch(`/admin/address/${curResetPasswordAddressId.value}/reset_password`, {
            method: 'POST',
            body: JSON.stringify({ password: normalizedPassword })
        });
        message.success(t("passwordResetSuccess"));
        newPassword.value = '';
        showResetPassword.value = false;
    } catch (error) {
        message.error(error.message || "error");
    }
}

const multiActionSelectAll = () => { checkedRowKeys.value = data.value.map(item => item.id); }
const multiActionUnselectAll = () => { checkedRowKeys.value = []; }

const executeBatchOperation = async ({ shouldSkip = () => false, apiCall, title, operationName = 'operation' }) => {
    try {
        loading.value = true;
        const selectedAddresses = data.value.filter((item) => checkedRowKeys.value.includes(item.id));
        if (selectedAddresses.length === 0) { message.error(t('pleaseSelectAddress')); return; }

        const failedIds = [];
        const totalCount = selectedAddresses.length;
        multiActionProgress.value = { percentage: 0, tip: `0/${totalCount}` };
        multiActionTitle.value = title;
        showMultiActionModal.value = true;

        for (const [index, address] of selectedAddresses.entries()) {
            try {
                if (!shouldSkip(address)) await apiCall(address.id);
            } catch (error) {
                console.error(`${operationName} failed for address ${address.id}:`, error);
                failedIds.push(address.id);
            }
            multiActionProgress.value = {
                percentage: Math.floor((index + 1) / totalCount * 100),
                tip: `${index + 1}/${totalCount}`
            };
        }

        await fetchData();
        checkedRowKeys.value = failedIds;
        message.success(t("success"));
    } catch (error) {
        message.error(error.message || "error");
    } finally {
        loading.value = false;
    }
}

const multiActionDeleteAccounts = () => executeBatchOperation({
    apiCall: (id) => api.adminDeleteAddress(id),
    title: t('multiDelete') + ' ' + t('success'),
    operationName: 'Delete',
})
const multiActionClearInbox = () => executeBatchOperation({
    shouldSkip: (address) => address.mail_count <= 0,
    apiCall: (id) => api.fetch(`/admin/clear_inbox/${id}`, { method: 'DELETE' }),
    title: t('multiClearInbox') + ' ' + t('success'),
    operationName: 'ClearInbox',
})
const multiActionClearSentItems = () => executeBatchOperation({
    shouldSkip: (address) => address.send_count <= 0,
    apiCall: (id) => api.fetch(`/admin/clear_sent_items/${id}`, { method: 'DELETE' }),
    title: t('multiClearSentItems') + ' ' + t('success'),
    operationName: 'ClearSentItems',
})

const fetchData = async () => {
    try {
        addressQuery.value = addressQuery.value.trim()
        const { results, count: addressCount } = await api.fetch(
            `/admin/address`
            + `?limit=${pageSize.value}`
            + `&offset=${(page.value - 1) * pageSize.value}`
            + (addressQuery.value ? `&query=${encodeURIComponent(addressQuery.value)}` : "")
            + (sortBy.value ? `&sort_by=${sortBy.value}` : "")
            + (sortOrder.value ? `&sort_order=${sortOrder.value}` : "")
        );
        data.value = results;
        if (page.value === 1 || addressCount > 0) count.value = addressCount ?? 0;
    } catch (error) {
        console.error(error);
        message.error(error.message || "error");
    }
}

const searchData = () => { if (page.value === 1) fetchData(); else page.value = 1; }
const handleSorterChange = (sorter) => {
    sortBy.value = sorter.columnKey || "";
    sortOrder.value = sorter.order || "";
    if (page.value === 1) fetchData(); else page.value = 1;
}

const enableAddressPassword = computed(() => Boolean(openSettings.value?.enableAddressPassword))
const columns = computed(() => createAccountColumns({
    t, sortBy, sortOrder, enableAddressPassword,
    onViewMails: (row) => {
        adminMailTabAddress.value = row.name;
        adminTab.value = 'mails';
        router.push(getRouterPathWithLang('/admin/mails', locale.value));
    },
    onViewSendBox: (row, navigate) => {
        adminSendBoxTabAddress.value = row.name;
        adminTab.value = 'sendBox';
        if (navigate) router.push(getRouterPathWithLang('/admin/sendbox', locale.value));
    },
    onShowCredential: showCredential,
    onClearInbox: (row) => { curClearInboxAddressId.value = row.id; showClearInbox.value = true; },
    onClearSentItems: (row) => { curClearSentItemsAddressId.value = row.id; showClearSentItems.value = true; },
    onResetPassword: (row) => { curResetPasswordAddressId.value = row.id; showResetPassword.value = true; },
    onDeleteAccount: (row) => { curDeleteAddressId.value = row.id; showDeleteAccount.value = true; },
}))

watch([page, pageSize], async () => { await fetchData() })
onMounted(async () => { await fetchData() })
</script>

<template>
    <div style="margin-top: 10px;">
        <AccountModals
            v-model:show-credential="showEmailCredential"
            v-model:show-delete-account="showDeleteAccount"
            v-model:show-clear-inbox="showClearInbox"
            v-model:show-clear-sent-items="showClearSentItems"
            v-model:show-reset-password="showResetPassword"
            v-model:new-password="newPassword"
            v-model:show-multi-action-modal="showMultiActionModal"
            :loading="loading"
            :cur-email-address="curEmailAddress"
            :cur-email-credential="curEmailCredential"
            :multi-action-title="multiActionTitle"
            :multi-action-progress="multiActionProgress"
            @delete-email="deleteEmail"
            @clear-inbox="clearInbox"
            @clear-sent-items="clearSentItems"
            @reset-password="resetPassword"
        />

        <n-input-group style="margin-bottom: 10px;">
            <n-input v-model:value="addressQuery" clearable :placeholder="t('addressQueryTip')" @keydown.enter="searchData" />
            <n-button @click="searchData" type="primary" tertiary>{{ t('query') }}</n-button>
        </n-input-group>

        <n-space v-if="showMultiActionBar" style="margin-bottom: 10px;">
            <n-button @click="multiActionSelectAll" tertiary>{{ t('selectAll') }}</n-button>
            <n-button @click="multiActionUnselectAll" tertiary>{{ t('unselectAll') }}</n-button>
            <n-popconfirm @positive-click="multiActionDeleteAccounts">
                <template #trigger><n-button tertiary type="error">{{ t('multiDelete') }}</n-button></template>
                {{ t('multiDeleteTip') }}
            </n-popconfirm>
            <n-popconfirm @positive-click="multiActionClearInbox">
                <template #trigger><n-button tertiary type="warning">{{ t('multiClearInbox') }}</n-button></template>
                {{ t('multiClearInboxTip') }}
            </n-popconfirm>
            <n-popconfirm @positive-click="multiActionClearSentItems">
                <template #trigger><n-button tertiary type="warning">{{ t('multiClearSentItems') }}</n-button></template>
                {{ t('multiClearSentItemsTip') }}
            </n-popconfirm>
            <n-tag type="info">{{ t('selectedItems') }}: {{ selectedCount }}</n-tag>
        </n-space>

        <div style="overflow: auto;">
            <div style="display: inline-block;">
                <n-pagination v-model:page="page" v-model:page-size="pageSize" :item-count="count" :page-sizes="[20, 50, 100]" show-size-picker>
                    <template #prefix="{ itemCount }">{{ t('itemCount') }}: {{ itemCount }}</template>
                </n-pagination>
            </div>
            <n-data-table v-model:checked-row-keys="checkedRowKeys" :columns="columns" :data="data" :bordered="false" :row-key="row => row.id" remote @update:sorter="handleSorterChange" embedded />
        </div>
    </div>
</template>

<style scoped>
.n-pagination { margin-top: 10px; margin-bottom: 10px; }
.n-data-table { min-width: 1000px; }
</style>
