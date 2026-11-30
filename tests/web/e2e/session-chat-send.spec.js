// e2e/session-chat-send.spec.js -- the Chat composer over the send queue.
// The send and send-status routes are mocked, so nothing is queued or typed.
import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block' })

async function mockChat(page, id) {
  const chat = { turns: [], sends: [], posts: [], replies: [] }
  await page.route(`**/api/sessions/${id}/timeline?*`, route => route.fulfill({ json: {
    schema: 'agent-deck.recall.rows/v2', through_cursor: 'cursor', turns: chat.turns,
  } }))
  await page.route(`**/api/sessions/${id}/send-status`, route => route.fulfill({ json: { sends: chat.sends } }))
  await page.route(`**/api/sessions/${id}/send`, route => {
    const body = route.request().postDataJSON()
    chat.posts.push(body)
    const reply = chat.replies.shift() || { status: 202, json: { send_id: 'S' + chat.posts.length, state: 'queued', final: false, created: true } }
    return route.fulfill({ status: reply.status, json: { client_id: body.client_id, ...reply.json } })
  })
  await page.routeWebSocket(`**/ws/session/${id}*`, () => {})
  return chat
}

const record = (id, message, state) => ({
  send_id: id, sender: 'web', message, state, final: state === 'landed' || state === 'failed', created_at: new Date().toISOString(),
})

async function sendFlow(page, scope, chat) {
  const box = scope.getByRole('textbox', { name: 'Message' })
  const send = scope.getByRole('button', { name: 'Send' })
  await expect(box).toBeVisible()
  await expect(send).toBeDisabled()

  await box.fill('first line')
  await box.press('Shift+Enter')
  await box.pressSequentially('second line')
  await expect(box).toHaveValue('first line\nsecond line')
  expect(chat.posts).toHaveLength(0)

  chat.replies.push({ status: 500, json: { error: { code: 'INTERNAL_ERROR', message: 'failed to queue message' } } })
  await box.press('Enter')
  await expect(scope.getByRole('alert')).toContainText('failed to queue message')
  await expect(box).toHaveValue('first line\nsecond line')
  expect(chat.posts).toHaveLength(1)

  await send.click()
  await expect(box).toHaveValue('')
  expect(chat.posts).toHaveLength(2)
  expect(chat.posts[1]).toEqual(chat.posts[0])
  expect(chat.posts[0].text).toBe('first line\nsecond line')
  expect(chat.posts[0].client_id).toMatch(/^[0-9a-f]{32}$/)

  const history = scope.getByRole('region', { name: 'Chat history' })
  const pending = history.locator('.chat-send')
  await expect(pending).toContainText('Queued until the session is ready')
  chat.sends = [record('S2', 'first line\nsecond line', 'landed')]
  chat.turns = [{ id: 'u', kind: 'user', body: 'first line\nsecond line', ts: new Date().toISOString() }]
  await expect(pending).toHaveCount(0)
  await expect(history.locator('.chat-user')).toHaveCount(1)
  expect(chat.posts).toHaveLength(2)
}

test('sends from the desktop Chat tab and keeps the text until the server accepts it', async ({ page, request }) => {
  await request.post('/__fixture/reset')
  const chat = await mockChat(page, 'sess-001')
  await page.goto('/s/sess-001')
  await page.getByRole('group', { name: 'Session view' }).getByRole('button', { name: 'Chat' }).click()
  await sendFlow(page, page, chat)
})

test.describe('phone', () => {
  test.skip(({ viewport }) => (viewport?.width || 1280) > 720, 'phone project only')

  test('sends from the phone Chat with no horizontal scroll at 375 px', async ({ page, request }) => {
    await request.post('/__fixture/reset')
    await page.setViewportSize({ width: 375, height: 812 })
    await page.route(url => url.pathname === '/' || url.pathname.startsWith('/s/'), async route => {
      if (route.request().resourceType() !== 'document') return route.fallback()
      const response = await route.fetch()
      const body = (await response.text()).replace(
        '<meta name="agentdeck-phone-view" content="false"', '<meta name="agentdeck-phone-view" content="true"')
      await route.fulfill({ response, body })
    })
    const chat = await mockChat(page, 'sess-001')
    await page.goto('/s/sess-001')
    const shell = page.getByTestId('phone-shell')
    await expect(shell).toBeVisible()
    const send = shell.getByRole('button', { name: 'Send' })
    await expect(send).toBeVisible()
    const size = await send.boundingBox()
    expect(size.height).toBeGreaterThanOrEqual(44)
    expect(size.width).toBeGreaterThanOrEqual(44)
    await sendFlow(page, shell, chat)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })
})

test('has no composer when web mutations are off', async ({ page, request }) => {
  await request.post('/__fixture/reset')
  await mockChat(page, 'sess-001')
  await page.route('**/api/settings', async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...(await response.json()), webMutations: false } })
  })
  await page.goto('/s/sess-001')
  await page.getByRole('group', { name: 'Session view' }).getByRole('button', { name: 'Chat' }).click()
  await expect(page.getByRole('region', { name: 'Chat history' })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveCount(0)
})
