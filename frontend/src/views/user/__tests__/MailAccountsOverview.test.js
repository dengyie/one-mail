// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import MailAccountsOverview from '../MailAccountsOverview.vue'

vi.mock('@/i18n/app', () => ({ useScopedI18n: () => ({ t: key => key }) }))

const mounts = []
afterEach(() => { mounts.splice(0).forEach(({ app, host }) => { app.unmount(); host.remove() }) })
async function mount(props = {}, slots = {}) {
    const host = document.createElement('div')
    document.body.append(host)
    const app = createApp(() => h(MailAccountsOverview, { statusLabel: () => 'enabled', isActionPending: () => false, ...props }, slots))
    app.mount(host)
    mounts.push({ app, host })
    await nextTick()
    return host
}
const account = { id: 'mail-1', username: 'person@example.com', protocol: 'imap', enabled: true }
const buttons = host => [...host.querySelectorAll('button')]

describe('mail account overview behavior', () => {
    it('offers connect only for a genuinely empty loaded list, and retry after a load error', async () => {
        const connect = vi.fn(), retry = vi.fn()
        const host = await mount({ onConnect: connect, onRetry: retry }, { table: () => 'table' })
        buttons(host).find(button => button.textContent === 'connect').click()
        expect(connect).toHaveBeenCalledOnce()

        const failed = await mount({ loadError: 'network offline', onRetry: retry })
        expect(buttons(failed).some(button => button.textContent === 'connect')).toBe(false)
        buttons(failed).find(button => button.textContent.includes('retryLoad')).click()
        expect(retry).toHaveBeenCalledOnce()
        expect(failed.textContent).toContain('network offline')
    })

    it('exposes admin send permission on mobile, then disables mutations while that account is pending', async () => {
        const send = vi.fn()
        const pending = reactive(new Set())
        const host = await mount({ accounts: [account], isAdmin: true, onToggleCanSend: send, isActionPending: id => pending.has(id) })
        const sendButton = buttons(host).find(button => button.textContent.includes('canSendOff'))
        sendButton.click()
        expect(send).toHaveBeenCalledWith(account)
        pending.add(account.id)
        await nextTick()
        expect(buttons(host).every(button => button.disabled)).toBe(true)
        pending.delete(account.id)
        await nextTick()
        expect(sendButton.disabled).toBe(false)
    })

    it('keeps errors as plain text and passes the account to error details', async () => {
        const details = vi.fn()
        const row = { ...account, last_error: '<img src=x onerror=alert(1)>' }
        const host = await mount({ accounts: [row], onErrorDetails: details })
        expect(host.querySelector('img')).toBeNull()
        expect(host.textContent).toContain(row.last_error)
        buttons(host).find(button => button.textContent.includes('lastError')).click()
        expect(details).toHaveBeenCalledWith(row)
        expect(buttons(host).some(button => button.textContent.includes('canSendOff'))).toBe(false)
    })

    it('lets an extension replace card actions and dispatch through existing callbacks', async () => {
        const toggle = vi.fn()
        const host = await mount({ accounts: [account], onToggle: toggle }, {
            'account-actions': ({ account: row, pending, toggle: dispatch }) => h('button', { onClick: dispatch, disabled: pending }, row.id),
        })
        expect(buttons(host)).toHaveLength(1)
        buttons(host)[0].click()
        expect(toggle).toHaveBeenCalledWith(account)
    })
})
