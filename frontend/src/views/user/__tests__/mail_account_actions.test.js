import { describe, expect, it, vi } from 'vitest'
import { runMailAccountActionOnce } from '../mail_account_actions.js'

describe('runMailAccountActionOnce', () => {
    it('ignores a duplicate in-flight mutation for the same account', async () => {
        const pending = new Set()
        let release
        const action = vi.fn(() => new Promise(resolve => { release = resolve }))

        const first = runMailAccountActionOnce(pending, 'account-1', action)
        await Promise.resolve()
        const duplicate = await runMailAccountActionOnce(pending, 'account-1', action)

        expect(duplicate).toBe(false)
        expect(action).toHaveBeenCalledTimes(1)
        release()
        await expect(first).resolves.toBe(true)
        expect(pending.has('account-1')).toBe(false)
    })

    it('allows concurrent mutations for different accounts and releases a failed action lock', async () => {
        const pending = new Set()
        await expect(runMailAccountActionOnce(pending, 'account-1', async () => {
            throw new Error('request failed')
        })).rejects.toThrow('request failed')

        const actions = vi.fn()
        const [first, second] = await Promise.all([
            runMailAccountActionOnce(pending, 'account-1', actions),
            runMailAccountActionOnce(pending, 'account-2', actions),
        ])

        expect(first).toBe(true)
        expect(second).toBe(true)
        expect(actions).toHaveBeenCalledTimes(2)
        expect(pending.size).toBe(0)
    })
})
