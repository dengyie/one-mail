// Pure helpers for the external-account attachment flow in SendMail.vue.
// Kept out of the SFC so the 413/429/503 mapping and the payload shape can be
// asserted at the behavior level (no @vue/test-utils in this project).

// Upload failure -> localized message. The worker distinguishes a single
// oversized file (413) from a pending-quota overflow (429 + code
// pending_quota_exceeded), so the advice must differ: "pick a smaller file" is
// useless when the real problem is too many old pending attachments.
export const attachmentErrorMessage = (error, t) => {
    if (error?.status === 413) return t('attachmentTooLarge')
    if (error?.status === 429) return t('attachmentQuotaExceeded')
    if (error?.status === 503) return t('attachmentUploadUnavailable')
    return t('attachmentUploadFailed')
}

// Axios reports a cancelled request as CanceledError/ERR_CANCELED; the DOM
// AbortController inside fetch reports AbortError. Both mean "user cancelled",
// never a real upload failure to show.
export const isAbortError = (error) => (
    error?.code === 'ERR_CANCELED'
    || error?.name === 'CanceledError'
    || error?.name === 'AbortError'
)

// Build the /api/send_mail[/external] body. Only the external identity carries
// account routing and attachment refs; the default address path must stay
// exactly as before (no `attachments` key at all when nothing was uploaded).
export const buildOutboundPayload = ({ externalAccount, fields, threading = {}, attachmentRefs = [] }) => {
    const base = { ...fields, ...threading }
    if (!externalAccount) return base
    return {
        account_id: externalAccount.id,
        from_addr: externalAccount.username,
        ...base,
        ...(attachmentRefs.length > 0 ? { attachments: attachmentRefs } : {}),
    }
}

// A terminal send outcome ({status:'failed'|'unsupported'}) retires the job's
// attachment rows and objects on the worker, so any still-uploaded ids in the
// composer are dead references. Keeping them would make the next attempt fail
// resolution with a 400 once the payload differs from the failed job's hash.
// Mark them stale (error state, serverId cleared) so the user re-attaches
// instead of resubmitting ids that no longer exist.
export const markAttachmentsStale = (attachments, reason) => {
    for (const item of attachments || []) {
        if (item && item.status === 'uploaded') {
            item.serverId = undefined
            item.status = 'error'
            item.error = reason
        }
    }
    return attachments
}
