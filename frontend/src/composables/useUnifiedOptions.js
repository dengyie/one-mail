import { computed, ref } from 'vue'
import { api } from '../api'

export const UNIFIED_SOURCE_MAP = {
  imap_qq: 'sources.imap_qq',
  imap_gmail: 'sources.imap_gmail',
  imap_163: 'sources.imap_163',
  imap_outlook: 'sources.imap_outlook',
  cloudflare: 'sources.cloudflare',
  cf_routing: 'sources.cf_routing',
}

/**
 * Loads deduplicated source/account filter options for UnifiedInbox across
 * user_mail_accounts, bound addresses, and unified metadata shards.
 */
export function useUnifiedOptions({
  authIdentity,
  isLoggedIn,
  beginRequest,
  currentRequest,
  clearRequest,
  t,
}) {
  const userAccounts = ref([])
  const boundAddresses = ref([])
  const metaMailboxes = ref([])
  const optionRows = ref([])
  const optionsError = ref('')

  let optionsScope = ''
  let optionsPromise = null
  let optionsPromiseIdentity = ''
  let optionsGeneration = 0

  const mailboxLabel = (mailbox) => {
    const sourceKey = mailbox.source ? UNIFIED_SOURCE_MAP[mailbox.source] : ''
    const prefix = sourceKey ? t(sourceKey) : (mailbox.source || '')
    const addr = mailbox.to_addr || mailbox.account_id
    if (prefix && addr) return `${prefix} (${addr})`
    return prefix || addr || ''
  }

  const sourceOptions = computed(() => {
    const set = new Set()
    userAccounts.value.forEach((a) => { if (a.source) set.add(a.source) })
    optionRows.value.forEach((r) => { if (r.source) set.add(r.source) })
    return [...set].map((s) => ({
      label: UNIFIED_SOURCE_MAP[s] ? `${t(UNIFIED_SOURCE_MAP[s])} (${s})` : s,
      value: s,
    }))
  })

  const accountOptions = computed(() => {
    const list = []
    const seenValues = new Set()
    const seenAddrs = new Set()

    userAccounts.value.forEach((a) => {
      const val = a.id
      if (val && !seenValues.has(val)) {
        seenValues.add(val)
        if (a.username) seenAddrs.add(a.username.toLowerCase())
        list.push({ label: a.label ? `${a.label} (${a.username})` : a.username, value: val })
      }
    })

    metaMailboxes.value.forEach((m) => {
      const val = m.account_id
      if (!val || seenValues.has(val)) return
      const addr = m.to_addr ? m.to_addr.toLowerCase() : ''
      if (addr && seenAddrs.has(addr)) return
      seenValues.add(val)
      if (addr) seenAddrs.add(addr)
      list.push({ label: mailboxLabel(m), value: val })
    })

    boundAddresses.value.forEach((b) => {
      const name = typeof b === 'string' ? b : b?.name
      if (name && !seenValues.has(name) && !seenAddrs.has(name)) {
        seenValues.add(name)
        seenAddrs.add(name)
        list.push({ label: t('domainPrefix', { name }), value: name })
      }
    })

    optionRows.value.forEach((r) => {
      const val = r.to_addr || r.account_id
      if (val && !seenValues.has(val) && !seenAddrs.has(val)) {
        seenValues.add(val)
        seenAddrs.add(val)
        list.push({ label: val, value: val })
      }
    })

    return list
  })

  const resetOptions = () => {
    optionsGeneration += 1
    optionsScope = ''
    optionsError.value = ''
    userAccounts.value = []
    boundAddresses.value = []
    metaMailboxes.value = []
    optionRows.value = []
  }

  const loadOptions = async ({ isActive }) => {
    const identity = authIdentity.value
    if (!isActive()) return
    if (!identity) {
      resetOptions()
      return
    }
    if (optionsScope === identity && !optionsError.value) return
    if (optionsPromise && optionsPromiseIdentity === identity) return optionsPromise

    const generation = ++optionsGeneration
    const controller = beginRequest('options')
    const requestOptions = { signal: controller.signal }
    optionsError.value = ''

    const promise = (async () => {
      const current = () => (
        currentRequest('options', controller)
        && generation === optionsGeneration
        && identity === authIdentity.value
      )
      const tasks = []
      if (isLoggedIn.value) {
        tasks.push(api.userMailAccounts.list(requestOptions).then((res) => {
          if (current()) userAccounts.value = res.results || []
        }))
        tasks.push(api.fetch('/user_api/bind_address', requestOptions).then((res) => {
          if (current()) boundAddresses.value = res.results || []
        }))
      }
      tasks.push(api.unified.meta(requestOptions).then((res) => {
        if (!current()) return
        const rows = []
        ;(res.sources || []).forEach((source) => rows.push({ source }))
        ;(res.accounts || []).forEach((account_id) => rows.push({ account_id }))
        ;(res.to_addrs || []).forEach((to_addr) => rows.push({ to_addr }))
        optionRows.value = rows
        metaMailboxes.value = res.mailboxes || []
        if (res.degraded?.length) {
          throw new Error(`${t('list.incompleteResults')} (${res.degraded.join(', ')})`)
        }
      }))
      const results = await Promise.allSettled(tasks)
      if (!current()) return
      if (results.some((result) => result.status === 'rejected')) {
        throw new AggregateError(
          results.filter((result) => result.status === 'rejected').map((result) => result.reason),
          t('optionsLoadFailed'),
        )
      }
      optionsScope = identity
    })()

    const handledPromise = promise.catch((error) => {
      if (currentRequest('options', controller) && generation === optionsGeneration && identity === authIdentity.value) {
        optionsScope = ''
        optionsError.value = error.message || t('optionsLoadFailed')
      }
      return null
    })
    optionsPromise = handledPromise
    optionsPromiseIdentity = identity
    handledPromise.finally(() => {
      clearRequest('options', controller)
      if (optionsPromise === handledPromise) {
        optionsPromise = null
        optionsPromiseIdentity = ''
      }
    })
    return handledPromise
  }

  const retryOptions = ({ isActive }) => {
    optionsError.value = ''
    optionsScope = ''
    return loadOptions({ isActive })
  }

  return {
    boundAddresses,
    sourceOptions,
    accountOptions,
    optionsError,
    resetOptions,
    loadOptions,
    retryOptions,
  }
}
