<template>
  <div class="unified-inbox workspace-page">
    <div class="workspace-page-header">
      <div><div class="workspace-eyebrow">{{ w('workspace') }}</div><h1>{{ w('inbox') }}</h1><p>{{ w('inboxSubtitle') }}</p></div>
      <div class="workspace-page-header__actions">
        <StatusIndicator v-if="hasAccess" :status="connStatus" :label="connLabel" class="inbox-status" />
        <label v-if="hasAccess" class="inbox-sync"><n-switch v-model:value="autoRefresh" size="small" :aria-label="w('autoRefresh')" /><span>{{ w('autoRefresh') }}</span></label>
        <n-button :loading="list.loading.value" :disabled="!hasAccess" @click="list.refreshList" :aria-label="w('refresh')">
          <template #icon><MailIcon name="refresh" :size="16" /></template>{{ w('refresh') }}
        </n-button>
      </div>
    </div>
    <div v-if="!hasAccess" class="inbox-guest">
      <div><div class="workspace-eyebrow">ONE MAIL</div><h2>{{ w('brandTagline') }}</h2><p>{{ t('auth.loginRequired') }}</p></div>
      <div class="inbox-guest__actions">
        <n-button type="primary" @click="router.push(getRouterPathWithLang('/user', locale))">{{ w('login') }}</n-button>
        <n-button @click="router.push(getRouterPathWithLang('/temp-mail', locale))">{{ w('tempMail') }}</n-button>
        <n-button quaternary @click="activeTab = 'settings'">{{ w('apiSettings') }}</n-button>
      </div>
    </div>
    <n-alert v-else-if="!isLoggedIn && hasKey" type="info" :show-icon="false" class="mb-5">
      {{ t('auth.apiKeyMode') }} <n-button text @click="activeTab = 'settings'">{{ w('apiSettings') }}</n-button>
    </n-alert>
    <div class="inbox-layout">
      <section class="workspace-panel inbox-main-panel" :aria-label="w('inbox')">
        <n-tabs v-model:value="activeTab" type="line" class="inbox-tabs" animated>
          <n-tab-pane name="list" :tab="w('allMail')">
            <UnifiedListTab
              v-model:q="list.q.value"
              v-model:show-filters="showFilters"
              v-model:source-filter="list.sourceFilter.value"
              v-model:account-filter="list.accountFilter.value"
              v-model:unread-only="list.unreadOnly.value"
              v-model:star-only="list.starOnly.value"
              :has-access="hasAccess"
              :is-logged-in="isLoggedIn"
              :loading="list.loading.value"
              :emails="list.emails.value"
              :count="list.count.value"
              :page="list.page.value"
              :has-more="list.hasMore.value"
              :next-cursor="list.nextCursor.value"
              :degraded-shards="list.degradedShards.value"
              :options-error="options.optionsError.value"
              :list-error="list.listError.value"
              :filter-active="list.filterActive.value"
              :source-options="options.sourceOptions.value"
              :account-options="options.accountOptions.value"
              :pending-rows="list.pendingRows.value"
              :view-query="typeof route.query.view === 'string' ? route.query.view : ''"
              :last-loaded="lastLoaded"
              :fmt-row-time="fmtRowTime"
              :fmt-time="fmtTime"
              @apply-search="list.applySearch"
              @clear-search="list.clearSearch"
              @apply-filter="list.applyFilter"
              @clear-filters="list.clearFilters"
              @refresh-list="list.refreshList"
              @retry-options="options.retryOptions({ isActive })"
              @load-list="list.loadList()"
              @open-detail="openDetail"
              @toggle-star="list.toggleRowStar"
              @toggle-read="list.toggleRowRead"
              @copy-code="copyQuickCode"
              @set-page="list.setPage"
              @go-login="router.push(getRouterPathWithLang('/user', locale))"
              @go-accounts="router.push(getRouterPathWithLang('/user/external-accounts', locale))"
            />
          </n-tab-pane>
          <n-tab-pane name="codes" :tab="t('tabs.codes')">
            <UnifiedVerifCodesTab
              v-model:codes-domain="codesState.codesDomain.value"
              v-model:codes-addr="codesState.codesAddr.value"
              v-model:codes-fresh="codesState.codesFresh.value"
              :codes-domain-options="codesState.codesDomainOptions.value"
              :fresh-options="codesState.freshOptions.value"
              :codes-loading="codesState.codesLoading.value"
              :codes-degraded="codesState.codesDegraded.value"
              :codes-error="codesState.codesError.value"
              :codes="codesState.codes.value"
              :copied-index="codesState.copiedIndex.value"
              :fmt-time="fmtTime"
              @load-codes="codesState.loadCodes()"
              @filter-by-addr="codesState.filterByAddr"
              @copy-code="codesState.copyCode"
            />
          </n-tab-pane>
          <n-tab-pane name="status" :tab="w('sync')">
            <UnifiedStatusTab
              :status="status"
              :status-loading="statusLoading"
              :status-error="statusError"
              :last-refresh="lastRefresh"
              :fmt-time="fmtTime"
              @refresh="loadStatus"
            />
          </n-tab-pane>
          <n-tab-pane name="settings" :tab="w('apiSettings')">
            <UnifiedSettingsTab
              ref="settingsTabRef"
              :begin-request="beginRequest"
              :current-request="currentRequest"
              :clear-request="clearRequest"
              @connection-change="connected = $event"
            />
          </n-tab-pane>
        </n-tabs>
      </section>
      <UnifiedContextSidebar
        :has-access="hasAccess"
        :is-logged-in="isLoggedIn"
        :context-accounts="options.accountOptions.value"
        @go-accounts="router.push(getRouterPathWithLang('/user/external-accounts', locale))"
        @go-starred="router.push({ path: getRouterPathWithLang('/unified', locale), query: { view: 'starred' } })"
      />
    </div>
  </div>
