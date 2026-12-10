/**
 * Run at most one account mutation at a time for a given account id.
 * The API's current toggle endpoint is not idempotent, so this guard also
 * prevents duplicate clicks from reversing a successful state change.
 */
export async function runMailAccountActionOnce(pendingIds, accountId, action) {
    if (pendingIds.has(accountId)) return false

    pendingIds.add(accountId)
    try {
        await action()
        return true
    } finally {
        pendingIds.delete(accountId)
    }
}
