<script setup>
import { watch, onMounted, ref, onBeforeUnmount, onActivated, onDeactivated, computed } from "vue";
import { useRouter } from 'vue-router'
import { useMessage } from 'naive-ui'
import { useScopedI18n } from '@/i18n/app'
import { useGlobalState } from '../store'
import { CloudDownloadRound, ArrowBackIosNewFilled, ArrowForwardIosFilled, InboxRound } from '@vicons/material'
import { useIsMobile } from '../utils/composables'
import { processItem, revokeProcessedItemUrls } from '../utils/email-parser'
import { getRouterPathWithLang } from '../utils';
import { buildReplyModel, buildForwardModel } from '../utils/mail-actions'
import MailContentRenderer from "./MailContentRenderer.vue";
import MailBoxItemList from "./mailbox/MailBoxItemList.vue";
import MailBoxMultiModals from "./mailbox/MailBoxMultiModals.vue";
import { buildSelectedMailsZip, revokeBlobUrl } from "./mailbox/mailbox-multi-actions";

const message = useMessage()
const router = useRouter()
const isMobile = useIsMobile()

const props = defineProps({
  enableUserDeleteEmail: { type: Boolean, default: false },
  showEMailTo: { type: Boolean, default: true },
  fetchMailData: { type: Function, default: () => { }, required: true },
  deleteMail: { type: Function, default: () => { } },
  showReply: { type: Boolean, default: false },
  showSaveS3: { type: Boolean, default: false },
  saveToS3: { type: Function, default: () => { } },
  showFilterInput: { type: Boolean, default: false },
})

const localFilterKeyword = ref('')
const {
  isDark, mailboxSplitSize, mailListView, mailListPreviewLineClamp, loading, useUTCDate,
  autoRefresh, configAutoRefreshInterval, sendMailModel
} = useGlobalState()
const autoRefreshInterval = ref(configAutoRefreshInterval.value)
const rawData = ref([])
const timer = ref(null)
const count = ref(0)
const page = ref(1)
const pageSize = ref(20)

const mailListPreviewLineClampValue = computed(() => {
  const value = Number(mailListPreviewLineClamp.value)
  return Number.isFinite(value) ? Math.min(5, Math.max(0, Math.round(value))) : 0
})

const data = computed(() => {
  if (!localFilterKeyword.value || localFilterKeyword.value.trim() === '') return rawData.value;
  const keyword = localFilterKeyword.value.toLowerCase();
  return rawData.value.filter(mail => [mail.subject || '', mail.text || '', mail.message || ''].some(f => f.toLowerCase().includes(keyword)));
})

const curMail = ref(null);
const canGoPrevMail = computed(() => {
  if (!curMail.value) return false
  return data.value.findIndex(mail => mail.id === curMail.value.id) > 0 || page.value > 1
})
const canGoNextMail = computed(() => {
  if (!curMail.value) return false
  const idx = data.value.findIndex(mail => mail.id === curMail.value.id)
  return idx < data.value.length - 1 || count.value > page.value * pageSize.value
})

let pendingPageSelect = null;
let nextRefreshBackground = false;
let disposed = false;

const prevMail = async () => {
  if (!canGoPrevMail.value) return
  const idx = data.value.findIndex(mail => mail.id === curMail.value.id)
  if (idx > 0) curMail.value = data.value[idx - 1]
  else if (page.value > 1) {
    pendingPageSelect = 'last';
    page.value--;
  }
}

const nextMail = async () => {
  if (!canGoNextMail.value) return
  const idx = data.value.findIndex(mail => mail.id === curMail.value.id)
  if (idx < data.value.length - 1) curMail.value = data.value[idx + 1]
  else if (count.value > page.value * pageSize.value) {
    pendingPageSelect = 'first';
    page.value++;
  }
}

const multiActionMode = ref(false)
const showMultiActionDownload = ref(false)
const showMultiActionDelete = ref(false)
const multiActionDownloadZip = ref({})
const multiActionDeleteProgress = ref({ percentage: 0, tip: '0/0' })
const revokeZipUrl = () => {
  revokeBlobUrl(multiActionDownloadZip.value?.url);
  multiActionDownloadZip.value = {};
};

const { t, locale } = useScopedI18n('components.MailBox')