</template>

<script setup>
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useMessage } from 'naive-ui'
import MailIcon from '../components/ui/MailIcon.vue'
import StatusIndicator from '../components/ai/StatusIndicator.vue'
import UnifiedListTab from '../components/inbox/UnifiedListTab.vue'
import UnifiedVerifCodesTab from '../components/inbox/UnifiedVerifCodesTab.vue'
import UnifiedStatusTab from '../components/inbox/UnifiedStatusTab.vue'
import UnifiedSettingsTab from '../components/inbox/UnifiedSettingsTab.vue'
import UnifiedContextSidebar from '../components/inbox/UnifiedContextSidebar.vue'
import { useScopedI18n } from '../i18n/app'
import { api } from '../api'
import { useGlobalState, MIN_AUTO_REFRESH_INTERVAL } from '../store'
import { getRouterPathWithLang } from '../utils'
import { useUnifiedOptions } from '../composables/useUnifiedOptions'
import { useUnifiedCodes } from '../composables/useUnifiedCodes'
import { useUnifiedInboxList } from '../composables/useUnifiedInboxList'

const { locale, t } = useScopedI18n('unified')
const { t: w } = useScopedI18n('workspace')
const showFilters = ref(false)
const settingsTabRef = ref(null)
const { unifiedApiKey, adminAuth, userJwt, userSettings, configAutoRefreshInterval, openSettings: rawOpenSettings } = useGlobalState() || {}
const openSettings = rawOpenSettings || ref({ domains: [] })
const router = useRouter()
const route = useRoute()
const message = useMessage()

const isLoggedIn = computed(() => !!userJwt.value?.trim())
const hasKey = computed(() => !!unifiedApiKey.value?.trim())
const hasAdmin = computed(() => !!adminAuth.value?.trim())
const hasAccess = computed(() => isLoggedIn.value || hasKey.value || hasAdmin.value)
const authIdentity = computed(() => {
  const jwt = userJwt.value?.trim()
  const admin = adminAuth.value?.trim()
  if (jwt) return `user:${jwt}|admin:${admin || ''}`
  if (admin) return `admin:${admin}`
  const key = unifiedApiKey.value?.trim()
  return key ? `key:${key}` : ''
})

const validTabs = ['list', 'codes', 'status', 'settings']
const activeTab = ref(validTabs.includes(route.query.tab) ? route.query.tab : 'list')
const connected = ref(false)
const lastLoaded = ref(null)
const autoRefresh = ref(true)
const refreshIntervalMs = computed(() => (
  Math.max(MIN_AUTO_REFRESH_INTERVAL, Number(configAutoRefreshInterval.value) || MIN_AUTO_REFRESH_INTERVAL) * 1000
))

let autoRefreshTimer = null
let componentDisposed = false
let componentActive = true
const isActive = () => !componentDisposed && componentActive
const isDisposed = () => componentDisposed

