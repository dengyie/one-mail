import { computed, ref } from 'vue'
import { api } from '../api'
import { keepsOptimisticState, mutationRejected } from '../utils/unified-provider-mutations'

const PAGE_SIZE = 20

/**
 * Manages the UnifiedInbox message list, cursor pagination, probe-based quiet
 * auto-refresh, and optimistic row star/read mutations.
 */
export function useUnifiedInboxList({
  route,
  router,
  authIdentity,
  hasAccess,
  connected,
  lastLoaded,
  beginRequest,
  cancelRequest,
  currentRequest,
  clearRequest,
  hasRequest,
  isActive,
  isDisposed,
  message,
  t,
  w,
}) {
  const emails = ref([])
  const count = ref(0)
  const loading = ref(false)
  const listError = ref('')
  const degradedShards = ref([])
  const page = ref(1)
  const hasMore = ref(false)
  const nextCursor = ref(null)
  const pendingRows = ref(new Set())
  const pageCursors = new Map([[1, undefined]])
  const rowRequests = new Map()

  let backgroundListPending = false
  let newestSeenKey = ''
  let displayedListKey = ''

  const q = ref(typeof route.query.q === 'string' ? route.query.q : '')
  const sourceFilter = ref(typeof route.query.source === 'string' ? route.query.source : null)
  const accountFilter = ref(typeof route.query.account === 'string' ? route.query.account : null)
  const unreadOnly = ref(route.query.view === 'unread' || route.query.unread === '1')
  const starOnly = ref(route.query.view === 'starred' || route.query.starred === '1')

  const emailSortKey = (row) => `${Number(row?.received_at) || 0}:${row?.id ?? ''}`

  const resetPagination = () => {
    page.value = 1
    pageCursors.clear()
    pageCursors.set(1, undefined)
    nextCursor.value = null
    hasMore.value = false
  }

  const filterParams = computed(() => {
    const query = route.query
    const account = typeof query.account === 'string' ? query.account : ''
    return {
      source: typeof query.source === 'string' ? query.source : undefined,
      unread: query.view === 'unread' || query.unread === '1' ? 1 : undefined,
      starred: query.view === 'starred' || query.starred === '1' ? 1 : undefined,
      q: typeof query.q === 'string' ? query.q.trim() || undefined : undefined,
      to_addr: account.includes('@') ? account : undefined,
      account_id: account && !account.includes('@') ? account : undefined,
    }
  })

  const listParams = computed(() => ({
    ...filterParams.value,
    limit: PAGE_SIZE,
    cursor: pageCursors.get(page.value),
    with_count: page.value === 1 ? 1 : 0,
  }))

  const filterActive = computed(() => !!(
    filterParams.value.source
    || filterParams.value.account_id
    || filterParams.value.to_addr
    || filterParams.value.unread
    || filterParams.value.starred
    || filterParams.value.q
  ))

  const loadList = async ({ background = false, withCount } = {}) => {
    if (!isActive() || !hasAccess.value) return false
    if (background && backgroundListPending) return false
    const controller = beginRequest('list')
    const requestedPage = page.value
    const listParamsSnapshot = listParams.value
    const requestedKey = JSON.stringify(listParamsSnapshot)
    const requestedParams = background
      ? { ...listParamsSnapshot, with_count: 0 }
      : (withCount === undefined ? listParamsSnapshot : { ...listParamsSnapshot, with_count: withCount })

    backgroundListPending = background
    loading.value = !background
    if (!background) listError.value = ''

    try {
      const listRes = await api.unified.listEmails(requestedParams, { signal: controller.signal })
      if (!currentRequest('list', controller)) return false
      const incomplete = Boolean(listRes.incomplete || listRes.degraded?.length)
      const received = listRes.results || []
      if (incomplete && displayedListKey === requestedKey) {
        const unavailable = new Set(listRes.unavailable_mailbox_ids || [])
        const byId = new Map(emails.value.filter((row) => unavailable.has(row.account_id)).map((row) => [row.id, row]))
        for (const row of received) byId.set(row.id, row)
        emails.value = Array.from(byId.values()).sort((a, b) => {
          const timeOrder = Number(b.received_at) - Number(a.received_at)
          if (timeOrder || a.id === b.id) return timeOrder
          return a.id < b.id ? 1 : -1
        }).slice(0, PAGE_SIZE)
      } else {
        emails.value = received
      }
      displayedListKey = requestedKey
      for (const boundary of pageCursors.keys()) {
        if (boundary > requestedPage) pageCursors.delete(boundary)
      }
      hasMore.value = Boolean(listRes.has_more)
      nextCursor.value = incomplete ? null : listRes.next_cursor || null
      if (nextCursor.value) pageCursors.set(requestedPage + 1, nextCursor.value)
      if (requestedPage === 1 && typeof listRes.count === 'number') {
        count.value = listRes.count
      }
      if (requestedPage === 1 && !incomplete) {
        newestSeenKey = emails.value.length ? emailSortKey(emails.value[0]) : ''
      }
      degradedShards.value = Array.isArray(listRes.degraded) ? listRes.degraded : []
      listError.value = ''
      if (incomplete) count.value = null
      connected.value = !incomplete
      lastLoaded.value = new Date()
      return !incomplete
    } catch (e) {
      if (!currentRequest('list', controller)) return false
      connected.value = false
      listError.value = e.message || 'error'
      if (!background) {
        degradedShards.value = []
        emails.value = []
        nextCursor.value = null
        count.value = null
      }
      return false
    } finally {
      if (currentRequest('list', controller)) {
        backgroundListPending = false
        loading.value = false
        clearRequest('list', controller)
      }
    }
  }

  const refreshList = () => loadList()

  const applySearch = () => {
    const both = unreadOnly.value && starOnly.value
    const query = {
      ...route.query,
      q: q.value.trim() || undefined,
      source: sourceFilter.value || undefined,
      account: accountFilter.value || undefined,
      view: both ? undefined : starOnly.value ? 'starred' : unreadOnly.value ? 'unread' : undefined,
      unread: both ? '1' : undefined,
      starred: both ? '1' : undefined,
    }
    const unchanged = ['q', 'source', 'account', 'view', 'unread', 'starred']
      .every((key) => (query[key] || '') === (route.query[key] || ''))
    if (unchanged) {
      resetPagination()
      void loadList()
      return
    }
    router.replace({ query })
  }

  const clearSearch = () => { q.value = ''; applySearch() }
  const clearFilters = () => {
    q.value = ''
    sourceFilter.value = null
    accountFilter.value = null
    unreadOnly.value = false
    starOnly.value = false
    applySearch()
  }

  const setPage = (target) => {
    if (loading.value || !pageCursors.has(target)) return
    if (target > page.value && (degradedShards.value.length || !hasMore.value)) return
    cancelRequest('probe')
    page.value = target
    void loadList()
  }

  const updateRow = async (row, field) => {
    if (isDisposed() || pendingRows.value.has(row.id)) return
    const controller = new AbortController()
    rowRequests.set(row.id, controller)
    pendingRows.value.add(row.id)
    const rows = emails.value
    const identity = authIdentity.value
    const filters = filterParams.value
    const ownsScope = () => !isDisposed() && !controller.signal.aborted && identity === authIdentity.value && filters === filterParams.value
    const current = () => ownsScope() && emails.value.includes(row)
    const previous = row[field]
    const target = previous ? 0 : 1
    row[field] = target
    try {
      const options = { signal: controller.signal }
      let result
      if (field === 'is_starred') result = await api.unified.toggleStar(row.id, target, options)
      else if (target) result = await api.unified.markRead(row.id, options)
      else result = await api.unified.markUnread(row.id, options)
      if (!ownsScope()) return
      if (current()) row[field] = result[field] ?? target
      if (field === 'is_starred') message.success(w(row[field] ? 'protected' : 'removeStar'))
      const affectsFilter = field === 'is_starred' ? filters.starred : filters.unread
      if (affectsFilter || rows !== emails.value) {
        const finalValue = result[field] ?? target
        if (affectsFilter && (field === 'is_starred' ? !finalValue : finalValue)) {
          emails.value = emails.value.filter((candidate) => candidate.id !== row.id)
        }
        cancelRequest('probe')
        resetPagination()
        count.value = null
        await loadList()
      }
    } catch (error) {
      if (!current()) return
      if (keepsOptimisticState(error)) {
        if (mutationRejected(error)) message.error(error.message || t('settings.testFail'))
        return
      }
      row[field] = previous
      message.error(error.message || t('settings.testFail'))
    } finally {
      if (rowRequests.get(row.id) === controller) {
        rowRequests.delete(row.id)
        pendingRows.value.delete(row.id)
      }
    }
  }

  const probeNewestAndReload = () => {
    if (loading.value || backgroundListPending || hasRequest('probe')) return
    const controller = beginRequest('probe')
    void (async () => {
      try {
        const probeRes = await api.unified.listEmails(
          { ...filterParams.value, limit: 1, with_count: 0 },
          { signal: controller.signal },
        )
        if (probeRes.degraded?.length) throw new Error(t('list.incompleteResults'))
        const top = (probeRes.results || [])[0]
        const newestKey = top ? emailSortKey(top) : ''
        if (!currentRequest('probe', controller)) return
        const hasNew = newestKey !== newestSeenKey || degradedShards.value.length > 0 || Boolean(listError.value)
        if (hasNew && !backgroundListPending) {
          if (newestKey !== newestSeenKey && page.value !== 1) {
            resetPagination()
            newestSeenKey = ''
          }
          const loaded = await loadList({ background: true })
          if (loaded && currentRequest('probe', controller) && newestKey > newestSeenKey) {
            newestSeenKey = newestKey
          }
        }
      } catch (error) {
        if (currentRequest('probe', controller)) {
          connected.value = false
          listError.value = error.message || t('settings.testFail')
        }
      } finally {
        clearRequest('probe', controller)
      }
    })()
  }

  const cancelRowAndListRequests = () => {
    for (const controller of rowRequests.values()) controller.abort()
    rowRequests.clear()
    pendingRows.value.clear()
    loading.value = false
    backgroundListPending = false
  }

  const resetListState = () => {
    newestSeenKey = ''
    displayedListKey = ''
    loading.value = false
    listError.value = ''
    emails.value = []
    count.value = 0
    resetPagination()
    degradedShards.value = []
    pendingRows.value.clear()
  }

  const resetNewestSeenKey = () => { newestSeenKey = '' }

  return {
    emails, count, loading, listError, degradedShards, page, hasMore, nextCursor, pendingRows,
    q, sourceFilter, accountFilter, unreadOnly, starOnly, filterActive,
    loadList, refreshList, applySearch, applyFilter: applySearch, clearSearch, clearFilters,
    setPage, toggleRowStar: (row) => updateRow(row, 'is_starred'), toggleRowRead: (row) => updateRow(row, 'is_read'),
    probeNewestAndReload, cancelRowAndListRequests, resetPagination, resetListState, resetNewestSeenKey,
  }
}
