import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block' })

async function mockChatRoutes(page, sent) {
  await page.route('**/api/sessions/sess-001/timeline?*', route => route.fulfill({ json: {
    schema: 'agent-deck.recall.rows/v2',
    through_cursor: 'cursor',
    turns: [{ id: 'a', kind: 'assistant', body: 'Ready for a message' }],
  } }))
  await page.route('**/api/sessions/sess-001/send-status', route => route.fulfill({ json: {
    sends: sent.body ? [{
      send_id: '01KEXAMPLE0000000000000000',
      client_id: sent.body.client_id,
      state: 'queued',
      final: false,
      message: sent.body.text,
      created_at: '2026-11-30T00:00:00Z',
      updated_at: '2026-11-30T00:00:00Z',
    }] : [],
  } }))
  await page.route('**/api/sessions/sess-001/send', async route => {
    sent.body = route.request().postDataJSON()
    await route.fulfill({ status: 202, json: { send_id: '01KEXAMPLE0000000000000000', state: 'queued' } })
  })
  await page.routeWebSocket('**/ws/session/sess-001*', () => {})
}

test.beforeEach(async ({ request }) => {
  await request.post('/__fixture/reset')
})

test('desktop Chat sends through the queue routes', async ({ page, viewport }) => {
  test.skip((viewport?.width || 1280) < 1000, 'desktop project only')
  const sent = {}
  await mockChatRoutes(page, sent)
  await page.goto('/s/sess-001')
  await page.getByRole('group', { name: 'Session view' }).getByRole('button', { name: 'Chat' }).click()
  const input = page.getByLabel('Message')
  await input.fill('Hello from desktop Chat')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(input).toHaveValue('')
  expect(sent.body.text).toBe('Hello from desktop Chat')
  expect(sent.body.client_id).toMatch(/^[a-f0-9]{32}$/)
  await expect(page.locator('[data-send-id="01KEXAMPLE0000000000000000"]')).toContainText('Queued')
})

test('phone Chat sends without horizontal overflow', async ({ page, viewport }) => {
  test.skip((viewport?.width || 1280) > 720, 'phone project only')
  await page.setViewportSize({ width: 375, height: 812 })
  await page.route(url => url.pathname === '/' || url.pathname.startsWith('/s/'), async route => {
    if (route.request().resourceType() !== 'document') return route.fallback()
    const response = await route.fetch()
    const body = (await response.text()).replace(
      '<meta name="agentdeck-phone-view" content="false"', '<meta name="agentdeck-phone-view" content="true"')
    await route.fulfill({ response, body })
  })
  const sent = {}
  await mockChatRoutes(page, sent)
  await page.goto('/s/sess-001')
  const shell = page.getByTestId('phone-shell')
  const input = shell.getByLabel('Message')
  await input.fill('Hello from phone Chat')
  await shell.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(input).toHaveValue('')
  expect(sent.body.text).toBe('Hello from phone Chat')
  expect(sent.body.client_id).toMatch(/^[a-f0-9]{32}$/)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})
