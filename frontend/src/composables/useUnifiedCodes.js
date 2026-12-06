import { computed, onBeforeUnmount, ref } from 'vue'
import { api } from '../api'

/**
 * Manages the verification-code extraction tab state, domain/address filters,
 * single-flight background refresh, and clipboard copy feedback.
 */
export function useUnifiedCodes({
  openSettings,
  boundAddresses,
  authIdentity,
  hasAccess,
  connected,
  lastLoaded,
  beginRequest,
  currentRequest,
  clearRequest,
  isActive,
  isDisposed,
  message,
  t,
}) {
  const codesDomain = ref('')
  const codesAddr = ref('')
  const codesFresh = ref(10)
  const codes = ref([])
  const codesLoading = ref(false)
  const codesError = ref('')
  const codesDegraded = ref([])
  const copiedIndex = ref(-1)
  let backgroundCodesPending = false
  let codeCopyTimer

  const freshOptions = computed(() => [
    { label: t('codes.fresh10m'), value: 10 },
    { label: t('codes.fresh1h'), value: 60 },
    { label: t('codes.fresh24h'), value: 1440 },
  ])

  const codesDomainOptions = computed(() => {
    const options = [
      { label: t('codes.allSources'), value: '' },
      { label: t('codes.allDomainCatchAll'), value: 'cf_routing' },
    ]
    const domainSet = new Set()
    const domainList = openSettings?.value?.domains || []
    domainList.forEach((d) => {
      const val = typeof d === 'string' ? d : d.value
      if (val && !domainSet.has(val)) {
        domainSet.add(val)
        options.push({ label: typeof d === 'object' && d.label ? d.label : val, value: val })
      }
    })
    boundAddresses.value.forEach((b) => {
      const name = typeof b === 'string' ? b : b?.name
      if (name && name.includes('@')) {
        const dom = name.split('@')[1]?.toLowerCase()
        if (dom && !domainSet.has(dom)) {
          domainSet.add(dom)
          options.push({ label: dom, value: dom })
        }
      }
    })
    return options
  })

  const loadCodes = async ({ background = false } = {}) => {
    if (background && backgroundCodesPending) return
    if (!isActive() || !hasAccess.value) return
    const controller = beginRequest('codes')
    const identity = authIdentity.value
    const isCurrent = () => (
      currentRequest('codes', controller) && identity === authIdentity.value && hasAccess.value
    )
    if (!identity) {
      if (!background) codesLoading.value = false
      return
    }
    if (background) {
      backgroundCodesPending = true
    } else {
      codesLoading.value = true
      codesError.value = ''
    }
    try {
      const res = await api.unified.verifcodes(
        codesAddr.value.trim(),
        codesFresh.value * 60 * 1000,
        codesDomain.value || undefined,
        { signal: controller.signal },
      )
      if (!isCurrent()) return
      const nextCodes = res.results || []
      if (background) {
        const isSame = codes.value.length === nextCodes.length
          && codes.value.every((item, i) => (
            item.code === nextCodes[i]?.code
            && item.to_addr === nextCodes[i]?.to_addr
            && item.received_at === nextCodes[i]?.received_at
          ))
        if (!isSame) codes.value = nextCodes
      } else {
        codes.value = nextCodes
      }
      codesDegraded.value = res.degraded || []
      connected.value = codesDegraded.value.length === 0
      codesError.value = ''
      lastLoaded.value = new Date()
    } catch (e) {
      if (!isCurrent()) return
      connected.value = false
      if (!background) {
        codesError.value = e.message || 'error'
        codes.value = []
      }
    } finally {
      if (isCurrent()) {
        backgroundCodesPending = false
        codesLoading.value = false
        clearRequest('codes', controller)
      }
    }
  }

  const filterByAddr = (addr) => {
    if (!addr) return
    codesDomain.value = ''
    codesAddr.value = addr
    void loadCodes()
  }

  const copyCode = async (index, code) => {
    try {
      await navigator.clipboard.writeText(code)
      if (isDisposed()) return
      copiedIndex.value = index
      clearTimeout(codeCopyTimer)
      codeCopyTimer = setTimeout(() => { copiedIndex.value = -1 }, 1500)
    } catch {
      message.error(t('codes.copyFailed'))
    }
  }

  const resetCodesState = () => {
    codesAddr.value = ''
    codesDomain.value = ''
    codes.value = []
    codesError.value = ''
    codesDegraded.value = []
    codesLoading.value = false
    backgroundCodesPending = false
  }

  const isBackgroundPending = () => backgroundCodesPending
  const resetPendingFlag = () => { backgroundCodesPending = false }

  onBeforeUnmount(() => clearTimeout(codeCopyTimer))

  return {
    codesDomain,
    codesAddr,
    codesFresh,
    codes,
    codesLoading,
    codesError,
    codesDegraded,
    copiedIndex,
    freshOptions,
    codesDomainOptions,
    loadCodes,
    filterByAddr,
    copyCode,
    resetCodesState,
    isBackgroundPending,
    resetPendingFlag,
  }
}