const setupAutoRefresh = async (autoRefresh) => {
  autoRefreshInterval.value = configAutoRefreshInterval.value;
  if (autoRefresh && !disposed) {
    clearInterval(timer.value);
    timer.value = setInterval(async () => {
      if (disposed) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (loading.value) return;
      autoRefreshInterval.value--;
      if (autoRefreshInterval.value <= 0) {
        autoRefreshInterval.value = configAutoRefreshInterval.value;
        await backFirstPageAndRefresh();
      }
    }, 1000)
  } else {
    clearInterval(timer.value)
    timer.value = null
  }
}

watch([autoRefresh, configAutoRefreshInterval], async ([autoRefreshVal]) => {
  setupAutoRefresh(autoRefreshVal)
}, { immediate: true })

watch([page, pageSize], async ([p, ps], [oldP, oldPs]) => {
  if (p !== oldP || ps !== oldPs) {
    const background = nextRefreshBackground;
    nextRefreshBackground = false;
    await refresh({ background });
  }
})

let refreshRequestSeq = 0;
const refresh = async ({ background = false } = {}) => {
  const requestId = ++refreshRequestSeq;
  loading.value = true;
  try {
    const { results, count: totalCount } = await props.fetchMailData(
      pageSize.value, (page.value - 1) * pageSize.value, { withCount: !background }
    );
    const nextData = await Promise.all(results.map(async (item) => {
      item.checked = false;
      return await processItem(item);
    }));
    if (disposed || requestId !== refreshRequestSeq) {
      nextData.forEach(revokeProcessedItemUrls);
      return;
    }
    const previousData = rawData.value;
    const targetSelect = pendingPageSelect;
    pendingPageSelect = null;
    curMail.value = null;
    rawData.value = nextData;
    previousData.forEach(revokeProcessedItemUrls);
    if (page.value === 1 && typeof totalCount === 'number' && Number.isFinite(totalCount) && totalCount >= 0) {
      count.value = totalCount;
    }
    if (targetSelect === 'last' && data.value.length > 0) {
      curMail.value = data.value[data.value.length - 1];
    } else if (!isMobile.value && !mailListView.value && data.value.length > 0) {
      curMail.value = data.value[0];
    } else if (targetSelect === 'first' && data.value.length > 0) {
      curMail.value = data.value[0];
    }
  } catch (error) {
    if (disposed || requestId !== refreshRequestSeq) return;
    message.error(error.message || "error");
    console.error(error);
  } finally {
    if (requestId === refreshRequestSeq) loading.value = false;
  }
};

const backFirstPageAndRefresh = async () => {
  if (page.value !== 1) {
    nextRefreshBackground = true;
    page.value = 1;
    return;
  }
  await refresh({ background: true });
}

const clickRow = async (row) => {
  if (multiActionMode.value) { row.checked = !row.checked; curMail.value = row; return; }
  if (mailListView.value && curMail.value?.id === row.id) { curMail.value = null; return; }
  curMail.value = row;
};

const mailItemClass = (row) => (
  curMail.value && row.id == curMail.value.id ? (isDark.value ? 'overlay overlay-dark-backgroud' : 'overlay overlay-light-backgroud') : ''
);

const deleteMail = async () => {
  try {
    await props.deleteMail(curMail.value.id);
    message.success(t("success"));
    curMail.value = null;
    await refresh();
  } catch (error) { message.error(error.message || "error"); }
};

const replyMail = async () => {
  Object.assign(sendMailModel.value, buildReplyModel(curMail.value, t('reply')));
  await router.push(getRouterPathWithLang('/sendmail', locale.value));
};
const forwardMail = async () => {
  Object.assign(sendMailModel.value, buildForwardModel(curMail.value, t('forwardMail')));
  await router.push(getRouterPathWithLang('/sendmail', locale.value));
};
const onSpiltSizeChange = (size) => { mailboxSplitSize.value = size; }
const saveToS3Proxy = async (filename, blob) => { await props.saveToS3(curMail.value.id, filename, blob); }

const multiActionModeClick = (enableMulti) => {
  data.value.forEach((item) => { item.checked = false; });
  multiActionMode.value = enableMulti;
}
const multiActionSelectAll = (checked) => { data.value.forEach((item) => { item.checked = checked; }); }

