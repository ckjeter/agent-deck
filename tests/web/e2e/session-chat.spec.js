import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block' })

test('reads the timeline and returns to the same terminal', async ({ page, request }) => {
  await request.post('/__fixture/reset')
  await page.route('**/api/sessions/sess-001/timeline?*', route => {
    const first = new URL(route.request().url()).searchParams.get('tail') === '60'
    return route.fulfill({ json: {
      schema: 'agent-deck.recall.rows/v2',
      through_cursor: 'cursor',
      turns: first ? [
        { id: 'u', kind: 'user', body: 'Show the result' },
        { id: 'a', kind: 'assistant', body: '| Name | Result |\n| --- | --- |\n| Test | Pass |\n\n```js\nconst passed = true\n```' },
        { id: 't', kind: 'bash', title: 'Run tests', summary: 'Exit code 0', body: 'Tests passed' },
      ] : [],
    } })
  })
  let connections = 0
  let closed = false
  await page.routeWebSocket('**/ws/session/sess-001*', socket => {
    connections++
    socket.onClose(() => { closed = true })
  })
  await page.goto('/s/sess-001')
  const toggle = page.getByRole('group', { name: 'Session view' })
  const terminal = toggle.getByRole('button', { name: 'Terminal' })
  const chat = toggle.getByRole('button', { name: 'Chat' })
  await expect(terminal).toHaveAttribute('aria-pressed', 'true')
  const xterm = page.locator('.xterm-viewport')
  await expect(xterm).toBeVisible()
  const original = await xterm.elementHandle()
  await expect.poll(() => connections).toBe(1)
  await chat.click()
  await expect(chat).toHaveAttribute('aria-pressed', 'true')
  await expect(xterm).toBeHidden()
  const history = page.getByRole('region', { name: 'Chat history' })
  await expect(history.getByRole('cell', { name: 'Pass' })).toBeVisible()
  await expect(history.locator('pre code.language-js')).toHaveText('const passed = true')
  const detail = history.getByText('Tests passed', { exact: true })
  await expect(detail).toBeHidden()
  await history.getByText('Run tests · Exit code 0').click()
  await expect(detail).toBeVisible()
  await terminal.click()
  await expect(xterm).toBeVisible()
  expect(await xterm.evaluate((current, first) => current === first, original)).toBe(true)
  expect(connections).toBe(1)
  expect(closed).toBe(false)
  await chat.click()
  await page.reload()
  await expect(chat).toHaveAttribute('aria-pressed', 'true')
})

test('queues a message from desktop Chat and shows it in the timeline', async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop', 'desktop Chat only')
  await request.post('/__fixture/reset')
  const posts = []
  const text = 'Check the desktop composer'
  let sends = []
  let turns = []
  await page.route('**/api/sessions/sess-001/timeline?*', route => route.fulfill({
    json: { through_cursor: 'cursor', turns },
  }))
  await page.route('**/api/sessions/sess-001/send-status', route => route.fulfill({ json: { sends } }))
  await page.route('**/api/sessions/sess-001/send', route => {
    const body = route.request().postDataJSON()
    posts.push(body)
    if (posts.length === 1) return route.fulfill({ status: 503, json: { error: { message: 'Response unavailable' } } })
    sends = [{ send_id: 'send-1', state: 'queued', final: false, message: body.text }]
    return route.fulfill({ status: 202, json: { send_id: 'send-1', state: 'queued' } })
  })
  await page.routeWebSocket('**/ws/session/sess-001*', () => {})
  await page.goto('/s/sess-001')
  await page.getByRole('group', { name: 'Session view' }).getByRole('button', { name: 'Chat' }).click()
  const message = page.getByRole('textbox', { name: 'Message' })
  await message.fill(text)
  await message.press('Enter')
  await expect(page.getByRole('alert')).toContainText('Response unavailable')
  await expect(message).toHaveValue(text)

  await page.getByRole('button', { name: 'Send' }).click()
  await expect(message).toHaveValue('')
  const status = page.getByRole('list', { name: 'Send status' })
  await expect(status).toContainText('Queued')
  expect(posts).toEqual([
    { text, client_id: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/) },
    posts[0],
  ])

  sends = [{ ...sends[0], state: 'landed', final: true, landed_row_id: 'u' }]
  turns = [{ id: 'u', kind: 'user', body: text }]
  await expect(page.getByRole('region', { name: 'Chat history' })).toContainText(text)
  await expect(status).toHaveCount(0)
})
