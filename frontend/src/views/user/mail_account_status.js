/**
 * Derive a display state from the synchronization fields returned by the
 * existing user mail-account API. This is presentation state only; the API
 * remains the source of truth for connection and synchronization behavior.
 */
export function getMailAccountSyncStatus(account) {
    if (!account?.enabled) return 'offline'
    if (account.last_error) return 'error'
    if (!account.last_sync_at) return 'connecting'
    return 'online'
}
