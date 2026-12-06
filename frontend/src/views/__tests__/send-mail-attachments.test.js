import { describe, expect, it } from 'vitest'
import {
  attachmentErrorMessage,
  buildOutboundPayload,
  isAbortError,
  markAttachmentsStale,
} from '../index/send-mail-attachments'

// Identity t() so the returned key is obvious in assertions.
const t = (key) => key

describe('attachment upload error mapping', () => {
  it('maps an oversized single file (413) to the size message', () => {
    expect(attachmentErrorMessage({ status: 413 }, t)).toBe('attachmentTooLarge')
  })

  it('maps the pending-quota overflow (429) to the delete-old-attachments message', () => {
    expect(attachmentErrorMessage({ status: 429 }, t)).toBe('attachmentQuotaExceeded')
    expect(attachmentErrorMessage({ status: 429 }, t)).not.toBe('attachmentTooLarge')
  })

  it('maps storage unavailability (503) to the retry-later message', () => {
    expect(attachmentErrorMessage({ status: 503 }, t)).toBe('attachmentUploadUnavailable')
  })

  it('falls back to the generic failure for unknown errors', () => {
    expect(attachmentErrorMessage({ status: 500 }, t)).toBe('attachmentUploadFailed')
    expect(attachmentErrorMessage(undefined, t)).toBe('attachmentUploadFailed')
  })
})

describe('abort detection', () => {
  it('recognizes axios CanceledError and DOM AbortError', () => {
    expect(isAbortError({ code: 'ERR_CANCELED' })).toBe(true)
    expect(isAbortError({ name: 'CanceledError' })).toBe(true)
    expect(isAbortError({ name: 'AbortError' })).toBe(true)
    expect(isAbortError({ status: 500 })).toBe(false)
    expect(isAbortError(undefined)).toBe(false)
  })
})

describe('external send payload', () => {
  const account = { id: 'acct-1', username: 'me@example.com' }
  const fields = {
    from_name: 'Me',
    to_name: 'You',
    to_mail: 'you@example.com',
    subject: 'Hi',
    is_html: false,
    content: 'body',
  }

  it('carries account routing and attachment refs for an external identity', () => {
    const payload = buildOutboundPayload({
      externalAccount: account,
      fields,
      threading: { in_reply_to: '<m@example.com>' },
      attachmentRefs: [{ id: 'att-1' }, { id: 'att-2' }],
    })
    expect(payload.account_id).toBe('acct-1')
    expect(payload.from_addr).toBe('me@example.com')
    expect(payload.attachments).toEqual([{ id: 'att-1' }, { id: 'att-2' }])
    expect(payload.in_reply_to).toBe('<m@example.com>')
    expect(payload.subject).toBe('Hi')
  })

  it('omits the attachments key when the external send has no files', () => {
    const payload = buildOutboundPayload({ externalAccount: account, fields, attachmentRefs: [] })
    expect(payload).not.toHaveProperty('attachments')
  })

  it('never adds account routing or attachments to the default-address payload', () => {
    const payload = buildOutboundPayload({
      externalAccount: null,
      fields,
      threading: { references: ['<a@example.com>'] },
      attachmentRefs: [{ id: 'att-1' }],
    })
    expect(payload).not.toHaveProperty('account_id')
    expect(payload).not.toHaveProperty('from_addr')
    expect(payload).not.toHaveProperty('attachments')
    expect(payload).toEqual({ ...fields, references: ['<a@example.com>'] })
  })
})

describe('stale attachments after a terminal send outcome', () => {
  it('drops the server id and flags uploaded rows so they cannot be resubmitted', () => {
    const rows = [
      { id: 'local-1', serverId: 'srv-1', status: 'uploaded', size: 5 },
      { id: 'local-2', serverId: undefined, status: 'uploading', size: 5 },
      { id: 'local-3', serverId: 'srv-3', status: 'error', size: 5 },
    ]
    markAttachmentsStale(rows, 'retryRequired')
    expect(rows[0]).toMatchObject({ status: 'error', error: 'retryRequired' })
    expect(rows[0].serverId).toBeUndefined()
    // In-flight uploads keep their serverId path; errors are left as they are.
    expect(rows[1].status).toBe('uploading')
    expect(rows[2].error).toBeUndefined()
  })

  it('is a no-op for an empty or missing list', () => {
    expect(() => markAttachmentsStale([], 'reason')).not.toThrow()
    expect(() => markAttachmentsStale(undefined, 'reason')).not.toThrow()
  })
})
