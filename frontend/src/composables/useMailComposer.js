import { getSendMailIdempotencyKey, clearSendMailIdempotencyKey } from '../utils/idempotency'

export const normalizeSendMailText = (content) => String(content ?? '')
  .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, '')
  .replace(/\s+/g, ' ')
  .trim()

export const hasSendMailContent = (content, contentType) => {
  if (typeof content !== 'string' || !content) return false
  if (contentType === 'text') return normalizeSendMailText(content).length > 0

  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(content, 'text/html')
    const root = doc.body
    if (!root) return false
    root.querySelectorAll('script, style, noscript, template').forEach((node) => node.remove())
    if (normalizeSendMailText(root.textContent ?? '').length > 0) return true
    return Boolean(root.querySelector('img, audio, video, iframe, svg, canvas, table'))
  }

  return normalizeSendMailText(content).length > 0
}

export const extractThreadingFields = (model) => {
  const inReplyTo = typeof model?.inReplyTo === 'string' ? model.inReplyTo.trim() : ''
  const references = Array.isArray(model?.references)
    ? model.references.filter((value) => typeof value === 'string' && value.trim())
    : []
  const replyToEmailId = typeof model?.replyToEmailId === 'string' ? model.replyToEmailId.trim() : ''
  const providerThreadId = typeof model?.providerThreadId === 'string'
    && /^[0-9a-f]{1,16}$/i.test(model.providerThreadId.trim())
    ? model.providerThreadId.trim().toLowerCase()
    : ''
  return {
    ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
    ...(references.length > 0 ? { references } : {}),
    ...(replyToEmailId ? { reply_to_email_id: replyToEmailId } : {}),
    ...(providerThreadId ? { provider_thread_id: providerThreadId } : {}),
  }
}

/**
 * Manages outbound mail idempotency keys and draft-preserving 503 ambiguity
 * handling for composer views.
 */
export function useMailComposer(scope = 'user') {
  let activeKey = ''

  const currentIdempotencyKey = () => {
    if (!activeKey) activeKey = getSendMailIdempotencyKey(scope)
    return activeKey
  }

  const resetIdempotencyKey = () => {
    activeKey = ''
    clearSendMailIdempotencyKey(scope)
  }

  return {
    currentIdempotencyKey,
    resetIdempotencyKey,
    hasSendMailContent,
    extractThreadingFields,
  }
}