const requests = {}
const cancelRequest = (kind) => { requests[kind]?.abort(); delete requests[kind] }
const beginRequest = (kind) => { cancelRequest(kind); const c = new AbortController(); requests[kind] = c; return c }
const currentRequest = (kind, controller) => isActive() && requests[kind] === controller && !controller.signal.aborted
const clearRequest = (kind, controller) => {
  if (requests[kind] !== controller) return false
  delete requests[kind]
  return true
}
const hasRequest = (kind) => Boolean(requests[kind])

const options = useUnifiedOptions({ authIdentity, isLoggedIn, beginRequest, currentRequest, clearRequest, t })
const codesState = useUnifiedCodes({
  openSettings, boundAddresses: options.boundAddresses, authIdentity, hasAccess, connected, lastLoaded,
  beginRequest, currentRequest, clearRequest, isActive, isDisposed, message, t,
})
const list = useUnifiedInboxList({
  route, router, authIdentity, hasAccess, connected, lastLoaded,
  beginRequest, cancelRequest, currentRequest, clearRequest, hasRequest, isActive, isDisposed, message, t, w,
})

const status = ref({ emails: 0, unread: 0, sources: [], accounts: [] })
const statusLoading = ref(false)
const statusError = ref('')
const lastRefresh = ref(null)

const loadStatus = async () => {
  if (!isActive() || !hasAccess.value) return
  const controller = beginRequest('status')
  const identity = authIdentity.value
  const isCurrent = () => currentRequest('status', controller) && identity === authIdentity.value && hasAccess.value
  if (!identity) { statusLoading.value = false; return }
  statusLoading.value = true
  statusError.value = ''
  try {
    const stats = await api.unified.stats({}, { signal: controller.signal })
    if (!isCurrent()) return
    if (!options.accountOptions.value.length && !options.sourceOptions.value.length) {
      await options.loadOptions({ isActive })
      if (!isCurrent()) return
    }
    status.value = {
      emails: stats.count || 0, unread: stats.unread || 0,
      sources: options.sourceOptions.value.map((s) => s.value),
      accounts: options.accountOptions.value.map((a) => a.label || a.value),
    }
    lastRefresh.value = new Date()
    lastLoaded.value = lastRefresh.value
    statusError.value = stats.degraded?.length ? `${t('list.incompleteResults')} (${stats.degraded.join(', ')})` : ''
    connected.value = !stats.degraded?.length
  } catch (e) {
    if (!isCurrent()) return
    statusError.value = e.message || 'error'
    connected.value = false
  } finally {
    if (isCurrent()) { statusLoading.value = false; clearRequest('status', controller) }
  }
}

const connStatus = computed(() => {
  if (!hasAccess.value) return 'offline'
  if (connected.value) return 'online'
  if (list.listError.value || codesState.codesError.value || statusError.value || list.degradedShards.value.length || codesState.codesDegraded.value.length) return 'error'
  return 'connecting'
})
const connLabel = computed(() => {
  if (!hasAccess.value) return t('status.offline')
  if (connected.value) return t('status.online')
  if (list.listError.value || codesState.codesError.value || statusError.value || list.degradedShards.value.length || codesState.codesDegraded.value.length) return t('settings.testFail')
  return t('status.connecting')
})

const cancelRequests = () => {
  list.cancelRowAndListRequests()
  codesState.codesLoading.value = false
  codesState.resetPendingFlag()
  statusLoading.value = false
  settingsTabRef.value?.resetBusy?.()
  Object.keys(requests).forEach(cancelRequest)
}

const autoRefreshList = () => {
  if (!isActive() || !autoRefresh.value || !hasAccess.value) return
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  if (activeTab.value === 'codes') {
    if (!codesState.codesLoading.value && !codesState.isBackgroundPending()) void codesState.loadCodes({ background: true })
    return
  }
  if (activeTab.value === 'list') list.probeNewestAndReload()
}

const startAutoRefresh = () => {
  if (!isActive() || autoRefreshTimer != null || typeof window === 'undefined') return
  autoRefreshTimer = window.setInterval(autoRefreshList, refreshIntervalMs.value)
}
const stopAutoRefresh = () => {
  if (autoRefreshTimer == null || typeof window === 'undefined') return
  window.clearInterval(autoRefreshTimer)
  autoRefreshTimer = null
}
const handleVisibilityChange = () => {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') autoRefreshList()
}

