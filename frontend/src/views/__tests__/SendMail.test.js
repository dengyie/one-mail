import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const view = readFileSync(fileURLToPath(new URL('../index/SendMail.vue', import.meta.url)), 'utf8')

describe('send mail external-account identity', () => {
  it('fetches can_send external accounts and builds the identity dropdown', () => {
    expect(view).toContain('api.userMailAccounts.list()')
    expect(view).toContain('account.enabled && account.can_send')
    expect(view).toContain("const identityOptions = computed(() => [")
    expect(view).toContain("{ label: settings.value.address, value: 'default' }")
    expect(view).toContain('value: account.id')
  })

  it('keeps the native /api/send_mail path for the default identity', () => {
    expect(view).toContain("await api.fetch(`/api/send_mail`, {")
    expect(view).toContain("'x-idempotency-key': currentSendMailIdempotencyKey()")
    expect(view).toContain("'x-one-mail-client': 'web'")
  })

  it('routes external identities to POST /api/send_mail/external with the account payload', () => {
    expect(view).toContain("await api.fetch(`/api/send_mail/external`, {")
    expect(view).toContain("from './send-mail-attachments'")
    expect(view).toContain('buildOutboundPayload({')
    expect(view).toContain('externalAccount,')
    expect(view).toContain('is_html: isHtml')
  })

  it('derives the disabled from-address from the selected external account', () => {
    expect(view).toContain('selectedExternalAccount?.username || settings.address')
    expect(view).toContain("const selectedExternalAccount = computed(() =>")
  })
})

describe('send mail external-account attachments', () => {
  it('uploads selected files immediately through the outbound attachment API', () => {
    expect(view).toContain("import FileDropzone from '../../components/attachment/FileDropzone.vue'")
    expect(view).toContain('api.uploadOutboundAttachment(file')
    expect(view).toContain('@files="handleAttachmentFiles"')
    expect(view).toContain('@remove="removeAttachment"')
  })

  it('adds uploaded ids to the external payload only', () => {
    expect(view).toContain('attachmentRefs = uploadedAttachments.value.map((item) => ({ id: item.serverId }))')
    // The conditional `attachments` key lives in the exported payload builder,
    // where it is asserted behaviorally by send-mail-attachments.test.js.
    expect(view).toContain('buildOutboundPayload({')
    expect(view).toContain('attachmentRefs,')
  })

  it('blocks sending while uploads are pending or failed', () => {
    expect(view).toContain("if (uploadingAttachments.value.length)")
    expect(view).toContain("if (failedAttachments.value.length)")
    expect(view).toContain('attachmentWaitUploading')
    expect(view).toContain('attachmentFixFailed')
    expect(view).toContain(':disabled="sending || Boolean(attachmentBlockReason)"')
  })

  it('enforces the client-side single/count/total limits', () => {
    expect(view).toContain('ATTACHMENT_MAX_FILE_BYTES = 10 * 1024 * 1024')
    expect(view).toContain('ATTACHMENT_MAX_COUNT = 10')
    expect(view).toContain('ATTACHMENT_MAX_TOTAL_BYTES = 15 * 1024 * 1024')
    expect(view).toContain('attachmentSingleExceeded')
    expect(view).toContain('attachmentCountExceeded')
    expect(view).toContain('attachmentTotalExceeded')
  })

  it('hides the uploader for graph_outlook/agently and clears attachments after a send', () => {
    expect(view).toContain("new Set(['graph_outlook', 'agently'])")
    expect(view).toContain('attachmentUnsupported')
    expect(view).toContain('attachments.value = []')
  })
})