const multiActionDeleteMail = async () => {
  try {
    loading.value = true;
    const selectedMails = data.value.filter((item) => item.checked);
    if (selectedMails.length === 0) { message.error(t('pleaseSelectMail')); return; }
    multiActionDeleteProgress.value = { percentage: 0, tip: `0/${selectedMails.length}` };
    for (const [index, mail] of selectedMails.entries()) {
      await props.deleteMail(mail.id);
      showMultiActionDelete.value = true;
      multiActionDeleteProgress.value = {
        percentage: Math.floor((index + 1) / selectedMails.length * 100),
        tip: `${index + 1}/${selectedMails.length}`,
      };
    }
    message.success(t("success"));
    await refresh();
  } catch (error) { message.error(error.message || "error"); }
  finally { loading.value = false; showMultiActionDelete.value = true; }
}

const multiActionDownload = async () => {
  try {
    loading.value = true;
    const selectedMails = data.value.filter((item) => item.checked);
    if (selectedMails.length === 0) { message.error(t('pleaseSelectMail')); return; }
    const zipInfo = await buildSelectedMailsZip(selectedMails);
    revokeZipUrl();
    multiActionDownloadZip.value = zipInfo;
    showMultiActionDownload.value = true;
  } catch (error) { message.error(error.message || "error"); }
  finally { loading.value = false; }
}

let isFirstMount = true;
const onVisibilityChange = () => {
  if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
  if (autoRefresh.value) { setupAutoRefresh(true); refresh(); }
};

onMounted(async () => {
  await refresh();
  if (disposed) return;
  isFirstMount = false;
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange);
});
onActivated(async () => {
  if (isFirstMount) return;
  if (disposed) return;
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (autoRefresh.value) { setupAutoRefresh(true); await refresh(); }
});
onDeactivated(() => {
  if (timer.value) { clearInterval(timer.value); timer.value = null; }
  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange);
});
onBeforeUnmount(() => {
  disposed = true;
  refreshRequestSeq += 1;
  clearInterval(timer.value);
  timer.value = null;
  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange);
  for (const item of rawData.value) revokeProcessedItemUrls(item);
  revokeZipUrl();
})
</script>

