// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const ctx = vi.hoisted(() => ({ request: vi.fn(), state: null, push: vi.fn() }))
vi.mock('axios', () => ({ default: { create: () => ({ request: ctx.request }) } }))
vi.mock('../../store', () => ({ useGlobalState: () => ctx.state }))
vi.mock('../../router', () => ({ default: { push: ctx.push } }))
vi.mock('../../utils/fingerprint', () => ({ getFingerprint: async () => 'fp-test' }))

let api

beforeEach(async () => {
  vi.resetModules()
  ctx.state = Object.fromEntries(['loading', 'auth', 'jwt', 'showAuth', 'adminAuth', 'userJwt', 'unifiedApiKey'].map(key => [key, ref('')]))
  Object.assign(ctx.state, {
    settings: ref({}),
    openSettings: ref({}),
    userOpenSettings: ref({}),
    userSettings: ref({ access_token: 'access-a' }),
    announcement: ref(''),
  })
  ctx.request.mockReset()
  ctx.push.mockReset()
  api = (await import('../index')).api
})

const makeFile = (name, type, content = 'hi') => new File([content], name, { type })

describe('outbound attachment upload', () => {
  it('POSTs raw bytes with filename/mime headers and user auth', async () => {
    ctx.state.userJwt.value = 'user-a'
    ctx.request.mockResolvedValue({
      status: 200,
      data: { id: 'att-1', name: 'report.pdf', size: 5, mime_type: 'application/pdf' },
    })
    const file = makeFile('report.pdf', 'application/pdf', 'hello')

    const result = await api.uploadOutboundAttachment(file)

    expect(result).toEqual({ id: 'att-1', name: 'report.pdf', size: 5, mime_type: 'application/pdf' })
    const [path, config] = ctx.request.mock.calls[0]
    expect(path).toBe('/api/outbound_attachments')
    expect(config.method).toBe('POST')
    expect(config.data).toBe(file)
    expect(config.headers['Content-Type']).toBe('application/octet-stream')
    expect(config.headers['x-one-mail-name']).toBe('report.pdf')
    expect(config.headers['x-one-mail-mime-type']).toBe('application/pdf')
    expect(config.headers['x-user-token']).toBe('user-a')
    expect(config.timeout).toBe(180_000)
  })

  it('percent-encodes non-ASCII filenames so the header stays byte-safe', async () => {
    ctx.request.mockResolvedValue({ status: 200, data: { id: 'att-2', name: 'x', size: 1, mime_type: 'text/plain' } })
    const file = makeFile('附件.txt', 'text/plain')

    await api.uploadOutboundAttachment(file)

    const [, config] = ctx.request.mock.calls[0]
    expect(config.headers['x-one-mail-name']).toBe(encodeURIComponent('附件.txt'))
  })

  it('surfaces 413 with a retryable-coded error for the view to localize', async () => {
    ctx.request.mockResolvedValue({ status: 413, data: { error: 'attachment too large' } })
    const file = makeFile('big.bin', 'application/octet-stream')

    await expect(api.uploadOutboundAttachment(file)).rejects.toMatchObject({ status: 413 })
  })

  it('surfaces the pending-quota 429 so the view can ask for old-attachment cleanup', async () => {
    ctx.request.mockResolvedValue({ status: 429, data: { error: 'too many', code: 'pending_quota_exceeded' } })
    const file = makeFile('one.pdf', 'application/pdf')

    await expect(api.uploadOutboundAttachment(file)).rejects.toMatchObject({
      status: 429,
      code: 'pending_quota_exceeded',
    })
  })
})

describe('outbound attachment delete', () => {
  it('DELETEs the encoded id with user auth and a 30s timeout', async () => {
    ctx.state.userJwt.value = 'user-a'
    ctx.request.mockResolvedValue({ status: 204, data: '' })

    await api.deleteOutboundAttachment('att/1')

    const [path, config] = ctx.request.mock.calls[0]
    expect(path).toBe('/api/outbound_attachments/att%2F1')
    expect(config.method).toBe('DELETE')
    expect(config.headers['x-user-token']).toBe('user-a')
    expect(config.timeout).toBe(30_000)
  })

  it('treats 404 and 409 as already gone', async () => {
    ctx.request.mockResolvedValueOnce({ status: 404, data: { error: 'not found' } })
    await expect(api.deleteOutboundAttachment('att-gone')).resolves.toBeNull()

    ctx.request.mockResolvedValueOnce({ status: 409, data: { error: 'conflict' } })
    await expect(api.deleteOutboundAttachment('att-gone')).resolves.toBeNull()
  })

  it('propagates a 503 so the caller can retry', async () => {
    ctx.request.mockResolvedValue({ status: 503, data: { error: 'unavailable' } })

    await expect(api.deleteOutboundAttachment('att-1')).rejects.toMatchObject({ status: 503 })
  })
})