const fmtTime = (ms) => {
  if (!ms) return ''
  const d = new Date(Number(ms))
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString()
}
const fmtRowTime = (ms) => {
  const date = new Date(Number(ms))
  if (!ms || Number.isNaN(date.getTime())) return ''
  const today = date.toDateString() === new Date().toDateString()
  return new Intl.DateTimeFormat(locale.value, today ? { hour: '2-digit', minute: '2-digit', hour12: false } : { month: 'short', day: 'numeric' }).format(date)
}
const openDetail = (id) => router.push({
  path: getRouterPathWithLang(`/unified/${encodeURIComponent(id)}`, locale.value || locale),
  query: { from: route.fullPath },
})
const copyQuickCode = async (code) => {
  try { await navigator.clipboard.writeText(code); message.success(t('copyCodeSuccess', { code })) }
  catch { message.error(t('codes.copyFailed')) }
}
const refreshCurrent = () => {
  if (activeTab.value === 'list') void list.loadList()
  else if (activeTab.value === 'codes') void codesState.loadCodes()
  else if (activeTab.value === 'status') void loadStatus()
}

watch(authIdentity, (identity, prev) => {
  if (identity === prev) return
  cancelRequests()
  options.resetOptions()
  connected.value = false
  codesState.resetCodesState()
  status.value = { emails: 0, unread: 0, sources: [], accounts: [] }
  statusError.value = ''
  statusLoading.value = false
  list.resetListState()
  lastLoaded.value = null
  lastRefresh.value = null
  if (!identity) return
  void options.loadOptions({ isActive })
  refreshCurrent()
})
watch(autoRefresh, (enabled) => { if (enabled) startAutoRefresh(); else stopAutoRefresh() })
watch(refreshIntervalMs, () => { if (autoRefreshTimer != null) { stopAutoRefresh(); startAutoRefresh() } })
watch(codesState.codesFresh, () => { if (activeTab.value === 'codes') void codesState.loadCodes() })
watch(codesState.codesDomain, () => { if (activeTab.value === 'codes') void codesState.loadCodes() })

let listLoadedByRouteWatcherForTab = ''
watch(activeTab, (tab) => {
  const listLoadedByRouteWatcher = listLoadedByRouteWatcherForTab === tab
  listLoadedByRouteWatcherForTab = ''
  if ((route.query.tab || 'list') !== tab) router.replace({ query: { ...route.query, tab: tab === 'list' ? undefined : tab } })
  if (tab === 'codes') void codesState.loadCodes()
  else if (tab === 'status') void loadStatus()
  else if (tab === 'list' && !listLoadedByRouteWatcher) void list.loadList({ withCount: 0 })
})
watch(() => [route.query.q, route.query.view, route.query.source, route.query.account, route.query.unread, route.query.starred, route.query.tab], (current, previous) => {
  const [search, view, source, account, unread, starred, tab] = current
  const nextTab = validTabs.includes(tab) ? tab : 'list'
  const tabChanged = activeTab.value !== nextTab
  activeTab.value = nextTab
  if (current.slice(0, 6).some((value, index) => value !== previous[index])) {
    cancelRequest('probe')
    list.resetNewestSeenKey()
    list.q.value = typeof search === 'string' ? search : ''
    list.sourceFilter.value = typeof source === 'string' ? source : null
    list.accountFilter.value = typeof account === 'string' ? account : null
    list.unreadOnly.value = view === 'unread' || unread === '1'
    list.starOnly.value = view === 'starred' || starred === '1'
    list.resetPagination()
    listLoadedByRouteWatcherForTab = tabChanged ? nextTab : ''
    void list.loadList()
  }
})

onMounted(async () => {
  componentDisposed = false
  if (userJwt.value && !userSettings.value.user_id) await api.getUserSettings(message)
  if (hasAccess.value) {
    await options.loadOptions({ isActive })
    if (!isActive()) return
    await list.loadList()
    if (activeTab.value === 'codes') await codesState.loadCodes()
    else if (activeTab.value === 'status') await loadStatus()
  }
  if (!isActive()) return
  if (autoRefresh.value) startAutoRefresh()
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', handleVisibilityChange)
})
onActivated(() => {
  const wasInactive = !componentActive
  componentActive = true
  if (componentDisposed || !wasInactive) return
  void options.loadOptions({ isActive })
  refreshCurrent()
  if (autoRefresh.value) startAutoRefresh()
})
onDeactivated(() => { componentActive = false; cancelRequests(); stopAutoRefresh() })
onBeforeUnmount(() => {
  componentDisposed = true
  cancelRequests()
  stopAutoRefresh()
  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', handleVisibilityChange)
})
</script>