<template>
  <div>
    <div v-if="!isMobile" class="left">
      <div style="margin-bottom: 10px;">
        <n-space v-if="multiActionMode" align="center">
          <n-button @click="multiActionModeClick(false)" tertiary>{{ t('cancelMultiAction') }}</n-button>
          <n-button @click="multiActionSelectAll(true)" tertiary>{{ t('selectAll') }}</n-button>
          <n-button @click="multiActionSelectAll(false)" tertiary>{{ t('unselectAll') }}</n-button>
          <n-popconfirm v-if="enableUserDeleteEmail" @positive-click="multiActionDeleteMail">
            <template #trigger><n-button tertiary type="error">{{ t('delete') }}</n-button></template>
            {{ t('deleteMailTip') }}
          </n-popconfirm>
          <n-button @click="multiActionDownload" tertiary type="info">
            <template #icon><n-icon :component="CloudDownloadRound" /></template>{{ t('downloadMail') }}
          </n-button>
        </n-space>
        <n-space v-else align="center">
          <n-button @click="multiActionModeClick(true)" type="primary" tertiary>{{ t('multiAction') }}</n-button>
          <n-pagination v-model:page="page" v-model:page-size="pageSize" :item-count="count" :page-sizes="[20, 50, 100]" show-size-picker />
          <n-switch v-model:value="autoRefresh" :round="false">
            <template #checked>{{ t('refreshAfter', { msg: autoRefreshInterval }) }}</template>
            <template #unchecked>{{ t('autoRefresh') }}</template>
          </n-switch>
          <n-button @click="backFirstPageAndRefresh" type="primary" tertiary>{{ t('refresh') }}</n-button>
          <n-input v-if="showFilterInput" v-model:value="localFilterKeyword" :placeholder="t('keywordQueryTip')" style="width: 200px; display: flex; align-items: center;" clearable />
        </n-space>
      </div>
      <n-split class="left" direction="horizontal" :max="0.75" :min="0" :resize-trigger-size="8" :default-size="mailboxSplitSize" :on-update:size="onSpiltSizeChange" v-if="!mailListView || curMail">
        <template #resize-trigger><div class="split-handle"><div class="split-handle__grip" /></div></template>
        <template #1>
          <div style="overflow: auto; min-height: 60vh; max-height: 100vh;">
            <MailBoxItemList :data="data" :multi-action-mode="multiActionMode" :show-e-mail-to="showEMailTo" :item-class="mailItemClass" @click-row="clickRow" />
          </div>
        </template>
        <template #2>
          <div v-if="curMail" style="margin: 8px;">
            <n-flex justify="space-between" align="center">
              <n-space :wrap="false" align="center">
                <n-button v-if="mailListView" @click="curMail = null" text size="small"><template #icon><n-icon><ArrowBackIosNewFilled /></n-icon></template>{{ t('backToList') }}</n-button>
                <n-button @click="prevMail" :disabled="!canGoPrevMail" text size="small"><template #icon><n-icon><ArrowBackIosNewFilled /></n-icon></template>{{ t('prevMail') }}</n-button>
              </n-space>
              <n-button @click="nextMail" :disabled="!canGoNextMail" text size="small" icon-placement="right"><template #icon><n-icon><ArrowForwardIosFilled /></n-icon></template>{{ t('nextMail') }}</n-button>
            </n-flex>
          </div>
          <n-card :bordered="false" embedded v-if="curMail" class="mail-item" :title="curMail.subject" style="overflow: auto; max-height: 100vh;">
            <MailContentRenderer :mail="curMail" :showEMailTo="showEMailTo" :enableUserDeleteEmail="enableUserDeleteEmail" :showReply="showReply" :showSaveS3="showSaveS3" :onDelete="deleteMail" :onReply="replyMail" :onForward="forwardMail" :onSaveToS3="saveToS3Proxy" />
          </n-card>
          <n-card :bordered="false" embedded class="mail-item" v-else>
            <n-result status="info" :title="count === 0 ? t('emptyInbox') : t('pleaseSelectMail')">
              <template #icon><n-icon :component="InboxRound" :size="100" /></template>
            </n-result>
          </n-card>
        </template>
      </n-split>
      <div v-else class="mail-list-scroll">
        <MailBoxItemList :data="data" :multi-action-mode="multiActionMode" :show-e-mail-to="showEMailTo" :item-class="mailItemClass" compact-meta :preview-line-clamp="mailListPreviewLineClampValue" @click-row="clickRow" />
      </div>
    </div>
    <div class="left" v-else>
      <n-space justify="space-around" align="center" :wrap="false" style="display: flex; align-items: center;">
        <n-pagination v-model:page="page" v-model:page-size="pageSize" :item-count="count" simple size="small" />
        <n-switch v-model:value="autoRefresh" size="small" :round="false">
          <template #checked>{{ t('refreshAfter', { msg: autoRefreshInterval }) }}</template>
          <template #unchecked>{{ t('autoRefresh') }}</template>
        </n-switch>
        <n-button @click="backFirstPageAndRefresh" tertiary size="small" type="primary">{{ t('refresh') }}</n-button>
      </n-space>
      <div v-if="showFilterInput" style="padding: 0 10px; margin-top: 8px; margin-bottom: 10px;">
        <n-input v-model:value="localFilterKeyword" :placeholder="t('keywordQueryTip')" size="small" clearable />
      </div>
      <div style="overflow: auto; min-height: 60vh; max-height: 100vh;">
        <MailBoxItemList :data="data" :show-e-mail-to="showEMailTo" @click-row="clickRow" />
      </div>
      <n-drawer v-model:show="curMail" width="100%" placement="bottom" :trap-focus="false" :block-scroll="false" style="height: 80vh;">
        <n-drawer-content :title="curMail ? curMail.subject : ''" closable>
          <n-card :bordered="false" embedded style="overflow: auto;">
            <MailContentRenderer :mail="curMail" :showEMailTo="showEMailTo" :enableUserDeleteEmail="enableUserDeleteEmail" :showReply="showReply" :showSaveS3="showSaveS3" :useUTCDate="useUTCDate" :onDelete="deleteMail" :onReply="replyMail" :onForward="forwardMail" :onSaveToS3="saveToS3Proxy" />
          </n-card>
        </n-drawer-content>
      </n-drawer>
    </div>
    <MailBoxMultiModals v-model:show-download="showMultiActionDownload" v-model:show-delete="showMultiActionDelete" :download-zip="multiActionDownloadZip" :delete-progress="multiActionDeleteProgress" />
  </div>
</template>

<style scoped src="./mailbox/MailBox.css"></style>
