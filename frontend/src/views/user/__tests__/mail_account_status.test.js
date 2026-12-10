import { describe, expect, it } from 'vitest'
import { getMailAccountSyncStatus } from '../mail_account_status.js'

describe('getMailAccountSyncStatus', () => {
    it('reports a disabled account as paused even if it has a previous error', () => {
        expect(getMailAccountSyncStatus({ enabled: false, last_error: 'AUTHENTICATIONFAILED' })).toBe('offline')
    })

    it('reports active errors before considering the previous successful sync', () => {
        expect(getMailAccountSyncStatus({ enabled: true, last_error: 'AUTHENTICATIONFAILED', last_sync_at: 123 })).toBe('error')
    })

    it('distinguishes an account waiting for its first sync from a healthy account', () => {
        expect(getMailAccountSyncStatus({ enabled: true, last_sync_at: null })).toBe('connecting')
        expect(getMailAccountSyncStatus({ enabled: true, last_sync_at: 123, last_error: null })).toBe('online')
    })
})
