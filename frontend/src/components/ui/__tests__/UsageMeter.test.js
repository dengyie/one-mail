// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, nextTick } from 'vue'
import UsageMeter from '../UsageMeter.vue'

const mounts = []
const mountMeter = async (props) => {
  const host = document.createElement('div')
  document.body.append(host)
  const app = createApp(UsageMeter, props)
  app.mount(host)
  mounts.push(() => {
    app.unmount()
    host.remove()
  })
  await nextTick()
  return host
}

afterEach(() => {
  mounts.splice(0).forEach((unmount) => unmount())
})

describe('UsageMeter', () => {
  it('renders ok tone under warning threshold and formats MB usage', async () => {
    const host = await mountMeter({
      label: 'D1 storage',
      used: 155,
      limit: 500,
      unit: 'MB',
      percentOverride: 31,
    })
    const root = host.firstElementChild
    expect(root?.getAttribute('data-tone')).toBe('ok')
    expect(host.textContent).toContain('D1 storage')
    expect(host.textContent).toContain('31%')
    expect(host.textContent).toContain('155.0 / 500.0 MB')
  })

  it('switches to warning at 70% and danger at 85%', async () => {
    const warnHost = await mountMeter({
      label: 'D1 storage',
      used: 350,
      limit: 500,
      unit: 'MB',
      warningAt: 0.7,
      dangerAt: 0.85,
    })
    expect(warnHost.firstElementChild?.getAttribute('data-tone')).toBe('warning')
    expect(warnHost.textContent).toContain('70%')

    const dangerHost = await mountMeter({
      label: 'D1 storage',
      used: 425,
      limit: 500,
      unit: 'MB',
      warningAt: 0.7,
      dangerAt: 0.85,
    })
    expect(dangerHost.firstElementChild?.getAttribute('data-tone')).toBe('danger')
    expect(dangerHost.textContent).toContain('85%')
  })
})
